import sharp from 'sharp';
import { PSM } from 'tesseract.js';

export function combatLabel(text) {
  const line = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  // The smallest HUD fonts can blur the F into E or the final D into L.
  if (/^KILL(?:CON[FE]IRME[DL])(?:\d+[A-Z]*)?$/.test(line)) return 'confirmed_elimination';
  if (/^(?:KILLASSIST(?:ED)?|ASSIST(?:CONFIRMED)?)(?:\d+(?:XP)?)?$/.test(line)) return 'kill_assist';
  return null;
}

function centeredSkulls(data, width) {
  const bright = (x, y) => data[y * width + x];
  const average = (x, y, offsets) => offsets.reduce((sum, [dx, dy]) => sum + bright(x + dx, y + dy), 0) / offsets.length;
  const solid = [[-3, -1], [0, -2], [3, -1], [0, 0]];
  const eyes = [[-3, 3], [-2, 3], [2, 3], [3, 3]];
  const edges = [[-7, 0], [7, 0], [-6, 5], [6, 5]];
  const matches = x => {
    for (let y = 474; y <= 478; y++) {
      const head = average(x, y, solid);
      if (head >= 185 && head - average(x, y, eyes) >= 48 &&
          head - average(x, y, edges) >= 45 && bright(x, y + 6) > 160) return true;
    }
    return false;
  };
  for (let count = 6; count >= 2; count--) {
    const slots = Array.from({ length: count }, (_, i) => Math.round(width / 2 + (i - (count - 1) / 2) * 22.5));
    if (slots.every(x => [-2, -1, 0, 1, 2].some(dx => matches(x + dx)))) return count;
  }
  return 0;
}

export async function readCombatBanner(input, worker) {
  const { data, info } = await sharp(input).resize({ height: 720 }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const prepare = (x, y, width, height, threshold) => {
    let crop = sharp(data, { raw: info }).extract({ left: Math.floor(info.width / 2) + x, top: y, width, height })
      .resize({ width: width * (height === 10 ? 7 : 6) }).normalize();
    if (threshold) crop = crop.threshold(threshold);
    return crop.negate().extend({ top: 10, bottom: 10, left: 12, right: 12, background: '#fff' }).png().toBuffer();
  };
  const lines = data => (data.blocks ?? []).flatMap(block => block.paragraphs.flatMap(p => p.lines));
  await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
  const image = await prepare(-54, 510, 76, 54, 105);
  const block = await worker.recognize(image, {}, { blocks: true });
  const banner = { confirmed_elimination: 0, kill_assist: 0 };
  for (const line of lines(block.data)) {
    const event = line.confidence >= 42 && combatLabel(line.text);
    if (event) banner[event]++;
  }
  // A single faint notification often reads better as a tight line than
  // as part of the full stack. The wider window also includes assist labels.
  if (!banner.confirmed_elimination && !banner.kill_assist) {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
    for (const [x, width] of [[-51, 103], [-51, 69]]) {
      const row = await worker.recognize(await prepare(x, 511, width, 10), {}, { blocks: true });
      const event = row.data.confidence >= 42 && combatLabel(row.data.text);
      if (event) { banner[event] = Math.max(1, banner[event]); break; }
    }
  }
  if (banner.confirmed_elimination > 0) {
    // Skull geometry can corroborate a stack when some of its text is faint.
    if (!banner.kill_assist) {
      const skulls = centeredSkulls(data, info.width);
      if (skulls >= banner.confirmed_elimination) {
        banner.confirmed_elimination = skulls;
        return banner;
      }
    }
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
    const stacked = { confirmed_elimination: 1, kill_assist: 0 };
    for (const y of [524, 536, 548]) {
      const row = await worker.recognize(await prepare(-51, y, 69, 10), {}, { blocks: true });
      const event = row.data.confidence >= 48 && combatLabel(row.data.text);
      if (event) stacked[event]++;
    }
    banner.confirmed_elimination = Math.max(stacked.confirmed_elimination, banner.confirmed_elimination);
    banner.kill_assist = Math.max(stacked.kill_assist, banner.kill_assist);
  }
  return banner;
}

export class CombatBannerTracker {
  constructor() {
    this.states = new Map();
  }

  observe(banner, time, lifeState) {
    if (!banner || ['downed', 'redeploy'].includes(lifeState)) return [];
    const events = [];
    for (const kind of ['confirmed_elimination', 'kill_assist']) {
      const count = banner[kind];
      const previous = this.states.get(kind);
      if (!count) {
        if (previous && time - previous.at > 5) this.states.delete(kind);
        continue;
      }
      const fresh = previous && time - previous.at <= 5;
      const announced = fresh ? previous.announced : 0;
      const confirmed = fresh && time - previous.at <= 1.5 ? Math.min(previous.count, count) : 0;
      this.states.set(kind, { at: time, count, announced: Math.max(announced, confirmed) });
      if (confirmed <= announced) continue;
      const label = kind === 'confirmed_elimination' ? 'KILL CONFIRMED' : 'ASSIST';
      const evidence = announced > 0
        ? `The centered ${label} notification stack grew from ${announced} to ${confirmed} across successive frames.`
        : `The centered player notification showed ${label} across successive frames.`;
      events.push({ kind, eventKey: `local:${kind}:${time}`, sourceTime: time, summary: evidence, evidence, confidence: .92,
        priority: kind === 'confirmed_elimination' ? 4 : 3, hud: { lifeState } });
    }
    return events;
  }
}
