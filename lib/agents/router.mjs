/**
 * Router de agentes y delegación contextual.
 *
 * Resuelve un perfil de la organización (explícito o por capacidad/menor
 * carga), infiere el tipo de encargo y crea la acción interna adecuada:
 *   - presentation/document/code → Studio job (teamId + agentId)
 *   - task/research → tarea con vencimiento calculado antes del deadline
 *   - email → solo estado de conexión/consentimiento; NUNCA envía ni inventa
 *
 * Las selecciones y creaciones se serializan con un lock en proceso para no
 * reservar dos veces al mismo agente ante peticiones simultáneas.
 */
import { store } from '../store.mjs';
import crypto from 'node:crypto';
import { getOrganization } from '../studio/org.mjs';
import { enqueueStudioJob, listStudioJobs } from '../studio/jobs.mjs';
import { createTask } from '../travel/tasks.mjs';
import {
  addDaysKey, compareDateKeys, dateKeyOfIso, daysBetweenKeys, formatDateLong,
  isWorkingDay, isValidDateKey, parseDateKey, weekdayCodeOfKey
} from '../agenda/time.mjs';
import { gmailReadGranted } from '../memory/channels.mjs';
import { buildSharedContext, cloneContext, summarizeContext } from './context.mjs';
import { captureInteraction } from '../memory/interactions.mjs';

export const AGENT_TYPES = Object.freeze(['presentation', 'document', 'code', 'task', 'email', 'research']);
export const AGENT_TYPE_LABELS = Object.freeze({
  presentation: 'presentación',
  document: 'documento',
  code: 'código',
  task: 'tarea',
  email: 'correo',
  research: 'investigación'
});
export const DELEGATION_ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'retrying']);
export const DEFAULT_TIMEZONE = 'America/Bogota';
export const BUSINESS_DAYS_BEFORE = 2;

const TYPE_ALIASES = Object.freeze({
  presentacion: 'presentation', presentación: 'presentation', presentation: 'presentation', slides: 'presentation',
  diapositivas: 'presentation', deck: 'presentation', powerpoint: 'presentation', ppt: 'presentation', pitch: 'presentation',
  documento: 'document', document: 'document', doc: 'document', informe: 'document', reporte: 'document',
  acta: 'document', propuesta: 'document', memo: 'document', word: 'document', docx: 'document',
  codigo: 'code', código: 'code', code: 'code', coding: 'code', script: 'code', programa: 'code',
  aplicacion: 'code', aplicación: 'code', app: 'code', bug: 'code', refactor: 'code', repo: 'code',
  tarea: 'task', task: 'task', compromiso: 'task', pendiente: 'task', asignacion: 'task', asignación: 'task',
  correo: 'email', email: 'email', mail: 'email', gmail: 'email', mensaje: 'email',
  investigacion: 'research', investigación: 'research', research: 'research', analisis: 'research',
  análisis: 'research', estudio: 'research', benchmark: 'research', comparativa: 'research'
});

const FREE_AGENT_RE = /\b(cualquier agente libre|el que est[eé] libre|quien est[eé] libre|agente libre|any free|free agent|el libre)\b/i;
const WEEKDAYS = Object.freeze({
  domingo: 0, lunes: 1, martes: 2, miercoles: 3, miércoles: 3, jueves: 4,
  viernes: 5, sabado: 6, sábado: 6
});
const MONTHS = Object.freeze({
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7,
  agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12
});

let delegateChain = Promise.resolve();

