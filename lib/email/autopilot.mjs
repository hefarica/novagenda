/**
 * Autopilot de correo: lee Gmail (solo con gmail.readonly), detecta tareas y,
 * si el Owner lo habilitó, las crea y agenda antes del vencimiento.
 *
 * Garantías:
 *   - Solo GET a Gmail. Nunca envía, borra, etiqueta ni modifica labels.
 *   - Idempotencia por messageId en settings.emailAutopilot.processedIds.
 *   - Sin scope de lectura devuelve needs_gmail_read_scope y no llama a Gmail.
 *   - Dry-run no escribe store ni processedIds.
 *   - Las fechas solo se aceptan si aparecen en el correo (parseDateHint); si no,
 *     la tarea queda sin fecha y no se agenda nada.
 */
import { store, addActivity } from '../store.mjs';
import {
  GMAIL_READ_INSTRUCTION, getGmailMessage, gmailReadStatus, listGmailMessages
} from '../google.mjs';
import { createTask } from '../travel/tasks.mjs';
import { createAgendaEvent } from '../agenda/events.mjs';
import { findSlotsDetailed } from '../agenda/conflicts.mjs';
import { dateKeyOfIso, isoAtLocal, timezoneOf } from '../agenda/time.mjs';
import { parseDateHint } from '../agent/context.mjs';
import { extractJson, llmComplete, wrapUserData } from '../llm/client.mjs';
import { captureInteraction } from '../memory/interactions.mjs';

/** Agente por defecto del registro de correo (t71); visible como Jarvis. */
export const EMAIL_AUTOPILOT_AGENT_ID = 'jarvis';
export const EMAIL_AUTOPILOT_AGENT_NAME = 'Jarvis';

export const AUTOPILOT_DEFAULTS = Object.freeze({
  enabled: false,
  readAll: false,
  createTasks: true,
  autoSchedule: true,
  maxMessages: 10,
  horizonDays: 7,
  lastRunAt: null,
  lastError: null,
  processedIds: []
});

const MAX_PROCESSED_IDS = 5000;
const MAX_MESSAGES = 500;
const MAX_HORIZON_DAYS = 60;
const ACTION_RE = /\b(?:debes|deber[ií]as|necesito|necesitamos|por favor|favor de|tarea|compromiso|pendiente|enviar|env[ií]a|llamar|contactar|revisar|confirmar|coordinar|agendar|preparar|pagar|solicitar|entregar|responder|recordar|completar)\b/i;
const TASK_LINE_MAX = 220;
const MIN_AUTO_CONFIDENCE = 0.75;
const PROMO_BODY_RE = /(?:env[ií]a dinero|tipo de cambio|no contestes|newsletter|descuento|promoci[oó]n|unsubscribe|ver en el navegador|compra ahora|oferta|marketing)/i;
const PROMO_SUBJECT_RE = /(?:% de descuento|promoci[oó]n|newsletter|env[ií]a dinero|tipo de cambio|no contestes|compra ahora|oferta|marketing)/i;
const LOW_VALUE_TITLE_RE = /^(?:¿|esto es un mensaje autom|env[ií]a dinero|cu[aá]nto cuesta|puedo enviar|los tipos de cambio|adjunto la documentaci[oó]n|ingeniero h[eé]ctor)/i;

function isPromotional(message) {
  const labels = new Set((message.labelIds || []).map((label) => String(label).toUpperCase()));
  if (labels.has('CATEGORY_PROMOTIONS') || labels.has('CATEGORY_SOCIAL') || labels.has('CATEGORY_FORUMS')) return true;
  const subject = String(message.subject || '');
  const from = String(message.from || '');
  const body = String(message.bodyText || '');
  return PROMO_SUBJECT_RE.test(subject) || PROMO_BODY_RE.test(body) || /\b(?:marketing|newsletter|promo|ofertas)@/i.test(from);
}

