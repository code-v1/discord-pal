import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { options } from '../src/cli.js';
import { discoverGateways } from '../src/gateways.js';
import { Providers } from '../src/providers.js';
import { replay } from '../src/pipeline.js';
import { frames, hudFrames, probe } from '../src/media.js';
import { modelSettings } from '../src/config.js';

async function main() {
  if (process.env.PAL_TEST_FIXTURE) throw new Error('Connected acceptance run refuses PAL_TEST_FIXTURE');
  const opts = options(process.argv.slice(2));
  if(!['haiku','gemini'].includes(opts.writer))throw new Error('--writer must be haiku or gemini');
  if (opts.help || opts.doctor || opts.observations) throw new Error('Use --input and replay options. Connected acceptance refuses cached observations and fixtures.');
  const dir=path.resolve(`artifacts/connector-check-${Date.now()}`);
  await mkdir(dir,{recursive:true});
  const report={status:'checking',services:{},providerCalls:{},acceptance:'not-started'};
  const save=()=>writeFile(path.join(dir,'report.json'),JSON.stringify(report,null,2));
  let res;
  try { res=await fetch('https://api.sprites.dev/v1/gateway/list',{signal:AbortSignal.timeout(15000),redirect:'error'}); } catch { throw new Error('Sprite gateway discovery failed. Run this command inside the authorized Sprite.'); }
  if(!res.ok)throw new Error(`Gateway discovery HTTP ${res.status}. Run inside the authorized Sprite.`);
  const selectedModels=modelSettings(process.env,opts.writer);
  const discovery=discoverGateways(await res.json(),selectedModels.backend);
  const {endpoints}=discovery;
  report.connections=discovery.services;
  report.backend=selectedModels.backend;
  const routes={VISION:'GEMINI',JUDGMENT:'JEV',DIALOGUE:opts.writer==='gemini'?'GEMINI':'ANTHROPIC',SPEECH:'INWORLD'};
  const services=Object.fromEntries(Object.entries(routes).map(([stage,native])=>[stage,{...discovery.services[selectedModels.backend==='openrouter'?'OPENROUTER':native]}]));
  report.services=services;
  const settings={...selectedModels,mode:'sprite',endpoints};
  const provider=new Providers(settings);
  const checks={
    VISION: async () => {
      const input = path.resolve(opts.input);
      if (!(await probe(input)).video) throw new Error('Input has no video');
      const [[frame], [detail]] = await Promise.all([
        frames(input, path.join(dir, 'vision-check'), [0]),
        hudFrames(input, path.join(dir, 'vision-hud'), [0])
      ]);
      return provider.observe(frame, null, { sourceTime: 0, previous: null, recentReactions: [] }, detail);
    },
    JUDGMENT:()=>provider.judge({observation:{kind:'none',evidence:'No notable event observed',summary:'Routine movement only',confidence:1},recentReactions:[]}),
    DIALOGUE:()=>provider.write({purpose:'Provider connectivity check only; not an observation from the acceptance video',observation:{kind:'objective',evidence:'A fictional test objective has been captured',summary:'An objective was captured'},recentReactions:[]}),
    SPEECH:async()=>{const bytes=await provider.speak('Voice check.');const file=path.join(dir,'speech-check.mp3');await writeFile(file,bytes);const info=await probe(file);if(!info.audio)throw new Error('Speech provider returned undecodable audio');return {audioFile:'speech-check.mp3',duration:info.duration,voice:settings.voice,model:settings.ttsModel};}
  };
  for(const service of Object.keys(services)) {
    if(!endpoints[selectedModels.backend==='openrouter'?'OPENROUTER':routes[service]]){console.log(`${service}: ${services[service].status} — add its key in the Fly connector dashboard`);continue;}
    try { services[service].result=await checks[service]();services[service].status='verified';console.log(`${service}: real request verified`); }
    catch(error){services[service].status='failed';services[service].error=error.message;console.log(`${service}: ${error.message}`);}
    report.providerCalls={...provider.calls};await save();
  }
  const required=Object.keys(routes);
  if(required.some(s=>services[s].status!=='verified')){report.status='needs-provider-setup';report.providerCalls={...provider.calls};await save();console.log(`Setup report: ${path.join(dir,'report.json')}`);process.exitCode=2;return;}
  // Acceptance gets fresh provider state and observes the entire requested excerpt again.
  // No diagnostic result, manually chosen event, line or timestamp enters the replay.
  const automatic=new Providers(settings);
  report.acceptance='running';await save();
  try { const result=await replay(opts,automatic);report.status='complete';report.acceptance={output:path.resolve(opts.out,'replay.mp4'),reactions:result.reactions.length,calls:result.calls}; }
  catch(error){report.status='acceptance-failed';report.acceptance={error:error.message,calls:automatic.calls};throw error;}
  finally{await save();}
  console.log(`Provider verification report: ${path.join(dir,'report.json')}`);
}
main().catch(error=>{console.error(`Connected replay failed: ${error.message}`);process.exitCode=1;});
