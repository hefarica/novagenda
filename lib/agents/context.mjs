/**
 * Contexto operativo compartido de NOVAGENDA (t69).
 *
 * Un único snapshot, acotado y sin secretos, que reciben TODOS los agentes al
 * conversar o recibir una delegación:
 *
 *   owner (perfil) · memoria visible · agenda día/semana · tareas ·
 *   organización completa (24 perfiles/capacidades) · integraciones · vista UI
 *
 * El snapshot se construye una vez y se clona por agente; el digest no incluye
 * al agente receptor para que todos compartan exactamente el mismo snapshot.
 */
import crypto from 'node:crypto';
import { store } from '../store.mjs';
import { addDaysKey, dateKeyOfIso, formatTime, isValidDateKey, safeDateKeyOfIso, weekEndKey, weekStartKey } from '../agenda/time.mjs';
import { getOrganization } from '../studio/org.mjs';
import { getProfile } from '../memory/profile.mjs';
import { gmailReadGranted } from '../memory/channels.mjs';
import { memoryState } from '../memory/vault.mjs';
import { redactString } from '../security/redact.mjs';

export const CONTEXT_VERSION = 1;
export const DEFAULT_CONTEXT_MAX_CHARS = 4_000;
export const DEFAULT_TIMEZONE = 'America/Bogota';

/**
 * Vistas registradas en el frontend (`public/js/main.js`) más una vista de
 * agentes. El router solo acepta estas vistas; navegar no ejecuta efectos.
 */
export const AGENT_VIEWS = Object.freeze([
  { id: 'home', label: 'Inicio', hash: '#home' },
  { id: 'agenda', label: 'Agenda', hash: '#agenda' },
  { id: 'routines', label: 'Rutinas', hash: '#routines' },
  { id: 'tasks', label: 'Tareas', hash: '#tasks' },
  { id: 'rooms', label: 'Salas', hash: '#rooms' },
  { id: 'attendance', label: 'Jornada', hash: '#attendance' },
  { id: 'okr', label: 'Objetivos', hash: '#okr' },
  { id: 'office', label: 'Oficina', hash: '#office' },
  { id: 'approvals', label: 'Aprobaciones', hash: '#approvals' },
  { id: 'moments', label: 'Momentos', hash: '#moments' },
  { id: 'docs', label: 'Documentos', hash: '#docs' },
  { id: 'wiki', label: 'Wiki', hash: '#wiki' },
  { id: 'base', label: 'Base', hash: '#base' },
  { id: 'lingo', label: 'Léxico', hash: '#lingo' },
  { id: 'identity', label: 'Identidades', hash: '#identity' },
  { id: 'style', label: 'Estilo', hash: '#style' },
  { id: 'nudges', label: 'Avisos', hash: '#nudges' },
  { id: 'audit', label: 'Auditoría', hash: '#audit' },
  { id: 'memory', label: 'Memoria', hash: '#memory' },
  { id: 'assistant', label: 'Asistente', hash: '#assistant' },
  { id: 'organization', label: 'Organización', hash: '#organization' },
  { id: 'studio', label: 'Estudio', hash: '#studio' },
  { id: 'workflows', label: 'Automatizaciones y señales', hash: '#workflows' },
  { id: 'integrations', label: 'Integraciones y ajustes', hash: '#integrations' },
  { id: 'setup', label: 'Puesta en marcha', hash: '#setup' },
  { id: 'system', label: 'Sistema NOVAGENDA', hash: '#system' },
  { id: 'agents', label: 'Agentes', hash: '#agents' }
]);
export const AGENT_VIEW_IDS = Object.freeze(AGENT_VIEWS.map((view) => view.id));

