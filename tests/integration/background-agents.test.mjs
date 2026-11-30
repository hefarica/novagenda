/**
 * Tests de trabajos de agentes en segundo plano (t71).
 *
 * Cubre cola persistente, paralelismo con límite, aislamiento de errores,
 * idempotencia, estado visible, pausa y kill switch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  api, createTempDataDir, importLib, startTestApp
} from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('agenda-background-agents-');
const { store } = await importLib('lib/store.mjs');
const scheduler = await importLib('lib/workflows/scheduler.mjs');
const app = await startTestApp();

const ORDERS = [
  { brief: 'Preparar el acta de la reunión de producto', type: 'task', title: 'Acta de producto' },
  {}, // orden inválida: debe fallar aislada
  { brief: 'Investigar proveedores de respaldo', type: 'task', title: 'Proveedores' }
];

test.after(async () => {
  await app.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

async function reset() {
  await scheduler.waitForAgentWorker(30_000).catch(() => {});
  await store.reset();
  await scheduler.ensureSeededNow();
  delete process.env.FEATURES_KILLSWITCH;
}

test('cola: dos trabajos en paralelo con límite, error aislado y estado visible', async () => {
  await reset();
  const enqueued = await api(app.base, 'POST', '/api/workflows/agents/jobs', {
    orders: ORDERS,
    idempotencyKey: 'lote-paralelo-1',
    limit: 2
  });
  assert.equal(enqueued.status, 202, enqueued.text.slice(0, 500));
  assert.equal(enqueued.json.count, 3);
  assert.equal(enqueued.json.limit, 2);
  assert.equal(enqueued.json.worker?.started, true, JSON.stringify(enqueued.json.worker));

  const first = await scheduler.waitForAgentWorker(60_000);
  assert.ok(first, 'la primera tanda no terminó');
  assert.equal(first.processed, 2, 'debe procesar como máximo el límite configurado');
  assert.equal(first.limit, 2);
  assert.equal(first.results.length, 2);
  assert.ok(first.results.some((entry) => entry.ok === true), 'debe haber un trabajo válido');
  assert.ok(first.results.some((entry) => entry.ok === false), 'la orden inválida falla aislada');

  const statusAfterFirst = await api(app.base, 'GET', '/api/workflows/agents/status');
  assert.equal(statusAfterFirst.status, 200);
  assert.equal(statusAfterFirst.json.limit, 2);
  assert.equal(statusAfterFirst.json.counts.active, 1, 'queda una orden para la siguiente tanda');
  assert.ok(Object.keys(statusAfterFirst.json.lastByAgent).length >= 1);

  const run = await api(app.base, 'POST', '/api/workflows/agents/run', {});
  assert.equal(run.status, 200, run.text.slice(0, 300));
  const second = await scheduler.waitForAgentWorker(60_000);
  assert.ok(second);
  assert.equal(second.processed, 1);
  assert.equal(second.results[0].ok, true);

  const jobs = await api(app.base, 'GET', '/api/workflows/agents/jobs');
  assert.equal(jobs.status, 200);
  assert.equal(jobs.json.total, 3);
  assert.equal(jobs.json.counts.active, 0);
  assert.equal(jobs.json.counts.done, 2);
  assert.equal(jobs.json.counts.failed, 1);
  assert.ok(jobs.json.lastResults.length >= 3);
  assert.ok(jobs.json.lastByAgent && typeof jobs.json.lastByAgent === 'object');
});

test('idempotencia: repetir el mismo lote no duplica trabajos', async () => {
  const before = await api(app.base, 'GET', '/api/workflows/agents/jobs');
  const repeat = await api(app.base, 'POST', '/api/workflows/agents/jobs', {
    orders: ORDERS,
    idempotencyKey: 'lote-paralelo-1'
  });
  assert.equal(repeat.status, 202, repeat.text.slice(0, 300));
  assert.equal(repeat.json.count, 0);
  assert.equal(repeat.json.duplicates, 3);
  const after = await api(app.base, 'GET', '/api/workflows/agents/jobs');
  assert.equal(after.json.total, before.json.total);
});

test('pausa y kill switch: el worker no procesa y el estado lo muestra', async () => {
  await reset();
  const paused = await api(app.base, 'POST', '/api/workflows/agents/config', { paused: true, limit: 3 });
  assert.equal(paused.status, 200, paused.text.slice(0, 300));
  assert.equal(paused.json.status.paused, true);
  assert.equal(paused.json.status.limit, 3);

  const enqueued = await api(app.base, 'POST', '/api/workflows/agents/jobs', {
    orders: [{ brief: 'Trabajo mientras está pausado', type: 'task', title: 'Pausado' }],
    idempotencyKey: 'pausa-1'
  });
  assert.equal(enqueued.status, 202);
  const skipped = await api(app.base, 'POST', '/api/workflows/agents/run', {});
  assert.equal(skipped.status, 200);
  assert.equal(skipped.json.skipped, true);
  assert.equal(skipped.json.reason, 'agents-paused');
  const status = await api(app.base, 'GET', '/api/workflows/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.agentWorkers.paused, true);
  assert.equal(status.json.agentWorkers.pauseReason, 'agents-paused');

  process.env.FEATURES_KILLSWITCH = 'all';
  try {
    const kill = await api(app.base, 'POST', '/api/workflows/agents/run', {});
    assert.equal(kill.json.skipped, true);
    assert.equal(kill.json.reason, 'kill-switch');
    const killedStatus = await api(app.base, 'GET', '/api/workflows/agents');
    assert.equal(killedStatus.json.pauseReason, 'kill-switch');
  } finally {
    delete process.env.FEATURES_KILLSWITCH;
  }
  // Restaura la pausa para no afectar a otros ficheros de test.
  await api(app.base, 'POST', '/api/workflows/agents/config', { paused: false });
});
