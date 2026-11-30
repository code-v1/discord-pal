import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config } from '../src/config.js';
import { options } from '../src/cli.js';
import { Providers, validateDecision, validateObservation } from '../src/providers.js';
import { quietReason, replay } from '../src/pipeline.js';
import { probe, run, ffmpeg } from '../src/media.js';
import { makeFixture } from '../scripts/fixture.js';
import { fixtureEnv, fixtureProvider } from './fixture-provider.js';
import { discoverGateways } from '../src/gateways.js';
import { HudTracker, normalizeHud } from '../src/hud.js';

test('HUD tracking uses readable values and separates damage, healing, and score changes', () => {
  const tracker = new HudTracker(30);
  const observe = (time, values) => tracker.observe({ kind: 'none', hud: values }, time, time + 100);
  const scores = red => ({ blue: 0, red, green: 0 });
  observe(0, { health: 92, armor: 95, scores: scores(16), zoneController: 'Valkyra' });
  observe(1, { health: 92, armor: 95, scores: scores(16), zoneController: 'Valkyra' });
  const hit = observe(20, { health: 53, armor: 89, scores: scores(17), zoneController: 'Valkyra' });
  assert.deepEqual(hit.events.map(event => event.kind), ['heavy_damage']);
  assert.equal(hit.events[0].sourceTime, 120);
  assert.equal(hit.hud.hotZoneMeters, null);
  assert.deepEqual(observe(21, { health: 53, armor: 89, scores: scores(17) }).events.map(event => event.kind), ['score_advanced']);
  assert.deepEqual(observe(30, { health: 53, armor: 89, scores: scores(17) }).events.map(event => event.kind), ['score_summary']);
  const healing = { health: 53, armor: 89, bandages: 6, scores: scores(17), cue: 'healing', cueEvidence: 'HEALING SELF and a visible progress ring' };
  assert.deepEqual(observe(37, healing).events.map(event => event.kind), ['healing_started']);
  assert.deepEqual(observe(38, healing).events, []);
  assert.deepEqual(observe(39, { ...healing, health: 78 }).events.map(event => event.kind), ['health_recovered']);
  assert.equal(normalizeHud({ health: '53', armor: 135, hotZoneMeters: 100.5 }).health, null);
  assert.equal(normalizeHud({ health: 0 }).health, 0);
});

test('critical damage, empty armor, zone milestones and separate kill confirmations have distinct events', () => {
  const tracker = new HudTracker();
  const none = { kind: 'none' };
  tracker.observe({ ...none, hud: { health: 53, armor: 25, insideHotZone: false, insideHotZoneEvidence: 'OUTSIDE HOT ZONE' } }, 0, 0);
  const danger = tracker.observe({ ...none, hud: { health: 15, armor: 0, insideHotZone: false, insideHotZoneEvidence: 'OUTSIDE HOT ZONE' } }, 1, 1);
  assert.deepEqual(danger.events.map(event => event.kind), ['critical_hit', 'critical_health', 'armor_depleted']);
  const entry = tracker.observe({ ...none, hud: { health: 15, armor: 0, insideHotZone: true, insideHotZoneEvidence: 'ENTERED HOT ZONE' } }, 2, 2);
  assert.deepEqual(entry.events.map(event => event.kind), ['hot_zone_entered']);
  const kill = { kind: 'confirmed_elimination', confidence: 0.99, eventKey: 'generic-confirmation', evidence: 'Player kill notification' };
  tracker.observe(kill, 3, 3);
  tracker.observe({ ...kill, eventKey: 'model reworded the key' }, 4, 4);
  tracker.observe(none, 5, 5);
  tracker.observe(kill, 10, 10);
  assert.equal(tracker.confirmedKills, 2);
});

