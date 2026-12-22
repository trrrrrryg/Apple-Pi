import assert from 'node:assert/strict';
import test from 'node:test';
import { historyPage } from '../main/history-page.js';
import { historyTurnUsage } from '../renderer/turn-metrics.js';

test('IPC returns complete turns with original metrics while new messages arrive', () => {
  const items = Array.from({ length: 500 }, (_, i) => [
    { role: 'user', text: '问题 ' + i },
    { role: 'assistant', text: '答复', usage: { input: 10 + 3 * i, output: 2 } },
  ]).flat();
  const fullUsage = historyTurnUsage(items);
  let page = historyPage('one', items);
  assert.equal(page.messages.length, 50);
  assert.equal(page.omittedTurns, 475);
  assert.deepEqual(historyTurnUsage(page.messages, page.priorUsage), fullUsage.slice(475));
  assert.throws(() => historyPage('two', items, page.cursor), /历史已变化/);
  assert.throws(() => historyPage('one', items.slice(2), page.cursor), /历史已变化/);
  const copy = [...page.messages];
  const live = [...items, { role: 'user', text: 'new' }];
  while (page.hasMore) {
    page = historyPage('one', live, page.cursor);
    copy.unshift(...page.messages);
  }
  assert.deepEqual(copy, items);
});
