// Gmail 接口。只负责登录、请求和整理数据，工具在 index.ts 里登记。
import { createSign, randomUUID } from 'node:crypto';
import type { ToolCallContext } from '@claw-company/plugin-sdk';
import { buildMime, type OutgoingMail } from './mime';
import {
  assertAllowedUser, assertDownloadable, cachedToken, clip, errorCode, forgetToken, http, isEmail, MailError,
  mailboxOfUser, messageId, messageIds, Notice, parseJson, pickAttachment, rateLimited, requireText, secretKey, text,
  type HttpRequest, type HttpResponse, type Original, type RawConfig,
} from './shared';

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const UPLOAD = 'https://gmail.googleapis.com/upload/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';

/** 附件会占用后端的内存，合计只允许 10 MB。 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const FOLDERS: Record<string, string> = {
  inbox: 'in:inbox', sent: 'in:sent', drafts: 'in:drafts', spam: 'in:spam', trash: 'in:trash', all: '',
};
export const FOLDER_NAMES = Object.keys(FOLDERS);

export interface SearchOptions {
  query?: string;
  folder: string;
  unreadOnly: boolean;
  since?: Date;
  until?: Date;
  limit: number;
  pageToken?: string;
}

interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: Part[];
}

export class GoogleMailbox {
  private readonly tokenKey: string;
  private readonly tokenForm: () => Record<string, string>;
  private readonly stopSignal?: AbortSignal;
  private readonly fixedAddress?: string;

  constructor(ctx: ToolCallContext, raw: RawConfig) {
    this.stopSignal = ctx.abortSignal;
    if (text(raw, 'authMode') === 'personal') {
      assertAllowedUser(ctx, raw);
      const client_id = requireText(raw, 'clientId', '客户端 ID');
      const client_secret = requireText(raw, 'clientSecret', '客户端密钥');
      const refresh_token = requireText(raw, 'refreshToken', '刷新令牌');
      this.tokenForm = () => ({ grant_type: 'refresh_token', client_id, client_secret, refresh_token });
      this.tokenKey = secretKey(client_id, client_secret, refresh_token);
    } else {
      const mailbox = mailboxOfUser(ctx, raw);
      const account = readServiceAccount(requireText(raw, 'serviceAccountKey', '服务账号密钥'));
      this.fixedAddress = mailbox;
      this.tokenForm = () => ({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signAssertion(account, mailbox),
      });
      this.tokenKey = secretKey(account.email, account.privateKey, mailbox);
    }
  }

  private token(): Promise<string> {
    return cachedToken(this.tokenKey, async () => {
      const response = await http(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(this.tokenForm()).toString(),
        stopSignal: this.stopSignal,
      });
      const data = parseJson(response.bytes);
      if (response.status !== 200 || !data.access_token) {
        // 错误码写进日志，方便管理员查原因，例如 UNAUTHORIZED_CLIENT 表示没有做全网域授权。
        const code = errorCode(data.error);
        throw new MailError('Google 没有接受登录信息', { category: 'auth', httpStatus: response.status, code });
      }
      return { token: String(data.access_token), expiresInSeconds: Number(data.expires_in) || 3600 };
    });
  }

  private async call(url: string, request: HttpRequest = {}): Promise<HttpResponse> {
    const response = await http(url, {
      ...request,
      stopSignal: this.stopSignal,
      headers: { ...request.headers, authorization: `Bearer ${await this.token()}` },
    });
    const httpStatus = response.status;
    if (httpStatus < 300) return response;

    const detail = parseJson(response.bytes).error ?? {};
    const reason = String(detail.errors?.[0]?.reason ?? detail.status ?? '');
    const code = errorCode(reason);
    if (httpStatus === 401) {
      forgetToken(this.tokenKey);
      throw new MailError('Google 不接受这个令牌', { category: 'auth', httpStatus, code });
    }
    if (httpStatus === 403) {
      if (reason === 'dailyLimitExceeded') throw new MailError('Gmail 接口今天的额度用完了', { category: 'quota', httpStatus, code });
      if (/rateLimitExceeded/i.test(reason)) throw rateLimited(response.headers, httpStatus);
      throw new MailError('没有访问这个邮箱的权限', { category: 'permission', httpStatus, code });
    }
    const message = String(detail.message ?? '').slice(0, 500) || `HTTP ${httpStatus}`;
    throw new MailError(`Gmail 没有接受请求：${message}`, { category: 'bad_request', httpStatus, code });
  }

  private async json(path: string): Promise<any> {
    return parseJson((await this.call(`${GMAIL}${path}`)).bytes);
  }

  async address(): Promise<string> {
    if (this.fixedAddress) return this.fixedAddress;
    const found = String((await this.json('/profile')).emailAddress ?? '');
    if (!isEmail(found)) throw new Notice('没有取得这个账号的邮箱地址。');
    return found;
  }

  async search(options: SearchOptions) {
    const query = options.query?.trim();
    const q = [
      FOLDERS[options.folder] ?? FOLDERS.inbox,
      options.unreadOnly && 'is:unread',
      // 用秒数而不是日期。写日期时 Gmail 会按美国太平洋时间计算。
      options.since && `after:${Math.floor(options.since.getTime() / 1000)}`,
      options.until && `before:${Math.ceil(options.until.getTime() / 1000)}`,
      query && `(${query})`,
    ].filter(Boolean).join(' ');
    const params = new URLSearchParams({ maxResults: String(options.limit) });
    if (q) params.set('q', q);
    if (options.folder === 'spam' || options.folder === 'trash') params.set('includeSpamTrash', 'true');
    if (options.pageToken) params.set('pageToken', options.pageToken);
    const list = await this.json(`/messages?${params}`);

    // 列表接口只返回编号，要逐封取概要。每次取 10 封，避免同时请求太多被限流。
    const ids: string[] = (list.messages ?? []).map((item: any) => item.id);
    const messages: unknown[] = [];
    for (let start = 0; start < ids.length; start += 10) {
      messages.push(...(await Promise.all(ids.slice(start, start + 10).map((id) => this.summary(id)))));
    }
    return { nextPageToken: list.nextPageToken, messages };
  }

  private async summary(id: string) {
    const fields = ['From', 'To', 'Subject'].map((name) => `metadataHeaders=${name}`).join('&');
    const message = await this.json(`/messages/${messageId(id)}?format=metadata&${fields}`);
    return {
      id: message.id,
      from: header(message.payload, 'From'),
      to: header(message.payload, 'To').slice(0, 500),
      subject: header(message.payload, 'Subject'),
      received: receivedAt(message),
      unread: (message.labelIds ?? []).includes('UNREAD'),
      preview: htmlToText(String(message.snippet ?? '')).slice(0, 200),
    };
  }

  private message(id: unknown): Promise<any> {
    return this.json(`/messages/${messageId(id)}?format=full`);
  }

  async read(id: unknown) {
    const message = await this.message(id);
    const { body, files } = flatten(message.payload ?? {});
    return {
      id: message.id,
      subject: header(message.payload, 'Subject'),
      from: header(message.payload, 'From'),
      to: header(message.payload, 'To'),
      cc: header(message.payload, 'Cc'),
      received: receivedAt(message),
      body: clip(body, 50_000),
      attachments: files.map((file, index) => ({
        number: index + 1, name: fileName(file), contentType: file.mimeType, size: file.body?.size,
      })),
    };
  }

  async download(id: unknown, number: unknown): Promise<{ name: string; bytes: Buffer }> {
    const file = pickAttachment(flatten((await this.message(id)).payload ?? {}).files, number);
    assertDownloadable(file.body?.size ?? 0);
    let data = file.body?.data;
    if (file.body?.attachmentId) {
      const path = `/messages/${messageId(id)}/attachments/${messageId(file.body.attachmentId)}`;
      data = parseJson((await this.call(`${GMAIL}${path}`, { timeoutMs: 120_000 })).bytes).data;
    }
    if (!data) throw new Notice('这个附件没有内容，不能保存，请在 Gmail 里查看。');
    return { name: fileName(file), bytes: Buffer.from(data, 'base64url') };
  }

  async original(id: unknown): Promise<Original & {
    body: string; fromText: string; date: string; inReplyTo?: string; references: string[]; threadId?: string;
  }> {
    const message = await this.message(id);
    const get = (name: string) => header(message.payload, name);
    return {
      subject: get('Subject'),
      from: parseAddresses(get('From')),
      replyTo: parseAddresses(get('Reply-To')),
      to: parseAddresses(get('To')),
      cc: parseAddresses(get('Cc')),
      body: flatten(message.payload ?? {}).body,
      fromText: get('From'),
      date: receivedAt(message),
      inReplyTo: messageIds(get('Message-ID'))[0],
      references: messageIds(get('References'), get('Message-ID')),
      threadId: message.threadId,
    };
  }

  /** 用邮件原文发送：收件人完全由插件写明，和用户在弹窗里核对的一致。 */
  async send(mail: OutgoingMail, threadId?: string): Promise<void> {
    await this.token(); // 先登录。登录失败时邮件肯定没有发出，不会报告成“不确定”。
    const boundary = `upload-${randomUUID()}`;
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(threadId ? { threadId } : {}),
      `--${boundary}`,
      'Content-Type: message/rfc822',
      '',
      buildMime(mail),
      `--${boundary}--`,
      '',
    ].join('\r\n');
    await this.call(`${UPLOAD}/messages/send?uploadType=multipart`, {
      method: 'POST',
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      body,
      timeoutMs: 120_000,
      sends: true,
    });
  }
}

