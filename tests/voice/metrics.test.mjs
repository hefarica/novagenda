import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceMetrics, percentile } from '../../lib/voice/metrics.mjs';

test('métricas de voz: latencias, barge-in y percentiles', () => {
  let now = 1_000;
  const metrics = new VoiceMetrics({ now: () => now });
  metrics.begin('t1', { mode: 'on' });
  now += 100; metrics.mark('t1', 'asr');
  now += 150; metrics.mark('t1', 'ttft');
  now += 50; metrics.mark('t1', 'tts');
  now += 200; metrics.bargeIn('t1');
  now += 50; metrics.end('t1', { reason: 'complete' });
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.turns, 1);
  assert.equal(snapshot.bargeIns, 1);
  assert.equal(snapshot.ttfaP50, 100);
  assert.equal(snapshot.ttftP50, 250);
  assert.equal(snapshot.totalP50, 550);
  assert.equal(percentile([1, 2, 3, 4], 95), 4);
});