function withDelegateLock(fn) {
  const run = delegateChain.then(fn, fn);
  delegateChain = run.catch(() => {});
  return run;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function fold(value) {
  return String(value ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function clean(value, max = 6000) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function memberCapabilities(member) {
  return (Array.isArray(member?.capabilities) ? member.capabilities : Array.isArray(member?.caps) ? member.caps : [])
    .map((cap) => clean(cap, 120)).filter(Boolean);
}

function memberTeam(org, member) {
  return (org.teams || []).find((team) => team.id === member.team) || null;
}

function activeJobsFor(org, agentId) {
  return (org.jobs || []).filter((job) => job && job.agentId === agentId && DELEGATION_ACTIVE_STATUSES.includes(job.status)).length;
}

/** Lista pública con disponibilidad y carga (sin datos sensibles). */
export function listAgents(data = store.get(), { capability = '' } = {}) {
  const org = getOrganization(data);
  const filter = fold(capability);
  const items = (org.members || [])
    .filter((member) => {
      if (!filter) return true;
      return memberCapabilities(member).some((cap) => fold(cap).includes(filter) || filter.includes(fold(cap)));
    })
    .map((member) => {
      const activeJobs = activeJobsFor(org, member.id);
      const team = memberTeam(org, member);
      return {
        id: member.id,
        name: member.name,
        title: member.title || '',
        teamId: member.team || '',
        teamName: team?.name || member.team || '',
        mission: String(member.mission || '').slice(0, 300),
        capabilities: memberCapabilities(member),
        status: member.status || 'active',
        available: (member.status || 'active') === 'active',
        activeJobs,
        load: activeJobs,
        free: activeJobs === 0
      };
    })
    .sort((a, b) => Number(b.available) - Number(a.available) || a.load - b.load || a.id.localeCompare(b.id));
  return {
    items,
    agents: items,
    count: items.length,
    available: items.filter((item) => item.available).length,
    free: items.filter((item) => item.available && item.free).length,
    timezone: DEFAULT_TIMEZONE
  };
}

export function inferType(input = {}) {
  const explicit = fold(input.type || input.tipo);
  if (TYPE_ALIASES[explicit]) return TYPE_ALIASES[explicit];
  if (AGENT_TYPES.includes(explicit)) return explicit;
  const text = fold(input.brief || input.text || input.title || '');
  if (!text) return 'task';
  if (/\b(correo|email|gmail|responder|respuesta|redactar.*(?:correo|mensaje)|enviar.*(?:correo|email))\b/.test(text)) return 'email';
  if (/\b(presentacion|presentación|slides|diapositivas|deck|powerpoint|ppt|pitch|exposicion|exposición)\b/.test(text)) return 'presentation';
  if (/\b(codigo|código|code|script|programa|aplicacion|aplicación|app|bug|refactor|repo|repositorio|endpoint|api)\b/.test(text)) return 'code';
  if (/\b(documento|documento|informe|reporte|acta|propuesta|memo|word|docx)\b/.test(text)) return 'document';
  if (/\b(investigacion|investigación|research|analisis|análisis|estudio|benchmark|comparativa)\b/.test(text)) return 'research';
  return 'task';
}

function capabilityHints(type) {
  switch (type) {
    case 'presentation': return ['presentacion', 'presentación', 'diseño', 'ux', 'comunicacion', 'comunicación', 'storytelling', 'contenido'];
    case 'document': return ['documentacion', 'documentación', 'documento', 'especificacion', 'especificación', 'redaccion', 'redacción', 'contrato', 'contratos', 'informe'];
    case 'code': return ['programacion', 'programación', 'codigo', 'código', 'backend', 'frontend', 'implementacion', 'implementación', 'refactor', 'api', 'integracion', 'integración'];
    case 'email': return ['redaccion', 'redacción', 'comunicacion', 'comunicación', 'documentacion', 'documentación', 'correo'];
    case 'research': return ['investigacion', 'investigación', 'research', 'analisis', 'análisis', 'datos', 'evidencia', 'benchmark'];
    case 'task': return ['delegacion', 'delegación', 'coordinacion', 'coordinación', 'agenda', 'priorizacion', 'priorización'];
    default: return [];
  }
}

function capabilityMatch(member, hints) {
  if (!hints.length) return false;
  const caps = memberCapabilities(member).map(fold);
  return hints.some((hint) => {
    const wanted = fold(hint);
    return caps.some((cap) => cap.includes(wanted) || wanted.includes(cap));
  });
}

function resolveExplicitAgent(org, input) {
  const raw = clean(input.agentId || input.agent || '', 120);
  if (!raw || FREE_AGENT_RE.test(raw)) return null;
  const wanted = fold(raw.replace(/^agente\s+/i, ''));
  const members = org.members || [];
  let matches = members.filter((member) => fold(member.id) === wanted || fold(member.name) === wanted);
  if (!matches.length) {
    matches = members.filter((member) => fold(member.name).includes(wanted) || fold(member.id).includes(wanted));
  }
  if (matches.length === 1) return { agent: matches[0], reason: 'explícito' };
  return { error: matches.length ? 'ambiguous' : 'not_found', candidates: matches.slice(0, 6) };
}

function selectAgent(org, { input, type, freeOnly }) {
  const explicit = freeOnly ? null : resolveExplicitAgent(org, input);
  if (explicit?.agent) {
    if ((explicit.agent.status || 'active') !== 'active') {
      return { error: 'unavailable', agent: explicit.agent, missing: 'active' };
    }
    return { agent: explicit.agent, reason: 'explícito' };
  }
  if (explicit?.error) return { error: explicit.error, missing: 'agent', candidates: explicit.candidates || [] };
  const active = (org.members || []).filter((member) => (member.status || 'active') === 'active');
  if (!active.length) return { error: 'no_agents', missing: 'agentes activos' };
  const hints = capabilityHints(type);
  let candidates;
  if (freeOnly) {
    const free = active.filter((member) => activeJobsFor(org, member.id) === 0);
    if (!free.length) {
      return {
        error: 'all_busy',
        missing: 'un agente libre',
        busy: active.map((member) => ({ id: member.id, name: member.name, load: activeJobsFor(org, member.id) }))
      };
    }
    const capableFree = hints.length ? free.filter((member) => capabilityMatch(member, hints)) : free;
    candidates = capableFree.length ? capableFree : free;
  } else {
    candidates = type === 'task' ? active : active.filter((member) => capabilityMatch(member, hints));
    if (!candidates.length) return { error: 'no_capability', missing: AGENT_TYPE_LABELS[type] || type, capability: hints };
  }
  candidates.sort((a, b) => activeJobsFor(org, a.id) - activeJobsFor(org, b.id) || String(a.id).localeCompare(String(b.id)));
  return { agent: candidates[0], reason: freeOnly ? 'libre' : 'capacidad y menor carga' };
}

function dateKeyOfParts(year, month, day) {
  const key = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isValidDateKey(key) ? key : null;
}

function lastDayOfMonth(year, month) {
  return dateKeyOfParts(year, month, new Date(Date.UTC(year, month, 0)).getUTCDate());
}

/**
 * Interpreta una frase de fecha en español (America/Bogota). Devuelve una
 * dateKey o un error; nunca inventa una fecha pasada.
 */
export function resolveDatePhrase(value, { todayKey = dateKeyOfIso(new Date().toISOString(), DEFAULT_TIMEZONE), timezone = DEFAULT_TIMEZONE } = {}) {
  const raw = clean(value, 120);
  if (!raw) return { error: 'empty' };
  const text = fold(raw).replace(/^(?:el|la|para|antes del?|hasta el?|vence el?|deadline)\s+/i, '').trim();
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) {
    const key = dateKeyOfParts(match[1], match[2], match[3]);
    return key ? { date: key } : { error: 'invalid' };
  }
  match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[t\s].*$/);
  if (match) {
    const key = dateKeyOfParts(match[1], match[2], match[3]);
    return key ? { date: key } : { error: 'invalid' };
  }
  match = text.match(/^(\d{1,2})[/](\d{1,2})[/](\d{4})$/);
  if (match) {
    const key = dateKeyOfParts(match[3], match[2], match[1]);
    return key ? { date: key } : { error: 'invalid' };
  }
  const todayParts = parseDateKey(todayKey);
  if (text === 'hoy') return { date: todayKey };
  if (text === 'manana' || text === 'mañana') return { date: addDaysKey(todayKey, 1) };
  if (text.includes('pasado manana') || text.includes('pasado mañana')) return { date: addDaysKey(todayKey, 2) };
  if (/^(proxima|siguiente|la proxima|la siguiente) semana|semana (proxima|siguiente|que viene)/.test(text)) {
    let key = addDaysKey(todayKey, 1);
    while (weekdayCodeOfKey(key) !== 'LUN') key = addDaysKey(key, 1);
    return { date: key };
  }
  if (/fin de mes|ultimo dia del mes|último día del mes/.test(text)) {
    return { date: lastDayOfMonth(todayParts.year, todayParts.month) };
  }
  const inDays = text.match(/^en\s+(\d{1,3})\s+dias?$/);
  if (inDays) return { date: addDaysKey(todayKey, Math.max(0, Number(inDays[1]))) };
  for (const [name, target] of Object.entries(WEEKDAYS)) {
    if (text.includes(name)) {
      const current = weekdayCodeOfKey(todayKey);
      const currentIndex = ['DOM', 'LUN', 'MAR', 'MIE', 'JUE', 'VIE', 'SAB'].indexOf(current);
      let delta = (target - currentIndex + 7) % 7;
      if (delta === 0 && /proximo|próximo|siguiente/.test(text)) delta = 7;
      return { date: addDaysKey(todayKey, delta) };
    }
  }
  match = text.match(/(\d{1,2})\s+de\s+([a-z]+)(?:\s+(?:de\s+)?(\d{4}))?/);
  if (match) {
    const month = MONTHS[match[2]];
    if (month) {
      const day = Number(match[1]);
      let year = Number(match[3] || todayParts.year);
      let key = dateKeyOfParts(year, month, day);
      if (!key) return { error: 'invalid' };
      if (compareDateKeys(key, todayKey) < 0 && !match[3]) key = dateKeyOfParts(year + 1, month, day);
      return { date: key };
    }
  }
  match = text.match(/([a-z]+)\s+(\d{1,2})(?:\s+(?:de\s+)?(\d{4}))?/);
  if (match) {
    const month = MONTHS[match[1]];
    if (month) {
      const day = Number(match[2]);
      let year = Number(match[3] || todayParts.year);
      let key = dateKeyOfParts(year, month, day);
      if (!key) return { error: 'invalid' };
      if (compareDateKeys(key, todayKey) < 0 && !match[3]) key = dateKeyOfParts(year + 1, month, day);
      return { date: key };
    }
  }
  return { error: 'unrecognized' };
}

export function extractDeadlineFromText(value) {
  const raw = clean(value, 4000);
  if (!raw) return null;
  const patterns = [
    /(?:antes del|antes de|para el|para la|hasta el|deadline|fecha límite|fecha limite|vence el|vence|entrega)\s+([^.,;\n]{2,60})/i,
    /\b(hoy|mañana|manana|pasado mañana|pasado manana|próxima semana|proxima semana|semana siguiente|fin de mes|en \d{1,3} días?|en \d{1,3} dias?)\b/i,
    /\b(lunes|martes|miércoles|miercoles|jueves|viernes|sábado|sabado|domingo)\b/i,
    /\b(20\d{2}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})\b/i
  ];
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (!match) continue;
    const candidate = match[1] || match[0];
    const parsed = resolveDatePhrase(candidate);
    if (parsed.date) return { date: parsed.date, phrase: candidate };
  }
  return null;
}