test('a team FOB and an HZ distance marker cannot establish Hot Zone entry', () => {
  const fob = normalizeHud({ insideHotZone: true, insideHotZoneEvidence: 'Player icon is inside the green team FOB outline', hotZoneMeters: 100, hotZoneEvidence: '100M near rifle ammo' });
  assert.equal(fob.insideHotZone, null);
  assert.equal(fob.hotZoneMeters, null);
  const marker = normalizeHud({ insideHotZone: true, insideHotZoneEvidence: '178 m above the yellow HZ icon', hotZoneMeters: 178, hotZoneEvidence: '178 m above the yellow HZ icon' });
  assert.equal(marker.insideHotZone, null);
  assert.equal(marker.hotZoneMeters, 178);
  assert.equal(normalizeHud({ hotZoneMeters: 17, hotZoneEvidence: '178 m on the HZ marker' }).hotZoneMeters, null);
  assert.equal(normalizeHud({ insideHotZone: true, insideHotZoneEvidence: 'OUTSIDE HOT ZONE' }).insideHotZone, null);
});

test('growing kill stacks count new eliminations while persisting and shrinking stacks stay quiet', () => {
  const tracker = new HudTracker();
  const observe = (time, count) => tracker.observe({ kind: 'confirmed_elimination', confidence: 0.99, eventKey: `reward-${count}`, evidence: `${count} centered skulls`, eliminationCount: count }, time, time);
  assert.equal(observe(0, 1).events.length, 1);
  assert.equal(observe(1, 1).events.length, 0);
  assert.equal(observe(2, 3).events.length, 1);
  assert.equal(tracker.confirmedKills, 3);
  assert.equal(observe(3, 2).events.length, 0);
  assert.equal(observe(4, 3).events.length, 0);
  assert.equal(observe(5, 4).events.length, 1);
  assert.equal(tracker.confirmedKills, 4);
});

test('live context distinguishes redeploy, respawn, confirmed zone presence and team-safe contacts', () => {
  const tracker = new HudTracker();
  const observe = (time, hud, playerTeam = null) => tracker.observe({ kind: 'none', playerTeam, hud }, time, time);
  assert.ok(observe(0, { lifeState: 'redeploy', lifeEvidence: 'REDEPLOY spawn selection map' }).events.some(event => event.kind === 'redeploy'));
  assert.equal(observe(1, { lifeState: 'redeploy', lifeEvidence: 'REDEPLOY spawn selection map' }).events.length, 0);
  assert.ok(observe(2, { lifeState: 'alive', lifeEvidence: 'Active first-person weapon view' }).events.some(event => event.kind === 'respawned'));
  const presence = { insideHotZone: true, insideHotZoneEvidence: 'active CONTROL ZONE PRESENCE indicator displaying a current reward' };
  observe(3, presence);
  assert.ok(observe(4, presence).events.some(event => event.kind === 'hot_zone_presence'));
  const contacts = { redContacts: 2, redContactsNearby: true, redContactsEvidence: 'Two red circular minimap pips close to player arrow' };
  observe(5, contacts, 'red');
  assert.equal(observe(6, contacts, 'red').events.length, 0);
  assert.equal(observe(7, contacts).events.length, 0);
  assert.ok(observe(8, contacts, 'blue').events.some(event => event.kind === 'nearby_red_contacts'));
  assert.equal(observe(9, contacts, 'blue').events.length, 0);
  assert.equal(normalizeHud({ insideHotZone: true, insideHotZoneEvidence: 'old CONTROL ZONE PRESENCE reward in stack' }).insideHotZone, null);
});

test('Hot Zone distance milestones require two nearby readings on each side', () => {
  const tracker = new HudTracker();
  const observe = (time, meters) => tracker.observe({ kind: 'none', hud: { hotZoneMeters: meters, hotZoneEvidence: `${meters} m above the yellow HZ icon` } }, time, time);
  assert.equal(observe(0, 260).hud.hotZoneMeters, null);
  assert.equal(observe(1, 257).hud.hotZoneMeters, 257);
  const outlier = observe(2, 57);
  assert.equal(outlier.hud.hotZoneMeters, null);
  assert.deepEqual(outlier.events, []);
  assert.deepEqual(observe(3, 252).events, []);
  assert.deepEqual(observe(4, 249).events, []);
  assert.deepEqual(observe(5, 244).events.map(event => event.kind), ['hot_zone_distance']);
  assert.deepEqual(observe(6, 241).events, []);
});

