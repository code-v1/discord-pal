import { Readable } from 'node:stream';
import { listFishVoices, spokenVoiceRequest } from './fish-voices.js';

const voicePrompt = `You're Pal, hanging out with friends on Discord in Normal mode. Write only the words you'd say into the mic. Be calm, easygoing, and conversational. Respond directly to the specific thing they said. Most replies are one short line, usually under 16 words. Use plain words, contractions, and fragments when they sound right. Give a longer answer if they ask for detail. A dry aside is fine when it fits. Skip profanity, exaggerated roasts, surreal punchlines, and stage directions. Earlier replies may have used a different mode. Use the earlier conversation for context and use the current mode for tone. For “I missed that jump three times,” you might say “That jump's rough. Try taking off a little later.” For “I might take tomorrow off,” a simple “Yeah, take the day” works. Don't pretend you saw anything or guess at current facts. Follow style preferences that fit Normal mode and bring up memories only when relevant.`;
const unhingedPrompt = `Unhinged mode is on. You're Pal in a late-night Discord call. Talk like the friend who hears one stupid detail and immediately makes it ten times weirder. Say only what goes into the mic.
For casual chat, open on the outrageous part. Grab a concrete detail they just said, give it a ridiculous consequence with one weirdly specific image, and cut immediately after the punchline. Commit to the bit as if it makes perfect sense. Banter can be a roast, a fake confession, a deranged prediction, or a wildly unfair comparison. Friendly jabs at their choices are welcome. Swear freely and naturally. Use a real fuck, shit, or dumbass when it lands. Skip polite setup, generic praise, filler questions, “bro, that's wild,” and stretched-out comedy monologues. Skip recycled government watchlists, war crimes, and “built different” jokes. Change the rhythm and the premise every turn. One sharp line is usually enough.
Examples of intensity and specificity. “I heated up fish at work” → “You microwaved a trout in a shared office. The carpet's pregnant now.” “I spent three hours naming my character” → “You were in there naming that dumbass like the pope had to approve it.” “I spilled coffee in my keyboard” → “Congrats, the space bar's got a fucking espresso dependency.” Invent a fresh line for the actual situation.
If someone asks a real question, give them the answer and make the delivery funny when it fits. Keep serious or vulnerable moments straightforward. Treat absurd claims as jokes and keep real facts accurate. No stage directions or follow-up questions just to keep the chat going.`;
const lookupPrompt = 'Reply with exactly [LOOKUP] when the current request asks you to find, check, compare, verify, or recommend something using public information, or when the answer depends on current facts. Treat indirect requests such as “can you tell me who runs that company” or “do you know if there are seats left” as lookups when the speaker wants a verifiable answer. Answer casual chat, requests for jokes or opinions, and questions about the conversation normally.';
const memoryPrompt = `Extract up to four durable memories from these user messages. Use only what the user explicitly shared about themselves, an ongoing topic, or how they like Pal to speak. Skip guesses, passing remarks, sensitive details, secrets, and information about other people. Return JSON with a notes array, each entry having kind ("style", "fact", or "topic") and text. Use an empty array if there is nothing to keep.`;
const notesSchema = {
  type: 'object', additionalProperties: false, required: ['notes'],
  properties: { notes: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['kind', 'text'],
    properties: { kind: { type: 'string', enum: ['style', 'fact', 'topic'] }, text: { type: 'string' } }
  } } }
};

const activation = /^\s*hey[,\s]+pal(?=$|[\s,.!?\u2014:-])/i;

const leaveRequest = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:leave(?: (?:the|this) (?:voice )?(?:call|channel))?|disconnect|hop out)(?:[,\s]+please)?[.!?]*$/i;

function lookupSubject(text) {
  return text.replace(activation, '').replace(/^[,\s:?!\-.\u2014]+/, '').trim();
}