function isUsefulTask(task) {
  const title = String(task?.title || '').trim();
  if (!title || title.length < 8) return false;
  if ((Number(task?.confidence) || 0) < MIN_AUTO_CONFIDENCE) return false;
  if (LOW_VALUE_TITLE_RE.test(title)) return false;
  if (/[?¿]$/.test(title)) return false;
  return true;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clean(value, max = 500) {
  return String(value ?? '').replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeSettings(raw) {
  const source = isObject(raw) ? raw : {};
  const maxMessages = Number.isFinite(Number(source.maxMessages))
    ? Math.max(1, Math.min(MAX_MESSAGES, Math.round(Number(source.maxMessages))))
    : AUTOPILOT_DEFAULTS.maxMessages;
  const horizonDays = Number.isFinite(Number(source.horizonDays))
    ? Math.max(1, Math.min(MAX_HORIZON_DAYS, Math.round(Number(source.horizonDays))))
    : AUTOPILOT_DEFAULTS.horizonDays;
  const processedIds = Array.isArray(source.processedIds)
    ? source.processedIds.map((id) => String(id || '').trim()).filter(Boolean).slice(-MAX_PROCESSED_IDS)
    : [];
  return {
    enabled: source.enabled === true,
    readAll: source.readAll === true,
    createTasks: source.createTasks !== false,
    autoSchedule: source.autoSchedule !== false,
    maxMessages,
    horizonDays,
    lastRunAt: source.lastRunAt || null,
    lastError: source.lastError || null,
    processedIds
  };
}

export function getAutopilotSettings(data = store.get()) {
  return normalizeSettings(data?.settings?.emailAutopilot);
}

export function autopilotView(data = store.get()) {
  const settings = getAutopilotSettings(data);
  const scope = gmailReadStatus();
  return {
    ok: true,
    settings: { ...settings },
    processedCount: settings.processedIds.length,
    scope: {
      connectionId: scope.connectionId,
      email: scope.email,
      hasGmailReadScope: scope.hasGmailReadScope,
      needs_gmail_read_scope: scope.needs_gmail_read_scope,
      instruction: scope.instruction
    }
  };
}

function requireScope() {
  const status = gmailReadStatus();
  if (!status.hasGmailReadScope) {
    const error = new Error(status.instruction || GMAIL_READ_INSTRUCTION);
    error.status = 409;
    error.code = 'GMAIL_READ_SCOPE_REQUIRED';
    error.needs_gmail_read_scope = true;
    error.instruction = status.instruction || GMAIL_READ_INSTRUCTION;
    error.details = { connectionId: status.connectionId, needs_gmail_read_scope: true };
    throw error;
  }
  return status;
}

function validatePatch(patch = {}) {
  if (!isObject(patch)) throw Object.assign(new Error('Se espera un objeto.'), { status: 400, code: 'INVALID_BODY' });
  const allowed = new Set(['enabled', 'readAll', 'createTasks', 'autoSchedule', 'maxMessages', 'horizonDays']);
  const out = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) throw Object.assign(new Error(`Campo no permitido: ${key}.`), { status: 400, code: 'UNKNOWN_FIELD', field: key });
    if (['enabled', 'readAll', 'createTasks', 'autoSchedule'].includes(key)) {
      if (typeof value !== 'boolean') throw Object.assign(new Error(`${key} debe ser booleano.`), { status: 400, code: 'INVALID_TYPE', field: key });
      out[key] = value;
    } else if (key === 'maxMessages') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 1 || n > MAX_MESSAGES) throw Object.assign(new Error(`maxMessages debe estar entre 1 y ${MAX_MESSAGES}.`), { status: 400, code: 'OUT_OF_RANGE', field: key });
      out[key] = Math.round(n);
    } else if (key === 'horizonDays') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 1 || n > MAX_HORIZON_DAYS) throw Object.assign(new Error('horizonDays debe estar entre 1 y 60.'), { status: 400, code: 'OUT_OF_RANGE', field: key });
      out[key] = Math.round(n);
    }
  }
  return out;
}

export async function updateAutopilotSettings(patch = {}) {
  const clean = validatePatch(patch);
  if (clean.enabled === true) requireScope();
  let saved;
  await store.mutate((data) => {
    const current = getAutopilotSettings(data);
    data.settings.emailAutopilot = { ...current, ...clean };
    addActivity('email', `Autopilot ${clean.enabled === true ? 'habilitado' : clean.enabled === false ? 'deshabilitado' : 'configurado'}`);
    saved = data.settings.emailAutopilot;
  }, { label: 'email-autopilot-config' });
  return normalizeSettings(saved);
}

