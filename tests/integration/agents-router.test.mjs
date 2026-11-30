/**
 * Tests del router de agentes (t63): resolución, delegación, fechas límite,
 * Gmail sin scope y ausencia de doble reserva.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { addDaysKey, dateKeyOfIso } from '../../lib/agenda/time.mjs';
import { createTempDataDir, importLib, startTestApp, api } from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('agenda-agents-');
const store = (await importLib('lib/store.mjs')).store;
const app = await startTestApp();

test.after(async () => { await app.close(); });

const today = dateKeyOfIso(new Date().toISOString(), 'America/Bogota');

test('GET /api/agents lista los 24 perfiles con disponibilidad y carga', async () => {
  assert.ok(DATA_DIR);
  const res = await api(app.base, 'GET', '/api/agents');
  assert.equal(res.status, 200, res.text.slice(0, 300));
  assert.equal(res.json.count, 24);
  assert.ok(Array.isArray(res.json.items));
  assert.ok(res.json.items.every((item) => typeof item.free === 'boolean' && Array.isArray(item.capabilities)));
});

test('delegación explícita: presentación → Studio job con agentId/teamId', async () => {
  const res = await api(app.base, 'POST', '/api/agents/delegate', {
    agent: 'Backend',
    type: 'presentation',
    brief: 'Preparar una presentación ejecutiva del roadmap de integraciones'
  });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(res.json.ok, true, res.text.slice(0, 400));
  assert.equal(res.json.action, 'studio_job');
  assert.equal(res.json.agent.id, 'backend');
  assert.ok(res.json.job?.id);
  assert.equal(res.json.job.agentId, 'backend');
  assert.ok(res.json.job.teamId);
  assert.equal(res.json.requiresApproval, false);
});

test('agente libre + capacidad: dos peticiones simultáneas no reservan el mismo agente', async () => {
  const [a, b] = await Promise.all([
    api(app.base, 'POST', '/api/agents/delegate', {
      agent: 'cualquier agente libre', type: 'document',
      brief: 'Redactar el informe de cierre del trimestre con evidencias'
    }),
    api(app.base, 'POST', '/api/agents/delegate', {
      agent: 'el que esté libre', type: 'presentation',
      brief: 'Armar la presentación de resultados para la junta'
    })
  ]);
  assert.equal(a.status, 200, a.text.slice(0, 300));
  assert.equal(b.status, 200, b.text.slice(0, 300));
  assert.equal(a.json.ok, true, a.text.slice(0, 300));
  assert.equal(b.json.ok, true, b.text.slice(0, 300));
  assert.notEqual(a.json.agent.id, b.json.agent.id);
});

test('sin agente: responde qué falta, sin crear job', async () => {
  const before = await api(app.base, 'GET', '/api/studio/jobs');
  const res = await api(app.base, 'POST', '/api/agents/delegate', {
    agent: 'NoExiste',
    brief: 'Documento de prueba',
    type: 'document'
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.status, 'no_agent');
  assert.ok(res.json.message);
  assert.equal(res.json.job, undefined);
  const after = await api(app.base, 'GET', '/api/studio/jobs');
  assert.equal(after.json.items.length, before.json.items.length);
});

test('tarea: dueDate antes del deadline, nunca después ni en el pasado', async () => {
  const deadline = addDaysKey(today, 7);
  const res = await api(app.base, 'POST', '/api/agents/delegate', {
    agent: 'Planner',
    type: 'task',
    brief: 'Preparar la propuesta comercial y enviarla al comité',
    deadline
  });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(res.json.ok, true, res.text.slice(0, 400));
  assert.equal(res.json.action, 'task');
  assert.match(res.json.task.id, /^TK-\d+$/);
  assert.ok(res.json.dueDate <= deadline);
  assert.ok(res.json.dueDate >= today);
  assert.ok(res.json.assumption.includes('2 días hábiles'));
  assert.ok(!res.json.dueDate || res.json.dueDate <= res.json.deadline);
});

test('correo sin Gmail read scope: needs_connection, sin contenido inventado', async () => {
  const before = await api(app.base, 'GET', '/api/studio/jobs');
  const res = await api(app.base, 'POST', '/api/agents/delegate', {
    agent: 'Specification',
    type: 'email',
    brief: 'Responder el correo de Ana sobre el contrato'
  });
  assert.equal(res.status, 200, res.text.slice(0, 400));
  assert.equal(res.json.ok, false);
  assert.equal(res.json.status, 'needs_connection');
  assert.equal(res.json.reason, 'gmail-read-scope-required');
  assert.equal(res.json.job, undefined);
  assert.equal(res.json.task, undefined);
  assert.equal(res.json.body, undefined);
  assert.equal(res.json.subject, undefined);
  const after = await api(app.base, 'GET', '/api/studio/jobs');
  assert.equal(after.json.items.length, before.json.items.length);
});

test('schema/tools: asignar_agente se normaliza y delegar_agente ejecuta sin envíos', async () => {
  const schema = await importLib('lib/agent/schema.mjs');
  assert.equal(schema.normalizeAction('asignar_agente'), 'delegar_agente');
  assert.equal(schema.normalizeAction('delegar_agente'), 'delegar_agente');
  assert.ok(schema.ACTION_CATALOG.delegar_agente);
  const intent = schema.validateIntent({
    action: 'asignar_agente',
    args: { agent: 'Backend', brief: 'Implementar un endpoint de salud', type: 'code' }
  }, { text: 'asigna al backend un endpoint de salud', todayKey: today, timezone: 'America/Bogota' });
  assert.equal(intent.action, 'delegar_agente');
  assert.equal(intent.args.agent, 'Backend');
  const tools = await importLib('lib/agent/tools.mjs');
  const result = await tools.runTool('delegar_agente', {
    agent: 'Backend', brief: 'Implementar un endpoint de salud', type: 'code'
  }, { data: store.get(), settings: store.get().settings || {}, timezone: 'America/Bogota', channel: 'web' });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
  assert.equal(result.actions[0].type, 'studio_job');
  assert.equal(result.requiresApproval, false);
});
