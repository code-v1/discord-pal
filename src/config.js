const services = ['GEMINI', 'JEV', 'ANTHROPIC', 'INWORLD'];
export function modelSettings(env = process.env, writer = 'haiku') {
  const backend = env.PAL_BACKEND || 'openrouter';
  if (!['openrouter', 'native'].includes(backend)) throw new Error('PAL_BACKEND must be openrouter or native');
  const routed = backend === 'openrouter';
  return { backend, writer,
    geminiModel: env.GEMINI_MODEL || (routed ? 'google/gemini-3.8-flash' : 'gemini-3.8-flash'),
    haikuModel: (routed ? env.OPENROUTER_HAIKU_MODEL : env.ANTHROPIC_MODEL) || (routed ? 'anthropic/claude-haiku-5.5' : 'claude-haiku-5-5'),
    jevModel: env.JEV_MODEL || (routed ? 'typesafe/jev-1.14' : 'jev-latest'),
    voice: routed ? env.OPENROUTER_VOICE || 'george' : env.INWORLD_VOICE_ID,
    ttsModel: routed ? env.OPENROUTER_TTS_MODEL || 'elevenlabs/eleven-flash-v2.5' : 'inworld-tts-2-flash' };
}
export function config(env = process.env, writer = 'haiku') {
  if (!['haiku', 'gemini'].includes(writer)) throw new Error('--writer must be haiku or gemini');
  const mode = env.PAL_TRANSPORT || 'sprite';
  if (!['sprite', 'direct'].includes(mode)) throw new Error('PAL_TRANSPORT must be sprite or direct');
  const settings = modelSettings(env, writer);
  const required = settings.backend === 'openrouter' ? ['OPENROUTER'] : writer === 'haiku' ? services : services.filter(s => s !== 'ANTHROPIC');
  const endpoints = {};
  const missing = [];
  for (const service of required) {
    const variable = `${service}_${mode === 'sprite' ? 'GATEWAY_URL' : 'API_KEY'}`;
    if (!env[variable]) { missing.push(variable); continue; }
    if (mode === 'sprite') {
      let url;
      try { url = new URL(env[variable]); } catch { throw new Error(`${variable} must be a gateway base URL`); }
      if (url.origin !== 'https://api.sprites.dev' || !/^\/v1\/gateway\/[^/]+\/[^/]+\/?$/.test(url.pathname) || url.search || url.hash || url.username || url.password) {
        throw new Error(`${variable} must be the connector gateway base URL from the Sprite dashboard`);
      }
      endpoints[service] = { base: url.href.replace(/\/$/, ''), headers: {} };
    } else {
      const base = { OPENROUTER: 'https://openrouter.ai', GEMINI: 'https://generativelanguage.googleapis.com', JEV: 'https://api.typesafe.ai', ANTHROPIC: 'https://api.anthropic.com', INWORLD: 'https://api.inworld.ai' }[service];
      const key = env[variable];
      const headers = service === 'GEMINI' ? { 'x-goog-api-key': key } : service === 'ANTHROPIC' ? { 'x-api-key': key } : { Authorization: `${service === 'INWORLD' ? 'Basic' : 'Bearer'} ${key}` };
      endpoints[service] = { base, headers };
    }
  }
  if (settings.backend === 'native' && !env.INWORLD_VOICE_ID) missing.push('INWORLD_VOICE_ID');
  if (missing.length) throw new Error(`Missing configuration: ${missing.join(', ')}. Copy .env.example to .env; Sprite gateways must be called inside an authorized Sprite.`);
  return { ...settings, mode, endpoints };
}
