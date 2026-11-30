import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir, startTestApp, api } from '../helpers/env.mjs';

createTempDataDir('agenda-voice-caps-');
const app = await startTestApp();

test.after(async () => { await app.close(); });

test('voz: capabilities refleja el flag sin abrir sockets', async () => {
  const off = await api(app.base, 'GET', '/api/voice/capabilities');
  assert.equal(off.status, 200);
  assert.equal(off.json.feature, 'off');
  assert.equal(off.json.transport, 'websocket');
  assert.equal(off.json.capabilities.bargeIn, true);
  assert.equal(off.json.capabilities.stt, 'whisper');

  await api(app.base, 'POST', '/api/features/voice_realtime', { mode: 'on' });
  try {
    const on = await api(app.base, 'GET', '/api/voice/capabilities');
    assert.equal(on.json.feature, 'on');
    const metrics = await api(app.base, 'GET', '/api/voice/metrics');
    assert.equal(metrics.status, 200);
    assert.equal(metrics.json.ok, true);
    assert.ok(Number.isFinite(metrics.json.turns));
  } finally {
    await api(app.base, 'POST', '/api/features/voice_realtime', { mode: 'off' });
  }
});
