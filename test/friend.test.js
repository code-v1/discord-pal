import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { openFriendMemory } from '../src/friend-memory.js';
import { FriendConversation } from '../src/friend-conversation.js';
import { listenInChannel, mono16k, wav16k } from '../src/discord-voice.js';

test('private style and conversations survive a restart and forgetting invalidates pending learning', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pal-memory-'));
  const file = path.join(directory, 'memory.json');
  try {
    const memory = await openFriendMemory(file);
    await memory.setStyle('Dry humor, short replies');
    await memory.add('user', 'I’m building an arcade cabinet.');
    await memory.learn([{ kind: 'topic', text: 'Building an arcade cabinet' }], memory.revision());
    const restored = await openFriendMemory(file);
    assert.equal(restored.context('arcade').style, 'Dry humor, short replies');
    assert.match(restored.context('arcade').history[0].content, /arcade cabinet/);
    assert.equal(restored.context('arcade').notes.length, 1);
    const revision = restored.revision();
    await restored.clear();
    await restored.learn([{ kind: 'fact', text: 'This should not be repopulated' }], revision);
    assert.deepEqual(JSON.parse(await readFile(file)), { messages: [], notes: [], style: '' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('group replies label speakers, wait to be addressed and keep private memories out of the prompt', async () => {
  const prompts = [];
  const played = [];
  let secondClipAttempts = 0;
  const voice = new FriendConversation({
    memory: { context: () => assert.fail('Group conversation accessed private memory') },
    provider: {
      c: { haikuModel: 'test' },
      transcribe: async wav => {
        const text = wav.toString();
        if (text === 'Sounds like a plan.' && ++secondClipAttempts === 1) {
          throw Object.assign(new Error('Concurrent request denied'), { status: 402 });
        }
        return text;
      },
      openRouterText: async (_model, messages) => { prompts.push(messages); return 'I’d give that a shot.'; },
      streamVoice: async text => text
    },
    isGroup: () => true,
    play: async (audio, _signal, started) => { played.push(audio); started(); }
  });
  const clip = (id, name, text) => ({ id, name, audio: Buffer.from(text), group: true });
  await voice.reply([clip('a', 'Alex', 'That was funny.')]);
  assert.equal(played.length, 0);
  await voice.reply([clip('a', 'Alex', 'Hey, Pal, would you try this?'), clip('b', 'Bil', 'Sounds like a plan.')]);
  const request = JSON.parse(prompts[0][1].content);
  assert.equal(request.addressedBy, 'Alex');
  assert.deepEqual(request.current.map(line => line.speaker), ['Alex', 'Bil']);
  assert.equal(secondClipAttempts, 2);
  assert.equal(played.length, 1);
  await voice.reply([clip('b', 'Bil', 'What about tomorrow?')]);
  assert.equal(played.length, 1, 'a different speaker must address Pal first');
  await voice.reply([clip('a', 'Alex', 'Why would you try it?')]);
  assert.equal(played.length, 2, 'the addressed conversation can continue');
});

test('a voice interruption aborts playback and saves only the heard user message', async () => {
  const stored = [];
  let phaseStarted;
  const started = new Promise(resolve => { phaseStarted = resolve; });
  const conversation = new FriendConversation({
    memory: {
      context: () => ({ history: [], notes: [], style: '' }),
      add: async (role, text) => { stored.push({ role, text }); }
    },
    provider: {
      c: { haikuModel: 'test' },
      transcribe: async () => 'So how was your day?',
      openRouterText: async () => 'Pretty good. I had a strange morning.',
      streamVoice: async () => new ReadableStream()
    },
    isGroup: () => false,
    play: (_body, signal, playing) => new Promise(resolve => {
      signal.addEventListener('abort', resolve, { once: true });
      playing();
      phaseStarted();
    })
  });
  const replying = conversation.reply([{ id: 'a', name: 'Alex', audio: Buffer.alloc(12) }]);
  await started;
  conversation.interrupt();
  await replying;
  assert.deepEqual(stored, [{ role: 'user', text: 'So how was your day?' }]);
});

test('direct audio starts playing while transcription runs in the background', async () => {
  let deliver;
  const waiting = new Promise(resolve => { deliver = resolve; });
  const written = [];
  const voice = new FriendConversation({
    voiceOptions: {},
    memory: {
      context: () => ({ history: [], notes: [], style: '' }),
      add: async (role, content) => written.push({ role, content })
    },
    provider: {
      transcribe: () => waiting,
      async *voiceTurn(messages) {
        assert.equal(messages.at(-1).content[0].input_audio.format, 'wav');
        yield { audio: Buffer.alloc(20), text: 'All right!' };
      }
    },
    isGroup: () => false,
    play: async (audio, _signal, started, format) => {
      assert.equal(format, 'pcm24mono');
      for await (const bytes of audio) {
        assert.equal(bytes.length, 20);
        assert.equal(written.length, 0);
        started();
      }
      deliver('How is it going?');
    }
  });
  await voice.reply([{ id: 'a', name: 'Alex', audio: Buffer.alloc(12) }]);
  assert.deepEqual(written.map(line => line.role), ['user', 'assistant']);
});

test('spoken leave requires an explicit request from the owner in solo and group calls', async () => {
  for (const group of [false, true]) {
    let disconnects = 0;
    let savedTurns = 0;
    const conversation = new FriendConversation({
      ownerId: 'owner',
      onLeave: () => { disconnects++; conversation.close(); },
      isGroup: () => group,
      voiceOptions: {},
      memory: {
        context: () => ({ history: [], notes: [], style: '' }),
        add: async () => { savedTurns++; }
      },
      provider: {
        transcribe: async wav => wav.toString(),
        async *voiceTurn() {}
      },
      play: async (_audio, signal) => {
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      }
    });
    assert.equal(conversation.handleVoiceCommand({ id: 'friend', text: 'Hey Pal, leave the call.' }), false);
    assert.equal(conversation.handleVoiceCommand({ id: 'owner', text: "Hey Pal, don't leave the call." }), false);
    assert.equal(conversation.handleVoiceCommand({ id: 'owner', text: 'Hey Pal, leave that alone.' }), false);
    await conversation.reply([{ id: 'owner', name: 'Alex', group, audio: Buffer.from('Hey, Pal, could you leave the call?') }]);
    assert.equal(disconnects, 1);
    assert.equal(savedTurns, 0);
  }
});

test('audio capture builds a mono WAV and ignores microphones without consent', () => {
  const input = Buffer.alloc(480 * 4);
  for (let i = 0; i < input.length; i += 2) input.writeInt16LE(1800, i);
  const { output, voiced } = mono16k(input);
  assert.equal(voiced, true);
  assert.equal(output.length, 320);
  const wav = wav16k([output]);
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), output.length);
  const speaking = new EventEmitter();
  const listener = listenInChannel({
    subscribe: () => null, receiver: { speaking, subscribe: () => assert.fail('Subscribed without consent') }
  }, { isGroup: () => true });
  speaking.emit('start', 'unconsenting-user');
  listener.close();
});
