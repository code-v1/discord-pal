import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { createLiveServer } from '../src/live.js';
import { openLiveHistory } from '../src/live-history.js';
import { ffmpeg, run } from '../src/media.js';

test('a stalled reaction wait switches to short polling and preserves the active capture', async () => {
  const page = await readFile(new URL('../src/live.html', import.meta.url), 'utf8');
  const start = page.indexOf('async function pollReactions(run)');
  const end = page.indexOf("\n$('start').onclick=", start);
  const status = { textContent: '' };
  const routes = [];
  let stops = 0;
  const browser = {
    $: () => status, watching: true, generation: 1,
    trialAbort: new AbortController(), AbortSignal, performance,
    setTimeout: (callback) => callback(),
    stop: () => { stops++; browser.watching = false; },
    fetch: async (url) => {
      routes.push(url);
      if (routes.length === 1) throw new DOMException('Timed out', 'TimeoutError');
      if (routes.length === 2) return { status: 200, ok: true, json: async () => ({ status: 'pending' }) };
      browser.watching = false;
      return { status: 200, ok: true, json: async () => ({ status: 'pending' }) };
    }
  };
  await runInNewContext(page.slice(start, end) + '\npollReactions(1);', browser);
  assert.deepEqual(routes, ['/reaction?wait=1', '/reaction', '/reaction']);
  assert.equal(stops, 0);
  assert.equal(status.textContent, '');
});

