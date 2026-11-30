import http from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Providers } from './providers.js';
import { modelSettings } from './config.js';
import { discoverGateways } from './gateways.js';
import { HudTracker } from './hud.js';
import { hudFrames } from './media.js';
import { FastHudTracker, LocalHudReader, visionCrops } from './local-hud.js';
import { openLiveHistory } from './live-history.js';
import { CombatBannerTracker } from './combat-banner.js';

const stopReasons = new Set(['manual', 'time-limit', 'frame-limit', 'capture-ended', 'page-closed', 'error']);
const playbackResults = new Set(['played', 'stale-in-browser', 'browser-already-playing', 'browser-playback-error', 'player-speaking']);
const confirmedCallouts = new Set(['downed', 'redeploy', 'returned_to_play', 'respawned', 'heavy_damage', 'critical_hit', 'confirmed_elimination', 'kill_assist', 'hot_zone_update', 'hud_check_in']);
const eventDialogue = {
  downed: 'Acknowledge the player is down. When HUD evidence confirms Call for Help, give that single available option or make a brief revive joke. Use a bribe amount only when confirmed. Avoid telling them to give up or claiming help is coming.',
  critical_hit: 'For confirmed critical health, a short suggestion to get somewhere safe or heal when safe fits. Mention a health number only when supported.',
  critical_health: 'A brief heads-up about low health or a suggestion to get somewhere safe fits.',
  heavy_damage: 'React to the hit. Offer cover as a suggestion if useful, with no guessed attacker location.',
  kill_assist: 'Credit the setup or teamwork and leave the final blow unspecified.',
  confirmed_elimination: 'Give the player a quick excited or dry shoutout when the moment earns it.',
  returned_to_play: 'Welcome the player back. The transition alone does not identify who revived them.',
  respawned: 'Acknowledge getting back in.',
  hud_check_in: 'Give one casual status check based on the current verified HUD. Keep it short and skip numbers that do not help.',
};

function discardReadyReaction(session, reason, history) {
  const trace = session.readyReaction?.trace;
  session.readyReaction = null;
  if (!trace || trace.delivery !== 'waiting-for-browser') return;
  trace.delivery = reason;
  history?.save();
}

async function readJpeg(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1500000) throw new Error('Frame exceeds 1.5 MB');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length < 100 || bytes[0] !== 255 || bytes[1] !== 216) throw new Error('Invalid JPEG');
  return bytes;
}

async function readTalk(req) {
  const type = req.headers['content-type']?.split(';')[0];
  const limit = type === 'text/plain' ? 2400 : 500000;
  const formats = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/mp4': 'm4a' };
  const format = formats[type];
  if (type !== 'text/plain' && !format) return { error: 'Unsupported microphone recording format.', status: 415 };
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return { error: 'This message is too long.', status: 413 };
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const text = type === 'text/plain' ? bytes.toString('utf8').trim() : null;
  if (text === '' || (text === null && bytes.length < 100)) return { error: 'Say or type something first.', status: 400 };
  return { bytes, format, text: text?.slice(0, 600) };
}


function beginTrace(history, session, at, mode, captureAgeMs, timings) {
  if (!session.trial || session.trial.endedAt) session.trial = history.begin(at);
  const trace = { number: session.trial.frames.length + 1, at: new Date(at).toISOString(), mode, captureAgeMs, outcome: 'pending', timings };
  session.trial.frames.push(trace);
  history.save();
  return trace;
}

function updateLife(session, state, history) {
  if (!state) return;
  if (session.previousLife && state !== session.previousLife) {
    session.sceneVersion = (session.sceneVersion || 0) + 1;
    discardReadyReaction(session, 'life-state-changed-before-poll', history);
    session.reactionBusy = null;
  }
  session.previousLife = state;
}

function signalGroup(kind) {
  if (['critical_hit', 'heavy_damage', 'critical_health', 'low_health', 'incoming_hit_cue'].includes(kind)) return 'damage';
  if (['respawned', 'returned_to_play'].includes(kind)) return 'return';
  if (['downed', 'redeploy'].includes(kind)) return kind;
  return null;
}

function sameSignal(previous, candidate, time, mode) {
  const group = signalGroup(candidate.kind);
  return group && previous && previous.mode !== mode && signalGroup(previous.kind) === group && Math.abs(time - previous.time) < 6;
}