function businessDaysBefore(deadline, todayKey, settings) {
  let cursor = deadline;
  let needed = BUSINESS_DAYS_BEFORE;
  while (needed > 0) {
    cursor = addDaysKey(cursor, -1);
    if (isWorkingDay(cursor, settings)) needed -= 1;
  }
  if (compareDateKeys(cursor, todayKey) < 0) cursor = todayKey;
  if (compareDateKeys(cursor, deadline) > 0) cursor = deadline;
  return cursor;
}

/**
 * Calcula el vencimiento interno antes del deadline. Nunca devuelve una fecha
 * posterior al deadline ni una fecha pasada.
 */
export function resolveTaskDueDate({ deadline, dueDate, brief, now = Date.now(), timezone = DEFAULT_TIMEZONE, settings = {} } = {}) {
  const todayKey = dateKeyOfIso(new Date(now).toISOString(), timezone);
  const raw = clean(deadline || dueDate || '', 120);
  let source = raw;
  let phrase = null;
  if (!source) {
    const extracted = extractDeadlineFromText(brief || '');
    if (extracted) {
      source = extracted.date;
      phrase = extracted.phrase;
    }
  }
  if (!source) {
    return {
      deadline: null,
      due: null,
      today: todayKey,
      timezone,
      marginDays: null,
      assumption: 'Sin fecha límite explícita: no inventé un vencimiento; puedes asignarlo cuando lo tengas.'
    };
  }
  const parsed = resolveDatePhrase(source, { todayKey, timezone });
  if (!parsed.date) return { error: 'invalid-deadline', deadline: source, today: todayKey, timezone };
  const deadlineKey = parsed.date;
  if (compareDateKeys(deadlineKey, todayKey) < 0) {
    return { error: 'deadline-in-past', deadline: deadlineKey, today: todayKey, timezone };
  }
  const due = businessDaysBefore(deadlineKey, todayKey, settings);
  if (compareDateKeys(due, deadlineKey) > 0) return { error: 'due-after-deadline', deadline: deadlineKey, today: todayKey, timezone };
  const marginDays = daysBetweenKeys(due, deadlineKey);
  const formattedDue = formatDateLong(due, timezone);
  const formattedDeadline = formatDateLong(deadlineKey, timezone);
  return {
    deadline: deadlineKey,
    due,
    today: todayKey,
    timezone,
    marginDays,
    phrase,
    assumption: `Asumí entregar 2 días hábiles antes de la fecha límite (${formattedDue} → ${formattedDeadline}, zona ${timezone}); el vencimiento nunca queda después del deadline.`
  };
}

