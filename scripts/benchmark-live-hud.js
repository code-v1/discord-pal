import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ffmpeg, probe, run } from '../src/media.js';
import { FastHudTracker, LocalHudReader } from '../src/local-hud.js';

// Offline timing of the same detector used by /hud. No provider calls or manual event labels.
const [video, fpsArg = '2.5', startArg = '0', durationArg] = process.argv.slice(2);
const fps = Number(fpsArg);
const start = Number(startArg);
const duration = durationArg === undefined ? null : Number(durationArg);
if (!video || !Number.isFinite(fps) || fps <= 0 || fps > 10 || !Number.isFinite(start) || start < 0 ||
    (duration !== null && (!Number.isFinite(duration) || duration <= 0))) {
  throw new Error('Usage: node scripts/benchmark-live-hud.js VIDEO [samplesPerSecond=2.5] [startSeconds=0] [durationSeconds]');
}
const media = await probe(video);
if (!media.video || start >= media.duration) throw new Error('Excerpt must begin within a video stream.');
const folder = await mkdtemp(path.join(tmpdir(), 'pal-hud-benchmark-'));
const reader = new LocalHudReader();
try {
  // Decode before timing so disk I/O and accelerated playback do not masquerade as capture lag.
  await run(ffmpeg, ['-v', 'error', '-nostdin', '-ss', String(start), '-i', video,
    '-t', String(Math.min(duration ?? media.duration, media.duration - start)), '-an',
    '-vf', `fps=${fps}:round=up,scale=w='min(1920,iw)':h=-2`,
    path.join(folder, '%07d.png')]);
  const images = (await readdir(folder)).sort();
  if (!images.length) throw new Error('No samples in the selected excerpt.');
  const tracker = new FastHudTracker();
  const initStarted = performance.now();
  await reader.initialize();
  const initMs = Math.round(performance.now() - initStarted);
  const readings = [];
  let hudStartY = 0;
  for (const [index, file] of images.entries()) {
    const sourceSec = start + index / fps;
    const pixels = sharp(await readFile(path.join(folder, file)));
    // Match the browser's 85% JPEG and negotiated lower-HUD upload format.
    if (hudStartY > 0) {
      const { width, height } = await pixels.metadata();
      const stripe = { create: { width, height: Math.floor(height * hudStartY), channels: 3, background: 'black' } };
      pixels.composite([{ input: stripe, left: 0, top: 0 }]);
    }
    const jpeg = await pixels.jpeg({ quality: 85 }).toBuffer();
    const before = performance.now();
    const reading = await reader.read(jpeg);
    const candidate = tracker.observe(reading, sourceSec);
    hudStartY = Number.isFinite(reading.hudStartY) && reading.hudStartY > 0 && reading.hudStartY < 1 ? reading.hudStartY : 0;
    readings.push({
      sourceSec, cpuMs: Math.round(performance.now() - before), health: reading.health, barHealth: reading.barHealth,
      lifeState: reading.lifeState ?? null, candidate: candidate?.kind ?? null,
      evidence: candidate?.evidence ?? null
    });
  }
  const milliseconds = readings.map(r => r.cpuMs).sort((a, b) => a - b);
  const percentile = q => milliseconds[Math.ceil(milliseconds.length * q) - 1];
  console.log(JSON.stringify({
    video: path.basename(video), start, fps, frames: images.length, initMs,
    cpuMedianMs: percentile(0.50), cpuP95Ms: percentile(0.95),
    candidates: readings.filter(r => r.candidate), readings
  }, null, 2));
} finally {
  try { await reader.close(); } finally { await rm(folder, { recursive: true, force: true }); }
}
