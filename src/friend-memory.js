import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const empty = () => ({ messages: [], notes: [], style: '' });
const clean = (text, size) => typeof text === 'string' ? text.trim().slice(0, size) : '';
const words = text => new Set(text.toLowerCase().match(/[a-z0-9]{4,}/g) || []);

export async function openFriendMemory(file) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  let state = empty();
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(saved.messages) || !Array.isArray(saved.notes)) throw new Error('Invalid Pal memory file.');
    state = saved;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let pending = Promise.resolve();
  let revision = 0;
  const save = () => {
    const snapshot = JSON.stringify(state);
    const write = pending.then(async () => {
      await writeFile(file + '.tmp', snapshot, { mode: 0o600 });
      await rename(file + '.tmp', file);
    });
    pending = write.catch(() => {});
    return write;
  };
  return {
    context(topic, { includeAll = false } = {}) {
      const terms = words(topic);
      const relevant = state.notes.map((note, index) => ({
        note, index, score: note.kind === 'style' ? 4 : [...words(note.text)].filter(word => terms.has(word)).length
      })).sort((a, b) => b.score - a.score || b.index - a.index).slice(0, includeAll ? 40 : 8);
      return {
        history: state.messages.slice(-14),
        notes: relevant.map(item => item.note),
        style: state.style
      };
    },
    add(role, text) {
      state.messages = [...state.messages, { role, content: clean(text, 1000) }].slice(-32);
      return save();
    },
    recentUserLines() {
      return state.messages.filter(line => line.role === 'user').slice(-4).map(line => line.content);
    },
    revision: () => revision,
    learn(notes, expectedRevision) {
      if (expectedRevision !== revision) return Promise.resolve();
      for (const value of notes) {
        const text = clean(value?.text, 180);
        if (!text || !['style', 'fact', 'topic'].includes(value.kind)) continue;
        state.notes = state.notes.filter(item => item.text.toLowerCase() !== text.toLowerCase());
        state.notes.push({ kind: value.kind, text });
      }
      state.notes = state.notes.slice(-40);
      return save();
    },
    setStyle(text) {
      state.style = clean(text, 220);
      return save();
    },
    get dialogueMode() { return state.dialogueMode === 'unhinged' ? 'unhinged' : 'normal'; },
    setDialogueMode(mode) {
      state.dialogueMode = mode;
      return save();
    },
    get voice() { return state.voice || null; },
    setVoice(voice) {
      state.voice = voice ? { id: voice.id, name: voice.name } : null;
      return save();
    },
    clear() {
      revision++;
      state = empty();
      return save();
    }
  };
}
