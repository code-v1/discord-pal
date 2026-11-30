import { Readable, Transform } from 'node:stream';
import { spawn } from 'node:child_process';
import { AudioPlayerStatus, EndBehaviorType, createAudioPlayer, createAudioResource, StreamType } from '@discordjs/voice';
import ffmpegStatic from 'ffmpeg-static';
import OpusScript from 'opusscript';
import { FriendConversation } from './friend-conversation.js';

const sampleRate = 16000;
const maxSamples = sampleRate * 16;

export function mono16k(pcm) {
  const frames = Math.floor(pcm.length / 12);
  const output = Buffer.allocUnsafe(frames * 2);
  let power = 0;
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let j = 0; j < 12; j += 2) sum += pcm.readInt16LE(i * 12 + j);
    const value = Math.round(sum / 6);
    output.writeInt16LE(value, i * 2);
    power += value * value;
  }
  return { output, voiced: frames > 0 && Math.sqrt(power / frames) >= 220 };
}

export function wav16k(chunks) {
  const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(size + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(size, 40);
  return Buffer.concat([header, ...chunks], 44 + size);
}

function expandVoicePcm() {
  let savedByte, lastSample;
  return new Transform({
    transform(chunk, _encoding, callback) {
      const input = savedByte === undefined ? chunk : Buffer.concat([Buffer.from([savedByte]), chunk]);
      const frames = Math.floor(input.length / 2);
      savedByte = input.length % 2 ? input.at(-1) : undefined;
      const output = Buffer.allocUnsafe(frames * 8);
      for (let i = 0; i < frames; i++) {
        const sample = input.readInt16LE(i * 2);
        const interpolated = Math.round(((lastSample ?? sample) + sample) / 2);
        output.writeInt16LE(interpolated, i * 8);
        output.writeInt16LE(interpolated, i * 8 + 2);
        output.writeInt16LE(sample, i * 8 + 4);
        output.writeInt16LE(sample, i * 8 + 6);
        lastSample = sample;
      }
      callback(null, output);
    }
  });
}

export function playOnDiscord(player, body, signal, onStart, format) {
  const source = Readable.fromWeb(body);
  const raw = format === 'pcm24mono' || format === 'mp3';
  return new Promise((resolve, reject) => {
    let resource, decoder;
    let playback = source;
    let settled = false;
    let started = false;
    const done = error => {
      if (settled) return;
      settled = true;
      player.off('stateChange', changed);
      player.off('error', failed);
      source.off('error', failed);
      if (error && resource && player.state.resource === resource) player.stop(true);
      if (playback !== source) playback.destroy();
      signal.removeEventListener('abort', stop);
      source.destroy();
      if (decoder && decoder.exitCode === null) decoder.kill();
      if (error) reject(error);
      else resolve();
    };
    const changed = (before, after) => {
      if (!started && after.resource === resource && after.status === AudioPlayerStatus.Playing) {
        started = true;
        onStart();
      }
      if (before.resource === resource && after.status === AudioPlayerStatus.Idle) done();
    };
    const failed = error => done(error);
    const stop = () => {
      if (player.state.resource === resource) player.stop(true);
      done();
    };
    if (signal.aborted) return done();
    source.on('error', failed);
    try {
      if (format === 'pcm24mono') playback = source.pipe(expandVoicePcm());
      if (format === 'mp3') {
        decoder = spawn(process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg', [
          '-v', 'error', '-f', 'mp3', '-probesize', '32', '-analyzeduration', '0', '-i', 'pipe:0',
          '-f', 's16le', '-ar', '48000', '-ac', '2', '-flush_packets', '1', 'pipe:1'
        ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        decoder.once('error', failed);
        decoder.once('exit', code => {
          if (code !== 0) failed(new Error('Could not decode streamed speech.'));
        });
        decoder.stdin.on('error', failed);
        playback = decoder.stdout;
        source.pipe(decoder.stdin);
      }
      resource = createAudioResource(playback, { inputType: raw ? StreamType.Raw : StreamType.Arbitrary });
      player.on('stateChange', changed);
      player.on('error', failed);
      signal.addEventListener('abort', stop, { once: true });
      player.play(resource);
    } catch (error) { done(error); }
  });
}

export function listenInChannel(connection, { provider, memory, isGroup, isPerson = () => false, ownerId, onLeave, character, voiceOptions, onMetrics, onDiagnostic = () => {}, onError }) {
  // Allow brief gaps in streamed speech without dropping the audio resource.
  const player = createAudioPlayer({ behaviors: { maxMissedFrames: 35 } });
  // The per-turn listener handles playback failures. Retain a listener for
  // late errors from a resource that was stopped by an interruption.
  player.on('error', () => {});
  const subscription = connection.subscribe(player);
  const dialogue = new FriendConversation({
    provider, memory, isGroup, ownerId, onLeave, character, voiceOptions, onMetrics, onDiagnostic, onError,
    play: (audio, signal, started, format) => playOnDiscord(player, audio, signal, started, format)
  });
  const allowed = new Map();
  const captures = new Map();
  const otherSpeakers = new Set();
  let pending = [];
  let flushTimer;
  let closed = false;
  let groupReplyRunning = false;

  function scheduleReply() {
    clearTimeout(flushTimer);
    if (closed || groupReplyRunning || captures.size || otherSpeakers.size || !pending.length) return;
    // A brief grace period collects people who finish talking together.
    flushTimer = setTimeout(() => {
      const clips = pending.sort((a, b) => a.began - b.began);
      pending = [];
      if (isGroup() || clips.some(clip => clip.group)) {
        groupReplyRunning = true;
        void dialogue.reply(clips).finally(() => {
          groupReplyRunning = false;
          scheduleReply();
        });
      } else void dialogue.reply(clips);
    }, isGroup() ? 90 : 15);
  }

  function start(id) {
    if (closed) return;
    if (!allowed.has(id)) {
      if (isPerson(id)) {
        // A Discord speaking indicator suffices to yield the floor. Do not
        // subscribe to or decode audio from a person who hasn't opted in.
        clearTimeout(flushTimer);
        otherSpeakers.add(id);
      }
      return;
    }
    if (captures.has(id) || captures.size >= 8) return;
    clearTimeout(flushTimer);
    const group = isGroup();
    const input = connection.receiver.subscribe(id, { end: { behavior: EndBehaviorType.AfterSilence, duration: group ? 320 : 240 } });
    const decoder = new OpusScript(48000, 2, OpusScript.Application.VOIP);
    const chunks = [];
    const capture = { name: allowed.get(id), began: performance.now(), group };
    let samples = 0, voicedSamples = 0, droppedPackets = 0, lastVoiceAt, interrupted = false;
    const finish = failure => {
      if (captures.get(id) !== capture) return;
      captures.delete(id);
      input.destroy();
      decoder.delete();
      if (failure !== 'cancelled' && allowed.has(id)) {
        const tooShort = voicedSamples < sampleRate * .14;
        const outcome = failure || (tooShort ? (droppedPackets ? 'decode-error' : 'too-short') : pending.length >= 8 ? 'queue-full' : 'queued');
        const groupTurn = capture.group || isGroup();
        onDiagnostic('capture', outcome, {
          group: groupTurn, voicedMs: Math.round(voicedSamples * 1000 / sampleRate), droppedPackets, waitingForOthers: otherSpeakers.size > 0
        });
        if (outcome === 'queued') {
          pending.push({ id, name: capture.name, began: capture.began, lastVoiceAt, group: groupTurn, audio: wav16k(chunks) });
        }
      }
      scheduleReply();
    };
    capture.cancel = () => finish('cancelled');
    captures.set(id, capture);
    input.on('data', packet => {
      let pcm;
      try {
        pcm = decoder.decode(packet);
      } catch {
        // A corrupt Opus packet can be followed by good packets in the same turn.
        droppedPackets++;
        if (performance.now() - capture.began >= maxSamples * 1000 / sampleRate) finish();
        return;
      }
      const { output, voiced } = mono16k(pcm);
      chunks.push(output);
      samples += output.length / 2;
      if (voiced) {
        voicedSamples += output.length / 2;
        lastVoiceAt = performance.now();
      }
      if (!interrupted && !group && !isGroup() && voicedSamples >= sampleRate * .08) {
        interrupted = true;
        dialogue.interrupt();
      }
      if (samples >= maxSamples) finish();
    });
    input.once('end', () => finish());
    input.once('close', () => finish());
    input.once('error', () => finish('stream-error'));
  }
  const end = id => { if (otherSpeakers.delete(id)) scheduleReply(); };
  connection.receiver.speaking.on('start', start);
  connection.receiver.speaking.on('end', end);

  return {
    allow(id, name) { allowed.set(id, name.slice(0, 60)); },
    sourcesFor(id) { return allowed.has(id) ? dialogue.sourcesFor(id) : []; },
    get voice() { return dialogue.fishVoice; },
    interrupt: () => dialogue.interrupt(),
    selectVoice: (voice, signal) => dialogue.selectVoice(voice, signal),
    revoke(id) {
      allowed.delete(id);
      otherSpeakers.delete(id);
      captures.get(id)?.cancel();
      pending = pending.filter(clip => clip.id !== id);
      dialogue.clearGroup();
    },
    roomChanged() {
      pending = [];
      otherSpeakers.clear();
      for (const capture of captures.values()) capture.cancel();
      dialogue.clearGroup();
    },
    close() {
      closed = true;
      clearTimeout(flushTimer);
      connection.receiver.speaking.off('start', start);
      connection.receiver.speaking.off('end', end);
      for (const capture of captures.values()) capture.cancel();
      pending = [];
      dialogue.close();
      subscription?.unsubscribe();
      player.stop(true);
    }
  };
}
