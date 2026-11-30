import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function openLiveHistory(file) {
  await mkdir(path.dirname(file), { recursive: true });
  let trials = [];
  try {
    trials = JSON.parse(await readFile(file, 'utf8')).slice(0, 10);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  let writes = Promise.resolve();
  let writeError = null;
  const save = () => {
    const snapshot = JSON.stringify(trials);
    writes = writes.then(async () => {
      await writeFile(`${file}.tmp`, snapshot, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      writeError = null;
    }).catch(error => {
      writeError = 'Decision history could not be saved to disk.';
      console.error(`Decision history write failed (${error.code || 'unknown error'})`);
    });
  };

  // A process restart can leave a frame or reaction waiting on a provider.
  let interrupted = false;
  for (const trial of trials) {
    if (trial.endedAt) continue;
    interrupted = true;
    trial.endedAt = new Date().toISOString();
    trial.endReason = 'receiver-restarted';
    for (const frame of trial.frames) {
      if (frame.outcome === 'pending') frame.outcome = 'receiver-restarted';
      if (frame.delivery === 'waiting-for-browser' || frame.delivery === 'sent-to-browser') frame.delivery = 'receiver-restarted';
    }
  }
  if (interrupted) save();

  return {
    begin(at) {
      const trial = { id: randomUUID(), startedAt: new Date(at).toISOString(), frames: [] };
      trials.unshift(trial);
      trials = trials.slice(0, 10);
      return trial;
    },
    save,
    async read() {
      await writes;
      return { trials, writeError };
    }
  };
}