test('live conversation accepts a voice message and retains context for a typed follow-up', async () => {
  const prompts = [];
  const server = createLiveServer({
    transcribe: async (bytes, format) => {
      assert.equal(format, 'webm');
      assert.equal(bytes.length, 120);
      return 'Where are we headed?';
    },
    converse: async (message, turns) => {
      prompts.push({ message, turns });
      return 'I’m watching for the next Hot Zone read.';
    },
    speak: async () => Buffer.alloc(120, 3)
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/talk', { method: 'POST' })).status, 401);
    const page = await fetch(base);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    await page.text();
    assert.match(page.headers.get('permissions-policy'), /microphone=\(self\)/);
    const ask = async (type, body) => {
      const response = await fetch(base+'/talk', { method: 'POST', headers: { Cookie: cookie, 'Content-Type': type, Connection: 'close' }, body });
      assert.equal(response.status, 200);
      return response.json();
    };
    const voice = await ask('audio/webm;codecs=opus', Buffer.alloc(120));
    assert.equal(voice.transcript, 'Where are we headed?');
    assert.equal(Buffer.from(voice.audio, 'base64').length, 120);
    await ask('text/plain', 'What did I just ask?');
    assert.equal(prompts[1].turns[0].content, voice.transcript);
    assert.equal(prompts[1].turns[1].content, voice.text);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});

test('live trial rejects unauthorized input and keeps an in-flight slot until stopped work finishes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pal-test-'));
  const jpeg = path.join(directory, 'frame.jpg');
  await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360', '-frames:v', '1', jpeg]);
  let release;
  let entered;
  const observing = new Promise(resolve => { entered = resolve; });
  let speakCalls = 0;
  const provider = {
    observe: async (frame, previous, state, detail) => {
      assert.ok((await readFile(detail)).length > 100, 'The live JPEG must produce a readable HUD crop');
      entered();
      await new Promise(resolve => { release = resolve; });
      return { kind: 'objective', confidence: 0.99, eventKey: 'objective', evidence: 'Objective changed', summary: 'Objective changed' };
    },
    judge: async () => ({ choice: 'speak', confidence: 1, probabilities: { speak: 1, quiet: 0 } }),
    write: async () => 'Well, that escalated.',
    speak: async () => { speakCalls++; return Buffer.alloc(120); }
  };
  const historyFile = path.join(directory, 'history.json');
  const history = await openLiveHistory(historyFile);
  const server = createLiveServer(provider, { read: async () => ({ status: 'read', health: 53, armor: 89, confidence: 90, redPixelBlobs: [], latencyMs: 1 }) }, history);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/frame', { method: 'POST' })).status, 401);
    assert.equal((await fetch(base + '/history')).status, 401);
    const page = await fetch(base);
    assert.match(await page.text(), /OBS Virtual Camera/);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    // A wildly different PC clock must not reject a newly captured frame.
    const headers = { Cookie: cookie, 'Content-Type': 'image/jpeg', 'X-Captured-At': '1', 'X-Capture-Age-Ms': '0' };
    assert.equal((await fetch(base + '/frame', { method: 'POST', headers: { ...headers, Origin: 'https://example.com' } })).status, 403);
    assert.equal((await fetch(base + '/frame', { method: 'POST', headers: { ...headers, 'X-Capture-Age-Ms': '15001' } })).status, 400);
    const body = await readFile(jpeg);
    const firstHud = await (await fetch(base + '/hud', { method: 'POST', headers, body })).json();
    assert.equal(firstHud.health, null);
    const secondHud = await (await fetch(base + '/hud', { method: 'POST', headers, body })).json();
    assert.equal(secondHud.health, 53);
    const first = fetch(base + '/frame', { method: 'POST', headers, body });
    await observing;
    assert.equal((await fetch(base + '/hud', { method: 'POST', headers, body })).status, 200, 'CPU HUD checks must continue during cloud vision');
    assert.equal((await fetch(base + '/frame', { method: 'POST', headers, body })).status, 409);
    assert.equal((await fetch(base + '/frame', { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body })).status, 403);
    assert.equal((await fetch(base + '/frame', { method: 'POST', headers, body })).status, 409);
    await fetch(base + '/stop', { method: 'POST', headers: { Cookie: cookie } });
    release();
    const result = await (await first).json();
    assert.equal(result.status, 'discarded');
    assert.equal(result.audio, undefined);
    assert.equal(speakCalls, 0);
    // Judgment deliberately waits for drafting to start. A serial implementation
    // would deadlock here, so this checks the latency change through HTTP.
    let draftStarted;
    const drafting = new Promise(resolve => { draftStarted = resolve; });
    provider.observe = async () => ({ kind: 'objective', confidence: 0.99, eventKey: 'new-objective', evidence: 'New objective captured', summary: 'Objective captured' });
    provider.judge = async () => { await drafting; return { choice: 'speak', confidence: 1, probabilities: { speak: 1, quiet: 0 } }; };
    provider.write = async () => { draftStarted(); return 'Well, that escalated.'; };
    const next = await fetch(base + '/frame', { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) });
    const spoken = await next.json();
    assert.equal(spoken.status, 'speak');
    assert.equal(speakCalls, 1);
    assert.ok(spoken.timings.visionMs >= 0);
    assert.ok(spoken.timings.judgmentMs >= 0);
    assert.ok(spoken.timings.writerMs >= 0);
    const asyncPage = await fetch(base);
    const asyncHeaders = { ...headers, Cookie: asyncPage.headers.get('set-cookie').split(';')[0], 'X-Async-Reaction': '1' };
    let finishJudgment;
    let visionCalls = 0;
    let synthesized;
    const synthesis = new Promise(resolve => { synthesized = resolve; });
    provider.observe = async () => (++visionCalls === 1
      ? { kind: 'objective', confidence: 0.99, eventKey: 'live-objective', evidence: 'Objective changed', summary: 'Objective changed' }
      : { kind: 'none', confidence: 1, eventKey: 'none', evidence: '', summary: '' });
    provider.judge = async () => { await new Promise(resolve => { finishJudgment = resolve; }); return { choice: 'speak', confidence: 1, probabilities: { speak: 1, quiet: 0 } }; };
    provider.write = async () => 'That escalated quickly.';
    provider.speak = async () => { synthesized(); return Buffer.alloc(120); };
    const analyzed = await (await fetch(base + '/frame', { method: 'POST', headers: asyncHeaders, body, signal: AbortSignal.timeout(5000) })).json();
    assert.equal(analyzed.status, 'reaction-pending');
    // The second image must finish while judgment for the first is still held.
    const secondImage = await fetch(base + '/frame', { method: 'POST', headers: asyncHeaders, body, signal: AbortSignal.timeout(5000) });
    assert.equal(secondImage.status, 200);
    assert.equal(visionCalls, 2);
    const waiterArrived = once(server, 'request');
    const waitingDelivery = fetch(base + '/reaction?wait=1', {
      headers: { Cookie: asyncHeaders.Cookie }, signal: AbortSignal.timeout(4000)
    });
    await waiterArrived;
    finishJudgment();
    await synthesis;
    const delivered = await (await waitingDelivery).json();
    assert.equal(delivered.status, 'speak');
    assert.ok(delivered.ageMs >= 0);
    const playback = new URLSearchParams({ trial: delivered.trial, frame: delivered.historyFrame, outcome: 'played', age: '420' });
    assert.equal((await fetch(`${base}/playback?${playback}`, { method: 'POST', headers: { Cookie: asyncHeaders.Cookie } })).status, 200);
    const consumed = await (await fetch(base + '/reaction', { headers: { Cookie: asyncHeaders.Cookie } })).json();
    assert.equal(consumed.status, 'pending');
    // A known event that is already stale cannot reach Jev, even with high confidence.
    provider.observe = async () => ({ kind: 'objective', confidence: 1, eventKey: 'stale', evidence: 'Objective changed', summary: 'Objective changed' });
    const stale = await fetch(base + '/frame', { method: 'POST', headers: { ...asyncHeaders, 'X-Capture-Age-Ms': '12001' }, body });
    assert.equal((await stale.json()).status, 'discarded');
    await fetch(base + '/stop?reason=time-limit', { method: 'POST', headers: { Cookie: asyncHeaders.Cookie } });
    const reloaded = await fetch(base);
    const newCookie = reloaded.headers.get('set-cookie').split(';')[0];
    const { trials } = await (await fetch(base + '/history', { headers: { Cookie: newCookie } })).json();
    assert.equal(trials[0].endReason, 'time-limit');
    assert.deepEqual(trials[0].frames.map(frame => frame.outcome), ['speech-generated', 'no-event', 'stale-after-vision']);
    assert.equal(trials[0].frames[0].delivery, 'played');
    assert.equal(trials[0].frames[0].browserAgeMs, 420);
    assert.equal(trials[0].frames[0].decision.choice, 'speak');
    assert.equal(trials[0].frames[0].audio, undefined);
    const reopened = await openLiveHistory(historyFile);
    assert.deepEqual((await reopened.read()).trials[0], trials[0]);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('a corroborated Sprite HUD event reaches speech before blocked Gemini vision', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pal-fast-test-'));
  const jpeg = path.join(directory, 'frame.jpg');
  await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360', '-frames:v', '1', jpeg]);
  const body = await readFile(jpeg);
  let releaseVision, enteredVision;
  const held = new Promise(resolve => { releaseVision = resolve; });
  const entered = new Promise(resolve => { enteredVision = resolve; });
  const provider = {
    observe: async () => {
      enteredVision();
      await held;
      return { kind: 'none', confidence: 1, eventKey: 'none', evidence: '', summary: '' };
    },
    judge: async () => { throw new Error('A confirmed Sprite cue should bypass the judge'); },
    write: async () => 'That took a chunk out of you.',
    speak: async () => Buffer.alloc(120)
  };
  const history = await openLiveHistory(path.join(directory, 'history.json'));
  let health = 90;
  const server = createLiveServer(provider, { read: async () => ({ status: 'read', barHealth: health, health: null, armor: null }) }, history);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(base);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    await page.text();
    let captureId = 0;
    const frame = (endpoint, extra = {}) => fetch(base + endpoint, {
      method: 'POST', headers: { Connection: 'close', Cookie: cookie, 'Content-Type': 'image/jpeg', 'X-Capture-Id': String(++captureId), ...extra },
      body, signal: AbortSignal.timeout(5000)
    }).then(response => response.json());
    await frame('/hud');
    await frame('/hud');
    const slowVision = frame('/frame');
    await entered;
    const speech = fetch(base + '/reaction?wait=1', { headers: { Connection: 'close', Cookie: cookie }, signal: AbortSignal.timeout(5000) }).then(res => res.json());
    health = 55;
    const spriteOnly = { 'X-Vision-Mode': 'sprite' };
    assert.equal((await frame('/hud', spriteOnly)).event, undefined);
    assert.equal((await frame('/hud', spriteOnly)).event, 'heavy_damage');
    const result = await speech;
    assert.equal(result.status, 'speak');
    assert.equal(result.captureId, 5);
    assert.equal(result.timings.visionMs, undefined);
    assert.equal(result.decision.source, 'confirmed-hud');
    assert.ok(result.audio);
    releaseVision();
    await slowVision;
    assert.match((await frame('/frame')).error, /uses Sprite vision only/);
    const { trials } = await history.read();
    assert.equal(trials[0].hudReads, 2);
    assert.equal(trials[0].frames[1].mode, 'sprite-hud');
    assert.equal(trials[0].frames[1].outcome, 'speech-generated');
  } finally {
    releaseVision();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
