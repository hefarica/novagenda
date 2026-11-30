/**
 * Tests del cerebro compartido, delegación batch, memoria por agente y
 * navegación interna (t69).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir, importLib, startTestApp, api } from '../helpers/env.mjs';

createTempDataDir('agenda-brain-');
const store = (await importLib('lib/store.mjs')).store;
const app = await startTestApp();

test.after(async () => { await app.close(); });

test('contexto compartido: perfil, memoria, agenda, tareas, 24 perfiles e integraciones sin secretos', async () => {
  const res = await api(app.base, 'GET', '/api/agents/context');
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.equal(res.json.ok, true);
  assert.equal(res.json.sharedBy, 24);
  assert.equal(res.json.counts.organizationMembers, 24);
  assert.equal(res.json.context.organization.count, 24);
  assert.ok(res.json.context.owner.preferredName);
  assert.ok(Array.isArray(res.json.context.agenda.today));
  assert.ok(Array.isArray(res.json.context.agenda.week));
  assert.ok(Array.isArray(res.json.context.tasks.open));
  assert.ok(res.json.context.integrations && res.json.context.integrations.google);
  assert.ok(res.json.context.text.length <= 4000);
  const second = await api(app.base, 'GET', '/api/agents/context');
  assert.equal(second.json.digest, res.json.digest);
  const serialized = JSON.stringify(res.json);
  assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(serialized));
  assert.ok(!/"token"\s*:\s*"[^"]+"/.test(serialized));
  assert.equal(res.json.noSecrets, true);
});

test('delegación batch: 3 órdenes, límite 2, una falla no cancela y comparten snapshot', async () => {
  const beforeJobs = await api(app.base, 'GET', '/api/studio/jobs');
  const orders = [
    { agent: 'Backend', type: 'code', brief: 'Implementar un endpoint de salud para el servicio' },
    { agent: 'Frontend', type: 'presentation', brief: 'Preparar la presentación de resultados del trimestre' },
    { agent: 'NoExiste', type: 'document', brief: 'Documento que no debe romper el lote' }
  ];
  const res = await api(app.base, 'POST', '/api/agents/delegate/batch', {
    orders, limit: 2, idempotencyKey: 'batch-test-1'
  });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(res.json.ok, true);
  assert.equal(res.json.status, 'batch_completed');
  assert.equal(res.json.count, 3);
  assert.equal(res.json.failed, 1);
  assert.equal(res.json.results.length, 3);
  assert.equal(res.json.results[0].ok, true);
  assert.equal(res.json.results[1].ok, true);
  assert.equal(res.json.results[2].ok, false);
  assert.equal(res.json.results[2].status, 'no_agent');
  assert.equal(res.json.results[0].order, 1);
  assert.equal(res.json.results[1].order, 2);
  assert.equal(res.json.results[0].agentId, 'backend');
  assert.equal(res.json.results[1].agentId, 'frontend');
  const digests = new Set(res.json.results.map((row) => row.contextDigest));
  assert.equal(digests.size, 1);
  assert.equal(res.json.contextDigest, res.json.results[0].contextDigest);
  assert.equal(res.json.results[0].context.organization.count, 24);
  assert.equal(res.json.results[2].context.organization.count, 24);
  const afterJobs = await api(app.base, 'GET', '/api/studio/jobs');
  assert.ok(afterJobs.json.items.length >= beforeJobs.json.items.length + 2);

  const duplicated = await api(app.base, 'POST', '/api/agents/delegate/batch', {
    orders, limit: 2, idempotencyKey: 'batch-test-1'
  });
  assert.equal(duplicated.status, 200);
  assert.equal(duplicated.json.idempotent, true);
  assert.equal(duplicated.json.batchId, res.json.batchId);
});

test('delegación simple también adjunta contexto y permite lote por /delegate', async () => {
  const simple = await api(app.base, 'POST', '/api/agents/delegate', {
    agent: 'Backend', type: 'task', brief: 'Revisar el endpoint de salud', deadline: '2026-12-15'
  });
  assert.equal(simple.status, 200, simple.text.slice(0, 300));
  assert.equal(simple.json.ok, true);
  assert.ok(simple.json.context);
  assert.equal(simple.json.context.organization.count, 24);
  const batchAlias = await api(app.base, 'POST', '/api/agents/delegate', {
    order: undefined,
    orders: [{ agent: 'Data', type: 'research', brief: 'Analizar la calidad de los datos del último mes' }],
    limit: 1,
    idempotencyKey: 'batch-alias-1'
  });
  assert.equal(batchAlias.status, 200, batchAlias.text.slice(0, 300));
  assert.equal(batchAlias.json.count, 1);
  assert.equal(batchAlias.json.results[0].agentId, 'data');
});

test('memoria por agente: agentId/agentName/order consultables y Owner preservado', async () => {
  const backend = await api(app.base, 'GET', '/api/agents/interactions?agentId=backend');
  assert.equal(backend.status, 200);
  assert.ok(backend.json.total >= 1);
  const row = backend.json.items.find((item) => item.agentId === 'backend');
  assert.ok(row);
  assert.equal(row.agentName, 'Backend');
  assert.ok(row.order >= 1);
  assert.match(row.contextDigest || '', /^CTX-/);

  const interactions = await importLib('lib/memory/interactions.mjs');
  await interactions.captureInteraction({
    channel: 'web', userId: 'owner-test', text: 'Mensaje del Owner', reply: 'Respuesta del Owner'
  });
  const owner = await api(app.base, 'GET', '/api/agents/interactions?ownerOnly=1');
  assert.ok(owner.json.total >= 1);
  assert.ok(owner.json.items.every((item) => item.agentId === 'owner'));

  const stats = await api(app.base, 'GET', '/api/agents/interactions/stats');
  assert.ok(stats.json.total >= backend.json.total);
  assert.ok(stats.json.byAgent.backend >= 1);
  assert.ok(stats.json.byAgent.owner >= 1);

  const memory = await importLib('lib/agent/memory.mjs');
  const key = memory.conversationKey('web', 'agent-memory-test');
  await memory.saveConversation(key, {
    messages: [{ role: 'user', content: 'hola', at: new Date().toISOString() }],
    agentId: 'backend', agentName: 'Backend'
  });
  const agentConversations = memory.listAgentConversations('backend');
  assert.ok(agentConversations.some((item) => item.agentId === 'backend' && item.agentName === 'Backend'));
});

test('navegación interna: vistas registradas, vista actual y sin efectos', async () => {
  const jobsBefore = await api(app.base, 'GET', '/api/studio/jobs');
  const current0 = await api(app.base, 'GET', '/api/agents/context/current');
  assert.equal(current0.status, 200);
  assert.ok(current0.json.view);
  const nav = await api(app.base, 'POST', '/api/agents/context/view', { view: 'agenda' });
  assert.equal(nav.status, 200, nav.text.slice(0, 300));
  assert.equal(nav.json.view, 'agenda');
  assert.equal(nav.json.path, '#agenda');
  assert.equal(nav.json.effects, false);
  const current = await api(app.base, 'GET', '/api/agents/context/current');
  assert.equal(current.json.view, 'agenda');
  const nav2 = await api(app.base, 'POST', '/api/agents/navigate', { path: '#memory' });
  assert.equal(nav2.status, 200);
  assert.equal(nav2.json.view, 'memory');
  const unknown = await api(app.base, 'POST', '/api/agents/context/view', { view: 'no-existe' });
  assert.equal(unknown.status, 400);
  const jobsAfter = await api(app.base, 'GET', '/api/studio/jobs');
  assert.equal(jobsAfter.json.items.length, jobsBefore.json.items.length);

  const schema = await importLib('lib/agent/schema.mjs');
  assert.equal(schema.normalizeAction('ir_a_vista'), 'navegar');
  const tools = await importLib('lib/agent/tools.mjs');
  const result = await tools.runTool('navegar', { view: 'tasks' }, { data: store.get(), settings: store.get().settings || {}, timezone: 'America/Bogota', channel: 'web' });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
  assert.equal(result.actions[0].type, 'navigate');
  assert.equal(result.actions[0].view, 'tasks');
  assert.equal(result.effects, false);
  const currentAfter = await api(app.base, 'GET', '/api/agents/context/current');
  assert.equal(currentAfter.json.view, 'tasks');
});

test('agente conversacional recibe el contexto compartido y Jarvis queda en el historial', async () => {
  const chat = await api(app.base, 'POST', '/api/agent/chat', {
    text: 'hola', channel: 'web', userId: 'brain-test'
  });
  assert.equal(chat.status, 200, chat.text.slice(0, 300));
  assert.match(chat.json.contextDigest || '', /^CTX-/);
  const jarvis = await api(app.base, 'GET', '/api/agents/interactions?agentId=jarvis');
  assert.ok(jarvis.json.total >= 1);
  assert.equal(jarvis.json.items[0].agentName, 'Jarvis');
});
