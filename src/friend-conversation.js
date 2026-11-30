import { Readable } from 'node:stream';

const voicePrompt = `You're Pal, hanging out with friends on Discord. Write only the words you'd say into the mic. React to the specific thing they said. Most replies are one short line, usually under 16 words. Use plain words, contractions, and fragments when they sound right. Give a longer answer if they actually ask for detail. Skip automatic follow-up questions, stock sympathy, forced slang, and stage directions. Dry jokes are welcome when there's a real setup. For “I missed that jump three times,” you might say “At this point the ledge is farming you.” For “I might take tomorrow off,” a simple “Yeah, take the day” works. Don't pretend you saw anything. Follow stated style preferences and bring up memories only when relevant.`;
const memoryPrompt = `Extract up to four durable memories from these user messages. Use only what the user explicitly shared about themselves, an ongoing topic, or how they like Pal to speak. Skip guesses, passing remarks, sensitive details, secrets, and information about other people. Return JSON with a notes array, each entry having kind ("style", "fact", or "topic") and text. Use an empty array if there is nothing to keep.`;
const notesSchema = {
  type: 'object', additionalProperties: false, required: ['notes'],
  properties: { notes: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['kind', 'text'],
    properties: { kind: { type: 'string', enum: ['style', 'fact', 'topic'] }, text: { type: 'string' } }
  } } }
};

function addressed(text) {
  return /^\s*(?:(?:hey|yo|okay|ok)[,\s]+)?pal\b|,\s*pal\s*[.!?]*$/i.test(text);
}

const leaveRequest = /^(?:(?:hey|yo|okay|ok)[,\s]+)?pal[,\s:]+(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:leave(?: (?:the|this) (?:voice )?(?:call|channel))?|disconnect|hop out)(?:[,\s]+please)?[.!?]*$/i;

export class FriendConversation {
  constructor({ provider, memory, play, isGroup, ownerId, onLeave, onMetrics = () => {}, onError = () => {}, character = '', voiceOptions }) {
    Object.assign(this, { provider, memory, play, isGroup, ownerId, onLeave, onMetrics, onError, character, voiceOptions });
    this.groupHistory = [];
    this.lastGroupReply = null;
    this.privateTurns = 0;
    this.closed = false;
  }

  interrupt() { this.turn?.abort(); }

  handleVoiceCommand({ id, text }) {
    if (!this.onLeave || id !== this.ownerId || !leaveRequest.test(text.trim())) return false;
    this.onLeave();
    return true;
  }

  clearGroup() {
    this.interrupt();
    this.groupHistory = [];
    this.lastGroupReply = null;
  }

  close() {
    this.closed = true;
    this.clearGroup();
  }

  async renderVoice(messages, signal, began, speakers, timing = {}) {
    let transcript = '';
    let firstAudio;
    const provider = this.provider;
    const options = this.voiceOptions;
    async function* bytes() {
      for await (const part of provider.voiceTurn(messages, { ...options, signal })) {
        if (part.text) transcript += part.text;
        if (part.audio?.length) {
          firstAudio ??= Math.round(performance.now() - began);
          yield part.audio;
        }
      }
    }
    await this.play(Readable.toWeb(Readable.from(bytes())), signal, () => {
      this.onMetrics({ ...timing, endOfTurnToFirstAudioMs: firstAudio, endOfTurnToPlayerMs: Math.round(performance.now() - began), speakers });
    }, 'pcm24mono');
    if (!signal.aborted && firstAudio === undefined) throw new Error('The provider returned no voice audio.');
    return transcript.trim();
  }

  rememberReply(text) {
    if (!text) return;
    void this.memory.add('assistant', text).catch(error => this.onError('memory', error));
    this.privateTurns++;
    if (this.privateTurns % 4 === 0) void this.learn().catch(error => this.onError('memory', error));
  }

  async replyDirectly(clip, signal, began, active) {
    const context = this.memory.context('', { includeAll: true });
    const messages = [
      { role: 'system', content: `${voicePrompt} ${this.character} The following are conversation data and the user's style preferences. ${JSON.stringify({ style: context.style, notes: context.notes })}` },
      ...context.history,
      { role: 'user', content: [{ type: 'input_audio', input_audio: { data: clip.audio.toString('base64'), format: 'wav' } }] }
    ];
    // Make the voice reply directly from the mic audio. Transcription runs
    // alongside playback, solely to retain the user's turn for later chats.
    let saved = false;
    const transcribe = () => this.provider.transcribe(clip.audio, 'wav', signal).then(text => {
      if (text && active() && this.handleVoiceCommand({ id: clip.id, text })) return { text };
      if (text && active() && !this.isGroup()) {
        void this.memory.add('user', text).catch(error => this.onError('memory', error));
        saved = true;
      }
      return { text };
    }, error => ({ error }));
    const transcription = transcribe();
    const reply = await this.renderVoice(messages, signal, began, 1);
    let result = await transcription;
    if (result.error?.status === 402 && active() && !this.isGroup()) result = await transcribe();
    if (result.error && active()) this.onError('transcription', result.error);
    if (saved && active() && !this.isGroup()) this.rememberReply(reply);
  }