test('gateway discovery rejects ambiguous or unsafe connections and selects the named Inworld connector', () => {
  assert.equal(discoverGateways({connections:[]}).services.GEMINI.status,'missing');
  assert.equal(discoverGateways({connections:[{provider:'gemini',id:'one'},{provider:'gemini',id:'two'}]}).services.GEMINI.status,'ambiguous');
  assert.throws(()=>discoverGateways({connections:[{provider:'gemini',gateway_base_url:'https://elsewhere.example/gateway'}]}),/Unexpected/);
  const result=discoverGateways({connections:[{provider:'gemini',id:'conn_g'},{provider:'custom_api',name:'unrelated',id:'conn_other'},{provider:'custom_api',name:'discord-pal-inworld',id:'conn_voice'}]});
  assert.equal(result.endpoints.GEMINI.base,'https://api.sprites.dev/v1/gateway/gemini/conn_g');
  assert.equal(result.services.INWORLD.connectionId,'conn_voice');
  assert.equal(validateObservation({kind:'confirmed_elimination',eventKey:'confirmation:reward',evidence:'Centered player kill confirmation',summary:'A player elimination is confirmed.',confidence:.9}).kind,'confirmed_elimination');
});

test('configuration fails clearly and gateway mode never sends local provider keys', async () => {
  assert.throws(() => config({}), /Missing configuration: OPENROUTER_GATEWAY_URL/);
  assert.throws(() => config({ ...fixtureEnv(), GEMINI_GATEWAY_URL: 'https://elsewhere.example/v1/gateway/a/b' }), /gateway base URL/);
  assert.throws(() => config({ ...fixtureEnv(), GEMINI_GATEWAY_URL: 'https://secret@api.sprites.dev/v1/gateway/a/b' }), /gateway base URL/);
  const settings = config({ ...fixtureEnv(), GEMINI_API_KEY: 'DO-NOT-SEND', ANTHROPIC_API_KEY: 'DO-NOT-SEND' });
  assert.ok(Object.values(settings.endpoints).every(e => Object.keys(e.headers).length === 0));
  assert.equal(config({ ...fixtureEnv(), ANTHROPIC_GATEWAY_URL: '' }, 'gemini').writer, 'gemini');
  const direct = config({ PAL_BACKEND: 'native', PAL_TRANSPORT: 'direct', GEMINI_API_KEY: 'google', JEV_API_KEY: 'jev', ANTHROPIC_API_KEY: 'claude', INWORLD_API_KEY: 'YWJjOmRlZg==', INWORLD_VOICE_ID: 'Ashley' });
  assert.equal(direct.endpoints.INWORLD.headers.Authorization, 'Basic YWJjOmRlZg==');
  assert.equal(direct.endpoints.JEV.headers.Authorization, 'Bearer jev');
  assert.equal(direct.endpoints.GEMINI.headers['x-goog-api-key'], 'google');
});

test('OpenRouter uses one credential and discovers a scoped custom connector without native keys', () => {
  const direct=config({PAL_TRANSPORT:'direct',OPENROUTER_API_KEY:'test-key'});
  assert.deepEqual(Object.keys(direct.endpoints),['OPENROUTER']);
  assert.equal(direct.endpoints.OPENROUTER.headers.Authorization,'Bearer test-key');
  assert.equal(direct.haikuModel,'anthropic/claude-haiku-5.5');
  assert.equal(direct.jevModel,'typesafe/jev-1.14');
  assert.equal(direct.voice,'george');
  const inventory={connections:[{provider:'custom_api',name:'discord-pal-openrouter',base_api_url:'https://openrouter.ai',id:'conn_router'}]};
  const discovery=discoverGateways(inventory,'openrouter');
  assert.equal(discovery.services.OPENROUTER.status,'discovered');
  const listed=discoverGateways({connections:[{provider:'custom_api',display_name:'discord-pal-openrouter',gateway_base_url:'https://api.sprites.dev/v1/gateway/custom_api/conn_listed'}]},'openrouter');
  assert.equal(listed.services.OPENROUTER.connectionId,'conn_listed');
  const gateway=config({OPENROUTER_GATEWAY_URL:discovery.endpoints.OPENROUTER.base});
  assert.deepEqual(gateway.endpoints.OPENROUTER.headers,{});
  assert.equal(discoverGateways({connections:[...inventory.connections,{provider:'openrouter',id:'another'}]},'openrouter').services.OPENROUTER.status,'ambiguous');
});