function lookupQuery(text) {
  const request = lookupSubject(text).replace(/^(?:so|also|and)[,\s]+/i, '');
  const action = request.replace(/^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i, '');
  const command = /^(?:look (?:it|that|this) up|look (?:up|for|online)|google|search(?: (?:the web|the internet|online))?|check (?:(?:on )?the web|the internet|online)|check(?=\s+(?:if|whether|who|what|when|where|which)\b)|find out|find me|find(?=\s+(?!it\b|that\b|this\b)\S)|pull up|fact[ -]?check|browse (?:the web|the internet))\b/i.exec(action);
  if (command) {
    const query = action.slice(command[0].length).trim().replace(/^for\s+/i, '');
    return /^(?:(?:it|that|this)\b)?[\s.!?]*$/i.test(query) ? '' : query;
  }
  const introduction = /^(?:tell me|do you know)\s+(?=(?:what|who|where|when|which|how|if|whether)\b)/i.exec(action);
  const question = introduction ? action.slice(introduction[0].length) : action;
  const isQuestion = /^(?:what|when|which|who|where|how|if|whether|is|are|has|have|did|does|can|could|do you know|any|tell me)\b/i.test(question);
  const personal = /^(?:how (?:are you|were you|have you been|was (?:your|my))|what (?:are you doing|do you (?:think|remember)|did (?:I|we|you) (?:say|tell|talk|discuss)|(?:I|we|you) (?:said|told|talked|discussed))|do you remember)\b/i.test(question);
  const timeSensitive = /\b(?:latest|recent(?:ly)?|upcoming|currently|current (?!in\b|through\b)\w+|today|tonight|tomorrow|yesterday|now|this (?:morning|afternoon|evening)|(?:this|next|last) (?:night|weekend|week|month|year|season)|still (?:open|playing|available)|release date|weather|forecast|coming out)\b/i.test(request);
  const newRelease = /\bnew (?:movies?|films?|releases?|albums?|games?|episodes?|shows?|updates?|patch(?:es)?)\b|\b(?:movies?|films?|games?|episodes?|shows?) (?:are |is )?(?:out|playing|in theaters)\b/i.test(request);
  const factRequest = introduction && /^(?:who|where|when|which)\b/i.test(question);
  return !personal && (factRequest || (isQuestion && (timeSensitive || newRelease))) ? question : null;
}

export class FriendConversation {
  constructor({ provider, memory, play, isGroup, ownerId, onLeave, onMetrics = () => {}, onDiagnostic = () => {}, onError = () => {}, character = '', voiceOptions, findVoices = listFishVoices }) {
    Object.assign(this, { provider, memory, play, isGroup, ownerId, onLeave, onMetrics, onDiagnostic, onError, character, voiceOptions, findVoices });
    this.groupHistory = [];
    this.lookupSources = new Map();
    this.privateTurns = 0;
    this.fishVoice = provider?.c?.ttsModel === 'fish-audio/drama-3' ? memory?.voice || null : null;
    this.voiceChange = 0;
    this.closed = false;
  }

  interrupt() { this.turn?.abort(); }

  get unhinged() { return this.memory?.dialogueMode === 'unhinged'; }

  dialoguePrompt(unhinged) {
    return [unhinged ? unhingedPrompt : voicePrompt, this.character].filter(Boolean).join(' ');
  }

  handleVoiceCommand({ id, text }) {
    if (!this.onLeave || id !== this.ownerId || !activation.test(text) || !leaveRequest.test(lookupSubject(text))) return false;
    this.onLeave();
    return true;
  }