async function handleReaction(provider, history, session, result, { time, playerTeam, processingStarted, captureAge, generation, trace, asynchronous, res, skipReason, confirmedLocally }) {
  const { selected: candidate, hud, observation, events, timings } = result;
  delete result.selected;
  const sceneVersion = session.sceneVersion || 0;
  const voiceVersion = session.voiceVersion;
  const active = () => session.generation === generation && session.voiceVersion === voiceVersion && (session.sceneVersion || 0) === sceneVersion && (asynchronous || !res.destroyed);
  const fresh = () => captureAge + performance.now() - processingStarted <= 12000;
  if (trace) Object.assign(trace, {
    observation: { kind: observation.kind, evidence: observation.evidence, confidence: observation.confidence },
    hud: { lifeState: hud?.lifeState ?? null, hotZoneMeters: hud?.hotZoneMeters ?? null, health: hud?.health ?? null, armor: hud?.armor ?? null },
    candidate: candidate && candidate.kind !== 'none' ? candidate.kind : null,
    events: events.map(event => event.kind)
  });
  const inactivityReason = () => {
    if (session.generation !== generation) return 'trial-stopped';
    if (session.voiceVersion !== voiceVersion) return 'player-speaking';
    if ((session.sceneVersion || 0) !== sceneVersion) return 'life-state-changed';
    return 'browser-disconnected';
  };
  const react = async () => {
    let outcome;
    if (!active()) outcome = inactivityReason();
    else if (!fresh()) outcome = trace?.mode === 'sprite-hud' ? 'stale-after-hud' : 'stale-after-vision';
    else if (skipReason) outcome = skipReason;
    else if (!candidate) outcome = 'no-event';
    else if (candidate.kind === 'none') outcome = 'no-event';
    else if (candidate.confidence < 0.8) outcome = 'low-vision-confidence';
    else if (session.talkBusy) outcome = 'player-speaking';
    else if (session.reactionBusy) outcome = 'reaction-in-progress';
    else if (session.readyReaction?.result.audio || Date.now() < (session.nextSpeech || 0)) outcome = 'speech-cooldown';
    else {
      const reservation = {};
      session.reactionBusy = reservation;
      try {
        if (trace) history.save();
        const safeHud = { ...hud, playerTeam };
        if (!['blue', 'green'].includes(playerTeam)) { safeHud.redContacts = null; safeHud.redContactsNearby = null; safeHud.redContactsEvidence = ''; }
        const guidance = eventDialogue[candidate.kind] || 'A confirmed Hot Zone update can mention the distance or explicit presence. Nearby minimap contacts merit a concise heads-up when playerTeam is verified blue or green.';
        const context = { sourceTime: time, observation: candidate, hud: safeHud, recentEvents: session.events.slice(-5), recentReactions: session.reactions.slice(-10), dialogueGuidance: guidance, allowHudGuidance: true };
        // Drafting alongside the typed decision saves a serial provider round trip.
        // A quiet decision discards the draft and never requests speech synthesis.
        const decisionStarted = performance.now();
        const draft = provider.write(context).then(value => { timings.writerMs = Math.round(performance.now() - decisionStarted); return { value }; }, error => ({ error }));
        const approvedByHud = confirmedLocally && confirmedCallouts.has(candidate.kind);
        const decision = approvedByHud ? { choice: 'speak', source: 'confirmed-hud' } : await provider.judge(context);
        if (!approvedByHud) timings.judgmentMs = Math.round(performance.now() - decisionStarted);
        result.decision = decision;
        if (!active()) outcome = inactivityReason();
        else if (!fresh()) outcome = 'stale-before-synthesis';
        else if (decision.choice !== 'speak') outcome = 'jev-quiet';
        else if (!approvedByHud && (decision.confidence < 0.6 || decision.probabilities.speak < 0.65)) outcome = 'low-decision-confidence';
        else {
          const draftResult = await draft;
          if (draftResult.error) throw draftResult.error;
          const text = draftResult.value;
          if (!fresh()) outcome = 'stale-before-synthesis';
          if (active() && fresh()) {
            const speechStarted = performance.now();
            const audio = await provider.speak(text);
            timings.speechMs = Math.round(performance.now() - speechStarted);
            if (active() && fresh()) {
              result.status = 'speak';
              result.text = text;
              result.audio = audio.toString('base64');
              session.reactions.push({ sourceTime: time, text, eventKey: candidate.eventKey });
              session.lastSpokenAt = Date.now();
              // Allow time for the short utterance to finish before another starts.
              session.nextSpeech = Date.now() + Math.max(3500, text.split(/\s+/).length * 380 + 700);
              outcome = 'speech-generated';
            }
          }
        }
      } finally { if (session.reactionBusy === reservation) session.reactionBusy = null; }
    }
    result.latencyMs = Math.round(performance.now() - processingStarted);
    if (!active() || !fresh()) {
      result.status = 'discarded'; delete result.audio; delete result.text;
      outcome = !active() ? inactivityReason() : timings.speechMs !== undefined ? 'stale-after-synthesis' : outcome;
    }
    if (trace) {
      Object.assign(trace, { outcome, elapsedMs: result.latencyMs, decision: result.decision, text: result.text });
      if (result.audio) trace.delivery = asynchronous ? 'waiting-for-browser' : 'sent-in-frame-response';
      history.save();
    }
    return result;
  };
  if (asynchronous) {
    // Vision returns immediately. Only one reaction may run per session,
    // while the next fresh image can use the released vision slot.
    void react().then(completed => {
      if (session.generation === generation && active() && (completed.decision || completed.status === 'speak') && (!session.readyReaction?.result.audio || completed.audio)) {
        if (session.readyReaction?.result.audio) discardReadyReaction(session, 'replaced-before-poll', history);
        session.readyReaction = { result: completed, completedAt: performance.now(), captureAge, generation, trace };
        session.wakeReaction?.();
      }
    }).catch(error => {
      if (trace) { Object.assign(trace, { outcome: 'reaction-error', error: error.message.slice(0, 250), elapsedMs: Math.round(performance.now() - processingStarted) }); history.save(); }
      if (session.generation === generation && active() && !session.readyReaction?.result.audio) {
        session.readyReaction = { result: { status: 'error', error: error.message, latencyMs: Math.round(performance.now() - processingStarted) }, completedAt: performance.now(), captureAge, generation };
        session.wakeReaction?.();
      }
    });
    return { ...result, timings: { ...timings }, status: session.reactionBusy ? 'reaction-pending' : result.status };
  }
  return react();
}

