/**
 * API del router de agentes (t63/t69).
 *
 *   GET  /api/agents                     lista perfiles con disponibilidad/carga
 *   POST /api/agents/delegate            delegación simple o lote
 *   POST /api/agents/delegate/batch      delegación por lote en paralelo
 *   GET  /api/agents/context             snapshot compartido + diagnóstico
 *   GET  /api/agents/context/current     vista actual del Owner
 *   POST /api/agents/context/view        registra la vista actual (sin efectos)
 *   GET  /api/agents/interactions        historial por agente
 *   GET  /api/agents/views               vistas internas registradas
 */
import {
  bodyOf, queryInt, queryString, respond, route
} from '../agenda/http.mjs';
import { isPlainObject, text } from '../validate.mjs';
import { ValidationError, HttpError } from '../http/errors.mjs';
import { store } from '../store.mjs';
import { getMode } from '../features/registry.mjs';
import { TeamOrchestrator } from '../agent/teamOrchestrator.mjs';
import { timezoneOf } from '../agenda/time.mjs';
import { delegateAgent, delegateBatch, listAgents } from '../agents/router.mjs';
import {
  buildSharedContext, getCurrentView, listViews, setCurrentView, summarizeContext
} from '../agents/context.mjs';
import { interactionStats, listInteractions } from '../memory/interactions.mjs';

export const name = 'agents-router';
export const priority = 120;

const DELEGATE_FIELDS = Object.freeze([
  'agent', 'agentId', 'brief', 'text', 'description', 'type', 'title', 'deadline', 'dueDate',
  'priority', 'consent', 'audience', 'style', 'slideCount', 'channel'
]);
const BATCH_FIELDS = Object.freeze(['orders', 'batch', 'limit', 'idempotencyKey']);
const VIEW_FIELDS = Object.freeze(['view', 'path', 'source']);
const TEAM_FIELDS = Object.freeze(['text', 'channel', 'userId', 'dryRun', 'includeGoogle']);

function bool(value, field) {
  if (value === undefined) return undefined;
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  throw new ValidationError(field, 'INVALID_TYPE', `${field} debe ser booleano.`);
}

function optionalText(value, field, max = 200) {
  if (value === undefined) return undefined;
  return text(value, { field, max, allowEmpty: true, required: false });
}

function assertFields(body, allowed) {
  if (!isPlainObject(body)) throw new ValidationError('body', 'INVALID_BODY', 'El cuerpo debe ser un objeto JSON.');
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new ValidationError(key, 'UNKNOWN_FIELD', `Campo no permitido: ${key}`);
  }
}

function parseDelegate(body) {
  assertFields(body, DELEGATE_FIELDS);
  const input = {
    agent: optionalText(body.agent, 'agent', 120),
    agentId: optionalText(body.agentId, 'agentId', 64),
    brief: optionalText(body.brief ?? body.text ?? body.description, 'brief', 6000),
    type: optionalText(body.type, 'type', 40),
    title: optionalText(body.title, 'title', 200),
    deadline: optionalText(body.deadline, 'deadline', 120),
    dueDate: optionalText(body.dueDate, 'dueDate', 120),
    priority: optionalText(body.priority, 'priority', 10),
    audience: optionalText(body.audience, 'audience', 200),
    style: optionalText(body.style, 'style', 80),
    consent: bool(body.consent, 'consent'),
    channel: optionalText(body.channel, 'channel', 40)
  };
  if (body.slideCount !== undefined) {
    const n = Number(body.slideCount);
    if (!Number.isInteger(n) || n < 1 || n > 60) throw new ValidationError('slideCount', 'INVALID_VALUE', 'slideCount debe ser un entero entre 1 y 60.');
    input.slideCount = n;
  }
  return input;
}

async function agentsGet(ctx) {
  const capability = queryString(ctx, 'capability', '');
  return respond(ctx, 200, { ok: true, ...listAgents(store.get(), { capability }) });
}

async function agentsDelegate(ctx) {
  const body = await bodyOf(ctx);
  assertFields(body, [...DELEGATE_FIELDS, ...BATCH_FIELDS]);
  if (Array.isArray(body.orders) || Array.isArray(body.batch)) {
    const orders = body.orders || body.batch;
    const limit = body.limit === undefined ? 4 : Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new ValidationError('limit', 'INVALID_VALUE', 'limit debe ser un entero entre 1 y 8.');
    if (orders.length > 50) throw new ValidationError('orders', 'TOO_LONG', 'orders admite como máximo 50 órdenes.');
    const parsed = orders.map((order, index) => {
      if (!isPlainObject(order)) throw new ValidationError(`orders[${index}]`, 'INVALID_BODY', 'Cada orden debe ser un objeto.');
      return parseDelegate(order);
    });
    const result = await delegateBatch(parsed, {
      limit,
      idempotencyKey: optionalText(body.idempotencyKey, 'idempotencyKey', 120)
    });
    return respond(ctx, 200, result);
  }
  const result = await delegateAgent(parseDelegate(body));
  return respond(ctx, 200, result);
}