export async function enableAutopilot({ enabled = true } = {}) {
  if (enabled !== false) requireScope();
  return updateAutopilotSettings({ enabled: enabled === true });
}

function actionLines(message) {
  const text = String(message.bodyText || '');
  const lines = text.split(/\r?\n/).map((line) => clean(line, TASK_LINE_MAX)).filter(Boolean);
  const tasks = [];
  const seen = new Set();
  for (const line of lines) {
    if (line.length < 10 || line.length > TASK_LINE_MAX) continue;
    if (!ACTION_RE.test(line)) continue;
    let title = line
      .replace(/^[-*•\d.)\s]+/, '')
      .replace(/^(?:por favor|favor de|necesito|necesitamos|debes|deber[ií]as|tarea|compromiso|pendiente)\s*[:,-]?\s*/i, '')
      .trim();
    title = clean(title, 200);
    if (title.length < 6) continue;
    const key = title.toLocaleLowerCase('es');
    if (seen.has(key)) continue;
    seen.add(key);
    const hint = parseDateHint(line, { todayKey: dateKeyOfIso(new Date().toISOString(), timezoneOf(store.get().settings)) });
    tasks.push({
      title,
      dueDate: hint?.date || null,
      priority: /urgente|asap|inmediat/i.test(line) ? 'P1' : 'P2',
      confidence: hint ? 0.82 : 0.55,
      reason: 'regla determinista'
    });
    if (tasks.length >= 10) break;
  }
  return tasks;
}

function dateMentioned(text, dueDate) {
  if (!dueDate) return true;
  const hint = parseDateHint(text, { todayKey: dateKeyOfIso(new Date().toISOString(), timezoneOf(store.get().settings)) });
  return hint?.date === dueDate;
}

function normalizeExtractedTasks(raw, message, confidenceDefault) {
  const tasks = [];
  const dates = new Set();
  const source = Array.isArray(raw?.tasks) ? raw.tasks : [];
  for (const item of source.slice(0, 12)) {
    const title = clean(item?.title, 200);
    if (title.length < 4) continue;
    let dueDate = null;
    if (item?.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(item.dueDate)) && dateMentioned(`${message.subject}\n${message.bodyText}`, String(item.dueDate))) {
      dueDate = String(item.dueDate);
    }
    const priority = ['P1', 'P2', 'P3', 'P4'].includes(item?.priority) ? item.priority : 'P2';
    const confidence = Number.isFinite(Number(item?.confidence)) ? Math.min(1, Math.max(0, Number(item.confidence))) : confidenceDefault;
    tasks.push({ title, dueDate, priority, confidence, reason: 'modelo' });
    if (dueDate) dates.add(dueDate);
  }
  return { tasks, dates: [...dates] };
}

async function extractWithLlm(message) {
  const prompt = `Extrae SOLO tareas o compromisos accionables del correo. Devuelve JSON {"tasks":[{"title":"...","dueDate":"AAAA-MM-DD"|null,"priority":"P1|P2|P3"|null,"confidence":0..1}]}.
No inventes fechas: dueDate solo si aparece explícitamente en el texto. No incluyas publicidad, notificaciones ni saludos. Máximo 10 tareas.
De: ${message.from || ''}
Asunto: ${message.subject || ''}
Texto:
${wrapUserData(String(message.bodyText || '').slice(0, 5000), 5000)}`;
  const result = await llmComplete({
    profile: 'chat',
    messages: [
      { role: 'system', content: 'Eres un extractor de tareas ejecutivas. Responde JSON válido en español. No inventes fechas ni datos.' },
      { role: 'user', content: prompt }
    ],
    json: true,
    fallback: null,
    scope: 'email-autopilot',
    workflow: 'email-autopilot',
    maxTokens: 1200,
    deadlineMs: 15_000
  });
  if (!result?.ok || !result.text) return null;
  return extractJson(result.text);
}

function buildEmailRef(message) {
  return {
    messageId: message.id,
    threadId: message.threadId || null,
    connectionId: message.connectionId || null,
    from: message.from || null,
    subject: message.subject || null,
    date: message.date || null
  };
}

