import sharp from 'sharp';
import { createWorker, PSM } from 'tesseract.js';
import { mkdir } from 'node:fs/promises';
import { readHotZone } from './hot-zone-ocr.js';
import { readCombatBanner } from './combat-banner.js';
import { readReviveHud } from './revive-hud.js';
import { barRegion, readHeartBar, readLifePrompt } from './fast-hud.js';
export { FastHudTracker } from './fast-hud.js';

export async function cropRegion(input, region, width) {
  const metadata = await sharp(input).metadata();
  const [x, y, w, h] = region;
  return sharp(input).extract({ left: Math.floor(x * metadata.width), top: Math.floor(y * metadata.height), width: Math.max(1, Math.floor(w * metadata.width)), height: Math.max(1, Math.floor(h * metadata.height)) }).resize({ width }).toBuffer();
}

export async function visionCrops(input, directory) {
  const regions = [[0, 0.68, 0.22, 0.26], [0.30, 0.47, 0.40, 0.30], [0.76, 0.87, 0.24, 0.13], [0, 0.90, 0.24, 0.10]];
  const sizes = [[256, 256], [512, 256], [384, 144], [384, 144]];
  const images = await Promise.all(regions.map(async (region, i) => sharp(await cropRegion(input, region, sizes[i][0])).resize(...sizes[i], { fit: 'contain', background: '#111111' }).jpeg({ quality: 90 }).toBuffer()));
  const overview = directory + '/overview.jpg';
  const atlas = directory + '/crops.jpg';
  await Promise.all([
    sharp(input).resize({ width: 960, withoutEnlargement: true }).jpeg({ quality: 82 }).toFile(overview),
    sharp({ create: { width: 768, height: 400, channels: 3, background: '#111111' } }).composite(images.map((image, i) => ({ input: image, left: [0, 256, 0, 384][i], top: [0, 0, 256, 256][i] }))).jpeg({ quality: 90 }).toFile(atlas)
  ]);
  return { overview, atlas };
}

export function parseVitals(text, confidence) {
  if (confidence < 65) return { health: null, armor: null };
  const line = text.replace(/\s+/g, ' ').trim();
  // WARDOGS displays helmet %, body armor %, then heart health in this strip.
  const match = line.match(/\b(\d{1,3})\s*%\D*(\d{1,3})\s*%\D*(\d{1,3})\b/);
  if (!match || match.slice(1).some(value => Number(value) > 100)) return { health: null, armor: null };
  return { health: Number(match[3]), armor: Number(match[2]) };
}

export function redBlobs(data, width, height, channels) {
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) {
    const [r, g, b] = data.subarray(i * channels, i * channels + 3);
    mask[i] = r > 140 && r > g * 1.7 && r > b * 1.7 ? 1 : 0;
  }
  const blobs = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const pending = [i]; mask[i] = 0;
    let count = 0, minX = width, maxX = 0, minY = height, maxY = 0;
    while (pending.length) {
      const pixel = pending.pop(), x = pixel % width, y = Math.floor(pixel / width);
      count++; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      for (const [dx, dy] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
        const nx = x + dx, ny = y + dy, next = ny * width + nx;
        if (nx >= 0 && nx < width && ny >= 0 && ny < height && mask[next]) { mask[next] = 0; pending.push(next); }
      }
    }
    const w = maxX - minX + 1, h = maxY - minY + 1;
    if (count >= 4 && count <= 90 && w <= 14 && h <= 14 && w / h >= 0.5 && w / h <= 2 && count / (w * h) >= 0.55) blobs.push({ x: (minX + maxX) / (2 * width), y: (minY + maxY) / (2 * height) });
  }
  return blobs;
}

export class LocalHudReader {
  constructor() { this.worker = null; this.bannerWorker = null; this.busy = false; }
  async initialize() {
    const cachePath = process.env.PAL_OCR_CACHE || 'node_modules/.cache/pal-ocr';
    await mkdir(cachePath, { recursive: true });
    this.worker = await createWorker('eng', 1, { cachePath });
    this.bannerWorker = await createWorker('eng', 1, { cachePath });
    await this.worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
    await this.bannerWorker.setParameters({ user_defined_dpi: '150' });
  }
  async read(input, { scanScene = false } = {}) {
    if (!this.worker || this.busy) return { status: 'busy', health: null, armor: null };
    this.busy = true;
    try {
      const start = performance.now();
      const [statusImage, minimap, barPixels] = await Promise.all([
        cropRegion(input, [0.85, 0.935, 0.15, 0.045], 900),
        cropRegion(input, [0.01, 0.69, 0.17, 0.21], 256),
        cropRegion(input, barRegion, 288).then(crop => sharp(crop).resize(288, 69, { fit: 'fill' }).grayscale().raw().toBuffer())
      ]);
      const barHealth = readHeartBar(barPixels, 288, 69);
      const prepared = await sharp(statusImage).grayscale().normalize().sharpen().png().toBuffer();
      const [{ data: ocr }, pixels, combatBanner] = await Promise.all([
        this.worker.recognize(prepared, {}, { blocks: true }),
        sharp(minimap).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
        scanScene ? readCombatBanner(input, this.bannerWorker) : null
      ]);
      const numbers = (ocr.blocks || []).flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines.flatMap(line => line.words))).filter(word => /^\d{1,3}%?$/.test(word.text));
      const confidence = numbers.length >= 3 ? Math.min(...numbers.slice(0, 3).map(word => word.confidence)) : 0;
      const vitals = parseVitals(numbers.map(word => word.text).join(' '), confidence);
      let life = { lifeState: null, lifeEvidence: '', lifeConfidence: 0 };
      if (barHealth !== null && (vitals.health === null || Math.abs(barHealth - vitals.health) <= 5)) {
        life = { lifeState: 'alive', lifeEvidence: 'Active segmented health bar beside the player heart icon.', lifeConfidence: 85 };
      } else if (barHealth === null) {
        const revive = await readReviveHud(input, this.worker);
        if (revive) life = revive;
        else {
          const prompts = await cropRegion(input, [0.23, 0.68, 0.77, 0.30], 1160);
          await this.worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
          try {
            const promptText = await this.worker.recognize(prompts, {}, { blocks: true });
            life = readLifePrompt(promptText.data);
          } finally { await this.worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE }); }
        }
      }
      // A disagreement between digits and bar must not become numeric evidence.
      const reliable = barHealth === null || vitals.health === null || Math.abs(barHealth - vitals.health) <= 5;
      const zone = scanScene ? { hotZoneMeters: ['downed', 'redeploy'].includes(life.lifeState) ? null : await readHotZone(input, this.worker) } : {};
      return { status: 'read', health: reliable ? vitals.health : null, armor: reliable ? vitals.armor : null, barHealth: reliable ? barHealth : null, ...life, ...zone, combatBanner, confidence, text: ocr.text.trim(), hudStartY: 0.65, redPixelBlobs: redBlobs(pixels.data, pixels.info.width, pixels.info.height, pixels.info.channels), latencyMs: Math.round(performance.now() - start), evidence: 'Sprite HUD reads include the segmented heart bar, numeric status strip, life prompts and unverified red minimap components.' };
    } finally { this.busy = false; }
  }
  async close() { await Promise.all([this.worker?.terminate(), this.bannerWorker?.terminate()]); }
}