function briefFrom(input) {
  return clean(input.brief || input.text || input.description || '', 6000);
}

function titleFrom(input, brief) {
  return clean(input.title || '', 200) || clean(brief.split(/[.\n]/)[0], 100);
}

function freeOnlyRequested(input) {
  return FREE_AGENT_RE.test(`${input.agent || ''} ${input.agentId || ''} ${input.brief || ''} ${input.text || ''}`)
    || ['*', 'free', 'libre', 'cualquiera'].includes(fold(input.agent));
}

function noAgentResult({ error, agent, missing, candidates = [], busy = [], type }) {
  const names = candidates.map((member) => `${member.name} (${member.id})`).slice(0, 6).join(', ');
  const busyText = busy.map((item) => `${item.name} (${item.load})`).slice(0, 6).join(', ');
  const label = AGENT_TYPE_LABELS[type] || 'encargo';
  let message;
  if (error === 'all_busy') {
    message = `No hay un agente libre para ${label}. Ocupados: ${busyText || 'todos'}. Puedo esperar o asignarlo explícitamente.`;
  } else if (error === 'no_capability') {
    message = `No hay un agente activo con capacidad para ${label}. Dime otro tipo de encargo o el nombre de un agente.`;
  } else if (error === 'ambiguous') {
    message = `Hay varios agentes que coinciden: ${names}. Dime el id exacto.`;
  } else if (error === 'not_found') {
    message = `No encontré ese agente. Agentes disponibles: ${names || 'ninguno'}.`;
  } else if (error === 'unavailable') {
    message = `El agente ${agent?.name || ''} no está activo ahora. Elige otro o revisa Organización.`;
  } else {
    message = `No encontré un agente para ${label}. ${names ? `Candidatos: ${names}.` : 'Revisa la organización.'}`;
  }
  return {
    ok: false,
    status: 'no_agent',
    code: 'NO_AGENT',
    reason: error,
    missing,
    agent: agent ? { id: agent.id, name: agent.name } : null,
    candidates: candidates.map((member) => ({ id: member.id, name: member.name, title: member.title, team: member.team })),
    busy,
    message,
    reply: message,
    requiresApproval: false,
    actions: []
  };
}

function assertBrief(brief, type) {
  if (!brief) return { ok: false, status: 'needs_brief', code: 'BRIEF_REQUIRED', message: '¿Qué encargo quieres delegar? Describe el brief en una frase.', reply: '¿Qué encargo quieres delegar? Describe el brief en una frase.' };
  if (brief.length < 3) return { ok: false, status: 'needs_brief', code: 'BRIEF_TOO_SHORT', message: 'El brief es demasiado corto; dame al menos una frase.', reply: 'El brief es demasiado corto; dame al menos una frase.' };
  if (['presentation', 'document', 'code'].includes(type) && brief.length < 10) {
    return { ok: false, status: 'needs_brief', code: 'BRIEF_TOO_SHORT', message: 'Para un encargo de Studio necesito un brief de al menos 10 caracteres.', reply: 'Para un encargo de Studio necesito un brief de al menos 10 caracteres.' };
  }
  return null;
}

function publicAgent(agent) {
  return {
    id: agent.id,
    name: agent.name,
    title: agent.title || '',
    teamId: agent.team || '',
    team: memberTeam(getOrganization(), agent)?.name || agent.team || '',
    capabilities: memberCapabilities(agent)
  };
}

function jobActions(job) {
  return [{
    type: 'studio_job',
    status: job.status || 'queued',
    jobId: job.id,
    title: job.title,
    jobType: job.type,
    agentId: job.agentId || null
  }];
}

function taskActions(task) {
  return [{
    type: 'task',
    status: task.status || 'open',
    taskId: task.id,
    title: task.title,
    due: task.due || null,
    owner: task.owner || null,
    person: task.person || null
  }];
}

async function annotateStudioJob(jobId, agent, delegation) {
  await store.mutate((data) => {
    const organization = data.organization;
    const job = organization?.jobs?.find((item) => item.id === jobId);
    if (!job) return;
    job.agentId = agent.id;
    job.agentName = agent.name;
    job.teamId = agent.team || job.teamId || null;
    job.delegation = {
      ...delegation,
      agentId: agent.id,
      agentName: agent.name,
      delegatedAt: new Date().toISOString()
    };
  }, { label: 'agent-delegate-job' });
}

/**
 * Punto de entrada único del router. No ejecuta efectos externos: los jobs
 * Studio y las tareas son internos; el correo queda bloqueado/propuesta.
 */
