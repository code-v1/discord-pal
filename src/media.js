import { spawn } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

export const ffmpeg = process.env.FFMPEG_PATH || ffmpegStatic;
export const ffprobe = process.env.FFPROBE_PATH || ffprobeStatic.path;
export function run(binary, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => { stdout += b; });
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-4000); });
    child.on('error', () => reject(new Error('Media tool unavailable; run npm install or set FFMPEG_PATH and FFPROBE_PATH')));
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`Media tool failed (${code}): ${stderr}`)));
  });
}
export async function probe(file) {
  const info = JSON.parse(await run(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]));
  const duration = Number(info.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Media has no valid duration');
  return { duration, video: info.streams.some(s => s.codec_type === 'video'), audio: info.streams.some(s => s.codec_type === 'audio') };
}
export async function excerpt(input, out, start, duration) {
  await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-ss', String(start), '-i', input, '-t', String(duration), '-map', '0:v:0', '-map', '0:a:0?', '-vf', "scale=w='min(1280,iw)':h=-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', out]);
}
export async function frames(clip, dir, times) {
  await mkdir(dir, { recursive: true });
  const result = [];
  for (let i = 0; i < times.length; i++) {
    const file = path.join(dir, `${String(i).padStart(4, '0')}.jpg`);
    await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-ss', String(times[i]), '-i', clip, '-frames:v', '1', '-vf', "scale=w='min(960,iw)':h=-2", '-q:v', '4', file]);
    result.push(file);
  }
  return result;
}
export async function hudFrames(clip, dir, times) {
  await mkdir(dir, { recursive: true });
  const filter = '[0:v]split[left][right];[left]crop=iw*0.24:ih*0.30:0:ih*0.70,scale=480:-2[l];[right]crop=iw*0.24:ih*0.30:iw*0.76:ih*0.70,scale=480:-2[r];[l][r]hstack[hud]';
  const result = [];
  for (const [index, time] of times.entries()) {
    const file = path.join(dir, `${String(index).padStart(4, '0')}.jpg`);
    const seek = time === 0 ? [] : ['-ss', String(time)];
    await run(ffmpeg, ['-v', 'error', '-nostdin', '-n', ...seek, '-i', clip, '-filter_complex', filter, '-map', '[hud]', '-frames:v', '1', '-q:v', '2', file]);
    result.push(file);
  }
  return result;
}
export async function mix(clip, output, reactions, duration) {
  const info = await probe(clip);
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-i', clip];
  for (const r of reactions) args.push('-i', r.audioPath);
  const graph = [];
  const labels = [];
  if (info.audio) { graph.push('[0:a]volume=0.65[game]'); labels.push('[game]'); }
  reactions.forEach((r, i) => { graph.push(`[${i + 1}:a]adelay=${Math.round(r.playAt * 1000)}:all=1[r${i}]`); labels.push(`[r${i}]`); });
  if (labels.length) {
    graph.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0,alimiter=limit=0.95,apad,atrim=duration=${duration}[mixed]`);
    args.push('-filter_complex', graph.join(';'), '-map', '0:v:0', '-map', '[mixed]', '-c:a', 'aac');
  } else args.push('-map', '0:v:0', '-an');
  args.push('-c:v', 'copy', '-t', String(duration), '-movflags', '+faststart', output);
  await run(ffmpeg, args);
}
