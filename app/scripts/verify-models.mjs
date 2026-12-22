import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

// Only used by verify-desktop, whose userData, project and SDK home are disposable.
export async function verifyModels({ evaluate, until, screenshot }) {
  const requests = [];
  const server = createServer((req, response) => {
    requests.push(`${req.method} ${req.url}`);
    const valid = req.url === '/v1/models' && req.headers.authorization === 'Bearer isolated-model-test';
    response.writeHead(valid ? 200 : 403, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ data: [
      { id: 'vendor/alpha-latest', context_length: 196608, max_output_tokens: 4096 },
      { id: 'vendor/beta', metadata: { context_window: 200000 } },
      { id: 'vendor/opaque', max_tokens: 5000 },
    ] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const input = {
      name: '本机测试服务', api: 'openai-completions', apiKey: 'isolated-model-test',
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      models: [{ id: 'vendor/alpha-latest', name: 'Alpha', reasoning: true },
        { id: 'vendor/beta', name: 'Beta' }, { id: 'vendor/opaque', name: 'Opaque' }],
    };
    const provider = await evaluate(`piAgent.createCustomProvider(${JSON.stringify(input)})`);
    const id = JSON.stringify(provider.id);
    const ref = JSON.stringify(`${provider.id}/vendor/alpha-latest`);
    await until(() => evaluate(`piAgent.getModelContextWindowSettings().then(x=>x.models[${ref}]?.contextSource==='provider')`));
    const config = await evaluate(`piAgent.getProviderModelConfiguration(${id})`);
    const byId = Object.fromEntries(config.models.map(model => [model.id, model]));
    assert.equal(byId['vendor/alpha-latest'].maxTokens, 4096);
    assert.equal(byId['vendor/alpha-latest'].contextWindow, 196608);
    assert.equal(byId['vendor/beta'].contextWindow, 200000);
    assert.equal(byId['vendor/opaque'].contextSource, 'fallback');
    await evaluate('window._pi.openSettings("models")');
    await until(() => evaluate(`!!document.querySelector('[data-provider-id="${provider.id}"]')`));
    await evaluate('window._pi.closeSettings(); window._pi.openModelPicker()');
    await until(() => evaluate(`document.querySelector('[data-select=${ref}] .mp-capacity')?.textContent==='192K'`));
    assert.equal(await evaluate(`document.querySelector('#mp-list [data-select$="/vendor/opaque"] .mp-capacity').textContent`), '未知');
    await evaluate(`document.querySelector('[data-select=${ref}]').click()`);
    await until(() => evaluate(`piAgent.getState('test').then(s=>s?.contextUsage?.contextWindow===196608)`));
    const state = await evaluate(`piAgent.getState('test')`);
    assert.equal(state.modelRef, JSON.parse(ref));
    await evaluate('window._pi.openModelPicker()');
    await until(() => evaluate(`document.querySelector('#mp-list .current .mp-capacity')?.textContent==='192K'`));
    await evaluate('Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getComputedTiming()?.endTime < 600).map(a=>a.finished)).then(()=>true)');
    await screenshot('model-picker');
    await evaluate('window._pi.closeModelPicker()');
    assert.deepEqual(requests, ['GET /v1/models']);
    console.log('PASS: single loopback discovery, model configuration, picker, SDK 196608 context, no generation');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
