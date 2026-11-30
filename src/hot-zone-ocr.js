import sharp from 'sharp';
import { PSM } from 'tesseract.js';

// Find the small gold ring in the normalized 720p view, then check the HZ
// letters and the distance line immediately above it at the same scale.
const probes = [[0, -8], [5, -6], [8, 0], [5, 6], [0, 8], [-5, 6], [-8, 0], [-5, -6]];

export function findZoneRings(pixels, width, height) {
  const gold = new Uint8Array(width * height);
  for (let y = 25; y < height * .74; y++) {
    for (let x = 5; x < width - 5; x++) {
      const i = y * width + x;
      const r = pixels[i * 3], g = pixels[i * 3 + 1], b = pixels[i * 3 + 2];
      if (r < 105 || g < 95 || r < g * .98 || r > g * 1.32 || g - b < 9) continue;
      const dark = Math.min(pixels[(i - 2) * 3 + 1], pixels[(i + 2) * 3 + 1], pixels[(i - 2 * width) * 3 + 1], pixels[(i + 2 * width) * 3 + 1]);
      gold[i] = g - dark >= 37 ? 1 : 0;
    }
  }
  const nearby = (x, y) => {
    const i = y * width + x;
    return gold[i] || gold[i - 1] || gold[i + 1] || gold[i - width] || gold[i + width];
  };
  const candidates = [];
  for (let y = 34; y < height * .72; y++) {
    for (let x = 24; x < width - 24; x++) {
      if (!nearby(x, y) || !nearby(x - 8, y) || !nearby(x + 8, y)) continue;
      const ring = probes.reduce((count, [dx, dy]) => count + nearby(x + dx, y + dy), 0);
      if (ring < 6) continue;
      const outer = probes.reduce((count, [dx, dy]) => count + nearby(x + Math.round(dx * 1.65), y + Math.round(dy * 1.65)), 0);
      if (outer > 2) continue;
      candidates.push({ x, y, score: ring * 2 - outer });
    }
  }
  const picked = [];
  for (const point of candidates.sort((a, b) => b.score - a.score)) {
    if (picked.every(other => Math.abs(point.x - other.x) > 20 || Math.abs(point.y - other.y) > 20)) picked.push(point);
    if (picked.length >= 8) break;
  }
  return picked;
}

function recognizedLines(data) {
  return (data.blocks || []).flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines));
}

export async function readHotZone(input, worker) {
  const { data, info } = await sharp(input).resize({ height: 720 }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const rings = findZoneRings(data, info.width, info.height);
  if (!rings.length) return null;
  const region = (point, x, y, width, height) => sharp(data, { raw: info }).extract({
    left: point.x + x, top: point.y + y, width, height
  }).resize({ width: width * 5 }).greyscale().normalize().negate().png().toBuffer();
  await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE, user_defined_dpi: '150' });
  for (const point of rings.slice(0, 4)) {
    const distance = await worker.recognize(await region(point, -20, -21, 40, 12), {}, { blocks: true });
    const line = recognizedLines(distance.data).find(line => line.confidence >= 58 && /^\s*\d{1,4}\s*m\s*$/i.test(line.text));
    if (!line) continue;
    const label = await worker.recognize(await region(point, -6, -5, 12, 10), {}, { blocks: true });
    if (recognizedLines(label.data).some(line => /^\s*HZ\s*$/i.test(line.text))) return Number.parseInt(line.text, 10);
  }
  return null;
}
