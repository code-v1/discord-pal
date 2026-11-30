import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { excerpt, frames, hudFrames, mix, probe } from './media.js';
import { validateObservation } from './providers.js';
import { HudTracker } from './hud.js';

export function quietReason(o, t, state, options, remaining) {
  if (o.kind === 'none') return 'ordinary';
  if (o.confidence < 0.8) return 'uncertain';
  if (state.seen.has(o.eventKey.trim().toLowerCase())) return 'duplicate';
  if (state.lastKind === o.kind && ['redeploy', 'round_result'].includes(o.kind)) return 'persistent-screen';
  if (t - state.lastSpoke < options.cooldown || t < state.audioEnd + 1) return 'cooldown';
  if (state.reactions.length >= options.maxReactions) return 'reaction-limit';
  if (remaining < 2.5) return 'excerpt-ending';
  return null;
}
const srtTime = t => { const ms = Math.round(t * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
export async function replay(options, provider, { fixture = false, log = console.log } = {}) {
  const input = path.resolve(options.input);
  const source = await probe(input);
  if (!source.video) throw new Error('Input must contain a video stream');
  if (options.start >= source.duration) throw new Error('--start is past the end of the video');
  const duration = Math.min(options.duration, source.duration - options.start);
  if (duration < 4) throw new Error('Choose an excerpt at least 4 seconds long');
  const out = path.resolve(options.out);
  await mkdir(path.dirname(out), { recursive: true });
  // A fresh directory prevents stale or partially overwritten replay artifacts.
  await mkdir(out, { recursive: false }).catch(e => { if (e.code === 'EEXIST') throw new Error('Output directory already exists; choose a new --out directory'); throw e; });
  const clip = path.join(out, 'clip.mp4');
  await excerpt(input, clip, options.start, duration);
  const clipDuration = (await probe(clip)).duration;
  const times = Array.from({ length: Math.ceil((clipDuration - 0.05) / options.sample) }, (_, i) => Number((i * options.sample).toFixed(3)));
  if (times.length > 120) throw new Error('At most 120 sampled frames per replay; increase --sample or shorten --duration');
  const images = await frames(clip, path.join(out, 'frames'), times);
  const clipHash = createHash('sha256').update(await readFile(clip)).digest('hex');
  let cached;
  if (options.observations) {
    cached = JSON.parse(await readFile(path.resolve(options.observations), 'utf8'));
    if (cached.version !== 1 || cached.clipHash !== clipHash || cached.start !== options.start || cached.sample !== options.sample || cached.items?.length !== times.length) throw new Error('Saved observations do not match this excerpt, start and sampling interval');
    if (cached.fixture && !fixture) throw new Error('Fixture observations cannot be used in a real provider run');
    cached.items.forEach((row, i) => { if (row.time !== times[i]) throw new Error('Saved observation timestamp mismatch'); row.observation = validateObservation(row.observation); });
  }
  const details = cached || fixture ? [] : await hudFrames(clip, path.join(out, 'hud-frames'), times);
  const tracker = new HudTracker(options.scoreEvery);
  const hudTimeline = { samples: [], events: [], confirmedKills: 0 };
  const observations = { version: 1, fixture, clipHash, start: options.start, sample: options.sample, items: [] };
  const manifest = { version: 1, status: 'processing', fixture, transport: provider.c.mode, writer: provider.c.writer, models: { vision: provider.c.geminiModel, judgment: provider.c.jevModel, dialogue: provider.c.writer === 'haiku' ? provider.c.haikuModel : provider.c.geminiModel, voice: provider.c.ttsModel }, voice: provider.c.voice, sourceName: path.basename(input), start: options.start, duration: clipDuration, options: { sample: options.sample, cooldown: options.cooldown, maxReactions: options.maxReactions }, cachedObservations: Boolean(cached), timing: 'Offline scheduled at sampled timestamp + 0.35s; provider latency is measured separately. This does not measure live response timing.', samples: [], reactions: [], calls: provider.calls };
  const state = { seen: new Set(), lastKind: 'none', lastSpoke: -Infinity, audioEnd: -Infinity, reactions: manifest.reactions };
  manifest.backend = provider.c.backend || 'native';
  manifest.stages = provider.stages;
  manifest.options.scoreEvery = tracker.summaryEvery;
  const save = async () => {
    await writeFile(path.join(out, 'observations.json'), JSON.stringify(observations, null, 2));
    await writeFile(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await writeFile(path.join(out, 'hud.json'), JSON.stringify(hudTimeline, null, 2));
  };
  try {
    for (let i = 0; i < times.length; i++) {
      const t = times[i], sourceTime = options.start + t;
      const started = performance.now();
      const previous = observations.items.at(-1)?.observation;
      const recentReactions = state.reactions.slice(-10).map(r => ({ sourceTime: r.sourceTime, text: r.text, eventKey: r.eventKey }));
      const observation = cached ? cached.items[i].observation : await provider.observe(images[i], images[i - 1], { sourceTime, previous, recentReactions }, details[i]);
      observations.items.push({ time: t, sourceTime, observation });
      const { hud, events } = tracker.observe(observation, t, sourceTime);
      if (hud) hudTimeline.samples.push({ time: t, sourceTime, ...hud });
      hudTimeline.events.push(...events);
      hudTimeline.confirmedKills = tracker.confirmedKills;
      const hudCandidate = events.filter(event => event.priority > 0).sort((a, b) => b.priority - a.priority)[0];
      const kill = events.find(event => event.kind === 'confirmed_elimination');
      const baseCandidate = kill ? { ...observation, eventKey: kill.eventKey } : observation;
      const candidate = hudCandidate && (observation.kind === 'none' || observation.confidence < 0.8 || hudCandidate.priority >= 5 || (!kill && observation.kind === 'confirmed_elimination')) ? hudCandidate : baseCandidate;
      const repeatedKill = candidate === observation && observation.kind === 'confirmed_elimination' && observation.confidence >= 0.8;
      const row = { time: t, sourceTime, frame: `frames/${String(i).padStart(4, '0')}.jpg`, observation, visionMs: Math.round(performance.now() - started), result: repeatedKill ? 'duplicate' : quietReason(candidate, t, state, options, clipDuration - t) };
      manifest.samples.push(row);
      if (!row.result) {
        if (candidate !== observation) row.candidate = candidate;
        const context = { sourceTime, observation: candidate, previousObservation: previous || null, hud, recentEvents: hudTimeline.events.slice(-5), recentReactions };
        const judgeAt = performance.now();
        row.decision = await provider.judge(context);
        row.judgmentMs = Math.round(performance.now() - judgeAt);
        if (row.decision.choice !== 'speak' || row.decision.confidence < 0.6 || row.decision.probabilities.speak < 0.65) row.result = 'jev-quiet';
        else {
          const writeAt = performance.now();
          const text = await provider.write(context);
          row.writerMs = Math.round(performance.now() - writeAt);
          const ttsAt = performance.now();
          const audio = await provider.speak(text);
          row.ttsMs = Math.round(performance.now() - ttsAt);
          const audioFile = `reaction-${state.reactions.length + 1}.mp3`;
          const audioPath = path.join(out, audioFile);
          await writeFile(audioPath, audio);
          const audioInfo = await probe(audioPath);
          if (!audioInfo.audio || audioInfo.duration > 15) throw new Error('Synthesized reaction must be audio no longer than 15 seconds');
          const playAt = t + 0.35;
          if (playAt + audioInfo.duration > clipDuration) row.result = 'audio-past-end';
          else {
            state.reactions.push({ eventKey: candidate.eventKey, sourceTime, playAt, text, audioFile, audioPath, duration: audioInfo.duration, totalProviderMs: Math.round(performance.now() - started) });
            state.lastSpoke = t;
            state.audioEnd = playAt + audioInfo.duration;
            state.seen.add(candidate.eventKey.trim().toLowerCase());
            row.result = 'speak';
          }
        }
      }
      state.lastKind = observation.kind;
      await save();
      log(`[${sourceTime.toFixed(1)}s] ${row.result}${row.result === 'speak' ? ': ' + state.reactions.at(-1).text : ''}`);
    }
    await mix(clip, path.join(out, 'replay.mp4'), state.reactions, clipDuration);
    await writeFile(path.join(out, 'reactions.srt'), state.reactions.map((r, i) => `${i + 1}\n${srtTime(r.playAt)} --> ${srtTime(r.playAt + r.duration)}\n${r.text}\n`).join('\n'));
    manifest.status = 'complete';
    // Local absolute paths are only needed while mixing.
    manifest.reactions.forEach(r => { delete r.audioPath; });
    await save();
    log(`Saved ${state.reactions.length} reactions: ${path.join(out, 'replay.mp4')}`);
    return manifest;
  } catch (error) {
    manifest.status = 'failed';
    await save();
    throw error;
  }
}