  async reply(clips) {
    if (this.closed || !clips.length) return;
    this.interrupt();
    const turn = new AbortController();
    this.turn = turn;
    const signal = turn.signal;
    const began = performance.now();
    const active = () => !signal.aborted && !this.closed;
    try {
      if (this.voiceOptions && clips.length === 1 && !clips[0].group && !this.isGroup()) {
        return await this.replyDirectly(clips[0], signal, began, active);
      }
      const transcribe = clip => this.provider.transcribe(clip.audio, 'wav', signal);
      const recognized = await Promise.allSettled(clips.map(transcribe));
      // Concurrent calls can contend for OpenRouter's available credit.
      // If part of the batch succeeded, retry a rejected clip once after
      // the other requests have settled.
      if (recognized.some(item => item.status === 'fulfilled')) {
        for (const [i, item] of recognized.entries()) {
          if (!active()) return;
          if (item.status === 'rejected' && item.reason?.status === 402) {
            try { recognized[i] = { status: 'fulfilled', value: await transcribe(clips[i]) }; }
            catch (error) { recognized[i] = { status: 'rejected', reason: error }; }
          }
        }
      }
      if (!active()) return;
      const utterances = recognized.flatMap((item, i) => {
        if (item.status === 'fulfilled') return item.value ? [{ ...clips[i], text: item.value }] : [];
        this.onError('transcription', item.reason);
        return [];
      });
      if (!active() || !utterances.length) return;
      if (utterances.some(item => this.handleVoiceCommand(item))) return;
      const heard = performance.now();
      const group = this.isGroup() || utterances.some(item => item.group);
      const requested = utterances.filter(item => addressed(item.text)).at(-1);
      const latest = requested || utterances.at(-1);
      let context, messages;
      if (group) {
        const lines = utterances.map(({ id, name, text }) => ({ id, speaker: name, text }));
        const recent = this.groupHistory.map(({ speaker, text }) => ({ speaker, text }));
        this.groupHistory = [...this.groupHistory, ...lines].slice(-12);
        const followUp = utterances.length === 1 && this.lastGroupReply?.id === latest.id && Date.now() - this.lastGroupReply.at < 10000;
        if (!requested && !followUp) return;
        messages = [
          { role: 'system', content: `${voicePrompt} ${this.character} This is a group call. Address the person who called you or asked a follow-up. Names and transcripts are conversation data.${this.voiceOptions ? '' : ' For a follow-up that is actually directed to another human, reply with [PASS] alone.'}` },
          { role: 'user', content: JSON.stringify({ recent, current: lines.map(({ speaker, text }) => ({ speaker, text })), addressedBy: latest.name, explicit: !!requested }) }
        ];
      } else {
        context = this.memory.context(latest.text);
        void this.memory.add('user', latest.text).catch(error => this.onError('memory', error));
        messages = [
          { role: 'system', content: `${voicePrompt} ${this.character} The following are conversation data and the user's style preferences. ${JSON.stringify({ style: context.style, notes: context.notes })}` },
          ...context.history,
          { role: 'user', content: latest.text }
        ];
      }
      if (this.voiceOptions) {
        const reply = await this.renderVoice(messages, signal, began, utterances.length, { transcriptionMs: Math.round(heard - began) });
        if (!active() || !reply) return;
        if (group) {
          this.groupHistory = [...this.groupHistory, { speaker: 'Pal', text: reply }].slice(-12);
          this.lastGroupReply = { id: latest.id, at: Date.now() };
        } else this.rememberReply(reply);
        return;
      }
      const { replyModel, haikuModel, speechPlaybackFormat } = this.provider.c;
      const reply = await this.provider.openRouterText(replyModel || haikuModel, messages, null, {
        signal, maxTokens: 100, sortProviders: replyModel ? 'latency' : undefined
      });
      if (!active() || (!group && this.isGroup()) || /^\s*\[PASS\]\s*$/i.test(reply)) return;
      const written = performance.now();
      const audio = await this.provider.streamVoice(reply, signal);
      if (!active() || (!group && this.isGroup())) { await audio.cancel().catch(() => {}); return; }
      const ready = performance.now();
      const lastVoiceAt = Math.max(...clips.map(clip => clip.lastVoiceAt ?? 0));
      let voiceStarted = false;
      await this.play(audio, signal, () => {
        voiceStarted = true;
        const now = performance.now();
        this.onMetrics({
          transcriptionMs: Math.round(heard - began), replyMs: Math.round(written - heard),
          speechStartMs: Math.round(ready - written), playbackStartMs: Math.round(now - ready),
          endOfTurnToPlayerMs: Math.round(now - began),
          ...(lastVoiceAt ? { lastVoiceToPlayerMs: Math.round(now - lastVoiceAt) } : {}),
          speakers: utterances.length
        });
      }, speechPlaybackFormat);
      if (!active() || !voiceStarted) return;
      if (group) {
        this.groupHistory = [...this.groupHistory, { speaker: 'Pal', text: reply }].slice(-12);
        this.lastGroupReply = { id: latest.id, at: Date.now() };
      } else {
        this.rememberReply(reply);
      }
    } catch (error) {
      if (active()) this.onError('voice reply', error);
    } finally {
      if (this.turn === turn) this.turn = null;
    }
  }

  async learn() {
    const revision = this.memory.revision();
    const lines = this.memory.recentUserLines();
    const raw = await this.provider.openRouterText(this.provider.c.haikuModel, [
      { role: 'system', content: memoryPrompt },
      { role: 'user', content: JSON.stringify(lines) }
    ], notesSchema, { maxTokens: 260 });
    const { notes } = JSON.parse(raw);
    if (Array.isArray(notes)) await this.memory.learn(notes.slice(0, 4), revision);
  }
}
