// Reference geometry is in a 288 px wide rendering of the bottom-right 15% of
// a 16:9 game capture. The HUD moves slightly as the player moves.
export const barRegion = [0.85, 0.9185, 0.15, 0.064];

function heartMatches(luma, width, x, y) {
  // Positive/negative samples follow the two lobes and the pointed bottom.
  const inside = [[-4, 0], [4, 0], [-4, 2], [0, 2], [4, 2], [-2, 4], [0, 5], [2, 4], [0, 7]];
  const outside = [[-8, 0], [8, 0], [-7, 4], [7, 4], [-5, 7], [5, 7], [0, 10], [0, -4]];
  const sample = ([dx, dy]) => luma[(y + dy) * width + x + dx];
  const light = inside.map(sample).sort((a, b) => a - b);
  const dark = outside.map(sample).sort((a, b) => a - b);
  return light[1] >= 95 && light[1] - dark[6] >= 35;
}

export function readHeartBar(luma, width, height) {
  if (width !== 288 || height !== 69) return null;
  let lastEstimate = null, lastRow = -Infinity;
  // Expect the leading solid section, fixed spacing between filled sections,
  // and the heart glyph immediately underneath. No bar-only scene matching.
  for (let y = 10; y <= 26; y++) {
    const row = y * width;
    for (let start = 29; start <= 45; start++) {
      if (luma[row + start - 1] >= 135 || luma[row + start] < 135) continue;
      const solid = offset => {
        const x = start + offset, value = luma[row + x];
        return value >= 135 && value - luma[(y + 5) * width + x] >= 30;
      };
      if (![3, 9, 15, 21, 27].every(solid)) continue;
      let end = 0, broken = false;
      for (let segment = 0; segment < 5; segment++) {
        const expected = Math.round(segment * 38.5);
        if (segment && ![1, 2, 3, 4, 5].some(offset => !solid(expected - offset))) { broken = true; break; }
        let x = expected + 2;
        if (!solid(x)) break;
        while (x <= expected + 35 && solid(x)) x++;
        end = x;
        if (x < expected + 31) break;
      }
      if (broken || end < 28) continue;
      let heart = false;
      for (let dy = 11; dy <= 16 && !heart; dy++) {
        for (let dx = 144; dx <= 149; dx++) {
          if (heartMatches(luma, width, start + dx, y + dy)) { heart = true; break; }
        }
      }
      if (!heart) continue;
      const estimate = Math.min(100, Math.round(end / 188 * 20) * 5);
      if (lastEstimate === estimate && lastRow === y - 1) return estimate;
      lastEstimate = estimate;
      lastRow = y;
    }
  }
  return null;
}

export function readLifePrompt(ocr) {
  const lines = (ocr.blocks || []).flatMap(block => block.paragraphs.flatMap(p => p.lines));
  for (const line of lines) {
    const label = line.text.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    if (line.confidence < 75 || !label) continue;
    const down = /^(?:(?:YOU ARE )?BLEEDING OUT|YOU ARE DOWNED|HOLD .{1,12} TO GIVE UP|WAIT(?:ING)? FOR (?:A )?REVIVE)$/;
    const deploy = /^(?:SELECT|CHOOSE) (?:A |YOUR )?(?:SPAWN|DEPLOYMENT|RESPAWN) (?:POINT|LOCATION)$|^(?:(?:CLICK|PRESS .{1,10}|HOLD .{1,10}) TO )?(?:REDEPLOY|RESPAWN)$/;
    const lifeState = down.test(label) ? 'downed' : deploy.test(label) ? 'redeploy' : null;
    if (lifeState) return { lifeState, lifeEvidence: label, lifeConfidence: line.confidence };
  }
  return { lifeState: null, lifeEvidence: '', lifeConfidence: 0 };
}

export class FastHudTracker {
  constructor() {
    this.lifeState = null;
    this.lifeAt = -Infinity;
    this.vitals = null;
    this.previous = null;
    this.lastZoneRead = null;
    this.zone = null;
    this.lastZoneUpdate = null;
  }

