import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import OpusScript from 'opusscript';
import { openFriendMemory } from '../src/friend-memory.js';
import { FriendConversation } from '../src/friend-conversation.js';
import { listenInChannel, mono16k, wav16k } from '../src/discord-voice.js';
import { Providers } from '../src/providers.js';
import { listFishVoices, spokenVoiceRequest } from '../src/fish-voices.js';

test('private style and conversations survive a restart and forgetting invalidates pending learning', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pal-memory-'));
  const file = path.join(directory, 'memory.json');
  try {
    const memory = await openFriendMemory(file);
    assert.equal(memory.dialogueMode, 'normal');
    await memory.setStyle('Dry humor, short replies');
    await memory.setDialogueMode('unhinged');
    await memory.add('user', 'I’m building an arcade cabinet.');
    await memory.learn([{ kind: 'topic', text: 'Building an arcade cabinet' }], memory.revision());
    const restored = await openFriendMemory(file);
    assert.equal(restored.dialogueMode, 'unhinged');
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

test('group replies require Hey Pal even for immediate follow-ups and omit speaker names and private memories', async () => {
  const prompts = [];
  const writers = [];
  const temperatures = [];
  const played = [];
  let secondClipAttempts = 0;
  const memory = { dialogueMode: 'normal', context: () => assert.fail('Group conversation accessed private memory') };
  const voice = new FriendConversation({
    memory,
    provider: {
      c: { haikuModel: 'test' },
      transcribe: async wav => {
        const text = wav.toString();
        if (text === 'Sounds like a plan.' && ++secondClipAttempts === 1) {
          throw Object.assign(new Error('Concurrent request denied'), { status: 402 });
        }
        return text;
      },
      openRouterText: async (model, messages, _schema, options) => {
        writers.push(model);
        temperatures.push(options.temperature);
        prompts.push(messages);
        return 'I’d give that a shot.';
      },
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
  assert.equal(request.focus, 'Hey, Pal, would you try this?');
  assert.deepEqual(request.current.map(line => line.role), ['participant']);
  assert.doesNotMatch(JSON.stringify(request), /Alex|Bil/);
  assert.equal(secondClipAttempts, 2);
  assert.equal(played.length, 1);
  assert.doesNotMatch(prompts[0][0].content, /Unhinged mode is on/);
  memory.dialogueMode = 'unhinged';
  await voice.reply([clip('b', 'Bil', 'Would you try it too?')]);
  assert.equal(played.length, 1, 'a follow-up without Hey Pal stays quiet');
  await voice.reply([clip('b', 'Bil', 'Hey Pal, would you try it too?')]);
  assert.equal(played.length, 2, 'another participant can follow up');
  assert.match(prompts[1][0].content, /Unhinged mode is on/);
  assert.deepEqual(writers, ['test', 'openai/gpt-4.1-mini']);
  assert.deepEqual(temperatures, [undefined, 1.2]);
  memory.dialogueMode = 'normal';
  await voice.reply([clip('a', 'Alex', 'Hey Pal, why would you try it?')]);
  assert.equal(played.length, 3, 'the conversation can continue');
  assert.equal(writers.at(-1), 'test');
  assert.match(prompts.at(-1)[0].content, /use the current mode for tone/i);
  await voice.reply([clip('a', 'Alex', 'How would you do it?'), clip('b', 'Bil', 'Hang on a second.')]);
  assert.equal(played.length, 3, 'overlapping participants need a new wake phrase');
  await voice.reply([clip('a', 'Alex', 'How would you do it?')]);
  assert.equal(played.length, 3, 'the same speaker still needs to say Hey Pal');
  await voice.reply([clip('a', 'Alex', 'Marcus, did you get that message?')]);
  assert.equal(played.length, 3, 'an aside stays quiet');
  await voice.reply([clip('a', 'Alex', 'Hey Pal, would you try that again?')]);
  assert.equal(played.length, 4, 'a fresh wake phrase gets a reply');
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
      transcribe: async () => 'Hey Pal, how was your day?',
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
  assert.deepEqual(stored, [{ role: 'user', text: 'Hey Pal, how was your day?' }]);
});

test('direct audio waits for the wake phrase before generating or playing speech', async () => {
  let deliver;
  const waiting = new Promise(resolve => { deliver = resolve; });
  const written = [];
  let generated = 0;
  const voice = new FriendConversation({
    voiceOptions: {},
    memory: {
      context: () => ({ history: [], notes: [], style: '' }),
      add: async (role, content) => written.push({ role, content })
    },
    provider: {
      transcribe: () => waiting,
      async *voiceTurn(messages) {
        generated++;
        assert.equal(messages.at(-1).content[0].input_audio.format, 'wav');
        yield { audio: Buffer.alloc(20), text: 'All right!' };
      }
    },
    isGroup: () => false,
    play: async (audio, _signal, started, format) => {
      assert.equal(format, 'pcm24mono');
      for await (const bytes of audio) {
        assert.equal(bytes.length, 20);
        started();
      }
    }
  });
  const clip = { id: 'a', name: 'Alex', audio: Buffer.alloc(12) };
  const reply = voice.reply([clip]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(generated, 0);
  deliver('Hey Pal, how is it going?');
  await reply;
  voice.provider.transcribe = async () => 'Pal, how is it going?';
  await voice.reply([clip]);
  assert.equal(generated, 1);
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
    assert.equal(conversation.handleVoiceCommand({ id: 'owner', text: 'Pal, leave the call.' }), false);
    assert.equal(conversation.handleVoiceCommand({ id: 'owner', text: "Hey Pal, don't leave the call." }), false);
    assert.equal(conversation.handleVoiceCommand({ id: 'owner', text: 'Hey Pal, leave that alone.' }), false);
    await conversation.reply([{ id: 'owner', name: 'Alex', group, audio: Buffer.from('Hey, Pal, could you leave the call?') }]);
    assert.equal(disconnects, 1);
    assert.equal(savedTurns, 0);
  }
});

test('web lookups in groups require addressing Pal and keep sources with the requester', async () => {
  const queries = [];
  const spoken = [];
  const conversation = new FriendConversation({
    provider: {
      c: {},
      transcribe: async wav => wav.toString(),
      lookupWeb: async query => {
        queries.push(query);
        return query === 'the next sale' ? { reply: 'The sale starts Friday.', sources: ['https://example.com/sale'] } : null;
      },
      streamVoice: async text => text
    },
    isGroup: () => true,
    play: async (audio, _signal, start) => { spoken.push(audio); start(); }
  });
  const turn = (id, text) => conversation.reply([{ id, name: id, audio: Buffer.from(text), group: true }]);
  await turn('person', 'Can you look up the next sale?');
  assert.deepEqual(queries, []);
  await turn('person', 'Hey, Pal, could you look up the next sale');
  assert.deepEqual(queries, ['the next sale']);
  assert.deepEqual(conversation.sourcesFor('person'), ['https://example.com/sale']);
  assert.deepEqual(conversation.sourcesFor('friend'), []);
  await turn('person', 'Hey Pal, look up a different sale.');
  assert.deepEqual(conversation.sourcesFor('person'), []);
  await turn('person', 'Hey Pal, look that up.');
  assert.equal(queries.length, 2);
  assert.deepEqual(spoken, ['The sale starts Friday.', 'I couldn’t verify that one online.', 'Sure. What should I look up?']);
});

test('the web search adapter requires valid sources and strips citation markup from speech', async () => {
  const response = { choices: [{ finish_reason: 'stop', message: {
    content: 'It starts Friday [1]. [Official schedule](https://example.com/sale)',
    annotations: [
      { type: 'url_citation', url_citation: { url: 'javascript:alert(1)' } },
      { type: 'url_citation', url_citation: { url: 'https://example.com/sale' } }
    ]
  } }] };
  const provider = new Providers({ backend: 'openrouter', endpoints: { OPENROUTER: { base: 'https://example.net' } } }, async (_url, req) => {
    const body = JSON.parse(req.body);
    assert.equal(body.tools[0].type, 'openrouter:web_search');
    assert.equal(body.tool_choice, 'required');
    assert.equal(body.tools[0].parameters.max_uses, 1);
    assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
    assert.match(body.messages[0].content, /Today is \w+, \w+ \d+, \d{4} in UTC/);
    return Response.json(response);
  });
  assert.deepEqual(await provider.lookupWeb('the next sale'), {
    reply: 'It starts Friday. Official schedule',
    sources: ['https://example.com/sale']
  });
  response.choices[0].message.annotations.pop();
  assert.equal(await provider.lookupWeb('the next sale'), null);
});

test('ordinary phrasing routes current facts to the web across topics and leaves banter alone', async () => {
  const searched = [];
  const spoken = [];
  const provider = {
    c: { haikuModel: 'test' },
    transcribe: async wav => wav.toString(),
    lookupWeb: async query => { searched.push(query); return { reply: 'Here is what I found.', sources: ['https://example.com/'] }; },
    openRouterText: async (_model, messages) => messages.at(-1).content.includes('Spotify') ? '[LOOKUP]' : 'Doing good.',
    streamVoice: async line => line
  };
  const memory = { context: () => ({ history: [], notes: [], style: '' }), add: async () => {} };
  const conversation = new FriendConversation({ provider, memory, isGroup: () => false,
    play: async (audio, _signal, start) => { spoken.push(audio); start(); }
  });
  for (const text of [
    'Hey Pal, what movies are out this weekend?',
    'Hey Pal, who won last night?',
    'Hey Pal, what’s the latest on the subway strike?',
    'Hey Pal, could you search the web for the Steam sale?',
    'Hey Pal, who runs Spotify?',
    'Hey Pal, can you find me a pizza place in Austin?',
    'Hey Pal, look for tickets to the next Austin FC home game.',
    'Hey Pal, can you tell me where the nearest public library is in downtown Austin?',
    'Hey Pal, do you know if the library is still open tonight?',
    'Hey Pal, can you check whether the film is still playing?',
    'Hey Pal, can you tell me what movies are in theaters this weekend?',
    'Hey Pal, can you tell me a joke?',
    'Hey Pal, can you tell me what we talked about yesterday?',
    'Hey Pal, how are you today?',
    'How are you today?',
    'I told my friend to say Hey Pal, how are you today?'
  ]) await conversation.reply([{ id: 'person', name: 'Alex', audio: Buffer.from(text) }]);

  assert.deepEqual(searched, [
    'what movies are out this weekend?',
    'who won last night?',
    'what’s the latest on the subway strike?',
    'the Steam sale?',
    'who runs Spotify?',
    'a pizza place in Austin?',
    'tickets to the next Austin FC home game.',
    'where the nearest public library is in downtown Austin?',
    'if the library is still open tonight?',
    'whether the film is still playing?',
    'what movies are in theaters this weekend?'
  ]);
  assert.equal(spoken.at(-1), 'Doing good.');
  assert.equal(spoken.length, 14);
});

test('the Fish catalog accepts a public voice link and filters unavailable entries', async () => {
  const model = { _id: 'a'.repeat(32), title: 'Sarah', type: 'tts', state: 'trained', visibility: 'public', author: { nickname: 'Fish Official' } };
  const checked = [];
  const fetcher = async url => {
    checked.push(new URL(url));
    return Response.json(url.includes('?') ? { items: [model, { ...model, _id: 'b'.repeat(32), state: 'failed' }] } : model);
  };
  assert.deepEqual(await listFishVoices('', { fetcher }), [{ id: model._id, name: 'Sarah', author: 'Fish Official', licensed: false }]);
  assert.equal(checked[0].searchParams.get('sort_by'), 'score');
  await listFishVoices('Sarah', { fetcher, page: 2, pageSize: 12 });
  assert.equal(checked.at(-1).searchParams.get('page_number'), '2');
  assert.equal(checked.at(-1).searchParams.get('title'), 'Sarah');
  assert.equal((await listFishVoices('https://fish.audio/m/' + model._id + '/', { fetcher }))[0].id, model._id);
  assert.equal(checked.at(-1).pathname, '/model/' + model._id);
  assert.deepEqual(spokenVoiceRequest('Can you find a Sarah voice?'), { action: 'find', name: 'Sarah' });
  assert.deepEqual(spokenVoiceRequest('Do you have an Elon Musk voice?'), { action: 'find', name: 'Elon Musk' });
  assert.deepEqual(spokenVoiceRequest('Could you switch your voice to Sarah?'), { action: 'switch', name: 'Sarah' });
  assert.equal(spokenVoiceRequest('Can you use the other entrance?'), null);
});

test('only the call owner can switch the Fish voice and it applies to speech for this call', async () => {
  const current = { id: 'sarah', name: 'Sarah' };
  const requests = [];
  const conversation = new FriendConversation({
    provider: {
      c: { ttsModel: 'fish-audio/drama-3' },
      transcribe: async wav => wav.toString(),
      openRouterText: async () => 'Yep.',
      streamVoice: async (text, _signal, voice) => {
        requests.push({ text, voice });
        return new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(1)); controller.close(); } });
      }
    },
    ownerId: 'owner',
    isGroup: () => true,
    findVoices: async name => name === 'Sarah' ? [current] : [
      { id: 'first', name: 'Elon Musk' }, { id: 'second', name: 'Elon Musk' }
    ],
    play: async (audio, _signal, start) => { start(); await audio.cancel(); }
  });
  const turn = (id, text) => conversation.reply([{ id, name: id, audio: Buffer.from(text), group: true }]);
  await turn('friend', 'Hey Pal, use the Sarah voice.');
  assert.equal(conversation.fishVoice, null);
  await turn('owner', 'Hey Pal, use the Elon Musk voice.');
  assert.equal(conversation.fishVoice, null);
  assert.match(requests.at(-1).text, /\/pal voices/);
  await turn('owner', 'Hey Pal, use the Sarah voice.');
  assert.equal(conversation.fishVoice, current);
  assert.equal(requests.at(-1).voice, 'sarah');
  await turn('friend', 'Hey Pal, how are you?');
  assert.deepEqual(requests.at(-1), { text: 'Yep.', voice: 'sarah' });
  await turn('owner', 'Hey Pal, use the default voice.');
  assert.equal(conversation.fishVoice, null);
  assert.equal(requests.at(-1).voice, undefined);
});

test('Fish voice survives reopening memory and a failed voice falls back for the current call', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pal-voice-'));
  try {
    const file = path.join(directory, 'memory.json');
    const memory = await openFriendMemory(file);
    const choice = { id: 'saved-voice', name: 'Saved voice' };
    await memory.setVoice(choice);
    const reopened = await openFriendMemory(file);
    const attempts = [];
    const conversation = new FriendConversation({ memory: reopened, provider: {
      c: { ttsModel: 'fish-audio/drama-3' },
      streamVoice: async (_text, _signal, id) => {
        attempts.push(id);
        if (id) throw new Error('Voice unavailable');
        return new ReadableStream();
      }
    }, play: async (_audio, _signal, start) => start(), isGroup: () => true });
    assert.deepEqual(conversation.fishVoice, choice);
    assert.equal(await conversation.playVoiceLine('Hi.', new AbortController().signal), true);
    assert.deepEqual(attempts, [choice.id, undefined]);
    assert.equal(conversation.fishVoice, null);
    assert.deepEqual((await openFriendMemory(file)).voice, choice);
    await conversation.selectVoice(null);
    assert.equal((await openFriendMemory(file)).voice, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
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

test('a corrupt Opus packet does not discard the rest of an opted-in turn', () => {
  const speaking = new EventEmitter();
  const input = Object.assign(new EventEmitter(), { destroy() {} });
  const outcomes = [];
  const listener = listenInChannel({
    subscribe: () => null, receiver: { speaking, subscribe: () => input }
  }, { isGroup: () => true, onDiagnostic: (_, outcome, details) => outcomes.push({ outcome, ...details }) });
  const encoder = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  try {
    const pcm = Buffer.alloc(960 * 4);
    for (let i = 0; i < 960; i++) {
      const sample = Math.round(3000 * Math.sin(i * Math.PI / 40));
      pcm.writeInt16LE(sample, i * 4);
      pcm.writeInt16LE(sample, i * 4 + 2);
    }
    listener.allow('speaker', 'Speaker');
    speaking.emit('start', 'speaker');
    for (let i = 0; i < 12; i++) {
      if (i === 3) input.emit('data', Buffer.from([255]));
      input.emit('data', encoder.encode(pcm, 960));
    }
    input.emit('end');
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].outcome, 'queued');
    assert.equal(outcomes[0].droppedPackets, 1);
  } finally {
    encoder.delete();
    listener.close();
  }
});

test('group microphone activity queues the next turn without aborting the current reply', { timeout: 3000 }, async () => {
  const speaking = new EventEmitter();
  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  let input, writes = 0;
  const listener = listenInChannel({
    subscribe: () => null,
    receiver: { speaking, subscribe: () => (input = Object.assign(new EventEmitter(), { destroy() {} })) }
  }, { isGroup: () => true, isPerson: () => true, provider: {
    c: { replyModel: 'fixture' },
    transcribe: async () => 'Hey Pal, quick question.',
    openRouterText: async (_model, _messages, _schema, { signal }) => {
      if (++writes === 1) {
        firstStarted.resolve(signal);
        await releaseFirst.promise;
      } else secondStarted.resolve();
      return '[PASS]';
    }
  } });
  const encoder = new OpusScript(48000, 2, OpusScript.Application.VOIP);
  const pcm = Buffer.alloc(960 * 4);
  for (let i = 0; i < 960; i++) {
    const sample = Math.round(3000 * Math.sin(i * Math.PI / 40));
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(sample, i * 4 + 2);
  }
  const speak = () => {
    speaking.emit('start', 'speaker');
    for (let i = 0; i < 12; i++) input.emit('data', encoder.encode(pcm, 960));
    input.emit('end');
  };
  try {
    listener.allow('speaker', 'Speaker');
    speak();
    const signal = await firstStarted.promise;
    speaking.emit('start', 'unconsenting');
    speaking.emit('end', 'unconsenting');
    speak();
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.equal(writes, 1);
    assert.equal(signal.aborted, false);
    releaseFirst.resolve();
    await secondStarted.promise;
  } finally {
    releaseFirst.resolve();
    encoder.delete();
    listener.close();
  }
});
