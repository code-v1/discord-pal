import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const applicationId = process.argv[2];
if (!/^\d{17,20}$/.test(applicationId || '')) throw new Error('Supply the Discord application ID.');
const spriteHost = process.argv[3];
if (spriteHost && !/^[a-z0-9-]+\.sprites\.app$/.test(spriteHost)) throw new Error('Supply the authenticated Sprite hostname.');
const loopbackPort = 4191;
const spritePort = 4192;
const directory = path.join(homedir(), '.config', 'discord-pal');
const tokenFile = path.join(directory, 'voice.env');
const session = randomBytes(24).toString('hex');
let saving = false;
let saved = false;

function send(res, status, body, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
    'Referrer-Policy': 'same-origin',
    ...extra
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Disc Pal setup</title><main>${body}</main></html>`);
}

async function handleRequest(req, res) {
  const { host, origin, cookie } = req.headers;
  const throughSpriteUrl = req.socket.localPort === spritePort;
  const hosts = throughSpriteUrl ? [spriteHost] : ['localhost:' + loopbackPort, '127.0.0.1:' + loopbackPort];
  const expectedOrigin = (throughSpriteUrl ? 'https://' : 'http://') + host;
  if (!hosts.includes(host) || (origin && origin !== expectedOrigin)) return send(res, 403, 'Open the private Sprite setup page.');
  if (req.url !== '/') return send(res, 404, 'Page unavailable.');
  if (saved) return send(res, 200, '<h1>Token saved</h1><p>You can close this page.</p>');
  if (req.method === 'GET') {
    return send(res, 200, '<h1>Finish setting up Disc Pal</h1><p>Paste the bot token from the Discord Developer Portal. The setup page sends it to your Sprite.</p><form method="post"><label>Discord bot token <input name="token" type="password" autocomplete="off" maxlength="160" required></label> <button type="submit">Connect Discord</button></form>', {
      'Set-Cookie': `palSetup=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800${throughSpriteUrl ? '; Secure' : ''}`
    });
  }
  if (req.method !== 'POST' || origin !== expectedOrigin ||
      !cookie?.split(/;\s*/).includes('palSetup=' + session) ||
      req.headers['content-type'] !== 'application/x-www-form-urlencoded') return send(res, 403, 'Reload the setup page and try again.');
  if (saving) return send(res, 409, 'A token is already being checked.');
  saving = true;
  try {
    let body = '';
    for await (const chunk of req) {
      if (body.length + chunk.length > 512) return send(res, 413, 'The token field is too long.');
      body += chunk;
    }
    const token = new URLSearchParams(body).get('token')?.trim();
    if (!/^[A-Za-z0-9_.-]{30,160}$/.test(token || '')) return send(res, 400, 'That does not look like a Discord bot token. <a href="/">Try again</a>.');
    const identity = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bot ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10000)
    });
    const bot = identity.ok ? await identity.json() : null;
    if (bot?.bot !== true || bot.id !== applicationId) return send(res, 400, 'Discord did not verify that token for Disc Pal. <a href="/">Try again</a>.');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(tokenFile, `DISCORD_TOKEN=${token}\n`, { mode: 0o600, flag: 'wx' });
    saved = true;
    send(res, 200, '<h1>Discord token verified and saved</h1><p>You can close this page. Pal can now be started on the Sprite.</p>');
    console.log('Discord token verified and saved.');
    setTimeout(closeServers, 3000).unref();
  } catch (error) {
    if (error.code === 'EEXIST') return send(res, 409, 'A Discord token is already configured.');
    send(res, 500, 'Token verification or storage failed. <a href="/">Try again</a>.');
  } finally { saving = false; }
}

const servers = [];
function listen(port, host) {
  const server = http.createServer({ requestTimeout: 15000 }, handleRequest);
  servers.push(server);
  server.listen(port, host, () => console.log('Private Discord setup page ready.'));
}

function closeServers() {
  for (const server of servers) server.close();
}

listen(loopbackPort, '127.0.0.1');
if (spriteHost) listen(spritePort, '0.0.0.0');
else setTimeout(closeServers, 30 * 60 * 1000).unref();
