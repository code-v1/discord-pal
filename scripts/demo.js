import { spawn } from 'node:child_process';
import path from 'node:path';
import { makeFixture } from './fixture.js';
import { fixtureEnv } from '../test/fixture-provider.js';

const base = path.resolve(`artifacts/demo-${Date.now()}`);
const input = await makeFixture(path.join(base, 'input'));
// Exercise the same executable and options as a real replay. Controlled fetch lives in test/.
const child = spawn(process.execPath, ['src/cli.js', '--input', input, '--duration', '32', '--out', path.join(base, 'replay')], { env: { ...process.env, ...fixtureEnv() }, stdio: 'inherit', windowsHide: true });
child.on('exit', code => { process.exitCode = code ?? 1; });