export function createLiveServer(provider, localReader = null, history = null) {
  const sessions = new Map();
  let busy = false;
  const send = (res, status, value) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  const server = http.createServer(async (req, res) => {
    let work;
    let acquired = false;
    let trace;
    try {
      if (!/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(req.headers.host || '')) return send(res, 403, { error: 'Open the capture page on localhost.' });
      if (req.method === 'GET' && req.url === '/') {
        const id = randomBytes(24).toString('hex');
        for (const [key, session] of sessions) if (Date.now() - session.created > 600000) sessions.delete(key);
        if (sessions.size >= 8) return send(res, 429, { error: 'Too many trial pages. Wait ten minutes before opening another.' });
        sessions.set(id, { created: Date.now(), tracker: new HudTracker(), fast: new FastHudTracker(), combat: new CombatBannerTracker(), fastCount: 0, previous: null, reactions: [], events: [], frames: 0, generation: 0 });
        res.writeHead(200, {
          'Content-Type': 'text/html', 'Cache-Control': 'no-store',
          'Set-Cookie': `pal=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=600`,
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'",
          'Permissions-Policy': 'camera=(self), microphone=(self)'
        });
        return res.end(await readFile(new URL('./live.html', import.meta.url)));
      }
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) return send(res, 403, { error: 'Open the local capture page directly.' });
      const id = req.headers.cookie?.match(/(?:^|;\s*)pal=([a-f0-9]{48})(?:;|$)/)?.[1];
      const session = sessions.get(id);
      if (!session || Date.now() - session.created > 600000) return send(res, 401, { error: 'Trial session expired. Reload the page.' });
      if (req.method === 'GET' && req.url === '/history') return send(res, 200, history ? await history.read() : { trials: [] });
      if (req.method === 'POST' && req.url === '/talk') {
        if (!provider.converse || !provider.transcribe) return send(res, 503, { error: 'Voice replies are unavailable.' });
        if (session.talkBusy) return send(res, 409, { error: 'Pal is already answering.' });
        const reservation = {};
        const generation = session.generation;
        session.talkBusy = reservation;
        session.voiceVersion = (session.voiceVersion || 0) + 1;
        discardReadyReaction(session, 'player-speaking', history);
        const active = () => session.generation === generation && !res.destroyed;
        try {
          const input = await readTalk(req);
          if (input.error) return send(res, input.status, { error: input.error });
          if (!active()) return;
          const transcript = input.text ?? await provider.transcribe(input.bytes, input.format);
          if (!active()) return;
          if (!transcript) return send(res, 422, { error: 'I didn’t catch that. Try again or type your message.' });
          const local = session.local;
          const freshHud = local && Date.now() - local.receivedAt < 4000;
          const latest = freshHud ? {
            lifeState: local.raw.lifeState,
            health: local.confirmed.health,
            approximateHealth: local.confirmed.health === null ? local.approximateHealth : null,
            armor: local.confirmed.armor,
            hotZoneMeters: session.hotZoneMeters ?? null
          } : null;
          const recentEvents = session.events.filter(event => (Date.now() - session.created) / 1000 - event.sourceTime < 25).slice(-3);
          const turns = session.turns || [];
          const text = await provider.converse(transcript, turns, { latest, recentEvents });
          if (!active()) return;
          session.turns = [...turns, { role: 'user', content: transcript }, { role: 'assistant', content: text }].slice(-8);
          session.lastSpokenAt = Date.now();
          try {
            const audio = await provider.speak(text);
            if (!active()) return;
            session.nextSpeech = Date.now() + Math.max(4000, text.split(/\s+/).length * 400 + 1000);
            return send(res, 200, { transcript, text, audio: audio.toString('base64') });
          } catch {
            if (active()) return send(res, 200, { transcript, text, voiceError: 'The voice is unavailable. The reply is shown below.' });
          }
        } finally {
          if (session.talkBusy === reservation) session.talkBusy = null;
        }
      }
      if (req.method === 'POST' && req.url?.startsWith('/playback?')) {
        const query = new URLSearchParams(req.url.split('?')[1]);
        const frame = session.trial?.id === query.get('trial') && session.trial.frames.find(item => item.number === Number(query.get('frame')));
        const outcome = query.get('outcome');
        if (!frame || frame.delivery !== 'sent-to-browser' || !playbackResults.has(outcome)) return send(res, 400, { error: 'Unknown playback result' });
        frame.delivery = outcome;
        const age = Number(query.get('age'));
        if (query.has('age') && Number.isFinite(age) && age >= 0 && age <= 120000) frame.browserAgeMs = Math.round(age);
        history?.save();
        return send(res, 200, { status: 'recorded' });
      }
      if (req.method === 'POST' && (req.url === '/stop' || req.url?.startsWith('/stop?'))) {
        session.generation++;
        session.wakeReaction?.();
        session.fast = new FastHudTracker();
        session.combat = new CombatBannerTracker();
        session.tracker = new HudTracker();
        session.previous = session.observation = session.previousLife = session.lastSignal = null;
        session.lastLifeTransition = null;
        session.frames = session.fastCount = 0;
        session.visionMode = null;
        session.reactions = [];
        session.events = [];
        session.turns = [];
        session.talkBusy = session.lastSpokenAt = session.lastCheckIn = session.firstHudAt = session.hotZoneMeters = null;
        session.reactionBusy = session.nextSpeech = null;
        discardReadyReaction(session, 'trial-stopped-before-poll', history);
        session.local = null;
        if (session.trial && !session.trial.endedAt) {
          const reason = new URLSearchParams(req.url.split('?')[1]).get('reason');
          session.trial.endedAt = new Date().toISOString();
          session.trial.endReason = stopReasons.has(reason) ? reason : 'manual';
          for (const frame of session.trial.frames) {
            if (frame.delivery === 'sent-to-browser') frame.delivery = 'playback-unconfirmed-at-stop';
          }
          history?.save();
        }
        return send(res, 200, { status: 'stopped' });
      }
      if (req.method === 'GET' && (req.url === '/reaction' || req.url === '/reaction?wait=1')) {
        if (req.url.endsWith('?wait=1') && !session.readyReaction) {
          // One outstanding wait per page. Completion, stop, disconnect, or the
          // heartbeat releases it. Ordinary /reaction clients keep instant reads.
          session.wakeReaction?.();
          await new Promise(resolve => {
            const finish = () => {
              clearTimeout(timer);
              res.off('close', finish);
              if (session.wakeReaction === finish) delete session.wakeReaction;
              resolve();
            };
            const timer = setTimeout(finish, 8000);
            session.wakeReaction = finish;
            res.once('close', finish);
          });
          if (res.destroyed) return;
        }
        const ready = session.readyReaction;
        session.readyReaction = null;
        if (!ready) return send(res, 200, { status: 'pending' });
        const ageMs = ready.captureAge + ready.result.latencyMs + performance.now() - ready.completedAt;
        const result = { ...ready.result, ageMs: Math.round(ageMs) };
        if (ready.generation !== session.generation || ageMs > 12000) {
          result.status = 'discarded'; delete result.audio; delete result.text;
          if (ready.trace?.delivery === 'waiting-for-browser') ready.trace.delivery = 'stale-before-poll';
        } else if (result.audio && ready.trace) {
          ready.trace.delivery = 'sent-to-browser';
          ready.trace.deliveryAgeMs = result.ageMs;
        }
        if (ready.trace) history?.save();
        return send(res, 200, result);
      }
      // PC and Sprite clocks may differ. Validate client-local age, then use
      // a server-local monotonic timer for processing and speech freshness.
      const captureAge = Number(req.headers['x-capture-age-ms'] ?? 0);
      if (!Number.isFinite(captureAge) || captureAge < 0 || captureAge > 15000) return send(res, 400, { error: 'Frame waited too long before upload. Capturing a fresh frame should resolve this.' });
      const receivedAt = Date.now();
      const processingStarted = performance.now();
      const timings = {};
      const generation = session.generation;
      const captureId = Number(req.headers['x-capture-id']);
      const capture = Number.isFinite(captureId) && captureId >= 0 ? { captureId } : {};
      const time = (receivedAt - session.created - captureAge) / 1000;
      const playerTeam = ['blue', 'red', 'green'].includes(req.headers['x-player-team']) ? req.headers['x-player-team'] : null;
      if (req.method === 'POST' && req.url === '/hud') {
        if (!localReader) return send(res, 200, { status: 'unavailable' });
        if (session.localBusy) return send(res, 409, { error: 'Local HUD read already running' });
        if (req.headers['content-type'] !== 'image/jpeg') return send(res, 415, { error: 'Expected JPEG' });
        session.localBusy = true;
        try {
          const spriteOnly = req.headers['x-vision-mode'] === 'sprite';
          if (spriteOnly) session.visionMode = 'sprite';
          const bytes = await readJpeg(req);
          const local = await localReader.read(bytes, { scanScene: spriteOnly });
          if (generation !== session.generation) return send(res, 200, { status: 'discarded' });
          if (local.status !== 'read') return send(res, 200, local);
          const previous = session.local?.raw;
          const confirmed = {
            health: local.health != null && local.health === previous?.health ? local.health : null,
            armor: local.armor != null && local.armor === previous?.armor ? local.armor : null
          };
          session.local = { raw: local, confirmed, receivedAt };
          const hudEvent = session.fast.observe(local, time);
          const vitals = session.fast.vitals;
          const approximateHealth = local.lifeState === 'alive' && vitals && time - vitals.time < 2 ? vitals.health : null;
          session.local.approximateHealth = approximateHealth;
          const events = session.combat.observe(local.combatBanner, time, local.lifeState);
          if (hudEvent) events.push(hudEvent);
          const zone = session.fast.zone;
          const hotZoneMeters = zone && time - zone.time <= 3 ? zone.meters : null;
          session.hotZoneMeters = hotZoneMeters;
          session.firstHudAt ??= receivedAt;
          const lastWord = Math.max(session.lastSpokenAt || 0, session.lastCheckIn?.at || 0, session.firstHudAt);
          const quietInterval = session.lastSpokenAt || session.lastCheckIn ? 35000 : 18000;
          if (spriteOnly && !events.length && !session.talkBusy && receivedAt - lastWord >= quietInterval && local.lifeState === 'alive') {
            const health = confirmed.health;
            const knownHealth = health ?? approximateHealth;
            const signal = hotZoneMeters !== null ? 'zone:' + Math.floor(hotZoneMeters / 25) : knownHealth !== null ? 'health:' + Math.floor(knownHealth / 20) : null;
            if (signal && signal !== session.lastCheckIn?.signal) {
              session.lastCheckIn = { signal, at: receivedAt };
              const evidence = hotZoneMeters !== null ? `The corroborated HZ marker reads ${hotZoneMeters} m.`
                : health !== null ? `The current heart readout shows ${health} health across two reads.`
                : `Two reads of the segmented heart bar put health at about ${approximateHealth}%.`;
              events.push({ kind: 'hud_check_in', eventKey: 'local:check-in:' + time, confidence: .9, priority: 1, sourceTime: time, evidence, summary: evidence, hud: { lifeState: 'alive', health, hotZoneMeters } });
            }
          }
          const candidate = events.sort((a, b) => b.priority - a.priority)[0];
          const reply = { ...local, ...confirmed, hotZoneMeters, hotZoneReading: local.hotZoneMeters, confirmed: true };
          if (spriteOnly && history) {
            if (!session.trial || session.trial.endedAt) {
              session.trial = history.begin(receivedAt);
              session.trial.visionMode = 'sprite';
            }
            session.trial.hudReads = (session.trial.hudReads ?? 0) + 1;
            if (hotZoneMeters !== null) session.trial.lastHotZoneMeters = hotZoneMeters;
            if (session.fast.lifeState) session.trial.lastLifeState = session.fast.lifeState;
            if (session.trial.hudReads % 8 === 1) history.save();
          }
          if (!candidate || session.fastCount >= 30) return send(res, 200, reply);
          session.fastCount++;
          timings.localHudMs = Math.round(performance.now() - processingStarted);
          if (history) trace = beginTrace(history, session, receivedAt, 'sprite-hud', captureAge, timings);
          const hud = candidate.hud;
          const duplicate = sameSignal(session.lastSignal, candidate, time, 'sprite-hud');
          if (!duplicate) {
            session.lastSignal = { kind: candidate.kind, time, mode: 'sprite-hud' };
            session.events = [...session.events, ...events].slice(-20);
            if (hudEvent && ['downed', 'redeploy', 'respawned', 'returned_to_play'].includes(hudEvent.kind)) session.lastLifeTransition = time;
            updateLife(session, hud?.lifeState, history);
          }
          const result = { status: 'quiet', selected: candidate, observation: candidate, hud, events, timings, ...capture, trial: session.trial?.id, historyFrame: trace?.number };
          await handleReaction(provider, history, session, result, { time, playerTeam, processingStarted, captureAge, generation, trace, asynchronous: true, confirmedLocally: spriteOnly, skipReason: duplicate ? 'already-detected' : null });
          return send(res, 200, { ...reply, event: candidate.kind });
        } finally { session.localBusy = false; }
      }
      if (req.method !== 'POST' || req.url !== '/frame') return send(res, 404, { error: 'Unknown route' });
      if (session.visionMode === 'sprite' || req.headers['x-vision-mode'] === 'sprite') return send(res, 409, { error: 'This trial uses Sprite vision only.' });
      if (busy) return send(res, 409, { error: 'A frame is already being analyzed. Try again shortly.' });
      if (session.frames >= 30) return send(res, 429, { error: 'Trial reached 30 analyzed frames. Reload for another trial.' });
      if (req.headers['content-type'] !== 'image/jpeg') return send(res, 415, { error: 'Expected a JPEG frame.' });
      busy = true;
      acquired = true;

      if (history) trace = beginTrace(history, session, receivedAt, req.headers['x-vision-mode'] === 'legacy' ? 'original' : 'compact', captureAge, timings);
      const trialId = session.trial?.id;
      const bytes = await readJpeg(req);
      work = await mkdtemp(path.join(tmpdir(), 'pal-live-'));
      const frame = path.join(work, 'current.jpg');
      const prior = path.join(work, 'previous.jpg');
      const compact = req.headers['x-vision-mode'] !== 'legacy';
      if (!compact) await Promise.all([writeFile(frame, bytes), session.previous && writeFile(prior, session.previous)]);
      const crops = compact ? await visionCrops(bytes, work) : null;
      const detail = compact ? crops.atlas : (await hudFrames(frame, path.join(work, 'hud'), [0]))[0];
      timings.prepareMs = Math.round(performance.now() - processingStarted);
      const visionStarted = performance.now();
      const local = session.local && Date.now() - session.local.receivedAt < 5000 ? { ...session.local.confirmed, redPixelBlobs: session.local.raw.redPixelBlobs, evidence: session.local.raw.evidence } : null;
      const observation = await provider.observe(crops?.overview || frame, !compact && session.previous ? prior : null, { compactVision: compact, local, sourceTime: time, playerTeam, previous: session.observation || null, recentReactions: session.reactions.slice(-3) }, detail);
      timings.visionMs = Math.round(performance.now() - visionStarted);
      observation.playerTeam = playerTeam;
      if (generation !== session.generation) {
        if (trace) { trace.outcome = 'trial-stopped'; history.save(); }
        return send(res, 200, { status: 'discarded' });
      }
      session.frames++;
      if (session.lastLifeTransition > time) {
        if (trace) { Object.assign(trace, { observation: { kind: observation.kind, evidence: observation.evidence }, outcome: 'newer-hud-event', elapsedMs: Math.round(performance.now() - processingStarted) }); history.save(); }
        return send(res, 200, { status: 'discarded', timings, frames: session.frames });
      }
      session.previous = bytes;
      session.observation = observation;
      const freshLocalLife = ['downed', 'redeploy'].includes(session.fast.lifeState) && Math.abs(session.fast.lifeAt - time) < 1.5;
      if (freshLocalLife && observation.hud && observation.hud.lifeState !== session.fast.lifeState) {
        observation.hud.lifeState = null;
        observation.hud.lifeEvidence = '';
        if (observation.kind === 'redeploy') observation.kind = 'none';
      }
      const { hud, events } = session.tracker.observe(observation, time, time);
      session.events.push(...events);
      session.events = session.events.slice(-20);
      const kill = events.find(event => event.kind === 'confirmed_elimination');
      const persistentLifeScreen = ['redeploy', 'downed'].includes(hud?.lifeState) && session.previousLife === hud.lifeState;
      updateLife(session, hud?.lifeState, history);
      const candidate = events.filter(event => event.priority > 0).sort((a, b) => b.priority - a.priority)[0] || (persistentLifeScreen || observation.kind === 'confirmed_elimination' && !kill ? null : observation);
      let skipReason = candidate ? null : persistentLifeScreen ? 'same-life-screen' : 'repeat-elimination';
      if (candidate && sameSignal(session.lastSignal, candidate, time, 'vision')) skipReason = 'already-detected';
      else if (candidate && signalGroup(candidate.kind)) session.lastSignal = { kind: candidate.kind, time, mode: 'vision' };
      const result = { status: 'quiet', selected: candidate, ...capture, observation, hud, events, timings, frames: session.frames, trial: trialId, historyFrame: trace?.number, latencyMs: performance.now() - processingStarted };
      const asynchronous = req.headers['x-async-reaction'] === '1';
      const reply = await handleReaction(provider, history, session, result, { time, playerTeam, processingStarted, captureAge, generation, trace, asynchronous, res, skipReason });
      send(res, 200, reply);
    } catch (error) {
      if (trace) { Object.assign(trace, { outcome: 'frame-error', error: error.message.slice(0, 250) }); history.save(); }
      if (!res.headersSent) send(res, 500, { error: error.message });
    } finally {
      // Only the request that acquired the slot may release it.
      if (acquired) busy = false;
      if (work) await rm(work, { recursive: true, force: true });
    }
  });
  return server;
}

async function main() {
  const response = await fetch('https://api.sprites.dev/v1/gateway/list', { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Sprite connector discovery HTTP ${response.status}`);
  const { endpoints } = discoverGateways(await response.json(), 'openrouter');
  if (!endpoints.OPENROUTER) throw new Error('The discord-pal-openrouter connector is missing or ambiguous.');
  const provider = new Providers({ ...modelSettings(), mode: 'sprite', endpoints });
  const localReader = new LocalHudReader();
  await localReader.initialize();
  const history = await openLiveHistory(path.resolve('artifacts/live-history.json'));
  const server = createLiveServer(provider, localReader, history);
  server.listen(4187, '127.0.0.1', () => console.log('OBS trial ready on port 4187. Open http://localhost:4187 through sprite proxy.'));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