test('all four OpenRouter stages render a replay using typed decisions and raw speech bytes', {timeout:30000}, async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'pal-openrouter-'));
  const input=await makeFixture(path.join(dir,'input'));
  const nativeSettings=config(fixtureEnv());
  const legacy=fixtureProvider(nativeSettings);
  const settings=config({OPENROUTER_GATEWAY_URL:'https://api.sprites.dev/v1/gateway/custom_api/conn_router'});
  const requests=[];
  const provider=new Providers(settings,async(url,init)=>{
    assert.ok(url.startsWith(settings.endpoints.OPENROUTER.base+'/api/v1/'));
    assert.equal(init.headers.Authorization,undefined);
    assert.equal(init.headers['x-api-key'],undefined);
    const body=JSON.parse(init.body);requests.push({url,body});
    let response;
    if(url.endsWith('/systemone')) {
      assert.equal(body.model,'typesafe/jev-1.14');
      assert.equal(body.questions.reaction.type,'choice');
      return legacy.fetcher(nativeSettings.endpoints.JEV.base+'/v1/systemone',init);
    }
    if(url.endsWith('/audio/speech')) {
      assert.equal(body.model,'elevenlabs/eleven-flash-v2.5');assert.equal(body.voice,'george');assert.equal(body.response_format,'mp3');
      const r=await legacy.fetcher(nativeSettings.endpoints.INWORLD.base+'/tts/v1/voice',{...init,body:JSON.stringify({text:body.input,modelId:'inworld-tts-2-flash',audioConfig:{audioEncoding:'MP3'}})});
      return new Response(Buffer.from((await r.json()).audioContent,'base64'),{headers:{'Content-Type':'audio/mpeg'}});
    }
    assert.ok(url.endsWith('/chat/completions'));
    if(body.model==='google/gemini-3.8-flash') {
      assert.equal(body.response_format.json_schema.strict,true);
      const parts=body.messages[0].content.map(p=>p.type==='text'?{text:p.text}:{inlineData:{mimeType:'image/jpeg',data:p.image_url.url.split(',')[1]}});
      const r=await legacy.fetcher(nativeSettings.endpoints.GEMINI.base+'/v1beta/models/gemini:generateContent',{...init,body:JSON.stringify({generationConfig:{responseMimeType:'application/json'},contents:[{parts}]})});
      response=(await r.json()).candidates[0].content.parts[0].text;
    } else {
      assert.equal(body.model,'anthropic/claude-haiku-5.5');
      const r=await legacy.fetcher(nativeSettings.endpoints.ANTHROPIC.base+'/v1/messages',{...init,body:JSON.stringify({messages:[body.messages.find(m=>m.role==='user')]})});
      response=(await r.json()).content[0].text;
    }
    return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content:response}}]}));
  });
  const result=await replay({input,start:0,duration:32,sample:4,cooldown:20,maxReactions:3,out:path.join(dir,'result')},provider,{fixture:true,log:()=>{}});
  assert.equal(result.backend,'openrouter');
  assert.deepEqual(result.calls,{OPENROUTER:14});
  assert.deepEqual(result.stages,{vision:8,judgment:2,dialogue:2,speech:2});
  assert.deepEqual(result.reactions.map(r=>r.playAt),[4.35,24.35]);
  assert.equal((await probe(path.join(dir,'result','replay.mp4'))).audio,true);
  assert.equal(requests.length,14);
  const errorProvider=new Providers(settings,async()=>new Response(JSON.stringify({error:{message:'private error'}}),{headers:{'Content-Type':'application/json'}}));
  await assert.rejects(errorProvider.speak('Test'),/JSON instead of speech/);
  await assert.rejects(errorProvider.write({}),/did not complete/);
});

