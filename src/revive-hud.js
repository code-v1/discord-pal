import sharp from 'sharp';
import { PSM } from 'tesseract.js';

function promptText(value) {
  return value.toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function revivePrompts(giveUp, callForHelp, bribe = null) {
  if (giveUp.confidence < 75 || callForHelp.confidence < 75 ||
      !/^(?:F )?GIVE UP(?: F)?$/.test(promptText(giveUp.text)) ||
      !/^(?:E )?CALL FOR HELP(?: E)?$/.test(promptText(callForHelp.text))) return null;
  const amount = bribe?.confidence >= 75 && bribe.text.toUpperCase().match(/^\s*TOTAL BRIBE\s*[S$ ]+([\d,]+)\s*$/);
  const value = amount ? Number(amount[1].replaceAll(',', '')) : null;
  return {
    lifeState: 'downed', lifeEvidence: 'GIVE UP and CALL FOR HELP are visible on opposite sides of the lower-center revive HUD.',
    lifeConfidence: Math.min(giveUp.confidence, callForHelp.confidence),
    callForHelp: true, reviveBribe: Number.isSafeInteger(value) ? value : null
  };
}

export async function readReviveHud(input, worker) {
  const { width, height } = await sharp(input).metadata();
  // The prompts sit at fixed screen-height offsets from the center. This
  // preserves their positions for both ultrawide and standard recordings.
  const scale = height / 754;
  const read = async (x, y, w, h) => {
    const left = Math.round(width / 2 + x * scale);
    const cropWidth = Math.round(w * scale);
    if (left < 0 || left + cropWidth > width) return { text: '', confidence: 0 };
    const image = await sharp(input).extract({ left, top: Math.round(y * scale), width: cropWidth, height: Math.round(h * scale) })
      .resize({ height: 95 }).greyscale().normalize().negate().png().toBuffer();
    return (await worker.recognize(image)).data;
  };
  await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE, user_defined_dpi: '150' });
  const giveUp = await read(-231, 637, 113, 39);
  if (giveUp.confidence < 75 || !/^(?:F )?GIVE UP(?: F)?$/.test(promptText(giveUp.text))) return null;
  const callForHelp = await read(97, 635, 194, 40);
  return revivePrompts(giveUp, callForHelp) && revivePrompts(giveUp, callForHelp, await read(-100, 487, 188, 29));
}