async function delegateAgentCore(input = {}, { data = store.get(), now = Date.now(), timezone = null, settings = null } = {}) {
  const org = getOrganization(data);
  const tz = timezone || DEFAULT_TIMEZONE;
  const type = inferType(input);
  const brief = briefFrom(input);
  const missingBrief = assertBrief(brief, type);
  if (missingBrief) return { ...missingBrief, type, brief, actions: [] };

  const freeOnly = freeOnlyRequested(input);
  return withDelegateLock(async () => {
    const current = getOrganization(data);
    const selection = selectAgent(current, { input, type, freeOnly });
    if (selection.error) return { ...noAgentResult({ ...selection, type }), type, brief, actions: [] };
    const agent = selection.agent;
    const agentInfo = publicAgent(agent);

    if (type === 'email') {
      if (!gmailReadGranted(data)) {
        const reply = `Necesito que conectes Gmail con permiso de lectura antes de preparar correo. No redacté contenido ni envié nada.`;
        return {
          ok: false,
          status: 'needs_connection',
          code: 'EMAIL_CONNECTION_REQUIRED',
          type,
          brief,
          agent: agentInfo,
          reason: 'gmail-read-scope-required',
          requiresApproval: true,
          action: 'email',
          message: reply,
          reply,
          actions: []
        };
      }
      if (input.consent !== true) {
        const reply = `Puedo leer el correo con tu consentimiento, pero no lo haré sin que lo confirmes. Tampoco inventé contenido ni envié nada.`;
        return {
          ok: false,
          status: 'needs_consent',
          code: 'EMAIL_CONSENT_REQUIRED',
          type,
          brief,
          agent: agentInfo,
          requiresApproval: true,
          action: 'email',
          message: reply,
          reply,
          actions: []
        };
      }
      const reply = `Correo listo para revisión con ${agent.name}. Solo lectura consentida; cualquier envío pasa por una propuesta y tu aprobación. No inventé contenido.`;
      return {
        ok: true,
        status: 'ready_read_only',
        code: null,
        type,
        brief,
        agent: agentInfo,
        action: 'email',
        mode: 'read_only',
        requiresApproval: true,
        message: reply,
        reply,
        actions: []
      };
    }

    if (type === 'task' || type === 'research') {
      const dueInfo = resolveTaskDueDate({ deadline: input.deadline, dueDate: input.dueDate, brief, now, timezone: tz, settings: settings || data.settings || {} });
      if (dueInfo.error) {
        const reply = dueInfo.error === 'deadline-in-past'
          ? `La fecha límite ${dueInfo.deadline} ya pasó; no voy a crear una tarea con vencimiento pasado. Dame una fecha futura.`
          : `No pude interpretar la fecha límite «${input.deadline || input.dueDate || ''}». Usa AAAA-MM-DD o una frase como «el viernes».`;
        return {
          ok: false,
          status: 'needs_date',
          code: dueInfo.error === 'deadline-in-past' ? 'DEADLINE_IN_PAST' : 'INVALID_DEADLINE',
          type,
          brief,
          agent: agentInfo,
          action: 'task',
          requiresApproval: false,
          message: reply,
          reply,
          actions: []
        };
      }
      const title = titleFrom(input, brief) || `Encargo para ${agent.name}`;
      let task;
      await store.mutate((state) => {
        task = createTask(state, {
          title,
          due: dueInfo.due,
          priority: input.priority || 'P2',
          origin: 'agente',
          person: agent.name,
          notes: `${brief}${dueInfo.assumption ? `\n${dueInfo.assumption}` : ''}`.slice(0, 2000)
        });
      }, { label: 'agent-delegate-task' });
      const marginText = dueInfo.deadline
        ? `vencimiento ${dueInfo.due} (${dueInfo.marginDays} día(s) antes del límite ${dueInfo.deadline})`
        : 'sin fecha límite explícita';
      const reply = `Asigné «${title}» a ${agent.name} (${agent.title || agent.id}); tarea ${task.id} con ${marginText}. ${dueInfo.assumption || ''}`.trim();
      return {
        ok: true,
        status: 'delegated',
        code: null,
        type,
        brief,
        agent: agentInfo,
        action: 'task',
        task,
        dueDate: dueInfo.due,
        deadline: dueInfo.deadline,
        marginDays: dueInfo.marginDays,
        assumption: dueInfo.assumption,
        timezone: tz,
        requiresApproval: false,
        message: reply,
        reply,
        actions: taskActions(task)
      };
    }

    // presentation/document/code → Studio job.
    const jobType = type;
    let job;
    try {
      job = await enqueueStudioJob({
        type: jobType,
        title: titleFrom(input, brief),
        brief,
        teamId: agent.team || null,
        audience: input.audience,
        style: input.style,
        slideCount: input.slideCount
      });
    } catch (error) {
      const reply = error?.message || 'No se pudo crear el encargo de Studio.';
      return {
        ok: false,
        status: 'job_error',
        code: error?.code || 'STUDIO_JOB_ERROR',
        type,
        brief,
        agent: agentInfo,
        action: 'studio_job',
        message: reply,
        reply,
        actions: []
      };
    }
    await annotateStudioJob(job.id, agent, { brief, type: jobType });
    const assigned = (getOrganization(data).jobs || []).find((item) => item.id === job.id) || job;
    const reply = `Delegué «${assigned.title}» a ${agent.name} (${agent.title || agent.id}) como ${AGENT_TYPE_LABELS[jobType] || jobType}. Studio job ${assigned.id} en estado ${assigned.status}; el siguiente paso es revisar el resultado en Studio.`;
    return {
      ok: true,
      status: 'delegated',
      code: null,
      type,
      brief,
      agent: agentInfo,
      action: 'studio_job',
      job: assigned,
      jobId: assigned.id,
      jobStatus: assigned.status,
      teamId: assigned.teamId || agent.team || null,
      requiresApproval: false,
      message: reply,
      reply,
      actions: jobActions(assigned)
    };
  });
}

/** Alias para integraciones que ya usan “asignar agente”. */
export const assignAgent = delegateAgent;

const batchCache = new Map();
const BATCH_CACHE_TTL_MS = 10 * 60 * 1000;
const BATCH_CACHE_MAX = 20;