  observe(raw, time) {
    if (raw?.status !== 'read' || !Number.isFinite(time) || (this.previous && time <= this.previous.time)) return null;
    const previous = this.previous;
    this.previous = { raw, time };
    const zoneEvent = this.observeZone(raw, time);
    if (!previous || time - previous.time > 2) return zoneEvent;
    const older = previous.raw;
    // A missing read breaks corroboration; a long capture interruption clears
    // the baseline so the next scene cannot look like damage or a respawn.
    const life = raw.lifeState && raw.lifeState === older.lifeState && Math.min(raw.lifeConfidence, older.lifeConfidence) >= 75 ? raw.lifeState : null;
    const hasBar = [raw.barHealth, older.barHealth].every(Number.isFinite) && Math.abs(raw.barHealth - older.barHealth) <= 5;
    const hasDigits = [raw.health, older.health].every(Number.isFinite) && raw.health === older.health && Math.min(raw.confidence, older.confidence) >= 65;
    const health = hasDigits ? raw.health : hasBar ? raw.barHealth : null;
    const armor = hasDigits && raw.armor === older.armor ? raw.armor : null;
    const hud = { lifeState: life, lifeEvidence: life ? raw.lifeEvidence : '', health: hasDigits ? health : null, armor };
    const candidate = (kind, evidence, priority) => ({ kind, eventKey: 'local:' + kind + ':' + time, summary: evidence, evidence, confidence: 0.92, priority, sourceTime: time, hud });
    if (life) {
      const before = time - this.lifeAt <= 8 ? this.lifeState : null;
      const changed = this.lifeState !== life;
      this.lifeState = life;
      this.lifeAt = time;
      if (changed && life !== 'alive') {
        this.vitals = null;
        if (life !== 'downed' || !raw.callForHelp || !older.callForHelp) return candidate(life, 'Player HUD prompt across two reads: ' + raw.lifeEvidence, 4);
        hud.callForHelp = true;
        hud.reviveBribe = Number.isSafeInteger(raw.reviveBribe) && raw.reviveBribe === older.reviveBribe ? raw.reviveBribe : null;
        const bribe = hud.reviveBribe === null ? '' : ` The total revive bribe reads $${hud.reviveBribe}.`;
        return candidate('downed', `Downed HUD confirmed across two reads. ${raw.lifeEvidence}${bribe}`, 5);
      }
      if (changed && life === 'alive' && (before === 'downed' || before === 'redeploy')) {
        this.vitals = null;
        return candidate(before === 'redeploy' ? 'respawned' : 'returned_to_play', 'The active heart HUD returned after ' + before + '. ' + raw.lifeEvidence, 4);
      }
    }
    if (health === null || (life && life !== 'alive')) return zoneEvent;
    const last = this.vitals;
    this.vitals = { health, time, exact: hasDigits };
    if (!last || time - last.time > 5 || last.health - health < 25) return zoneEvent;
    const evidence = hasDigits && last.exact
      ? 'Heart HUD fell from ' + last.health + ' to ' + health + ', confirmed across successive reads.'
      : 'The segmented heart bar fell from around ' + Math.round(last.health / 5) * 5 + '% to around ' + Math.round(health / 5) * 5 + '%, confirmed across successive reads.';
    return candidate(health <= 25 ? 'critical_hit' : 'heavy_damage', evidence, health <= 25 ? 6 : 4);
  }

  observeZone(raw, time) {
    if (raw.hotZoneMeters === undefined) return null;
    const previous = this.lastZoneRead;
    if (['downed', 'redeploy'].includes(raw.lifeState)) {
      this.lastZoneRead = null;
      this.zone = null;
      return null;
    }
    if (!Number.isInteger(raw.hotZoneMeters) || raw.hotZoneMeters < 0) return null;
    const meters = raw.hotZoneMeters;
    this.lastZoneRead = { meters, time };
    if (!previous || time - previous.time > 3 || Math.abs(meters - previous.meters) > 12) {
      this.zone = null;
      return null;
    }
    this.zone = { meters, time };
    const last = this.lastZoneUpdate;
    const milestone = last && [500, 250, 100].some(mark => last.meters > mark && meters <= mark && previous.meters <= mark);
    if (last && !milestone && (time - last.time < 30 || Math.abs(last.meters - meters) < 15)) return null;
    this.lastZoneUpdate = this.zone;
    const evidence = `The visible HZ marker reads ${meters} m, corroborated by its previous reading of ${previous.meters} m.`;
    return { kind: 'hot_zone_update', eventKey: 'local:hot_zone_update:' + time, summary: evidence, evidence,
      confidence: 0.9, priority: 2, sourceTime: time, hud: { lifeState: raw.lifeState, hotZoneMeters: meters } };
  }
}
