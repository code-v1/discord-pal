import test from 'node:test';
import assert from 'node:assert/strict';
import { FastHudTracker, readHeartBar, readLifePrompt } from '../src/fast-hud.js';
import { combatLabel, CombatBannerTracker } from '../src/combat-banner.js';
import { revivePrompts } from '../src/revive-hud.js';

const health = (barHealth, other = {}) => ({ status: 'read', barHealth, health: null, armor: null, lifeState: 'alive', lifeEvidence: 'Active segmented heart HUD', lifeConfidence: 85, ...other });
const prompt = (text, confidence = 95) => readLifePrompt({ blocks: [{ paragraphs: [{ lines: [{ text, confidence }] }] }] });

test('life detection requires an explicit player prompt', () => {
  assert.equal(prompt('WAITING FOR REVIVE').lifeState, 'downed');
  assert.equal(prompt('SELECT YOUR SPAWN POINT').lifeState, 'redeploy');
  for (const label of ['Enemy downed', 'DOWNED', 'Nearby redeploy beacon', 'KILLED BY', 'SQUADMATE BLEEDING OUT']) {
    assert.equal(prompt(label).lifeState, null);
  }
  assert.equal(prompt('BLEEDING OUT', 60).lifeState, null);
});

test('two fresh independent reads confirm each life transition and repeated screens stay quiet', () => {
  const t = new FastHudTracker();
  const seen = (label, at) => t.observe({ status: 'read', ...prompt(label) }, at)?.kind;
  assert.equal(seen('BLEEDING OUT', 0), undefined);
  assert.equal(seen('BLEEDING OUT', 0), undefined);
  assert.equal(seen('BLEEDING OUT', 0.5), 'downed');
  assert.equal(seen('BLEEDING OUT', 1), undefined);
  assert.equal(seen('SELECT SPAWN POINT', 2), undefined);
  assert.equal(seen('SELECT SPAWN POINT', 2.5), 'redeploy');
  assert.equal(t.observe(health(100), 3), null);
  assert.equal(t.observe(health(100), 3.5).kind, 'respawned');
  assert.equal(t.lifeState, 'alive');
  assert.equal(t.lifeAt, 3.5);
  assert.equal(t.observe(health(100), 4), null);
});

test('paired revive prompts establish downed state and a stable bribe without repeating the callout', () => {
  const prompt = (text, confidence = 95) => ({ text, confidence });
  const giveUp = prompt('GIVE UP F');
  const call = prompt('E CALL FOR HELP');
  assert.equal(revivePrompts(giveUp, prompt('HEAL SELF')), null);
  assert.equal(revivePrompts(giveUp, prompt('CALL FOR HELP', 55)), null);
  const revive = revivePrompts(giveUp, call, prompt('TOTAL BRIBE $ 500'));
  assert.deepEqual([revive.lifeState, revive.callForHelp, revive.reviveBribe], ['downed', true, 500]);
  const tracker = new FastHudTracker();
  const reading = { status: 'read', ...revive };
  assert.equal(tracker.observe(reading, 0), null);
  const event = tracker.observe(reading, .4);
  assert.equal(event.kind, 'downed');
  assert.equal(event.hud.callForHelp, true);
  assert.match(event.evidence, /\$500/);
  assert.equal(tracker.observe(reading, .8), null);
  assert.equal(tracker.observe(health(100), 1.2), null);
  assert.equal(tracker.observe(health(100), 1.6).kind, 'returned_to_play');
});

test('major health loss needs corroborated recent baselines, stays approximate, skips healing and scene gaps', () => {
  const t = new FastHudTracker();
  const read = (value, at) => t.observe(health(value), at);
  assert.equal(read(90, 0), null);
  assert.equal(read(90, 0.5), null);
  assert.equal(read(55, 1), null);
  const event = read(55, 1.5);
  assert.equal(event.kind, 'heavy_damage');
  assert.match(event.evidence, /around 90% to around 55%/);
  assert.equal(event.hud.health, null);
  assert.equal(read(55, 2), null);
  assert.equal(read(100, 3), null);
  assert.equal(read(100, 3.5), null);
  assert.equal(read(25, 20), null);
  assert.equal(read(25, 20.5), null);
});

test('a scene with a segmented white bar and no heart icon cannot produce local health', () => {
  const image = Buffer.alloc(288 * 69, 35);
  for (let y = 18; y < 22; y++) {
    for (let segment = 0; segment < 5; segment++) {
      const x = 36 + Math.round(38.5 * segment);
      image.fill(220, 288 * y + x, 288 * y + x + 35);
    }
  }
  assert.equal(readHeartBar(image, 288, 69), null);
  assert.equal(readHeartBar(Buffer.alloc(288 * 69), 288, 69), null);
});

test('the Hot Zone distance needs agreeing HZ marker reads and only announces occasional updates', () => {
  const tracker = new FastHudTracker();
  const read = (meters, time) => tracker.observe(health(100, { hotZoneMeters: meters }), time);
  assert.equal(read(180, 0), null);
  assert.equal(read(undefined, 0.4), null);
  assert.equal(read(178, 0.8).kind, 'hot_zone_update');
  assert.equal(tracker.zone.meters, 178);
  assert.equal(read(180, 1.6), null);
  assert.equal(read(99, 2.4), null);
  assert.equal(read(null, 3.2), null);
  assert.equal(read(99, 4.0).hud.hotZoneMeters, 99);
  assert.equal(read(97, 4.8), null);
});

test('center banner labels separate assists, kills and unrelated HUD text', () => {
  assert.equal(combatLabel('KILL CONFIRMED +$2,250'), 'confirmed_elimination');
  assert.equal(combatLabel('KILL CONE IRMEL'), 'confirmed_elimination');
  assert.equal(combatLabel('KILL ASSIST 100 XP'), 'kill_assist');
  assert.equal(combatLabel('ASSIST +$500'), 'kill_assist');
  for (const text of ['KILLED BY', 'ASSISTANCE', 'CONTROL ZONE PRESENCE', 'KILL ASSISTED PLAYER']) {
    assert.equal(combatLabel(text), null);
  }
});

test('combat banner tracking reports new notifications without re-reporting a lingering or shrinking stack', () => {
  const tracker = new CombatBannerTracker();
  const read = (time, kills, assists = 0) => tracker.observe({ confirmed_elimination: kills, kill_assist: assists }, time, 'alive');
  assert.deepEqual(read(0, 1), []);
  assert.equal(read(.4, 1)[0].kind, 'confirmed_elimination');
  assert.deepEqual(read(.8, 1), []);
  assert.deepEqual(read(1.2, 2), []);
  assert.match(read(1.6, 2)[0].evidence, /grew from 1 to 2/);
  assert.deepEqual(read(2, 1, 1), []);
  assert.equal(read(2.4, 1, 1)[0].kind, 'kill_assist');
  assert.deepEqual(read(2.8, 2, 0), []);
  assert.deepEqual(read(3.2, 2, 1), []);
  assert.deepEqual(read(3.6, 2, 1), []);
  assert.deepEqual(read(9, 0), []);
  assert.deepEqual(read(9.4, 1), []);
  assert.equal(read(9.8, 1)[0].kind, 'confirmed_elimination');
});