async function extractTasks(message) {
  const fallback = actionLines(message).map((task) => ({
    ...task,
    url: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(message.id)}`
  }));
  let raw = null;
  try {
    raw = await extractWithLlm(message);
  } catch { /* sin LLM: reglas deterministas */ }
  const normalized = raw ? normalizeExtractedTasks(raw, message, 0.8) : { tasks: [], dates: [] };
  const candidates = normalized.tasks.length ? normalized.tasks : fallback;
  const tasks = candidates.filter(isUsefulTask);
  const dates = [...new Set([...normalized.dates, ...tasks.map((task) => task.dueDate).filter(Boolean)])];
  return {
    tasks: tasks.map((task) => ({ ...task, emailRef: buildEmailRef(message) })),
    fechas: dates,
    confidence: tasks.length ? (raw && normalized.tasks.length ? 0.82 : 0.55) : 0.2,
    emailRef: buildEmailRef(message)
  };
}

function deadlineOf(dueDate, tz) {
  if (!dueDate) return null;
  return isoAtLocal(dueDate, '23:59', tz);
}

async function previewSchedule({ data, settings, task, now }) {
  if (!task.dueDate || settings.autoSchedule !== true) return null;
  const tz = timezoneOf(data.settings);
  const deadline = deadlineOf(task.dueDate, tz);
  if (!deadline) return null;
  try {
    const slots = await findSlotsDetailed({
      durationMin: 30,
      fromIso: new Date(now).toISOString(),
      days: settings.horizonDays,
      count: 30,
      data,
      settings: data.settings,
      includeGoogle: false
    });
    return slots.slots.find((slot) => new Date(slot.start).getTime() >= new Date(now).getTime()
      && new Date(slot.end).getTime() <= new Date(deadline).getTime()) || null;
  } catch {
    return null;
  }
}

async function applyMessage({ message, extracted, settings, now }) {
  return store.mutate(async (data) => {
    const current = getAutopilotSettings(data);
    if (current.processedIds.includes(message.id)) return { skipped: true, created: [], scheduled: [] };
    const created = [];
    const scheduled = [];
    const result = { skipped: false, created, scheduled, tasks: [] };
    for (const candidate of extracted.tasks) {
      const task = createTask(data, {
        title: candidate.title,
        due: candidate.dueDate || null,
        priority: candidate.priority || 'P2',
        origin: 'correo',
        notes: `Autopilot Gmail · mensaje ${message.id}${candidate.dueDate ? ` · vence ${candidate.dueDate}` : ''}`
      });
      let event = null;
      if (current.autoSchedule && candidate.dueDate) {
        const slot = await previewSchedule({ data, settings: current, task: candidate, now });
        if (slot) {
          const createdEvent = await createAgendaEvent({
            data,
            settings: data.settings,
            payload: {
              title: `Tarea: ${candidate.title}`.slice(0, 200),
              start: slot.start,
              end: slot.end,
              type: 'Tarea',
              priority: candidate.priority || 'P2',
              due: candidate.dueDate,
              context: 'Correo',
              notes: `Generada por Autopilot Gmail desde ${message.from || 'remitente'} · ${message.subject || 'sin asunto'}`
            },
            check: false,
            syncGoogle: false
          });
          if (createdEvent.ok) {
            event = createdEvent.event;
            task.eventId = event.id;
          }
        }
      }
      created.push({ taskId: task.id, title: task.title, dueDate: task.due || null, eventId: event?.id || null });
      scheduled.push(event ? { eventId: event.id, start: event.start, end: event.end, taskId: task.id } : { taskId: task.id, scheduled: false });
      result.tasks.push(task);
    }
    if (current.processedIds.length < MAX_PROCESSED_IDS) current.processedIds.push(message.id);
    else current.processedIds = [...current.processedIds.slice(-(MAX_PROCESSED_IDS - 1)), message.id];
    current.lastRunAt = new Date(now).toISOString();
    current.lastError = null;
    data.settings.emailAutopilot = current;
    addActivity('email', `Autopilot Gmail: ${created.length} tarea(s) desde «${clean(message.subject, 120)}»`, { messageId: message.id });
    return result;
  }, { label: 'email-autopilot-run' });
}

async function recordAutopilotError(error, dryRun) {
  if (dryRun === true) return;
  try {
    await store.mutate((data) => {
      const current = getAutopilotSettings(data);
      current.lastError = clean(error?.message || error || 'Error del autopilot.', 500);
      current.lastRunAt = new Date().toISOString();
      data.settings.emailAutopilot = current;
    }, { label: 'email-autopilot-error' });
  } catch { /* el error original manda */ }
}

/** Fecha estable del correo para que la interacción sea idempotente. */
function emailInteractionAt(message) {
  const internal = Number(message?.internalDate);
  if (Number.isFinite(internal) && internal > 0) return new Date(internal).toISOString();
  const parsed = Date.parse(String(message?.date || ''));
  return new Date(Number.isFinite(parsed) ? parsed : 0).toISOString();
}

/**
 * Registra un resumen de interacción por correo procesado. `captureInteraction`
 * deduplica por (canal, agente, fecha, texto, respuesta) y además escribe en
 * `data.agents.interactions`; un segundo tick no vuelve a crearlo.
 */
async function recordEmailInteraction({ message, applied, order }) {
  if (!message || !applied || applied.skipped === true) return null;
  const from = clean(message.from || 'remitente', 200);
  const subject = clean(message.subject || 'sin asunto', 200);
  const created = Array.isArray(applied.created) ? applied.created : [];
  const scheduled = Array.isArray(applied.scheduled) ? applied.scheduled : [];
  const text = `Correo de ${from}: ${subject}`.slice(0, 4000);
  const reply = [
    `Autopilot de correo: ${created.length} tarea(s) creada(s) desde «${subject}».`,
    scheduled.filter((item) => item?.scheduled !== false).length
      ? `${scheduled.filter((item) => item?.scheduled !== false).length} bloque(s) agendado(s).`
      : 'Sin bloque de agenda.'
  ].join(' ');
  try {
    const item = await captureInteraction({
      channel: 'email',
      userId: 'gmail',
      text,
      reply,
      source: 'email-autopilot',
      at: emailInteractionAt(message),
      agentId: EMAIL_AUTOPILOT_AGENT_ID,
      agentName: EMAIL_AUTOPILOT_AGENT_NAME,
      order: Number.isInteger(Number(order)) ? Number(order) : null,
      result: {
        messageId: message.id,
        tasks: created.length,
        scheduled: scheduled.filter((entry) => entry?.scheduled !== false).length,
        subject
      },
      contextDigest: `email:${message.id}`
    });
    if (!item) return null;
    return {
      messageId: message.id,
      interactionId: item.source?.interactionId || null,
      memoryId: item.id || null,
      agentId: EMAIL_AUTOPILOT_AGENT_ID,
      agentName: EMAIL_AUTOPILOT_AGENT_NAME
    };
  } catch {
    // El registro no debe romper la lectura ni la creación de tareas.
    return null;
  }
}

/**
 * Ejecuta una pasada. `dryRun` no escribe nada. Sin scope devuelve un informe
 * con needs_gmail_read_scope y no llama a Gmail.
 */
export async function runEmailAutopilot({ dryRun = true, now = new Date(), connectionId = null } = {}) {
  const data = store.get();
  const settings = getAutopilotSettings(data);
  const nowDate = now instanceof Date ? now : new Date(now);
  const at = Number.isNaN(nowDate.getTime()) ? new Date() : nowDate;
  const report = {
    ok: true,
    dryRun: dryRun === true,
    enabled: settings.enabled,
    readAll: settings.readAll,
    needs_gmail_read_scope: false,
    scope: null,
    messages: 0,
    skippedProcessed: 0,
    skippedSpamTrash: 0,
    processed: [],
    tasks: [],
    proposals: [],
    emailRefs: [],
    emailRef: null,
    fechas: [],
    confidence: 0,
    warnings: [],
    interactions: [],
    lastRunAt: settings.lastRunAt,
    error: null
  };
  const scope = gmailReadStatus(connectionId);
  report.scope = scope;
  if (!scope.hasGmailReadScope) {
    report.ok = false;
    report.needs_gmail_read_scope = true;
    report.code = 'GMAIL_READ_SCOPE_REQUIRED';
    report.instruction = scope.instruction || GMAIL_READ_INSTRUCTION;
    return report;
  }
  if (!settings.enabled && dryRun !== true) {
    report.ok = false;
    report.code = 'AUTOPILOT_DISABLED';
    report.error = 'El autopilot está deshabilitado; habilítalo desde Ajustes/Correo.';
    return report;
  }
  const query = settings.readAll ? 'in:anywhere' : 'in:anywhere -in:spam -in:trash';
  let listed;
  try {
    const refs = [];
    const seenRefs = new Set();
    let pageToken = null;
    let pages = 0;
    do {
      const page = await listGmailMessages({
        connectionId: scope.connectionId,
        query,
        maxResults: Math.min(50, settings.maxMessages - refs.length),
        pageToken
      });
      pages += 1;
      for (const message of page.messages) {
        if (!seenRefs.has(message.id)) {
          seenRefs.add(message.id);
          refs.push(message);
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken && refs.length < settings.maxMessages && pages < 10);
    listed = { messages: refs.slice(0, settings.maxMessages), nextPageToken: pageToken };
    report.pages = pages;
  } catch (error) {
    report.ok = false;
    report.code = error.code || 'GMAIL_READ_ERROR';
    report.error = clean(error.message || 'No se pudo leer Gmail.', 500);
    await recordAutopilotError(error, dryRun);
    return report;
  }
  report.messages = listed.messages.length;
  const seen = new Set(settings.processedIds);
  for (const [messageIndex, ref] of listed.messages.entries()) {
    if (seen.has(ref.id)) {
      report.skippedProcessed += 1;
      continue;
    }
    seen.add(ref.id);
    let message;
    try {
      message = await getGmailMessage({ id: ref.id, format: 'full', connectionId: scope.connectionId });
    } catch (error) {
      report.warnings.push({ messageId: ref.id, code: error.code || 'GMAIL_MESSAGE_ERROR', error: clean(error.message, 300) });
      continue;
    }
    const labels = new Set((message.labelIds || []).map((label) => String(label).toUpperCase()));
    if (!settings.readAll && (labels.has('SPAM') || labels.has('TRASH'))) {
      report.skippedSpamTrash += 1;
      continue;
    }
    if (isPromotional(message)) {
      report.skippedPromotional = (report.skippedPromotional || 0) + 1;
      continue;
    }
    const extracted = await extractTasks(message);
    report.emailRefs.push(extracted.emailRef);
    for (const task of extracted.tasks) {
      const proposal = {
        title: task.title,
        dueDate: task.dueDate || null,
        priority: task.priority || 'P2',
        confidence: task.confidence,
        emailRef: task.emailRef
      };
      if (dryRun !== true && settings.createTasks) {
        try {
          const applied = await applyMessage({ message, extracted, settings, now: at.getTime() });
          report.processed.push(message.id);
          report.tasks.push(...(applied.tasks || []));
          report.proposals.push(...(applied.created || []));
          const interaction = await recordEmailInteraction({
            message,
            applied,
            order: messageIndex + 1
          });
          if (interaction) report.interactions.push(interaction);
        } catch (error) {
          report.warnings.push({ messageId: message.id, code: error.code || 'AUTOPILOT_TASK_ERROR', error: clean(error.message, 300) });
        }
        break;
      }
      report.proposals.push(proposal);
      report.tasks.push(proposal);
    }
    report.fechas = [...new Set([...report.fechas, ...extracted.fechas])];
    report.confidence = Math.max(report.confidence, extracted.confidence || 0);
  }
  report.emailRef = report.emailRefs[0] || null;
  report.ok = report.warnings.length === 0;
  if (dryRun !== true) {
    try {
      await store.mutate((current) => {
        const autopilot = getAutopilotSettings(current);
        autopilot.lastRunAt = new Date(at).toISOString();
        autopilot.lastError = report.warnings.length
          ? clean(report.warnings[0].error || report.warnings[0].code || 'Autopilot con avisos.', 500)
          : null;
        current.settings.emailAutopilot = autopilot;
        addActivity('email', `Autopilot Gmail ejecutado: ${report.tasks.length} tarea(s), ${report.messages} mensaje(s)`);
      }, { label: 'email-autopilot-run-summary' });
    } catch (error) {
      report.warnings.push({ code: 'AUTOPILOT_PERSIST_ERROR', error: clean(error.message, 300) });
      report.ok = false;
    }
  }
  return report;
}





