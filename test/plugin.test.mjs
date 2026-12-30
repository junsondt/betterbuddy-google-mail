import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { fakeNetwork, files, loadPlugin } from './harness.mjs';

const { flatten, htmlToText, parseAddresses } = await import('../lib/gmail.ts');
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const company = { serviceAccountKey: JSON.stringify({ client_email: 'bot@p.iam.gserviceaccount.com', private_key: privateKey }) };
const personal = {
  authMode: 'personal', clientId: 'client', clientSecret: 'SECRET-VALUE', refreshToken: 'REFRESH-VALUE', allowedUsers: 'me@example.com',
};
const b64 = (value) => Buffer.from(value).toString('base64url');
const headers = (map) => Object.entries(map).map(([name, value]) => ({ name, value }));
const original = {
  id: 'm1', threadId: 't1', labelIds: ['UNREAD'], internalDate: '1764554400000', snippet: 'A &amp; B',
  payload: {
    mimeType: 'multipart/mixed',
    headers: headers({
      From: '"李四, evil@evil.test" <li@partner.com>', To: 'Me@example.com, "王, 五" <wang@example.com>', Cc: 'zhao@example.com',
      Subject: 'Re: 报价', 'Message-Id': '<abc@partner.com>', References: '<old@partner.com>',
    }),
    parts: [
      { mimeType: 'multipart/alternative', parts: [
        { mimeType: 'text/plain', headers: [], body: { data: b64('第一行\r\n第二行') } },
        { mimeType: 'text/html', headers: [], body: { data: b64('<p>html</p>') } },
      ] },
      { mimeType: 'application/pdf', filename: '../报价.pdf', body: { attachmentId: 'ATT_1-x', size: 3 } },
    ],
  },
};
const token = ({ url }) => url.href === 'https://oauth2.googleapis.com/token' && [200, { access_token: 'ACCESS', expires_in: 3600 }];
const gmail = (path, reply) => (request) =>
  request.url.host === 'gmail.googleapis.com' && request.url.pathname === path && reply(request);
const ME = '/gmail/v1/users/me';
const SEND = '/upload/gmail/v1/users/me/messages/send';

test('清单、工具名和固定提示符合指南', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../claw.plugin.json', import.meta.url), 'utf8'));
  const host = await loadPlugin(company);
  assert.equal((await import('../index.ts')).default.id, manifest.id);
  assert.equal(host.tools.size, 5);
  for (const tool of host.tools.values()) {
    assert.match(tool.name, /^google_mail_[a-z_]+$/);
    assert.equal(tool.dangerLevel, /send|reply/.test(tool.name) ? 'dangerous' : 'safe');
  }
  for (const item of host.prompts) assert.ok(item.render().length <= item.maxTokens * 4);
});

test('企业授权：签名有效，只代表当前用户', async () => {
  const host = await loadPlugin(company);
  const requests = fakeNetwork(token, gmail(`${ME}/messages`, () => [200, {}]));
  assert.deepEqual((await host.call('google_mail_search')).messages, []);
  const [head, claims, signature] = new URLSearchParams(requests[0].body).get('assertion').split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(keys.publicKey, signature, 'base64url'));
  const claim = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(claim.sub, 'me@example.com');
  assert.equal(claim.exp - claim.iat, 3600);
  await host.call('google_mail_search', {}, { senderUsername: 'other@example.com' });
  const second = requests.filter((item) => item.url.pathname === '/token')[1];
  assert.ok(second, '另一个用户不能使用前一个用户的访问令牌');
});

test('搜索：时间换算成秒，返回概要和翻页编号', async () => {
  const host = await loadPlugin(company);
  const requests = fakeNetwork(token,
    gmail(`${ME}/messages`, () => [200, { messages: [{ id: 'm1' }], nextPageToken: 'NEXT' }]), gmail(`${ME}/messages/m1`, () => [200, original]));
  const result = await host.call('google_mail_search', {
    query: 'subject:报价 OR from:li', unread_only: true, since: '2026-12-01T00:00:00+08:00', page_token: 'P',
  });
  const query = requests.find((item) => item.url.pathname === `${ME}/messages`).url.searchParams;
  assert.equal(query.get('q'), 'in:inbox is:unread after:1796054400 (subject:报价 OR from:li)');
  assert.equal(query.get('pageToken'), 'P');
  assert.equal(result.nextPageToken, 'NEXT');
  assert.equal(result.messages[0].unread, true);
  assert.equal(result.messages[0].preview, 'A & B');
  assert.match(await host.call('google_mail_search', { since: '2026-12-01' }), /带时区/);
});

test('识别不到用户、不在名单、群聊时拒绝，不发出请求', async () => {
  const host = await loadPlugin(company);
  const requests = fakeNetwork();
  assert.match(await host.call('google_mail_search', {}, { authenticatedUserId: null }), /没有识别到当前用户/);
  assert.match(await host.call('google_mail_search', {}, { senderId: 'u-2' }), /没有对应的邮箱/);
  assert.match(await host.call('google_mail_search', {}, { channel: { type: 'teams', sessionType: 'group', conversationId: 'c' } }), /群聊/);
  host.config = { ...personal, allowedUsers: 'other@example.com' };
  assert.match(await host.call('google_mail_search'), /不能使用/);
  host.config = { serviceAccountKey: 'PRIVATE-SECRET' };
  const bad = await host.call('google_mail_search');
  assert.match(bad, /服务账号密钥/);
  assert.doesNotMatch(bad, /PRIVATE-SECRET/);
  assert.equal(requests.length, 0);
});

