import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityData } from '../renderer/token-activity.js';

const row = (date, tokens, cost = 0, calls = 1, priced = 1) => ({ date, tokens, cost, calls, priced });
const iso = ms => new Date(ms).toISOString().slice(0, 10);

test('local periods, cross-year week and cost totals', () => {
  const now = new Date(2025, 0, 2, 0, 30);
  const days = [row('2024-12-30', 10, .1), row('2024-12-31', 20, .2), row('2025-01-01', 30, .3), row('2025-01-02', 40, .4, 2, 1), row('2025-01-03', 999, 9)];
  const current = activityData(days, 2025, now);
  assert.deepEqual(current.totals.map(x => x.tokens), [40, 30, 100, 70, 100]);
  assert.deepEqual(current.totals.map(x => x.calls), [2, 1, 5, 3, 5]);
  assert.deepEqual(current.totals.map(x => x.priced), [1, 1, 4, 2, 4]);
  assert.ok(Math.abs(current.totals[4].cost - 1) < 1e-10);
  assert.equal(current.weeks[0].tokens, 70);
  assert.equal(iso(current.weeks[0].start), '2025-01-01');
  const previous = activityData(days, 2024, now);
  assert.equal(previous.weeks.at(-1).tokens, 30);
  assert.equal(iso(previous.weeks.at(-1).last), '2024-12-31');
  assert.equal(previous.dates.length, 366);
});

test('empty data and leap day', () => {
  const empty = activityData([], 2024, new Date(2025, 0, 1));
  assert.equal(empty.dates.length, 366);
  assert.ok(empty.totals.every(x => x.tokens === 0 && x.cost === 0 && x.calls === 0 && x.priced === 0));
  const leap = activityData([row('2024-02-29', 7, .005)], 2024, new Date(2024, 1, 29, 23, 59));
  assert.equal(leap.dates.at(-1).tokens, 7);
  assert.equal(iso(leap.dates.at(-1).date), '2024-02-29');
  assert.equal(leap.totals[0].cost, .005);
});
