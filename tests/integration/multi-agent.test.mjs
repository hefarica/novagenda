import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir, startTestApp, api } from '../helpers/env.mjs';

createTempDataDir('agenda-multi-agent-');
const app = await startTestApp();

test.after(async () => { await app.close(); });

const EXAMPLE = 'Programar como tarea llamar a Doña Benigna para Proyecto Terranova con plazo máximo del martes 3 de noviembre de 2026';

async function setMode(mode) {
  const res = await api(app.base, 'POST', '/api/features/multi_agent', { mode });
  assert.equal(res.status, 200, res.text.slice(0, 300));
}

test('preview multiagente: dry-run, tarea correcta y traza sin escritura', async () => {
  const res = await api(app.base, 'POST', '/api/agents/team/preview', { text: EXAMPLE });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(res.json.dryRun, true);
  assert.equal(res.json.result.intent.action, 'crear_tarea');
  assert.equal(res.json.result.intent.args.due, '2026-11-03');
  assert.equal(res.json.result.intent.args.priority, 'P1');
  assert.ok(res.json.result.trace.length >= 4);
  assert.doesNotMatch(res.json.result.reply, /No entendí la instrucción/);
});

test('orchestrate exige feature on y respeta dry-run', async () => {
  await setMode('off');
  const off = await api(app.base, 'POST', '/api/agents/team/orchestrate', { text: EXAMPLE });
  assert.equal(off.status, 403, off.text.slice(0, 300));
  assert.equal(off.json.code, 'FEATURE_OFF');

  await setMode('on');
  const on = await api(app.base, 'POST', '/api/agents/team/orchestrate', { text: EXAMPLE, dryRun: true });
  assert.equal(on.status, 200, on.text.slice(0, 400));
  assert.equal(on.json.mode, 'on');
  assert.equal(on.json.dryRun, true);
  assert.equal(on.json.result.intent.action, 'crear_tarea');
  await setMode('off');
});

test('shadow conserva el chat y adjunta la traza del equipo', async () => {
  await setMode('shadow');
  const res = await api(app.base, 'POST', '/api/agent/command', {
    text: 'programar como tarea revisar el contrato de prueba',
    channel: 'web',
    userId: 'multi-agent-shadow'
  });
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.ok(Array.isArray(res.json.meta?.teamTrace));
  assert.ok(res.json.meta.teamTrace.length >= 2);
  await setMode('off');
});