function cloneResult(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

function batchLimitOf(options = {}, data = store.get()) {
  const configured = options.limit ?? data.settings?.agents?.batchLimit ?? 4;
  const n = Math.round(Number(configured) || 4);
  return Math.max(1, Math.min(8, n));
}

/**
 * Delegación por lote: snapshot compartido una vez, copia por orden y
 * Promise.all por tandas con límite. Una orden fallida no cancela las demás.
 */
export async function delegateBatch(orders = [], options = {}) {
  const data = options.data || store.get();
  const list = Array.isArray(orders) ? orders.slice(0, 50) : [];
  if (!list.length) {
    return { ok: false, status: 'needs_orders', code: 'ORDERS_REQUIRED', message: 'Envía un array orders con al menos una orden.', reply: 'Envía un array orders con al menos una orden.', actions: [] };
  }
  const limit = batchLimitOf(options, data);
  const baseContext = buildSharedContext({
    data,
    now: Number(options.now) || Date.now(),
    timezone: options.timezone || DEFAULT_TIMEZONE,
    maxChars: options.maxChars
  });
  const contextSnapshot = summarizeContext(baseContext, data);
  const seed = JSON.stringify(list) + String(options.idempotencyKey || '');
  const batchId = `BATCH-${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12).toUpperCase()}`;
  const idempotencyKey = String(options.idempotencyKey || batchId).slice(0, 120);
  const cached = batchCache.get(idempotencyKey);
  if (cached && Date.now() - cached.at < BATCH_CACHE_TTL_MS) {
    return { ...cloneResult(cached.result), idempotent: true };
  }

  const results = new Array(list.length);
  for (let start = 0; start < list.length; start += limit) {
    const chunk = list.slice(start, start + limit);
    // Promise.all por tanda: las órdenes de una misma tanda corren en paralelo.
    const settled = await Promise.all(chunk.map(async (input, offset) => {
      const index = start + offset;
      const contextCopy = cloneContext(baseContext);
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return {
          order: index + 1,
          ok: false,
          status: 'invalid_order',
          code: 'INVALID_ORDER',
          message: `La orden ${index + 1} debe ser un objeto.`,
          reply: `La orden ${index + 1} debe ser un objeto.`,
          actions: [],
          context: contextCopy,
          contextDigest: contextCopy.digest,
          contextSnapshot
        };
      }
      try {
        return await delegateAgent(input, {
          ...options,
          data,
          now: options.now,
          timezone: options.timezone,
          sharedContext: contextCopy,
          order: index + 1
        });
      } catch (error) {
        return {
          order: index + 1,
          ok: false,
          status: 'error',
          code: error?.code || 'DELEGATION_ERROR',
          message: error?.message || 'La orden falló sin afectar a las demás.',
          reply: error?.message || 'La orden falló sin afectar a las demás.',
          actions: [],
          context: contextCopy,
          contextDigest: contextCopy.digest,
          contextSnapshot
        };
      }
    }));
    for (let i = 0; i < settled.length; i += 1) results[start + i] = settled[i];
  }

  const failed = results.filter((item) => !item?.ok).length;
  const selectedAgents = results.map((item) => item?.agent?.id || 'router');
  const result = {
    ok: true,
    status: 'batch_completed',
    batchId,
    idempotencyKey,
    limit,
    count: results.length,
    failed,
    partial: failed > 0,
    agents: { selected: selectedAgents, unique: [...new Set(selectedAgents)], count: new Set(selectedAgents).size },
    contextSnapshot,
    contextDigest: baseContext.digest,
    results,
    actions: [{ type: 'batch_completed', batchId, count: results.length, failed }]
  };
  batchCache.set(idempotencyKey, { at: Date.now(), result: cloneResult(result) });
  while (batchCache.size > BATCH_CACHE_MAX) {
    const oldest = batchCache.keys().next().value;
    batchCache.delete(oldest);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Cola persistente de trabajos de agentes (t71)                       */
/* ------------------------------------------------------------------ */

export const AGENT_QUEUE_VERSION = 1;
export const AGENT_QUEUE_LIMIT_DEFAULT = 4;
export const AGENT_QUEUE_LIMIT_MAX = 8;
const AGENT_QUEUE_MAX_JOBS = 200;
const AGENT_QUEUE_MAX_ATTEMPTS = 3;
const AGENT_QUEUE_STALE_MS = 10 * 60_000;
const AGENT_QUEUE_STATUSES = Object.freeze(['queued', 'running', 'retrying', 'done', 'failed']);

function agentQueueLimit(data = store.get(), override = null) {
  const configured = override ?? data?.settings?.agents?.backgroundLimit
    ?? data?.settings?.agents?.batchLimit ?? AGENT_QUEUE_LIMIT_DEFAULT;
  const n = Math.round(Number(configured) || AGENT_QUEUE_LIMIT_DEFAULT);
  return Math.max(1, Math.min(AGENT_QUEUE_LIMIT_MAX, n));
}

function ensureAgentQueue(data) {
  if (!isObject(data.agents)) data.agents = {};
  if (!Array.isArray(data.agents.backgroundJobs)) data.agents.backgroundJobs = [];
  if (!isObject(data.agents.worker)) data.agents.worker = {};
  const worker = data.agents.worker;
  if (typeof worker.running !== 'boolean') worker.running = false;
  if (!Number.isFinite(Number(worker.totalRuns))) worker.totalRuns = 0;
  if (!Number.isFinite(Number(worker.totalJobs))) worker.totalJobs = 0;
  if (!Array.isArray(worker.lastResults)) worker.lastResults = [];
  if (!isObject(worker.lastByAgent)) worker.lastByAgent = {};
  worker.version = AGENT_QUEUE_VERSION;
  data.agents.backgroundJobs = data.agents.backgroundJobs.slice(-AGENT_QUEUE_MAX_JOBS);
  return data.agents;
}

function readAgentQueue(data = store.get()) {
  const raw = isObject(data?.agents) ? data.agents : {};
  return {
    jobs: Array.isArray(raw.backgroundJobs) ? raw.backgroundJobs : [],
    worker: isObject(raw.worker) ? raw.worker : {}
  };
}

function agentPauseReason(data = store.get()) {
  if (String(process.env.FEATURES_KILLSWITCH || '').trim().toLowerCase() === 'all') return 'kill-switch';
  if (data?.settings?.features?.globalPaused === true) return 'global-paused';
  if (data?.settings?.agents?.backgroundPaused === true) return 'agents-paused';
  return null;
}

function publicAgentJob(job) {
  if (!job || typeof job !== 'object') return null;
  const input = isObject(job.input) ? job.input : {};
  return {
    id: job.id,
    key: job.key,
    status: job.status,
    attempts: Number(job.attempts) || 0,
    type: input.type || null,
    title: clean(input.title, 200) || null,
    brief: clean(input.brief || input.text || input.description, 400) || null,
    agentId: input.agentId || input.agent || null,
    createdAt: job.createdAt || null,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    nextAttemptAt: job.nextAttemptAt || null,
    error: job.error || null,
    result: job.result || null
  };
}

/**
 * Encola órdenes de agente. La clave de idempotencia se deriva de la orden y
 * del `idempotencyKey`; repetirla no crea otro job.
 */
export async function enqueueAgentJobs(orders = [], options = {}) {
  const list = Array.isArray(orders) ? orders.slice(0, 50) : [];
  if (!list.length) {
    return { ok: false, code: 'ORDERS_REQUIRED', message: 'Envía al menos una orden de agente.', items: [], count: 0 };
  }
  const idempotencyKey = String(options.idempotencyKey || '').slice(0, 120);
  let created = [];
  let duplicates = 0;
  let limit = AGENT_QUEUE_LIMIT_DEFAULT;
  await store.mutate((data) => {
    const queue = ensureAgentQueue(data);
    limit = agentQueueLimit(data, options.limit);
    const keys = new Set(queue.backgroundJobs.map((job) => job?.key).filter(Boolean));
    const stamp = new Date().toISOString();
    for (const input of list) {
      if (!isObject(input)) continue;
      const safeInput = JSON.parse(JSON.stringify(input));
      const key = crypto.createHash('sha256')
        .update(JSON.stringify([idempotencyKey, safeInput]))
        .digest('hex').slice(0, 16);
      if (keys.has(key)) {
        duplicates += 1;
        continue;
      }
      keys.add(key);
      const job = {
        id: `AGJ-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
        key,
        input: safeInput,
        status: 'queued',
        attempts: 0,
        createdAt: stamp,
        updatedAt: stamp,
        startedAt: null,
        finishedAt: null,
        nextAttemptAt: null,
        error: null,
        result: null
      };
      queue.backgroundJobs.push(job);
      created.push(job);
    }
    queue.worker.limit = limit;
    queue.worker.paused = agentPauseReason(data) || null;
  }, { label: 'agents-enqueue-background' });
  return {
    ok: true,
    items: created.map(publicAgentJob),
    count: created.length,
    duplicates,
    limit
  };
}

/** Estado persistente de la cola y del worker (sin secretos). */
export function agentQueueStatus(options = {}) {
  const data = options.data || store.get();
  const { jobs, worker } = readAgentQueue(data);
  const limit = agentQueueLimit(data, options.limit ?? worker.limit ?? null);
  const sorted = [...jobs].sort((a, b) => {
    const at = Date.parse(a?.createdAt || '') || 0;
    const bt = Date.parse(b?.createdAt || '') || 0;
    return bt - at;
  });
  const max = Math.max(1, Math.min(200, Number(options.max) || 50));
  const active = jobs.filter((job) => ['queued', 'running', 'retrying'].includes(String(job?.status || '')));
  const done = jobs.filter((job) => job?.status === 'done').length;
  const failed = jobs.filter((job) => job?.status === 'failed').length;
  const pauseReason = agentPauseReason(data);
  return {
    version: AGENT_QUEUE_VERSION,
    running: worker.running === true,
    paused: !!pauseReason,
    pauseReason,
    limit,
    maxLimit: AGENT_QUEUE_LIMIT_MAX,
    counts: {
      jobs: jobs.length,
      active: active.length,
      queued: jobs.filter((job) => job?.status === 'queued').length,
      running: jobs.filter((job) => job?.status === 'running').length,
      retrying: jobs.filter((job) => job?.status === 'retrying').length,
      done,
      failed
    },
    lastRunAt: worker.lastRunAt || null,
    lastError: worker.lastError || null,
    totalRuns: Number(worker.totalRuns) || 0,
    totalJobs: Number(worker.totalJobs) || 0,
    lastResults: Array.isArray(worker.lastResults) ? worker.lastResults.slice(-20) : [],
    lastByAgent: isObject(worker.lastByAgent) ? { ...worker.lastByAgent } : {},
    activeJobs: active.slice(0, 20).map(publicAgentJob),
    items: sorted.slice(0, max).map(publicAgentJob),
    count: Math.min(sorted.length, max),
    total: jobs.length
  };
}

/**
 * Procesa hasta `limit` trabajos en paralelo. Cada orden se aísla: un error no
 * cancela las demás. Las órdenes son idempotentes por su clave persistida.
 */
export async function processAgentJobs(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  if (Number.isNaN(now.getTime())) return { ok: false, error: 'Fecha inválida.' };
  const data = store.get();
  if (!options.force && agentPauseReason(data)) {
    const reason = agentPauseReason(data);
    return { ok: true, skipped: true, reason, processed: 0 };
  }
  const limit = agentQueueLimit(data, options.limit ?? readAgentQueue(data).worker.limit ?? null);
  const staleBefore = now.getTime() - AGENT_QUEUE_STALE_MS;
  let claimed = [];
  await store.mutate((current) => {
    const queue = ensureAgentQueue(current);
    for (const job of queue.backgroundJobs) {
      if (job.status !== 'running') continue;
      const started = Date.parse(job.startedAt || '');
      if (Number.isFinite(started) && started < staleBefore) {
        job.status = 'retrying';
        job.nextAttemptAt = now.toISOString();
        job.error = job.error || 'Worker interrumpido; se reintenta.';
      }
    }
    const candidates = queue.backgroundJobs
      .filter((job) => ['queued', 'retrying'].includes(job.status)
        && (!job.nextAttemptAt || Date.parse(job.nextAttemptAt) <= now.getTime()))
      .sort((a, b) => (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0))
      .slice(0, limit);
    for (const job of candidates) {
      job.status = 'running';
      job.attempts = (Number(job.attempts) || 0) + 1;
      job.startedAt = now.toISOString();
      job.updatedAt = now.toISOString();
      job.nextAttemptAt = null;
      job.error = null;
      claimed.push(JSON.parse(JSON.stringify(job)));
    }
    queue.worker.running = claimed.length > 0;
    queue.worker.limit = limit;
    if (claimed.length) queue.worker.lastRunAt = now.toISOString();
  }, { label: 'agents-background-claim' });

  if (!claimed.length) {
    const status = agentQueueStatus({ data: store.get(), limit });
    return { ok: true, skipped: status.counts.active > 0, reason: status.counts.active > 0 ? 'not-due' : 'empty', processed: 0, limit, status };
  }

  const settled = await Promise.all(claimed.map(async (job) => {
    try {
      const result = await delegateAgent(job.input, {
        now: now.getTime(),
        timezone: options.timezone || DEFAULT_TIMEZONE,
        channel: job.input.channel || 'background',
        source: 'scheduler'
      });
      return { job, result, error: null };
    } catch (error) {
      return { job, result: null, error };
    }
  }));

  let status;
  await store.mutate((current) => {
    const queue = ensureAgentQueue(current);
    const finishedAt = new Date().toISOString();
    queue.worker.lastResults = Array.isArray(queue.worker.lastResults) ? queue.worker.lastResults : [];
    queue.worker.lastByAgent = isObject(queue.worker.lastByAgent) ? queue.worker.lastByAgent : {};
    for (const entry of settled) {
      const job = queue.backgroundJobs.find((item) => item?.id === entry.job.id);
      if (!job) continue;
      const failed = !!entry.error || entry.result?.ok === false;
      const agentId = entry.result?.agent?.id || entry.result?.agentId
        || job.input?.agentId || job.input?.agent || 'jarvis';
      const errorText = entry.error
        ? clean(entry.error.message || entry.error, 400)
        : failed
          ? clean(entry.result?.message || entry.result?.code || 'El agente no completó la orden.', 400)
          : null;
      if (entry.error && (Number(job.attempts) || 1) < AGENT_QUEUE_MAX_ATTEMPTS) {
        job.status = 'retrying';
        job.nextAttemptAt = new Date(now.getTime() + 60_000 * Math.max(1, Number(job.attempts) || 1)).toISOString();
      } else {
        job.status = failed ? 'failed' : 'done';
        job.finishedAt = finishedAt;
        job.nextAttemptAt = null;
      }
      job.updatedAt = finishedAt;
      job.error = errorText;
      job.result = {
        status: entry.result?.status || (failed ? 'error' : 'done'),
        ok: entry.result?.ok === true,
        agentId,
        action: entry.result?.action || null,
        jobId: entry.result?.jobId || entry.result?.job?.id || null,
        taskId: entry.result?.task?.id || null,
        message: clean(entry.result?.message || '', 300) || null
      };
      const summary = {
        id: job.id,
        status: job.status,
        agentId,
        type: job.result.status,
        title: clean(job.input?.title, 120) || null,
        error: job.error,
        finishedAt
      };
      queue.worker.lastResults.push(summary);
      queue.worker.lastByAgent[agentId] = summary;
      queue.worker.totalJobs = (Number(queue.worker.totalJobs) || 0) + 1;
      if (entry.error) queue.worker.lastError = errorText;
    }
    queue.worker.lastResults = queue.worker.lastResults.slice(-20);
    queue.worker.totalRuns = (Number(queue.worker.totalRuns) || 0) + 1;
    queue.worker.running = false;
    status = agentQueueStatus({ data: current, limit });
  }, { label: 'agents-background-finish' });

  return {
    ok: true,
    processed: settled.length,
    limit,
    results: settled.map((entry) => ({
      id: entry.job.id,
      ok: !entry.error && entry.result?.ok !== false,
      status: entry.error ? 'error' : (entry.result?.status || 'done'),
      agentId: entry.result?.agent?.id || entry.result?.agentId || entry.job.input?.agentId || null,
      error: entry.error ? clean(entry.error.message || entry.error, 300) : entry.result?.message || null,
      result: entry.result || null
    })),
    status
  };
}

/** Estado combinado para el scheduler/API (cola + pausa + última ejecución). */
export function agentBackgroundStatus(options = {}) {
  return agentQueueStatus(options);
}

export { AGENT_QUEUE_STATUSES };

/** Wrapper público: añade el snapshot compartido y registra la interacción. */
export async function delegateAgent(input = {}, options = {}) {
  const data = options.data || store.get();
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || DEFAULT_TIMEZONE;
  const shared = options.sharedContext || buildSharedContext({
    data, now, timezone,
    agentId: input.agentId || input.agent || null,
    agentName: input.agent || null
  });
  const context = cloneContext(shared);
  let result;
  try {
    result = await delegateAgentCore(input, { ...options, data, now, timezone, sharedContext: context });
  } catch (error) {
    const reply = error?.message || 'No se pudo delegar el encargo.';
    result = {
      ok: false,
      status: 'error',
      code: error?.code || 'DELEGATION_ERROR',
      type: inferType(input),
      brief: briefFrom(input),
      agent: null,
      message: reply,
      reply,
      actions: []
    };
  }
  const agentId = result.agent?.id || 'router';
  const agentName = result.agent?.name || 'Router';
  const contextSnapshot = summarizeContext(context, data);
  const enriched = {
    ...result,
    order: Number.isInteger(Number(options.order)) ? Number(options.order) : 1,
    agentId: result.agent?.id || null,
    agentName: result.agent?.name || null,
    context,
    contextDigest: context.digest,
    contextSnapshot
  };
  try {
    await captureInteraction({
      channel: input.channel || 'agents',
      userId: input.userId || 'router',
      text: input.brief || input.text || '',
      reply: enriched.message || enriched.reply || '',
      source: 'delegation',
      agentId,
      agentName,
      order: enriched.order,
      result: { status: enriched.status, ok: enriched.ok, action: enriched.action || null, jobId: enriched.jobId || null, taskId: enriched.task?.id || null },
      contextDigest: context.digest
    });
  } catch { /* la interacción nunca debe romper la delegación */ }
  return enriched;
}

export { listStudioJobs };