function fold(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

function clean(value, max = 500) {
  return redactString(String(value ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function agentViewMap() {
  const byId = new Map(AGENT_VIEWS.map((view) => [view.id, view]));
  return byId;
}

export function listViews() {
  return AGENT_VIEWS.map((view) => ({ ...view }));
}

/** Resuelve `agenda`, `#agenda`, `/agenda` o el label «Agenda». */
export function resolveView(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const normalized = fold(raw)
    .replace(/^#/, '')
    .replace(/^\//, '')
    .replace(/^view-/, '')
    .replace(/\/+$/, '');
  const byId = agentViewMap();
  if (byId.has(normalized)) return byId.get(normalized);
  const byLabel = AGENT_VIEWS.find((view) => fold(view.label) === fold(raw));
  return byLabel || null;
}

/** Vista actual del Owner (por defecto home). */
export function getCurrentView(data = store.get()) {
  const current = data.agents?.ui?.currentView;
  const view = resolveView(current) || resolveView('home');
  return {
    view: view.id,
    label: view.label,
    path: view.hash,
    hash: view.hash,
    updatedAt: data.agents?.ui?.updatedAt || null,
    source: data.agents?.ui?.source || 'default',
    agentId: data.agents?.ui?.agentId || null,
    agentName: data.agents?.ui?.agentName || null
  };
}

/** Cambia la vista actual; NO navega ni ejecuta efectos externos. */
export function setCurrentView(data, { view, path, source = 'agent', agentId = null, agentName = null } = {}) {
  const resolved = resolveView(view) || resolveView(path);
  if (!resolved) {
    const error = new Error(`Vista no registrada: ${view || path || '(vacía)'}`);
    error.code = 'UNKNOWN_VIEW';
    error.status = 400;
    throw error;
  }
  if (!isObject(data.agents)) data.agents = {};
  if (!isObject(data.agents.ui)) data.agents.ui = {};
  data.agents.ui = {
    currentView: resolved.id,
    path: resolved.hash,
    source: String(source || 'agent').slice(0, 40),
    agentId: agentId ? String(agentId).slice(0, 80) : null,
    agentName: agentName ? String(agentName).slice(0, 120) : null,
    updatedAt: new Date().toISOString()
  };
  return getCurrentView(data);
}

function eventForContext(event) {
  if (!event || typeof event !== 'object') return null;
  if (String(event.status || '').toUpperCase() === 'CANCELADA') return null;
  const start = event.start || event.startAt || '';
  const date = safeDateKeyOfIso(start) || (isValidDateKey(event.date) ? event.date : null);
  if (!date) return null;
  return {
    id: event.id || null,
    title: clean(event.title, 160),
    date,
    start: start || null,
    end: event.end || null,
    time: start ? formatTime(start, DEFAULT_TIMEZONE) : (event.time || null),
    type: clean(event.type, 40) || null,
    priority: clean(event.priority, 10) || null,
    location: clean(event.location, 120) || null,
    status: clean(event.status, 30) || null
  };
}

function agendaSection(data, now) {
  const todayKey = dateKeyOfIso(new Date(now).toISOString(), DEFAULT_TIMEZONE);
  const weekStart = weekStartKey(todayKey);
  const weekEnd = weekEndKey(todayKey);
  const events = (Array.isArray(data.agenda) ? data.agenda : [])
    .map(eventForContext)
    .filter(Boolean)
    .filter((event) => event.date >= weekStart && event.date <= weekEnd)
    .sort((a, b) => String(a.start || a.date).localeCompare(String(b.start || b.date)));
  const today = events.filter((event) => event.date === todayKey);
  const week = events.filter((event) => event.date !== todayKey).slice(0, 30);
  return {
    todayKey,
    weekStart,
    weekEnd,
    today,
    week,
    totalToday: today.length,
    totalWeek: events.length
  };
}

function tasksSection(data) {
  const tasks = (Array.isArray(data.tasks) ? data.tasks : [])
    .filter((task) => task && task.status === 'open')
    .sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')))
    .slice(0, 30)
    .map((task) => ({
      id: task.id,
      title: clean(task.title, 200),
      due: task.due || null,
      priority: task.priority || 'P2',
      owner: task.owner || null,
      person: task.person || null,
      status: task.status
    }));
  return {
    open: tasks,
    openCount: (Array.isArray(data.tasks) ? data.tasks : []).filter((task) => task?.status === 'open').length,
    overdue: tasks.filter((task) => task.due && task.due < dateKeyOfIso(new Date().toISOString(), DEFAULT_TIMEZONE)).length
  };
}

function organizationSection(data) {
  const org = getOrganization(data);
  const teamNames = new Map((org.teams || []).map((team) => [team.id, team.name]));
  const members = (org.members || []).map((member) => ({
    id: member.id,
    name: member.name,
    title: member.title || '',
    teamId: member.team || '',
    teamName: teamNames.get(member.team) || member.team || '',
    capabilities: (Array.isArray(member.capabilities) ? member.capabilities : Array.isArray(member.caps) ? member.caps : [])
      .map((capability) => clean(capability, 80)).filter(Boolean).slice(0, 16),
    status: member.status || 'active'
  }));
  return {
    count: members.length,
    teams: (org.teams || []).map((team) => ({ id: team.id, name: team.name, mission: clean(team.mission, 160) })),
    members
  };
}

function memorySection(data) {
  const items = (memoryState(data).items || [])
    .filter((item) => item && (item.visibility === 'shared' || item.visibility === 'agents'))
    .filter((item) => item.archived !== true)
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
    .slice(0, 8)
    .map((item) => ({
      id: item.id || null,
      kind: item.kind || 'note',
      title: clean(item.title, 160),
      summary: clean(item.summary || item.content, 240),
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 8) : [],
      sourceType: item.source?.type || null,
      updatedAt: item.updatedAt || item.createdAt || null
    }));
  return { items, count: items.length, total: (memoryState(data).items || []).length };
}

function integrationsSection(data) {
  const state = data.channelState && typeof data.channelState === 'object' ? data.channelState : {};
  const config = state.config && typeof state.config === 'object' ? state.config : {};
  const channels = {};
  for (const name of ['telegram', 'whatsapp', 'email', 'simulator', 'generic']) {
    const cfg = config[name] && typeof config[name] === 'object' ? config[name] : {};
    channels[name] = {
      enabled: cfg.enabled === true || cfg.enabled === 'true',
      inbound: Number(state.channels?.[name]?.stats?.received) || 0,
      lastError: false
    };
  }
  const llm = data.llm && typeof data.llm === 'object' ? data.llm : {};
  return {
    google: {
      connections: Array.isArray(data.googleConnections) ? data.googleConnections.length : 0,
      gmailRead: gmailReadGranted(data),
      calendarSync: data.settings?.googleSyncEnabled === true
    },
    channels,
    email: {
      oauthAccounts: Array.isArray(data.emailAccounts) ? data.emailAccounts.length : 0,
      imapAccounts: Array.isArray(data.imapAccounts) ? data.imapAccounts.length : 0,
      autopilot: data.settings?.emailAutopilot?.enabled === true
    },
    llm: {
      configured: Boolean(llm.provider || llm.model || llm.baseUrl || llm.apiKeyConfigured),
      provider: llm.provider ? clean(llm.provider, 40) : null,
      model: llm.model ? clean(llm.model, 80) : null
    },
    office: { mode: clean(data.settings?.office?.mode || 'asistido', 30) },
    memory: { enabled: true }
  };
}

function contextText(context, maxChars) {
  const lines = [];
  lines.push(`Owner: ${context.owner.preferredName}${context.owner.fullName ? ` (${context.owner.fullName})` : ''}${context.owner.role ? ` · ${context.owner.role}` : ''}.`);
  if (context.owner.priorities?.length) lines.push(`Prioridades: ${context.owner.priorities.join('; ')}.`);
  if (context.owner.commitments?.length) lines.push(`Compromisos: ${context.owner.commitments.join('; ')}.`);
  lines.push(`Vista actual del Owner: ${context.ui.view || context.ui.currentView || 'inicio'} (${context.ui.label || 'Inicio'}).`);
  lines.push(`Agenda hoy (${context.agenda.todayKey}): ${context.agenda.today.length ? context.agenda.today.map((event) => `${event.time || ''} ${event.title}`.trim()).join(' | ') : 'sin citas'}.`);
  if (context.agenda.week.length) lines.push(`Agenda resto de semana: ${context.agenda.week.slice(0, 10).map((event) => `${event.date} ${event.title}`).join(' | ')}.`);
  lines.push(`Tareas abiertas (${context.tasks.openCount}): ${context.tasks.open.length ? context.tasks.open.slice(0, 10).map((task) => `${task.id} ${task.title}${task.due ? ` (vence ${task.due})` : ''}`).join(' | ') : 'ninguna'}.`);
  lines.push(`Organización: ${context.organization.count} perfiles en ${context.organization.teams.length} equipos (contexto completo compartido).`);
  lines.push(`Integraciones: Google ${context.integrations.google.connections} conexión(es), Gmail lectura ${context.integrations.google.gmailRead ? 'sí' : 'no'}; canales ${Object.entries(context.integrations.channels).filter(([, item]) => item.enabled).map(([name]) => name).join(', ') || 'ninguno'}; LLM ${context.integrations.llm.configured ? (context.integrations.llm.provider || 'configurado') : 'no configurado'}.`);
  if (context.memory.items.length) lines.push(`Memoria visible: ${context.memory.items.slice(0, 5).map((item) => item.title || item.summary).join(' | ')}.`);
  return lines.join('\n').slice(0, maxChars);
}

function digestOf(context) {
  const stable = {
    version: context.version,
    owner: context.owner,
    agenda: context.agenda,
    tasks: context.tasks,
    organization: context.organization,
    integrations: context.integrations,
    memory: context.memory,
    ui: context.ui
  };
  return `CTX-${crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16).toUpperCase()}`;
}

/**
 * Construye el snapshot compartido. `agentId/agentName` solo identifican al
 * receptor (no entran en el digest ni modifican el snapshot).
 */
export function buildSharedContext({
  data = store.get(), now = Date.now(), timezone = DEFAULT_TIMEZONE,
  agentId = null, agentName = null, maxChars = DEFAULT_CONTEXT_MAX_CHARS
} = {}) {
  const owner = getProfile(data);
  const agenda = agendaSection(data, now);
  const tasks = tasksSection(data);
  const organization = organizationSection(data);
  const memory = memorySection(data);
  const integrations = integrationsSection(data);
  const ui = getCurrentView(data);
  const generatedAt = new Date(now).toISOString();
  const context = {
    version: CONTEXT_VERSION,
    generatedAt,
    timezone,
    owner,
    agenda,
    tasks,
    organization,
    memory,
    integrations,
    ui,
    view: { ...ui }
  };
  context.digest = digestOf(context);
  context.text = contextText(context, Math.max(800, Math.min(12_000, Number(maxChars) || DEFAULT_CONTEXT_MAX_CHARS)));
  context.forAgent = agentId ? { id: String(agentId), name: agentName ? String(agentName) : null } : null;
  context.characters = context.text.length;
  return context;
}

/** Resumen sin secretos para respuestas/endpoints. */
export function summarizeContext(context, data = store.get()) {
  const org = getOrganization(data);
  return {
    version: context.version,
    digest: context.digest,
    generatedAt: context.generatedAt,
    timezone: context.timezone,
    characters: context.characters,
    owner: { preferredName: context.owner.preferredName, role: context.owner.role || null },
    counts: {
      agendaToday: context.agenda.today.length,
      agendaWeek: context.agenda.week.length + context.agenda.today.length,
      tasksOpen: context.tasks.openCount,
      memoryVisible: context.memory.count,
      organizationMembers: context.organization.count,
      organizationTeams: context.organization.teams.length
    },
    integrations: JSON.parse(JSON.stringify(context.integrations)),
    ui: { ...context.ui },
    sharedBy: org.members?.length || 0,
    sharedWith: (org.members || []).map((member) => ({ id: member.id, name: member.name })),
    noSecrets: true
  };
}

/** Cuántos agentes comparten el mismo snapshot (todos por diseño). */
export function contextDiagnostics(data = store.get()) {
  const context = buildSharedContext({ data });
  const summary = summarizeContext(context, data);
  return { ...summary, context, views: listViews() };
}

export function cloneContext(context) {
  return clone(context);
}