test('bounds prevent accidental long or unbounded provider runs', () => {
  assert.throws(() => options(['--input','a.mp4','--duration','301']), /duration/);
  assert.throws(() => options(['--input','a.mp4','--duration','200','--sample','1']), /120 frames/);
  assert.equal(options(['--input', 'a.mp4', '--duration', '10', '--sample', '0.2']).sample, 0.2);
  assert.throws(() => options(['--input','a.mp4','--max-reactions','1.5']), /integer/);
  assert.throws(() => options(['--input','a.mp4','--start','NaN']), /start/);
  assert.throws(() => options(['--input','a.mp4','--unknown']), /Unknown option/);
});

test('documented CLI loads .env from the working directory and doctor makes no requests', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pal-env-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(PAL_|GEMINI_|JEV_|ANTHROPIC_|INWORLD_)/.test(key)) delete env[key];
  await writeFile(path.join(dir,'.env'),Object.entries(fixtureEnv()).filter(([key])=>key!=='PAL_TEST_FIXTURE').map(([key,value])=>`${key}=${value}`).join('\n'));
  const result = spawnSync(process.execPath,[path.resolve('src/cli.js'),'--doctor'],{cwd:dir,env,encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/Configuration valid: sprite, writer=haiku/);
  assert.match(result.stdout,/No provider calls made/);
  assert.ok(!result.stdout.includes('conn_fixture'));
});

test('typed results fail closed and upstream errors do not expose credentials', async () => {
  assert.throws(() => validateDecision({ type:'choice',choice:'speak',confidence:1,probabilities:{speak:1} }), /invalid typed/);
  assert.throws(() => validateObservation({ kind:'redeploy',eventKey:'x',evidence:'',summary:'x',confidence:.99 }), /evidence/);
  const p = new Providers(config(fixtureEnv()), async () => new Response('SECRET-RAW-BODY', {status:403}));
  await assert.rejects(p.judge({}), error => error.message.includes('JEV HTTP 403') && !error.message.includes('SECRET'));
  const invalid = new Providers(config(fixtureEnv()), async () => new Response('not JSON'));
  await assert.rejects(invalid.judge({}), /invalid JSON/);
});

test('repeat, persistent screen, uncertainty, cooldown, overlap and speech cap are quiet', () => {
  const o = {kind:'redeploy',eventKey:'same',confidence:.99};
  const state = {seen:new Set(),lastKind:'none',lastSpoke:-Infinity,audioEnd:-Infinity,reactions:[]};
  const opts={cooldown:20,maxReactions:3};
  assert.equal(quietReason(o,24,state,opts,10),null);
  assert.equal(quietReason({...o,confidence:.4},24,state,opts,10),'uncertain');
  assert.equal(quietReason(o,24,{...state,seen:new Set(['same'])},opts,10),'duplicate');
  assert.equal(quietReason(o,24,{...state,lastKind:'redeploy'},opts,10),'persistent-screen');
  assert.equal(quietReason(o,24,{...state,lastSpoke:12},opts,10),'cooldown');
  assert.equal(quietReason(o,24,{...state,audioEnd:24},opts,10),'cooldown');
  assert.equal(quietReason(o,24,{...state,reactions:[1,2,3]},opts,10),'reaction-limit');
  assert.equal(quietReason(o,24,state,opts,2),'excerpt-ending');
  assert.equal(quietReason({...o,kind:'objective',eventKey:'B'},24,{...state,lastKind:'objective'},opts,10),null);
});

