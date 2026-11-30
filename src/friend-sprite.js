import http from 'node:http';
import { randomUUID } from 'node:crypto';

function task(method, name, expires) {
  const body = expires ? JSON.stringify({ expire: expires }) : '';
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: 'sprite', socketPath: '/.sprite/api.sock', path: '/v1/tasks/' + name,
      method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, response => {
      response.resume();
      response.once('end', () => [200, 204].includes(response.statusCode) ? resolve() : reject(new Error('Sprite task rejected.')));
    });
    request.setTimeout(2500, () => request.destroy(new Error('Sprite task timed out.')));
    request.on('error', reject);
    request.end(body);
  });
}

export function holdVoiceCall(warn) {
  const id = 'pal-call-' + randomUUID();
  let pending;
  const refresh = () => { pending = task('PUT', id, '5m').catch(() => warn('Sprite call hold')); };
  refresh();
  const timer = setInterval(refresh, 60000).unref();
  return () => {
    clearInterval(timer);
    void pending.then(() => task('DELETE', id)).catch(() => {});
  };
}

export function serveWakePage(port, ready) {
  const server = http.createServer(async (req, res) => {
    const send = (status, heading, detail, form = '') => {
      res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'"
      });
      res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Disc Pal</title><main><h1>${heading}</h1><p>${detail}</p>${form}</main></html>`);
    };
    if (req.url !== '/') return send(404, 'Disc Pal', 'Page unavailable.');
    if (req.method === 'GET') return send(200, 'Disc Pal', ready() ? 'Pal is connected to Discord. Keep it ready while you head to voice.' : 'Pal is starting up. You can keep it ready for your next call.', '<form method="post"><button type="submit">Keep Pal online for 30 minutes</button></form>');
    const sameOrigin = ['http://' + req.headers.host, 'https://' + req.headers.host].includes(req.headers.origin);
    if (req.method !== 'POST' || !sameOrigin) return send(403, 'Disc Pal', 'Reopen the private page and try again.');
    try {
      await task('PUT', 'pal-discord-standby', '30m');
      send(200, 'Pal is awake', 'Open Discord, join a voice channel, then use /pal join. This standby window lasts 30 minutes.');
    } catch { send(503, 'Couldn’t keep Pal awake', 'Go back and try again.'); }
  });
  return server.listen(port, '0.0.0.0');
}
