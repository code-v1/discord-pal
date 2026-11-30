import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ffmpeg, run } from '../src/media.js';

// A deliberately crude, generated pixel fixture. Labels are rendered using an original
// 5x7 bitmap alphabet so this runs without fonts, a browser, or image dependencies.
const alphabet = {
  A:['01110','10001','10001','11111','10001','10001','10001'], C:['01111','10000','10000','10000','10000','10000','01111'],
  D:['11110','10001','10001','10001','10001','10001','11110'], E:['11111','10000','10000','11110','10000','10000','11111'],
  F:['11111','10000','10000','11110','10000','10000','10000'], I:['11111','00100','00100','00100','00100','00100','11111'],
  G:['01111','10000','10000','10111','10001','10001','01111'], H:['10001','10001','10001','11111','10001','10001','10001'],
  L:['10000','10000','10000','10000','10000','10000','11111'], M:['10001','11011','10101','10101','10001','10001','10001'],
  N:['10001','11001','11001','10101','10011','10011','10001'], O:['01110','10001','10001','10001','10001','10001','01110'],
  P:['11110','10001','10001','11110','10000','10000','10000'], R:['11110','10001','10001','11110','10100','10010','10001'],
  S:['01111','10000','10000','01110','00001','00001','11110'], T:['11111','00100','00100','00100','00100','00100','00100'],
  U:['10001','10001','10001','10001','10001','10001','01110'], V:['10001','10001','10001','10001','10001','01010','00100'],
  X:['10001','10001','01010','00100','01010','10001','10001'], Y:['10001','10001','01010','00100','00100','00100','00100']
};
function frame(title, color) {
  const w=640, h=360, b=Buffer.alloc(w*h*3);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) { const i=(y*w+x)*3; b[i]=color[0]; b[i+1]=color[1]+Math.floor(y/20); b[i+2]=color[2]; }
  const text=(s, y, scale)=> { let x=25; for(const ch of s) { const glyph=alphabet[ch]; if(glyph) glyph.forEach((row,gy)=>[...row].forEach((v,gx)=>{ if(v==='1')for(let dy=0;dy<scale;dy++)for(let dx=0;dx<scale;dx++){const i=(((y+gy*scale+dy)*w)+(x+gx*scale+dx))*3;b.fill(230,i,i+3);} })); x+=scale*6; } };
  text('SYNTHETIC FIXTURE',25,3); text(title,150,6); text('NO REAL GAME',300,3);
  return Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`),b]);
}
export async function makeFixture(dir) {
  await mkdir(dir,{recursive:true});
  const names=['PLAY','REDEPLOY','PLAY','VICTORY'];
  for(let i=0;i<names.length;i++) await writeFile(path.join(dir,`scene-${i}.ppm`),frame(names[i],i===1?[55,25,30]:i===3?[20,60,40]:[20,30,55]));
  const video=path.join(dir,'synthetic.mp4');
  const args=['-hide_banner','-loglevel','error','-nostdin','-n'];
  const lengths=[4,8,12,8];
  for(let i=0;i<names.length;i++)args.push('-loop','1','-framerate','10','-t',String(lengths[i]),'-i',path.join(dir,`scene-${i}.ppm`));
  args.push('-f','lavfi','-i','sine=frequency=180:sample_rate=48000:duration=32','-filter_complex','[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v];[4:a]volume=0.06[a]','-map','[v]','-map','[a]','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-t','32',video);
  await run(ffmpeg,args); return video;
}
