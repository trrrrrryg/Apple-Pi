import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTurnMetricsDetail } from '../renderer/turn-metrics.js';

test('latency details include finite values, including zero, and omit missing values', () => {
  assert.equal(formatTurnMetricsDetail({ clientToHostMs: 0, localPrepMs: 12.6, connectMs: null, firstOutputMs: 40 }),
    '提交到主进程 0 ms\n本地准备 13 ms\n首输出总耗时 40 ms');
  assert.equal(formatTurnMetricsDetail({ connectMs: NaN }), '');
});