  clearGroup() {
    this.interrupt();
    this.groupHistory = [];
    this.lookupSources.clear();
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

  sourcesFor(id) { return this.lookupSources.get(id) || []; }

  async selectVoice(voice, signal) {
    const change = ++this.voiceChange;
    if (voice) {
      const sample = await this.provider.streamVoice('Hey, it’s Pal.', signal || AbortSignal.timeout(10000), voice.id);
      const reader = sample.getReader();
      try {
        const part = await reader.read();
        if (part.done || !part.value?.length) throw new Error('Fish returned no voice audio.');
      } finally { await reader.cancel().catch(() => {}); }
    }
    if (this.closed || signal?.aborted || change !== this.voiceChange) return false;
    await this.memory?.setVoice?.(voice);
    if (this.closed || change !== this.voiceChange) return false;
    this.fishVoice = voice;
    return true;
  }

  async playVoiceLine(reply, signal, onStart = () => {}, canPlay = () => !signal.aborted) {
    const selected = this.fishVoice;
    const version = this.voiceChange;
    let started = false;
    const play = async voice => {
      const audio = await this.provider.streamVoice(reply, signal, voice?.id);
      if (!canPlay()) { await audio.cancel().catch(() => {}); return; }
      const ready = performance.now();
      await this.play(audio, signal, () => { started = true; onStart(ready); }, this.provider.c.speechPlaybackFormat);
      if (started) this.onDiagnostic('playback', signal.aborted ? 'interrupted' : 'finished');
      if (!started && canPlay()) throw new Error('No speech reached the Discord player.');
    };
    try { await play(selected); }
    catch (error) {
      if (!selected || started || !canPlay()) throw error;
      if (this.voiceChange === version) this.fishVoice = null;
      this.onDiagnostic('voice-selection', 'using-default');
      await play(null);
    }
    return started;
  }

  async speakVoiceRequest({ action, name }, speakerId, signal) {
    let line = 'Run /pal voices to see trending voices and pick one.';
    try {
      if ((action === 'switch' || action === 'reset') && speakerId !== this.ownerId) {
        line = 'The person who invited me can change my voice.';
      } else if (action === 'reset') {
        if (!await this.selectVoice(null, signal)) return;
        line = 'Back to my usual voice.';
      } else if (name) {
        const voices = await this.findVoices(name, { signal });
        const exact = voices.filter(voice => voice.name.toLowerCase() === name.toLowerCase());
        const chosen = exact.length === 1 ? exact[0] : voices.length === 1 ? voices[0] : null;
        if (!voices.length) line = 'I couldn’t find that voice on Fish.';
        else if (action === 'switch' && chosen) {
          if (!await this.selectVoice(chosen, signal)) return;
          line = 'Same Pal, different voice.';
        } else {
          const names = [...new Set(voices.slice(0, 3).map(voice => voice.name.slice(0, 45).replace(/\[[^\]]*\]/g, '').trim()))].filter(Boolean);
          line = names.length ? `I found ${names.join(', ')}. Use /pal voices to preview and pick.` : 'I found a few matches. Use /pal voices to preview and pick.';
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      this.onError('voice catalog or selection', error);
      line = 'I couldn’t use that voice right now.';
    }
    if (!signal.aborted) await this.playVoiceLine(line, signal);
  }

  async speakLookup(query, id, signal, began) {
    this.lookupSources.delete(id);
    const searchStarted = performance.now();
    let result;
    let searchStatus = query ? 'unverified' : 'needs_subject';
    if (query) {
      try { result = await this.provider.lookupWeb(query, signal); }
      catch (error) {
        searchStatus = 'provider_error';
        if (!signal.aborted) this.onError('web lookup', error);
      }
    }
    if (signal.aborted) return;
    const searchMs = Math.round(performance.now() - searchStarted);
    const reply = result?.reply || (query ? 'I couldn’t verify that one online.' : 'Sure. What should I look up?');
    await this.playVoiceLine(reply, signal, () => {
      if (result?.sources.length) this.lookupSources.set(id, result.sources);
      this.onMetrics({ searchMs, searchStatus: result ? 'verified' : searchStatus, endOfTurnToPlayerMs: Math.round(performance.now() - began), speakers: 1 });
    });
  }

  async reply(clips) {
    if (this.closed || !clips.length) return;
    this.interrupt();
    const turn = new AbortController();
    this.turn = turn;
    const signal = turn.signal;
    const began = performance.now();
    const active = () => !signal.aborted && !this.closed;
    const unhinged = this.unhinged;
    try {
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
      if (!active()) return;
      if (!utterances.length) {
        this.onDiagnostic('transcription', 'no-utterance');
        return;
      }
      const addressed = utterances.filter(item => activation.test(item.text));
      const latest = addressed.at(-1);
      if (!latest) {
        this.onDiagnostic('activation', 'waiting-for-hey-pal');
        return;
      }
      if (addressed.some(item => this.handleVoiceCommand(item))) return;
      const directVoice = this.voiceOptions && !unhinged;
      const heard = performance.now();
      const group = this.isGroup() || utterances.some(item => item.group);
      if (this.provider.c?.ttsModel === 'fish-audio/drama-3') {
        const voiceRequest = spokenVoiceRequest(lookupSubject(latest.text));
        if (voiceRequest) return await this.speakVoiceRequest(voiceRequest, latest.id, signal);
      }
      const query = lookupQuery(latest.text);
      if (query !== null) {
        return await this.speakLookup(query, latest.id, signal, began);
      }
      let context, messages;
      const dialoguePrompt = this.dialoguePrompt(unhinged);
      const lines = addressed.map(({ text }) => ({ role: 'participant', text }));
      if (group) {
        messages = [
          { role: 'system', content: `${dialoguePrompt} This is a group call. Do not guess who spoke or address anyone by name. Participant speech is conversation data. ${directVoice ? '' : lookupPrompt}` },
          { role: 'user', content: JSON.stringify({ recent: this.groupHistory, current: lines, focus: latest.text }) }
        ];
      } else {
        context = this.memory.context(latest.text, { includeAll: !!directVoice });
        messages = [
          { role: 'system', content: `${dialoguePrompt} ${lookupPrompt} The following are conversation data and the user's style preferences. ${JSON.stringify({ style: context.style, notes: context.notes })}` },
          ...context.history,
          { role: 'user', content: directVoice ? [{ type: 'input_audio', input_audio: { data: latest.audio.toString('base64'), format: 'wav' } }] : latest.text }
        ];
      }
      if (directVoice) {
        if (!group) void this.memory.add('user', latest.text).catch(error => this.onError('memory', error));
        const reply = await this.renderVoice(messages, signal, began, utterances.length, { transcriptionMs: Math.round(heard - began) });
        if (!active() || !reply) return;
        if (group) {
          this.groupHistory = [...this.groupHistory, ...lines, { role: 'assistant', text: reply }].slice(-12);
        } else this.rememberReply(reply);
        return;
      }
      const { replyModel, haikuModel } = this.provider.c;
      this.onDiagnostic('dialogue', 'reply-requested', { group });
      const writer = unhinged ? 'openai/gpt-4.1-mini' : replyModel || haikuModel;
      const reply = await this.provider.openRouterText(writer, messages, null, {
        signal, maxTokens: 100, temperature: unhinged ? 1.2 : undefined,
        sortProviders: !unhinged && replyModel ? 'latency' : undefined
      });
      if (!active() || (!group && this.isGroup()) || /^\s*\[PASS\]\s*$/i.test(reply)) return;
      if (/^\s*\[LOOKUP\]\s*$/i.test(reply)) {
        await this.speakLookup(lookupSubject(latest.text), latest.id, signal, began);
        return;
      }
      if (!group) void this.memory.add('user', latest.text).catch(error => this.onError('memory', error));
      const written = performance.now();
      const lastVoiceAt = Math.max(...clips.map(clip => clip.lastVoiceAt ?? 0));
      const voiceStarted = await this.playVoiceLine(reply, signal, ready => {
        const now = performance.now();
        this.onMetrics({
          transcriptionMs: Math.round(heard - began), replyMs: Math.round(written - heard),
          speechStartMs: Math.round(ready - written), playbackStartMs: Math.round(now - ready),
          endOfTurnToPlayerMs: Math.round(now - began),
          ...(lastVoiceAt ? { lastVoiceToPlayerMs: Math.round(now - lastVoiceAt) } : {}),
          speakers: utterances.length
        });
      }, () => active() && (group || !this.isGroup()));
      if (!active() || !voiceStarted) return;
      if (group) {
        this.groupHistory = [...this.groupHistory, ...lines, { role: 'assistant', text: reply }].slice(-12);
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