async function agentsBatch(ctx) {
  const body = await bodyOf(ctx);
  assertFields(body, BATCH_FIELDS);
  const orders = body.orders || body.batch;
  if (!Array.isArray(orders)) throw new ValidationError('orders', 'INVALID_TYPE', 'orders debe ser un array.');
  if (orders.length > 50) throw new ValidationError('orders', 'TOO_LONG', 'orders admite como máximo 50 órdenes.');
  const limit = body.limit === undefined ? 4 : Number(body.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new ValidationError('limit', 'INVALID_VALUE', 'limit debe ser un entero entre 1 y 8.');
  const parsed = orders.map((order, index) => {
    if (!isPlainObject(order)) throw new ValidationError(`orders[${index}]`, 'INVALID_BODY', 'Cada orden debe ser un objeto.');
    return parseDelegate(order);
  });
  const result = await delegateBatch(parsed, {
    limit,
    idempotencyKey: optionalText(body.idempotencyKey, 'idempotencyKey', 120)
  });
  return respond(ctx, 200, result);
}

async function contextGet(ctx) {
  const agentId = queryString(ctx, 'agentId', '') || null;
  const context = buildSharedContext({ data: store.get(), agentId });
  const summary = summarizeContext(context, store.get());
  return respond(ctx, 200, { ok: true, ...summary, context });
}

async function contextCurrentGet(ctx) {
  return respond(ctx, 200, { ok: true, ...getCurrentView(store.get()), views: listViews() });
}

async function contextViewPost(ctx) {
  const body = await bodyOf(ctx);
  assertFields(body, VIEW_FIELDS);
  const view = optionalText(body.view, 'view', 80);
  const path = optionalText(body.path, 'path', 200);
  if (!view && !path) throw new ValidationError('view', 'REQUIRED', 'view o path es obligatorio.');
  let current;
  try {
    await store.mutate((data) => {
      current = setCurrentView(data, { view, path, source: optionalText(body.source, 'source', 40) || 'owner' });
    }, { label: 'agent-current-view' });
  } catch (error) {
    if (error?.status) throw new ValidationError('view', error.code || 'UNKNOWN_VIEW', error.message);
    throw error;
  }
  return respond(ctx, 200, { ok: true, ...current, effects: false });
}

async function interactionsGet(ctx) {
  const agentId = queryString(ctx, 'agentId', '') || null;
  const ownerOnly = ['1', 'true'].includes(queryString(ctx, 'ownerOnly', '').toLowerCase());
  const limit = queryInt(ctx, 'limit', 50, { min: 1, max: 200 });
  const offset = queryInt(ctx, 'offset', 0, { min: 0, max: 100000 });
  return respond(ctx, 200, { ok: true, ...listInteractions({ agentId, ownerOnly, limit, offset }) });
}

async function interactionsStatsGet(ctx) {
  return respond(ctx, 200, { ok: true, ...interactionStats() });
}

async function viewsGet(ctx) {
  return respond(ctx, 200, { ok: true, items: listViews(), count: listViews().length });
}

async function navigatePost(ctx) {
  return contextViewPost(ctx);
}

async function teamOrchestratePost(ctx, { preview = false } = {}) {
  const body = await bodyOf(ctx);
  assertFields(body, TEAM_FIELDS);
  const input = text(body.text, { field: 'text', required: true, max: 6000, allowEmpty: false });
  const data = store.get();
  const mode = getMode('multi_agent', data);
  if (!preview && mode !== 'on') {
    throw new HttpError(403, 'FEATURE_OFF', 'La feature multi_agent debe estar en modo on para ejecutar el orquestador. Usa /api/agents/team/preview para simular.');
  }
  const dryRun = preview || body.dryRun !== false;
  const orchestrator = new TeamOrchestrator();
  const result = await orchestrator.orchestrate(input, {
    data,
    settings: data.settings,
    timezone: timezoneOf(data.settings),
    channel: optionalText(body.channel, 'channel', 40) || 'api',
    userId: optionalText(body.userId, 'userId', 80) || 'local',
    dryRun,
    includeGoogle: preview ? body.includeGoogle === true : body.includeGoogle !== false
  });
  return respond(ctx, 200, {
    ok: result.ok,
    mode,
    dryRun,
    result
  });
}

export const routes = [
  { method: 'GET', path: '/api/agents', name: 'agents.list', handler: route(agentsGet) },
  { method: 'POST', path: '/api/agents/delegate', name: 'agents.delegate', handler: route(agentsDelegate) },
  { method: 'POST', path: '/api/agents/delegate/batch', name: 'agents.delegate.batch', handler: route(agentsBatch) },
  { method: 'GET', path: '/api/agents/context', name: 'agents.context.get', handler: route(contextGet) },
  { method: 'GET', path: '/api/agents/context/current', name: 'agents.context.current', handler: route(contextCurrentGet) },
  { method: 'POST', path: '/api/agents/context/view', name: 'agents.context.view', handler: route(contextViewPost) },
  { method: 'GET', path: '/api/agents/views', name: 'agents.views.list', handler: route(viewsGet) },
  { method: 'POST', path: '/api/agents/navigate', name: 'agents.navigate', handler: route(navigatePost) },
  { method: 'POST', path: '/api/agents/team/preview', name: 'agents.team.preview', handler: route((ctx) => teamOrchestratePost(ctx, { preview: true })) },
  { method: 'POST', path: '/api/agents/team/orchestrate', name: 'agents.team.orchestrate', handler: route(teamOrchestratePost) },
  { method: 'GET', path: '/api/agents/interactions', name: 'agents.interactions.list', handler: route(interactionsGet) },
  { method: 'GET', path: '/api/agents/interactions/stats', name: 'agents.interactions.stats', handler: route(interactionsStatsGet) }
];

export default { name, priority, routes };
