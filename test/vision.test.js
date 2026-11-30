import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { parseVitals, redBlobs, visionCrops } from '../src/local-hud.js';
import { expandCompact } from '../src/compact-vision.js';

test('local vitals require the helmet/armor/heart sequence and readable confidence', () => {
  assert.deepEqual(parseVitals('100% 089% 053', 90), { health: 53, armor: 89 });
  assert.deepEqual(parseVitals('099% 000% 000', 90), { health: 0, armor: 0 });
  for (const text of ['100% 89%', '100M 5 40', '100% 180% 53', 'text']) assert.deepEqual(parseVitals(text, 95), { health: null, armor: null });
  assert.deepEqual(parseVitals('100% 089% 053', 30), { health: null, armor: null });
  assert.deepEqual(parseVitals('100% 089% 053', 65), { health: 53, armor: 89 });
  assert.deepEqual(parseVitals('100% 089% 053', 64), { health: null, armor: null });
});

test('local red components exclude score bars and keep compact pips as unconfirmed candidates', () => {
  const width = 64, height = 64, data = Buffer.alloc(width * height * 3);
  const red = (x, y) => { data[(y * width + x) * 3] = 255; };
  for (let y = 10; y < 13; y++) for (let x = 10; x < 13; x++) red(x, y);
  for (let y = 40; y < 43; y++) for (let x = 2; x < 60; x++) red(x, y);
  assert.equal(redBlobs(data, width, height, 3).length, 1);
});

test('compact vision preserves existing state shape, zero health and explicit distance evidence', () => {
  const result = expandCompact({ k: 'none', c: 0.9, e: '', n: null, h: { hp: 0, ar: 0, z: 179, ze: '179 m on HZ marker', l: 'downed', le: 'BLEEDING OUT' } });
  assert.equal(result.hud.health, 0);
  assert.equal(result.hud.armor, 0);
  assert.equal(result.hud.hotZoneMeters, 179);
  assert.equal(result.hud.lifeState, 'downed');
  assert.equal(expandCompact({ k: 'none', c: 1, e: '', h: { z: 100, ze: '100M rifle zeroing' } }).hud.hotZoneMeters, null);
  assert.throws(() => expandCompact({}), /Invalid compact/);
});

test('targeted crop sheet keeps the status strip visible beside an overview', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pal-crops-'));
  try {
    const image = await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#234567' } }).jpeg().toBuffer();
    const crops = await visionCrops(image, directory);
    assert.equal((await sharp(crops.overview).metadata()).width, 960);
    const atlas = await sharp(crops.atlas).metadata();
    assert.equal(atlas.width, 768);
    assert.equal(atlas.height, 400);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
