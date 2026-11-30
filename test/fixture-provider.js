import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Providers } from '../src/providers.js';

export const fixtureLines = ['Redeploy time. The scenic route back.', 'Round won. Nice way to wrap it up.'];
export function fixtureProvider(settings, { records = [], forceQuiet = false } = {}) {
  const c = { ...settings, mode: 'controlled-fixture' };
  let frameIndex = 0;
  return new Providers(c, async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(init.method, 'POST');
    const service = Object.keys(settings.endpoints).find(k => url.startsWith(settings.endpoints[k].base));
    records.push({ service, url, body, headers: init.headers });
    let response;
    if (service === 'GEMINI') {
      if (body.generationConfig.responseMimeType) {
        const n = frameIndex++;
        // A controlled sequence, deliberately NOT visual recognition.
        const o = n === 1 || n === 2 ? { kind: 'redeploy', eventKey: 'redeploy:ready', evidence: 'REDEPLOY screen visible', summary: 'Player is on the redeploy screen.', confidence: 0.98 }
          : n >= 6 ? { kind: 'round_result', eventKey: 'result:victory', evidence: 'VICTORY is displayed', summary: 'Round won.', confidence: 0.99 }
          : { kind: 'none', eventKey: '', evidence: 'Ordinary synthetic movement', summary: 'No notable event.', confidence: 0.95 };
        assert.ok(body.contents[0].parts.some(p => p.inlineData?.mimeType === 'image/jpeg'));
        response = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(o) }] } }] };
      } else {
        const text = body.contents[0].parts[0].text;
        response = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: text.includes('Round won.') ? fixtureLines[1] : fixtureLines[0] }] } }] };
      }
    } else if (service === 'JEV') {
      assert.equal(body.questions.reaction.type, 'choice');
      assert.deepEqual(Object.keys(body.questions.reaction.criteria), ['speak', 'quiet']);
      response = { answers: { reaction: { type: 'choice', choice: forceQuiet ? 'quiet' : 'speak', confidence: 0.96, probabilities: { speak: forceQuiet ? 0.02 : 0.98, quiet: forceQuiet ? 0.98 : 0.02 } } } };
    } else if (service === 'ANTHROPIC') {
      const text = body.messages[0].content;
      response = { stop_reason: 'end_turn', content: [{ type: 'text', text: text.includes('Round won.') ? fixtureLines[1] : fixtureLines[0] }] };
    } else if (service === 'INWORLD') {
      assert.equal(body.modelId, 'inworld-tts-2-flash');
      assert.equal(body.audioConfig.audioEncoding, 'MP3');
      const index = fixtureLines.indexOf(body.text);
      assert.notEqual(index, -1);
      response = { audioContent: (await readFile(new URL(`./fixtures/line-${index + 1}.mp3`, import.meta.url))).toString('base64') };
    } else throw new Error('Unexpected fixture route');
    return new Response(JSON.stringify(response), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}
export function fixtureEnv(writer = 'haiku') {
  return { PAL_BACKEND: 'native', PAL_TRANSPORT: 'sprite', INWORLD_VOICE_ID: 'fixture-local-voice',
    GEMINI_GATEWAY_URL: 'https://api.sprites.dev/v1/gateway/google-gemini/conn_fixture_gemini',
    JEV_GATEWAY_URL: 'https://api.sprites.dev/v1/gateway/typesafe/conn_fixture_jev',
    ANTHROPIC_GATEWAY_URL: 'https://api.sprites.dev/v1/gateway/anthropic/conn_fixture_anthropic',
    INWORLD_GATEWAY_URL: 'https://api.sprites.dev/v1/gateway/custom/conn_fixture_inworld', PAL_TEST_FIXTURE: '1' };
}