interface ServiceAccount {
  email: string;
  privateKey: string;
}

function readServiceAccount(json: string): ServiceAccount {
  try {
    const { client_email, private_key } = JSON.parse(json);
    if (client_email && String(private_key).includes('PRIVATE KEY')) return { email: client_email, privateKey: private_key };
  } catch {
    // 不要把解析错误返回出去，里面可能带有密钥的片段。
  }
  throw new Notice('插件配置里的“服务账号密钥”不对，要粘贴 JSON 密钥文件的全部内容，请联系管理员修改。');
}

function signAssertion(account: ServiceAccount, mailbox: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: account.email, sub: mailbox, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600,
  })}`;
  let signature: string;
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(account.privateKey, 'base64url');
  } catch {
    throw new Notice('插件配置里的“服务账号密钥”不能用来签名，请联系管理员重新粘贴。');
  }
  return `${unsigned}.${signature}`;
}

function header(part: Part | undefined, name: string): string {
  return part?.headers?.find((item) => item.name.toLowerCase() === name.toLowerCase())?.value ?? '';
}

function receivedAt(message: any): string {
  const time = new Date(Number(message.internalDate));
  return Number.isNaN(time.getTime()) ? '' : time.toISOString();
}

function fileName(part: Part): string {
  return part.filename || (part.mimeType === 'message/rfc822' ? '转发的邮件.eml' : 'attachment');
}

/** 把一层套一层的邮件内容整理成正文和附件列表。 */
export function flatten(root: Part): { body: string; files: Part[] } {
  const plain: string[] = [];
  const html: string[] = [];
  const files: Part[] = [];
  const visit = (part: Part) => {
    if (part.filename || part.body?.attachmentId || part.mimeType === 'message/rfc822') files.push(part);
    else if (part.parts?.length) part.parts.forEach(visit);
    else if (part.mimeType === 'text/plain') plain.push(decodeText(part));
    else if (part.mimeType === 'text/html') html.push(htmlToText(decodeText(part)));
  };
  visit(root);
  const body = plain.join('\n').trim() || html.join('\n').trim();
  return { body, files };
}

function decodeText(part: Part): string {
  const bytes = Buffer.from(part.body?.data ?? '', 'base64url');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // 不是 UTF-8 时，按邮件里写的编码再试，例如 GBK。
  }
  const charset = /charset="?([\w-]+)/i.exec(header(part, 'Content-Type'))?.[1] ?? 'gb18030';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** 去掉从 open 到 close 的整段内容。用逐段查找而不用正则，避免特意构造的邮件长时间占用 CPU。 */
function removeBlocks(html: string, open: string, close: string): string {
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let kept = '';
  let position = 0;
  for (;;) {
    const start = lower.indexOf(open, position);
    if (start < 0) return kept + html.slice(position);
    kept += html.slice(position, start);
    const end = lower.indexOf(close, start + open.length);
    if (end < 0) return kept;
    position = end + close.length;
  }
}

export function htmlToText(html: string): string {
  let source = removeBlocks(html.slice(0, 1_000_000), '<!--', '-->');
  for (const tag of ['script', 'style', 'title']) source = removeBlocks(source, `<${tag}`, `</${tag}>`);
  return source
    .replace(/\s+/g, ' ')
    .replace(/<br ?\/?>|<\/(p|div|tr|li|h[1-6]|table|blockquote) ?>/gi, '\n')
    .replace(/<\/t[dh] ?>/gi, '\t')
    .replace(/<[^<>]*>/g, '')
    .replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{1,10});/gi, (whole, name: string) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/[ \u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 从 From、To 这类邮件头里取出邮箱地址。显示名里也可能写着邮箱，所以跳过引号和括号里的内容。 */
export function parseAddresses(value: string): string[] {
  const found: string[] = [];
  let current = '';
  let bracket: string | undefined;
  let quoted = false;
  let comment = 0;
  const finish = () => {
    found.push((bracket ?? current).trim());
    current = '';
    bracket = undefined;
  };
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quoted || comment) {
      if (char === '\\') i += 1;
      else if (quoted) quoted = char !== '"';
      else if (char === '(') comment += 1;
      else if (char === ')') comment -= 1;
    } else if (char === '"') quoted = true;
    else if (char === '(') comment = 1;
    else if (char === ',' || char === ';') finish();
    else if (char === '<') current = '';
    else if (char === '>') bracket = current;
    else current += char;
  }
  finish();
  return found.filter(isEmail);
}
