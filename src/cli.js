import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadEnvFile } from 'node:process';
import { config } from './config.js';
import { Providers } from './providers.js';
import { replay } from './pipeline.js';

const help = `Discord Pal — recorded gameplay replay MVP

Usage: node src/cli.js --input "path/to/gameplay.mp4" [options]
  --start SECONDS          Start within recording (default 0)
  --duration SECONDS       Excerpt length (default 60; max 300)
  --sample SECONDS         Frame interval (default 4; min 0.1; max 120 frames)
  --cooldown SECONDS       Minimum gap between reactions (default 20; min 5)
  --score-every SECONDS    Consider a recap when scores are readable (default 120; min 15)
  --max-reactions COUNT    Hard speech cap (default 3; max 10)
  --writer haiku|gemini    One writer per reaction (default haiku)
  --observations FILE      Reuse matching observations.json to audition another writer
  --out DIRECTORY          Fresh output directory (default artifacts/replay-TIMESTAMP)
  --doctor                 Validate provider settings without making requests

.env is loaded automatically. Sprite gateway is the default. See README.md.
No credentials needed for the controlled fixture: npm run demo`;
export function options(args) {
  const { values: v } = parseArgs({ args, options: Object.fromEntries(['input', 'start', 'duration', 'sample', 'cooldown', 'score-every', 'max-reactions', 'writer', 'observations', 'out'].map(k => [k, { type: 'string' }]).concat([['help', { type: 'boolean' }], ['doctor', { type: 'boolean' }]])), strict: true });
  if (v.help) return { help: true };
  const opts = { input: v.input, start: Number(v.start ?? 0), duration: Number(v.duration ?? 60), sample: Number(v.sample ?? 4), cooldown: Number(v.cooldown ?? 20), scoreEvery: Number(v['score-every'] ?? 120), maxReactions: Number(v['max-reactions'] ?? 3), writer: v.writer || 'haiku', observations: v.observations, out: v.out || `artifacts/replay-${Date.now()}`, doctor: v.doctor };
  for (const [key, min, max] of [['start', 0, Number.MAX_SAFE_INTEGER], ['duration', 4, 300], ['sample', 0.1, 60], ['cooldown', 5, 300], ['scoreEvery', 15, 300], ['maxReactions', 1, 10]]) if (!Number.isFinite(opts[key]) || opts[key] < min || opts[key] > max) throw new Error(`${key} must be between ${min} and ${max}`);
  if (!Number.isInteger(opts.maxReactions)) throw new Error('--max-reactions must be an integer');
  if (Math.ceil(opts.duration / opts.sample) > 120) throw new Error('At most 120 frames; shorten --duration or increase --sample');
  if (!opts.input && !opts.doctor) throw new Error('--input is required; use --help or npm run demo');
  return opts;
}
export async function main(args = process.argv.slice(2)) {
  const opts = options(args);
  if (opts.help) { console.log(help); return; }
  if (process.env.PAL_TEST_FIXTURE !== '1') {
    try { loadEnvFile('.env'); } catch (error) { if (error.code !== 'ENOENT') throw new Error('Could not read .env'); }
  }
  const settings = config(process.env, opts.writer);
  if (opts.doctor) { console.log(`Configuration valid: ${settings.mode}, writer=${settings.writer}. No provider calls made. Gateway reachability and policy are not verified.`); return; }
  // Fixture mode is an explicit test harness; production config never points to a test server.
  let provider;
  if (process.env.PAL_TEST_FIXTURE === '1') {
    const { fixtureProvider } = await import('../test/fixture-provider.js');
    provider = fixtureProvider(settings);
    console.log('CONTROLLED FIXTURE: synthetic video, canned observations/dialogue, local voice. No real provider or Sprite test.');
  } else provider = new Providers(settings);
  const manifest = await replay(opts, provider, { fixture: process.env.PAL_TEST_FIXTURE === '1' });
  console.log(`Provider requests: ${JSON.stringify(manifest.calls)}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`Replay failed: ${error.message}`); process.exitCode = 1; });
}