test('阅读邮件和保存附件', async () => {
  const host = await loadPlugin(company);
  fakeNetwork(token, gmail(`${ME}/messages/m1`, () => [200, original]),
    gmail(`${ME}/messages/m1/attachments/ATT_1-x`, () => [200, { data: b64(Buffer.from([1, 0, 255])) }]));
  const mail = await host.call('google_mail_read', { id: 'm1' });
  assert.equal(mail.body, '第一行\r\n第二行');
  assert.equal(mail.received, '2025-12-01T02:00:00.000Z');
  const result = await host.call('google_mail_save_attachment', { id: 'm1', number: 1 });
  assert.match(result, /files\/mail-attachments\/[0-9a-f]{6}-1-_报价\.pdf$/);
  assert.deepEqual([...readFileSync(host.ctx.registered[0])], [1, 0, 255]);
  assert.match(await host.call('google_mail_read', { id: '../x' }), /编号不对/);
});

test('回复全部：收件人正确，放进原来的会话', async () => {
  const host = await loadPlugin(company);
  const requests = fakeNetwork(token, gmail(`${ME}/messages/m1`, () => [200, original]), gmail(SEND, () => [200, { id: 'x' }]));
  files.set('files/a.pdf', Buffer.from([0, 1, 2, 255]).toString('base64'));
  await host.call('google_mail_reply', { id: 'm1', body: '收到', reply_all: true, attachments: ['files/a.pdf'] });
  const { headers: requestHeaders, body, url } = requests.at(-1);
  assert.equal(url.searchParams.get('uploadType'), 'multipart');
  assert.match(requestHeaders.get('content-type'), /^multipart\/related; boundary=/);
  assert.match(body, /\{"threadId":"t1"\}/);
  const mime = body.slice(body.indexOf('From: '));
  assert.match(mime, /^To: li@partner.com\r$/m);
  assert.match(mime, /^Cc: wang@example.com,\r\n zhao@example.com\r$/m);
  assert.match(mime, /^References: <old@partner.com>\r\n <abc@partner.com>\r$/m);
  assert.equal(Buffer.from(/Subject: =\?UTF-8\?B\?(.*)\?=/.exec(mime)[1], 'base64').toString(), 'Re: 报价');
  assert.doesNotMatch(host.prompted[0].split('\n\n')[0], /evil/);
  if (process.env.MIME_OUT) writeFileSync(process.env.MIME_OUT, `Content-Type: ${requestHeaders.get('content-type')}\r\n\r\n${body}`);
});

test('没有得到同意、渠道不能弹窗、定时任务时都不发送', async () => {
  const host = await loadPlugin(company);
  const requests = fakeNetwork(token);
  const mail = { to: ['li@partner.com'], subject: 's', body: 'b' };
  assert.match(await host.call('google_mail_send', mail, { requestCheckpoint: async () => ({ decision: 'deny' }) }), /没有得到用户同意/);
  assert.match(await host.call('google_mail_send', mail, { requestCheckpoint: async () => null }), /不能弹窗/);
  assert.match(await host.call('google_mail_send', mail, { triggeredByCron: true }), /定时任务/);
  assert.ok(requests.every((item) => item.url.pathname !== SEND));
});

test('失败时报告正确的类别，不泄露密钥', async () => {
  const host = await loadPlugin({ ...personal, refreshToken: 'REFRESH-OLD' });
  fakeNetwork(() => [400, { error: 'invalid_grant' }]);
  const auth = await host.call('google_mail_search');
  assert.deepEqual(auth.details.failure, { category: 'auth', httpStatus: 400, code: 'INVALID_GRANT' });
  host.config = personal;
  const cases = [
    [401, 'authError', 'auth'], [403, 'insufficientPermissions', 'permission'], [403, 'userRateLimitExceeded', 'rate_limited'],
    [403, 'dailyLimitExceeded', 'quota'], [404, 'notFound', 'bad_request'], [429, '', 'rate_limited'], [500, '', 'unavailable'],
  ];
  for (const [status, reason, category] of cases) {
    fakeNetwork(token, () => [status, { error: { message: 'why', errors: [{ reason }] } }]);
    assert.equal((await host.call('google_mail_search')).details.failure.category, category);
  }
  fakeNetwork(token, gmail(`${ME}/profile`, () => [200, { emailAddress: 'me@gmail.com' }]), () => [500, '']);
  const send = await host.call('google_mail_send', { to: ['li@partner.com'], subject: 's', body: 'b' });
  assert.equal(send.details.failure.category, 'timeout');
  assert.match(host.prompted[0], /发件人：me@gmail.com/);
  assert.doesNotMatch(JSON.stringify([host.logs, auth, send]), /SECRET|REFRESH|ACCESS/);
});

test('解析邮件内容', () => {
  const html = '<HTML><head><title>T</title><style>p{}</style></head><!-- x --><p>你好&nbsp;&lt;b&gt;</p><script>1</script><div>a<br>b</div></HTML>';
  assert.equal(htmlToText(html), '你好 <b>\na\nb');
  const gbk = { mimeType: 'text/plain', headers: headers({ 'Content-Type': 'text/plain; charset="gbk"' }), body: { data: b64(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])) } };
  assert.equal(flatten(gbk).body, '你好');
  assert.deepEqual(parseAddresses('"a\\"b <x@evil.test>, c" <a@b.com>, 张三 <c@d.com> (e@f.com); g@h.com, bad'), ['a@b.com', 'c@d.com', 'g@h.com']);
});

test('特意构造的邮件不会长时间占用 CPU', () => {
  const start = performance.now();
  for (const piece of ['<!--', '<style', '<script>', '<', '&nbsp;', ' ', '&#', '</p']) htmlToText(piece.repeat(1_000_000 / piece.length));
  for (const piece of ['"\\', '(', '<', ', ']) parseAddresses(piece.repeat(500_000));
  assert.ok(performance.now() - start < 3000, `${performance.now() - start} ms`);
});
