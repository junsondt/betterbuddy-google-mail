// 在自己的电脑上取得 Gmail 刷新令牌：node scripts/get-refresh-token.mjs
// 登录在 Google 的网页上完成，令牌只显示在这个窗口里，不会发到别处。
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline/promises';

const input = createInterface({ input: process.stdin, output: process.stdout });
const clientId = (await input.question('客户端 ID：')).trim();
const clientSecret = (await input.question('客户端密钥：')).trim();
input.close();
if (!clientId || !clientSecret) throw new Error('客户端 ID 或客户端密钥没有填。');

const scope = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
const verifier = randomBytes(48).toString('base64url');
const state = randomBytes(16).toString('base64url');

const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const redirectUri = `http://127.0.0.1:${server.address().port}`;

const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: clientId,
  response_type: 'code',
  redirect_uri: redirectUri,
  scope,
  state,
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
  access_type: 'offline',
  prompt: 'consent',
})}`;
console.log(`\n用浏览器打开下面的地址并登录：\n\n${url}\n`);

const code = await new Promise((resolve, reject) => {
  server.on('request', (request, response) => {
    const query = new URL(request.url, redirectUri).searchParams;
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    if (query.get('state') !== state) return response.writeHead(404).end();
    response.end('已经收到，请回到命令行窗口。');
    if (query.get('code')) resolve(query.get('code'));
    else reject(new Error(`没有授权成功：${query.get('error')} ${query.get('error_description') ?? ''}`));
  });
});
server.close();
server.closeAllConnections();

const response = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  body: new URLSearchParams({
    grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, code_verifier: verifier,
  }),
});
const data = await response.json();
if (!data.refresh_token) throw new Error(`没有取得刷新令牌：${data.error} ${data.error_description ?? ''}`);
console.log(`\n刷新令牌（相当于密码，只粘贴到 BetterBuddy 的连接里）：\n\n${data.refresh_token}\n`);