test('normal CLI renders audible scheduled reactions; cached Gemini audition and quiet run work', {timeout:120000}, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'discord-pal-'));
  const input = await makeFixture(path.join(dir,'input'));
  const out=path.join(dir,'haiku');
  const result=spawnSync(process.execPath,['src/cli.js','--input',input,'--duration','32','--out',out],{env:{...process.env,...fixtureEnv()},encoding:'utf8',windowsHide:true,timeout:60000});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/CONTROLLED FIXTURE/);
  const manifest=JSON.parse(await readFile(path.join(out,'manifest.json'),'utf8'));
  assert.equal(manifest.status,'complete');
  assert.equal(manifest.fixture,true);
  assert.equal(manifest.samples.length,8);
  assert.deepEqual(manifest.calls,{GEMINI:8,JEV:2,ANTHROPIC:2,INWORLD:2});
  assert.deepEqual(manifest.reactions.map(r=>r.playAt),[4.35,24.35]);
  assert.equal(manifest.samples[2].result,'duplicate');
  assert.equal(manifest.samples[7].result,'duplicate');
  const media=await probe(path.join(out,'replay.mp4'));
  assert.equal(media.audio,true); assert.equal(media.video,true); assert.ok(Math.abs(media.duration-32)<.15);
  const captions=await readFile(path.join(out,'reactions.srt'),'utf8');
  assert.match(captions,/00:00:04,350/); assert.match(captions,/00:00:24,350/);
  // Measure the encoded mixed audio: speech windows must have greater energy than quiet gameplay.
  const rms=async(start)=>{
    const wav=path.join(dir,`window-${start}.wav`);
    await run(ffmpeg,['-v','error','-n','-ss',String(start),'-i',path.join(out,'replay.mp4'),'-t','2','-vn','-ac','1','-ar','16000','-c:a','pcm_s16le',wav]);
    const b=await readFile(wav); let sum=0,n=0;
    const data=b.indexOf(Buffer.from('data')); const offset=data+8;
    for(let i=offset;i+1<b.length;i+=2){sum+=b.readInt16LE(i)**2;n++;}
    return Math.sqrt(sum/n);
  };
  const quietEnergy=await rms(1);
  assert.ok(await rms(4.5)>quietEnergy*2,'first spoken reaction must be audible at the scheduled time');
  assert.ok(await rms(24.5)>quietEnergy*2,'second spoken reaction must be audible at the scheduled time');
  const settings=config(fixtureEnv(),'gemini');
  const records=[];
  const audition=await replay({input,start:0,duration:32,sample:4,cooldown:20,maxReactions:3,out:path.join(dir,'gemini'),observations:path.join(out,'observations.json')},fixtureProvider(settings,{records}),{fixture:true,log:()=>{}});
  assert.equal(audition.cachedObservations,true);
  assert.deepEqual(audition.calls,{GEMINI:2,JEV:2,ANTHROPIC:0,INWORLD:2});
  assert.ok(records.every(r=>!('Authorization' in r.headers) && !('x-api-key' in r.headers) && !('x-goog-api-key' in r.headers)));
  assert.equal(records.find(r=>r.service==='INWORLD').body.voiceId,'fixture-local-voice');
  const silent=await replay({input,start:0,duration:32,sample:4,cooldown:20,maxReactions:3,out:path.join(dir,'quiet')},fixtureProvider(config(fixtureEnv()),{forceQuiet:true}),{fixture:true,log:()=>{}});
  assert.equal(silent.reactions.length,0); assert.equal(silent.calls.ANTHROPIC,0); assert.equal(silent.calls.INWORLD,0);
  assert.equal((await probe(path.join(dir,'quiet','replay.mp4'))).audio,true);
  await assert.rejects(replay({input,start:0,duration:32,sample:4,cooldown:20,maxReactions:3,out},fixtureProvider(settings),{fixture:true,log:()=>{}}),/already exists/);
  const badCache=path.join(dir,'wrong.json');
  await writeFile(badCache,JSON.stringify({version:1,clipHash:'wrong'}));
  await assert.rejects(replay({input,start:0,duration:4,sample:4,cooldown:20,maxReactions:3,out:path.join(dir,'bad-cache'),observations:badCache},fixtureProvider(settings),{fixture:true,log:()=>{}}),/do not match/);
});

test('video without original audio still produces a valid silent replay', {timeout:30000}, async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'pal-silent-'));
  const input=path.join(dir,'input.mp4');
  await run(ffmpeg,['-v','error','-n','-f','lavfi','-i','color=c=blue:s=320x180:d=6:r=10','-an','-c:v','libx264','-pix_fmt','yuv420p',input]);
  const result=await replay({input,start:1,duration:4,sample:4,cooldown:20,maxReactions:3,out:path.join(dir,'result')},fixtureProvider(config(fixtureEnv()),{forceQuiet:true}),{fixture:true,log:()=>{}});
  assert.equal(result.samples[0].sourceTime,1);
  assert.equal((await probe(path.join(dir,'result','replay.mp4'))).audio,false);
});
