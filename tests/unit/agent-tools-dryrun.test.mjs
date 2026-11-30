import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTempDataDir, importLib } from '../helpers/env.mjs';

const dataDir = createTempDataDir('agenda-agent-tools-dryrun-');
process.env.STUDIO_WORKER = 'off';
const { store } = await importLib('lib/store.mjs');
const { runTool } = await importLib('lib/agent/tools.mjs');

test.after(async () => {
  await store.flush();
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.STUDIO_WORKER;
});

test('dryRun de borradores, delegación y navegación no escribe ni llama servicios externos', async (t) => {
  const before = structuredClone(store.get());
  let networkCalls = 0;
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    networkCalls += 1;
    throw new Error('Una simulación no debe llamar Gmail ni otro servicio');
  });
  t.mock.method(store, 'mutate', async () => {
    writes += 1;
    throw new Error('Una simulación no debe mutar el store');
  });
  const requests = [
    ['redactar_correo', { to: 'persona@example.test', subject: 'Asunto de prueba', body: 'Texto de prueba' }],
    ['responder_correo', { messageId: 'MAIL-UNIT-1', body: 'Respuesta de prueba' }],
    ['delegar_agente', { agent: 'jarvis', brief: 'Prepara el informe', title: 'Informe' }],
    ['navegar', { view: 'agenda' }]
  ];
  for (const [action, args] of requests) {
    const result = await runTool(action, args, { dryRun: true, channel: 'unit', userId: 'test' });
    assert.equal(result.ok, true, action);
    assert.equal(result.dryRun, true, action);
    assert.match(result.message, /^Simulación:/);
    assert.match(result.message, /No se realizó ningún cambio/);
    assert.equal(result.preview.action, action);
    assert.deepEqual(result.actions, [{ type: action, status: 'planned', dryRun: true }]);
    for (const key of ['draft', 'job', 'task', 'currentView']) assert.equal(result[key], undefined);
  }
  assert.equal(networkCalls, 0);
  assert.equal(writes, 0);
  assert.deepEqual(store.get(), before);
});
