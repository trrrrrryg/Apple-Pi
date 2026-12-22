import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerGroups, filterGroups, pickerPosition, sameCatalog } from '../renderer/model-picker.js';

function source(overrides) {
  return {
    catalog: [
      { id: 'cloud', name: 'Cloud', models: ['chat', 'hidden'] },
      { id: 'MAGPIE', name: '喜鹊', models: ['chat', 'labs/v2/fast', 'chat'] },
      { id: 'inactive', name: '已停用', models: ['chat'] },
      { id: 'unknown', name: '未配置', models: ['chat'] },
    ],
    current: 'MAGPIE/labs/v2/fast',
    enabled: (id) => id !== 'inactive',
    configured: (id) => ['cloud', 'inactive'].includes(id),
    visible: (_, id) => id !== 'hidden',
    displayName: (_, id) => id === 'labs/v2/fast' ? '闪电 Fast' : 'Chat',
    ...overrides,
  };
}

test('current authenticated provider retained, model first, complete nested IDs, no duplicates', () => {
  const config = source();
  const { groups } = pickerGroups(config);
  assert.deepEqual(groups.map((group) => group.id), ['MAGPIE', 'cloud']);
  const all = groups.flatMap((group) => group.models);
  assert.deepEqual(all.map(({ ref }) => ref), ['MAGPIE/labs/v2/fast', 'MAGPIE/chat', 'cloud/chat']);
  assert.deepEqual(all.map((model) => model.selected), [true, false, false]);
  assert.equal(config.catalog[1].models[0], 'chat');
});

test('tokens match provider, name and full model ID across whitespace and case', () => {
  const { groups } = pickerGroups(source());
  for (const query of ['喜鹊 闪电', '  magpie  v2  ', 'MAGPIE/labs/v2/fast', 'ＦＡＳＴ', 'labs/v2']) {
    const matches = filterGroups(groups, query).flatMap((group) => group.models);
    assert.deepEqual(matches.map((item) => item.ref), ['MAGPIE/labs/v2/fast']);
  }
  assert.deepEqual(filterGroups(groups, 'no match'), []);
  assert.equal(filterGroups(groups, '  '), groups);
  assert.equal(filterGroups(groups, 'chat').length, 2);
});

test('disabled providers and hidden models stay hidden, even if selected', () => {
  assert.deepEqual(pickerGroups(source({ enabled: () => false })), { groups: [], eligible: 0 });
  assert.deepEqual(pickerGroups(source({ visible: () => false })), { groups: [], eligible: 2 });
  const inactive = pickerGroups(source({ current: 'inactive/chat' }));
  assert.deepEqual(inactive.groups.map(({ id }) => id), ['cloud']);
  assert.equal(inactive.groups[0].models[0].selected, false);
});

test('same model ID under multiple providers selects only its full reference', () => {
  const { groups } = pickerGroups(source({ current: 'MAGPIE/chat' }));
  assert.deepEqual(groups.flatMap((g) => g.models).filter((m) => m.selected).map((m) => m.ref), ['MAGPIE/chat']);
});

test('capacity synchronization only rebuilds list on actual changes', () => {
  const original = pickerGroups(source());
  assert.equal(sameCatalog(original, pickerGroups(source())), true);
  assert.equal(sameCatalog(original, pickerGroups(source({ displayName: () => '新名称' }))), false);
  assert.equal(sameCatalog(original, pickerGroups(source({ visible: () => true }))), false);
  assert.equal(sameCatalog(original, pickerGroups(source({ current: 'MAGPIE/chat' }))), false);
});

test('anchoring stays within the viewport across narrow windows and edge triggers', () => {
  for (const [width, height] of [[240, 190], [320, 440], [760, 480], [1280, 900]]) {
    for (const anchor of [{ left: -3, top: 0 }, { left: width - 10, top: height - 26 }]) {
      const panelWidth = Math.min(width - 20, 314);
      const { left, bottom, available } = pickerPosition({ width, height, anchor, panelWidth });
      assert.ok(left >= 10 && left + panelWidth <= width - 10);
      assert.ok(bottom >= 10 && available > 0 && available + bottom <= height - 10);
    }
  }
});
