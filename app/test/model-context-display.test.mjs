import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelDirectory, formatModelContext, modelContextTitle } from '../renderer/model-context.js';

test('compact context label distinguishes exact capacities, estimates and unknowns', () => {
  for (const [contextWindow, label] of [[8192, '8K'], [128000, '128K'], [131072, '128K'], [200000, '200K'], [1000000, '1M'], [1048576, '1M'], [2000000, '2M']]) {
    const item = { contextWindow, contextSource: 'provider' };
    assert.equal(formatModelContext(item), label);
    assert.ok(modelContextTitle(item).includes(contextWindow.toLocaleString('zh-CN')));
  }
  assert.equal(formatModelContext({ contextWindow: 262144, contextSource: 'fallback' }), '未知');
  assert.equal(formatModelContext({ contextWindow: 1000000, contextSource: 'legacy' }), '≈1M');
  assert.equal(formatModelContext(null), '未知');
});

test('SDK catalog and user aliases stay separate when a background update overtakes a read', async () => {
  let finish;
  const store = createModelDirectory({ getModelContextWindowSettings: () => new Promise(resolve => { finish = resolve; }) },
    [{ id: 'a', models: ['gone', 'first'] }]);
  store.setCustom([{ id: 'c', models: ['vendor/model'], modelNames: { 'vendor/model': '别名' } }]);
  const pending = store.refresh();
  store.updateProvider({ providerId: 'a', models: { 'a/vendor/model': { name: 'Nested' }, 'a/first': {} } });
  finish({ models: { 'a/gone': {} } });
  await pending;
  assert.deepEqual(store.providers()[0].models, ['first', 'vendor/model']);
  assert.equal(store.providers()[1].modelNames['vendor/model'], '别名');
  assert.equal(store.context('a/vendor/model').name, 'Nested');
});

test('provider pushes merge with, rather than discard, an in-flight complete snapshot', async () => {
  let finish;
  let disabled;
  const store = createModelDirectory({
    getModelContextWindowSettings: ids => {
      disabled = ids;
      return new Promise(resolve => { finish = resolve; });
    },
  }, [{ id: 'a', models: ['one'] }, { id: 'b', models: ['two'] }], () => ['off']);
  const pending = store.refresh();
  store.updateProvider({ providerId: 'a', models: { 'a/one': { contextWindow: 777 } } });
  finish({ models: { 'a/one': { contextWindow: 111 }, 'b/two': { contextWindow: 200000 } } });
  await pending;
  assert.equal(store.context('a/one').contextWindow, 777);
  assert.equal(store.context('b/two').contextWindow, 200000);
  assert.deepEqual(disabled, ['off']);
});
