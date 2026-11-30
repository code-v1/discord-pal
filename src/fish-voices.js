const voiceId = /^[a-f0-9]{32}$/i;
const catalog = 'https://api.fish.audio/model';

function voiceOption(model) {
  if (model?.type !== 'tts' || model.state !== 'trained' || model.visibility !== 'public' ||
      model.dmca_taken_down || typeof model._id !== 'string' || !voiceId.test(model._id) ||
      typeof model.title !== 'string' || !model.title.trim()) return null;
  return {
    id: model._id.toLowerCase(),
    name: model.title.trim().replace(/\s+/g, ' ').slice(0, 85),
    author: typeof model.author?.nickname === 'string' ? model.author.nickname.trim().replace(/\s+/g, ' ').slice(0, 60) : '',
    licensed: model.licensed === true
  };
}

export async function listFishVoices(query = '', { signal, fetcher = fetch, page = 1, pageSize = 20 } = {}) {
  const name = query.trim();
  const id = voiceId.test(name) ? name : /^https:\/\/fish\.audio\/(?:app\/)?m\/([a-f0-9]{32})\/?(?:[?#].*)?$/i.exec(name)?.[1];
  if (id && page > 1) return [];
  const params = new URLSearchParams({ page_size: String(pageSize), page_number: String(page), sort_by: 'score', ...(name ? { title: name.slice(0, 100) } : { language: 'en' }) });
  const timeout = AbortSignal.timeout(6000);
  const response = await fetcher(id ? catalog + '/' + id : catalog + '?' + params, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error'
  });
  if (id && response.status === 404) return [];
  if (!response.ok) throw new Error('Fish voice catalog request failed.');
  const data = await response.json();
  const models = id ? [data] : data.items;
  if (!Array.isArray(models)) throw new Error('Fish voice catalog returned invalid results.');
  return models.map(voiceOption).filter(Boolean);
}

export function spokenVoiceRequest(text) {
  const request = text.trim().replace(/[.!?]+$/, '');
  if (/^(?:what voices are trending|(?:show|list) (?:me )?(?:the )?(?:trending |popular )?voices)$/i.test(request)) return { action: 'browse' };
  if (/^(?:(?:can|could|would) you )?(?:please )?(?:reset (?:your|the) voice|use (?:your |the )?default voice)$/i.test(request)) return { action: 'reset' };
  const search = /^(?:(?:can|could|would) you )?(?:please )?(?:search for|find|look up|show me) (?:the |an? )?(.{1,85}?) voices?$/i.exec(request);
  if (search) return { action: 'find', name: search[1].trim() };
  const named = /^(?:(?:can|could|would) you )?(?:please )?(use|try|switch to|do you have|is there) (?:the |an? )?(.{1,85}?) voice(?: (?:available|for me))?$/i.exec(request);
  const change = /^(?:(?:can|could|would) you )?(?:please )?(?:change|switch) (?:your |the )?voice to (.{1,85})$/i.exec(request);
  if (change) return { action: 'switch', name: change[1].trim() };
  if (!named) return null;
  return { action: /^(?:do you have|is there)$/i.test(named[1]) ? 'find' : 'switch', name: named[2].trim() };
}
