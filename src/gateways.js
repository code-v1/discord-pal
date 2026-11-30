const mapping = { GEMINI: 'gemini', JEV: 'typesafe', ANTHROPIC: 'anthropic', INWORLD: 'custom_api' };
export function discoverGateways(data, backend = 'native') {
  if (!Array.isArray(data?.connections)) throw new Error('Sprite discovery returned no connections array');
  const endpoints = {}, services = {};
  for (const [service, expectedProvider] of Object.entries(backend === 'openrouter' ? { OPENROUTER: 'openrouter' } : mapping)) {
    const matches = data.connections.filter(c => (c.provider === expectedProvider && (service !== 'INWORLD' || c.name === 'discord-pal-inworld' || c.display_name === 'discord-pal-inworld' || c.base_api_url === 'https://api.inworld.ai')) || (service === 'OPENROUTER' && c.provider === 'custom_api' && (c.name === 'discord-pal-openrouter' || c.display_name === 'discord-pal-openrouter') && (!c.base_api_url || c.base_api_url === 'https://openrouter.ai')));
    if (matches.length !== 1) { services[service] = { status: matches.length ? 'ambiguous' : 'missing', provider: expectedProvider, setupUrl: `https://fly.io/dashboard/e-t/sprites/connectors/new?type=${expectedProvider}` }; continue; }
    const c = matches[0];
    const provider = c.provider;
    const base = c.gateway_base_url || (c.id ? `https://api.sprites.dev/v1/gateway/${provider}/${c.id}` : '');
    let url;
    try { url = new URL(base); } catch { throw new Error(`Invalid ${service} gateway discovery`); }
    if (url.origin !== 'https://api.sprites.dev' || !new RegExp(`^/v1/gateway/${provider}/[^/]+/?$`).test(url.pathname) || url.username || url.password || url.search || url.hash) throw new Error(`Unexpected ${service} gateway URL`);
    endpoints[service] = { base: url.href.replace(/\/$/, ''), headers: {} };
    services[service] = { status: 'discovered', provider, connectionId: c.id || url.pathname.split('/').filter(Boolean).at(-1) };
  }
  return { endpoints, services };
}
