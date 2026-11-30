/**
 * Agente de agenda: intérprete LLM (protocolo JSON) + ejecución determinista.
 *
 * Contrato de comportamiento:
 *   - Los comandos históricos (HOY, CAPTURA, HECHO, POSPONER/MOVER, FOCO,
 *     CIERRE, SEMANA, balance) se resuelven SIEMPRE de forma determinista con el
 *     asistente de `lib/assistant.mjs` (compatibilidad exacta).
 *   - El lenguaje libre utiliza el perfil LLM `intent` (JSON). Con
 *     `agent_runtime=on` conversa y recorre herramientas con validación por
 *     paso; sin ese modo conserva el intérprete y fallback históricos.
 *   - Nunca se inventan fechas: si falta un dato, se pregunta.
 *   - Las acciones destructivas piden confirmación explícita (pendiente con
 *     token; se confirma con «sí» o con `confirmToken`).
 *   - Presupuesto total predeterminado de 25 s por petición. El runtime limita
 *     los pasos; el flujo histórico mantiene sus 3 iteraciones lógicas.
 */
import { store } from '../store.mjs';
import { dateKeyOfIso, formatShortDate, formatTime, timezoneOf } from '../agenda/time.mjs';
import { dashboard as computeDashboard } from '../assistant.mjs';
import { extractJson, llmComplete, localContext } from '../llm/client.mjs';
import { runWorkflow } from '../llm/workflows.mjs';
import { recordAction } from '../llm/usage.mjs';
import { traceLlm, redactPii } from '../llm/trace.mjs';
import { buildIntentSystemPrompt, buildIntentUserMessage } from './prompts.mjs';
import {
  ACTION_CATALOG, isDestructive, normalizeAction, requiresConfirmation, validateIntent
} from './schema.mjs';
import {
  applySlotChoice, resolveEventReference, resolveInboxReference, resolveRoutineReference, runTool
} from './tools.mjs';
import {
  conversationKey, getPending, newConfirmToken, readConversation, saveConversation
} from './memory.mjs';
import {
  assistantHasPending, dispatchGuaranteed, guaranteedKind, helpReply, parseLocalIntent
} from './fallback.mjs';
import { isAffirmative, isNegative, parseTimeHint, parseTimeRange } from './context.mjs';
import { consultTeam, consultTeamDeep, shouldConsult } from './team.mjs';
import { organizationSummary } from '../studio/org.mjs';
import { buildAgentMemoryContext } from '../memory/channels.mjs';
import { buildSharedContext } from '../agents/context.mjs';
import { captureInteraction } from '../memory/interactions.mjs';
import { assessToolResult, reaSummary } from './rea.mjs';
import { gmailReadStatus, publicConnections } from '../google.mjs';
import { TeamOrchestrator } from './teamOrchestrator.mjs';
import { getMode, runShadow } from '../features/registry.mjs';
import { isStopCommand, runConversationTurn } from './control.mjs';
import { runAgentRuntime } from './runtime.mjs';
import { validateRuntimeDecision } from './runtime-validation.mjs';
export const AGENT_MAX_ITERATIONS = 3;
export const AGENT_BUDGET_MS = 25_000;

const DELEGATION_PROMPT = `Acción adicional: delegar_agente (alias asignar_agente).
Úsala cuando el Owner pida delegar/asignar un encargo a un agente o al que esté libre.
Argumentos: {brief (obligatorio), agent? (nombre o id), type? ("presentation"|"document"|"code"|"task"|"email"|"research"), deadline? ("AAAA-MM-DD"), dueDate?, consent?}.
Para correo no inventes contenido; el router pedirá conexión/consentimiento. Para tareas con fecha límite usa la zona America/Bogota y no inventes fechas que no estén en el texto. No ejecutes envíos externos: el router solo crea tareas/jobs internos o propuestas.`;

function settingsNow() {
  const data = store.get();
  return { data, settings: data.settings || {}, timezone: timezoneOf(data.settings || {}) };
}

function when(iso, tz) {
  try {
    return `${formatShortDate(iso, tz)} ${formatTime(iso, tz)}`;
  } catch {
    return String(iso || '');
  }
}

function pendingPublic(pending) {
  if (!pending) return null;
  return {
    type: pending.type,
    action: pending.action || pending.toolAction || null,
    summary: pending.summary || null,
    question: pending.type === 'answer' ? pending.question || null : null,
    missingField: pending.type === 'answer' ? pending.missingField || null : null,
    // OJO: el serializador HTTP enmascara cualquier propiedad llamada `*token`;
    // por eso el token se publica como `confirmCode` (y se acepta igual en /api/agent/confirm).
    confirmCode: pending.token || null,
    requiresConfirmation: pending.type === 'confirm',
    options: Array.isArray(pending.slots)
      ? pending.slots.map((slot, index) => ({ index: index + 1, start: slot.start, end: slot.end }))
      : Array.isArray(pending.candidates)
        ? pending.candidates.map((candidate, index) => ({ index: index + 1, id: candidate.id, title: candidate.title, label: candidate.label }))
        : null,
    createdAt: pending.createdAt || null
  };
}

/* ------------------------------------------------------------------ */
/* Interpretación                                                      */
/* ------------------------------------------------------------------ */

async function interpretWithLlm(text, { conversation, channel, userId, scope, signal, deadlineMs, memoryContext = null, sharedContext = null }) {
  const memory = memoryContext || buildAgentMemoryContext(store.get(), { limit: 4, maxChars: 900 });
  const shared = sharedContext || buildSharedContext({ data: store.get(), agentId: 'jarvis', agentName: 'Jarvis' });
  const context = {
    ...localContext(),
    owner: memory.profile,
    ownerName: memory.ownerName,
    memoryText: memory.text,
    sharedText: shared.text,
    contextDigest: shared.digest
  };
  const result = await llmComplete({
    profile: 'intent',
    messages: [
      { role: 'system', content: `${buildIntentSystemPrompt(context)}\n\n${DELEGATION_PROMPT}` },
      {
        role: 'user',
        content: buildIntentUserMessage({
          text,
          history: conversation.messages.slice(-6),
          pending: conversation.pending
        })
      }
    ],
    json: true,
    fallback: null,
    scope,
    signal,
    deadlineMs,
    // El presupuesto se contabiliza bajo el perfil `intent` (así se puede
    // limitar por workflow desde POST /api/llm/config).
    workflow: 'intent'
  });
  traceLlm({
    workflow: 'agent',
    provider: result.provider,
    model: result.model,
    ok: result.ok,
    fallback: result.fallback,
    latencyMs: result.latencyMs,
    tokens: result.usage ? result.usage.totalTokens : null,
    chars: text.length,
    errorCode: result.errorCode,
    detail: result.error
  });
  if (!result.ok || !result.text) {
    return { used: false, provider: result.provider, model: result.model, latencyMs: result.latencyMs, usage: result.usage, attempts: result.attempts || [], errorCode: result.errorCode || 'LLM_UNAVAILABLE', error: result.error || null, raw: null };
  }
  const parsed = extractJson(result.text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { used: false, provider: result.provider, model: result.model, latencyMs: result.latencyMs, usage: result.usage, attempts: result.attempts || [], errorCode: 'LLM_JSON_INVALID', error: 'El proveedor LLM no devolvió un JSON válido.', raw: null };
  }
  return { used: true, provider: result.provider, model: result.model, latencyMs: result.latencyMs, usage: result.usage, attempts: result.attempts || [], errorCode: null, error: null, raw: parsed, cached: result.cached === true };
}

/* ------------------------------------------------------------------ */
/* Resúmenes enriquecidos                                              */
/* ------------------------------------------------------------------ */

async function polishSummary(action, result, ctx) {
  try {
    if (action === 'listar_dia') {
      const date = result?.data?.date || null;
      const polished = await runWorkflow('schedule_summary', { input: { date }, scope: ctx.scope, channel: ctx.channel, userId: ctx.userId, deadlineMs: ctx.remainingMs });
      return polished?.text || null;
    }
    if (action === 'resumen_semana') {
      const polished = await runWorkflow('weekly', { scope: ctx.scope, channel: ctx.channel, userId: ctx.userId, deadlineMs: ctx.remainingMs });
      return polished?.text || null;
    }
  } catch {
    /* el texto determinista es suficiente */
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Confirmaciones                                                      */
/* ------------------------------------------------------------------ */

function describeIntentForConfirmation(action, args, ctx) {
  const tz = ctx.timezone;
  const label = ACTION_CATALOG[action]?.label || action;
  if (action === 'mover_cita') {
    const resolved = resolveEventReference({ id: args.id, query: args.query });
    if (!resolved.ok) return resolved;
    const event = resolved.event;
    let target = '';
    if (Number.isFinite(Number(args.shiftMinutes))) {
      const minutes = Number(args.shiftMinutes);
      target = `${minutes >= 0 ? 'atrasarla' : 'adelantarla'} ${Math.abs(minutes)} min`;
    } else if (args.start && args.end) {
      target = `cambiar su horario a ${when(args.start, tz)}–${formatTime(args.end, tz)}`;
    } else if (args.time && args.endTime) {
      target = `cambiar su horario a las ${args.time}–${args.endTime} del mismo día`;
    } else if (args.endTime) {
      target = `cambiar solo su fin a las ${args.endTime} del mismo día`;
    } else if (args.date && args.time) {
      target = `moverla a ${args.date} ${args.time}`;
    } else if (args.time) {
      target = `moverla a las ${args.time} del mismo día`;
    } else {
      target = 'moverla';
    }
    return {
      ok: true,
      summary: `${target}: ${event.id} «${event.title}» (actualmente ${when(event.start, tz)}).`,
      event
    };
  }
  if (action === 'cancelar_cita' || action === 'completar_cita') {
    const resolved = resolveEventReference({ id: args.id, query: args.query });
    if (!resolved.ok) return resolved;
    const event = resolved.event;
    return {
      ok: true,
      summary: `${action === 'cancelar_cita' ? 'cancelar' : 'marcar como Hecho'} ${event.id} «${event.title}» del ${when(event.start, tz)}.`,
      event
    };
  }
  if (action === 'editar_rutina' || action === 'activar_rutina') {
    const resolved = resolveRoutineReference({ id: args.id, query: args.query }, ctx);
    if (!resolved.ok) return resolved;
    const routine = resolved.routine;
    if (action === 'activar_rutina') {
      const goingActive = args.active === undefined ? !routine.active : args.active === true;
      return { ok: true, summary: `${goingActive ? 'activar' : 'pausar'} la rutina ${routine.id} «${routine.title}».`, routine };
    }
    const fields = Object.keys(args).filter((key) => !['id', 'query'].includes(key));
    return { ok: true, summary: `editar la rutina ${routine.id} «${routine.title}» (${fields.join(', ') || 'sin cambios'}).`, routine };
  }
  if (action === 'convertir_inbox') {
    const resolved = resolveInboxReference({ id: args.id, query: args.query });
    if (!resolved.ok) return resolved;
    return { ok: true, summary: `convertir la captura ${resolved.item.id} «${String(resolved.item.input).slice(0, 80)}» en una cita.`, item: resolved.item };
  }
  if (action === 'enviar_correo') return { ok: true, summary: `preparar un correo a ${args.to || '(sin destinatario)'} con asunto «${args.subject || 'NOVAGENDA'}» para que el jefe lo apruebe en la Oficina.` };
  if (action === 'enviar_whatsapp') return { ok: true, summary: `preparar este WhatsApp para que el jefe lo apruebe en la Oficina: «${String(args.text || '').slice(0, 100)}».` };
  if (action === 'enviar_telegram') return { ok: true, summary: `preparar este mensaje de Telegram para que el jefe lo apruebe en la Oficina: «${String(args.text || '').slice(0, 100)}».` };
  if (action === 'enviar_documento') return { ok: true, summary: `preparar el envío del documento ${args.docId || '(sin DOC)'} para que el jefe lo apruebe en la Oficina.` };
  return { ok: true, summary: `${label.toLowerCase()}.` };
}

function pendingFromResolutionFailure(action, args, failure, ctx) {
  if (!failure || failure.code !== 'AMBIGUOUS') return null;
  const candidates = Array.isArray(failure.candidates) ? failure.candidates : [];
  if (!candidates.length) return null;
  return {
    type: 'choose',
    toolAction: action,
    action,
    args,
    candidates,
    token: newConfirmToken(),
    summary: 'Elige la opción correcta',
    source: ctx.intentSource || 'deterministic',
    createdAt: new Date().toISOString()
  };
}

/* ------------------------------------------------------------------ */
/* Ejecución                                                           */
/* ------------------------------------------------------------------ */

function buildConflictPending(action, args, result, ctx) {
  if (!Array.isArray(result.slots) || !result.slots.length) return null;
  return {
    type: 'choose',
    toolAction: action,
    action,
    args,
    agendaId: result.event?.id || args.id || null,
    slots: result.slots,
    allowUnverified: result.allowUnverified === true,
    token: newConfirmToken(),
    summary: 'Elige una alternativa disponible',
    source: ctx.intentSource || 'deterministic',
    createdAt: new Date().toISOString()
  };
}

async function explainConflictResult(action, result, ctx) {
  const payload = {
    reason: result.message,
    conflicts: result.conflicts || [],
    slots: result.slots || [],
    event: result.event || null
  };
  try {
    const explained = await runWorkflow('conflict', { input: payload, scope: ctx.scope, channel: ctx.channel, userId: ctx.userId, deadlineMs: ctx.remainingMs });
    if (explained?.text) return explained.text;
  } catch {
    /* se usa el mensaje determinista */
  }
  return result.message;
}

function pendingForQuestion(intent, ctx) {
  const originalAction = intent?.originalAction || null;
  const partialArgs = intent?.partialArgs && typeof intent.partialArgs === 'object'
    ? intent.partialArgs
    : (intent?.args && !intent.args.question ? intent.args : {});
  const missingField = intent?.missingField || null;
  if (!originalAction || !['crear_tarea', 'crear_cita', 'mover_cita', 'crear_meet'].includes(originalAction)) return null;
  return {
    type: 'answer',
    action: originalAction,
    args: partialArgs,
    originalText: ctx.originalText || '',
    question: intent.question || '¿Me das ese dato?',
    missingField,
    token: newConfirmToken(),
    source: ctx.intentSource || 'deterministic',
    createdAt: new Date().toISOString()
  };
}

/**
 * Si el usuario corrige un horario mientras hay una confirmación de mover,
 * conserva la cita pendiente y aplica el rango a esa misma acción. Sin esto,
 * «de 5:30 a 11» se trataría como una frase nueva y caería al menú genérico.
 */
function correctionForPending(text, pending) {
  if (!pending || pending.type !== 'confirm' || pending.action !== 'mover_cita') return null;
  const range = parseTimeRange(text);
  if (range) {
    const args = { ...(pending.args || {}), endTime: range.endTime };
    if (range.time) args.time = range.time;
    // «hasta las 11» corrige el fin, no vuelve a mover el inicio a las 11.
    if (range.endOnly) delete args.time;
    return { action: 'mover_cita', args, confidence: 0.95, issues: [], source: 'deterministic' };
  }
  // Corrección simple: «mejor a las 4» conserva la cita pendiente y cambia el inicio.
  const timeHint = parseTimeHint(text);
  if (timeHint) {
    const args = { ...(pending.args || {}), time: timeHint.time };
    delete args.endTime;
    return { action: 'mover_cita', args, confidence: 0.9, issues: [], source: 'deterministic' };
  }
  return null;
}

/** El LLM a veces confunde «hasta las 11» con el inicio; el texto manda. */
function applyTimeRangeGuard(intent, text) {
  if (!intent || intent.action !== 'mover_cita' || !intent.args || typeof intent.args !== 'object') return intent;
  const range = parseTimeRange(text);
  if (!range) return intent;
  const args = { ...intent.args, endTime: range.endTime };
  if (range.time) args.time = range.time;
  if (range.endOnly) delete args.time;
  return { ...intent, args, source: 'deterministic' };
}

async function executeIntent(intent, ctx, { confirmed = false } = {}) {
  if (ctx.signal?.aborted || (ctx.deadlineAt && Date.now() >= ctx.deadlineAt)) {
    const code = ctx.signal?.aborted ? 'AGENT_CANCELLED' : 'AGENT_DEADLINE';
    return { reply: ctx.signal?.aborted ? 'De acuerdo, me detengo.' : 'Se agotó el tiempo de este turno antes del siguiente paso.', intent, result: { ok: false, code, actions: [] }, pending: null };
  }
  if (ctx.runtime && getMode('agent_runtime') !== 'on') {
    return { reply: 'El agente conversacional está pausado; no ejecuté este paso.', intent, result: { ok: false, code: 'AGENT_RUNTIME_PAUSED', actions: [] }, pending: null };
  }
  const action = intent.action;
  if (action === 'preguntar') {
    return { reply: intent.question || '¿Me das más detalle?', intent, result: null, pending: pendingForQuestion(intent, ctx) };
  }
  const args = intent.args || {};
  const label = ACTION_CATALOG[action]?.label || action;

  if (!confirmed && ctx.dryRun !== true && requiresConfirmation(action)) {
    const preview = describeIntentForConfirmation(action, args, ctx);
    if (!preview.ok) {
      const pending = pendingFromResolutionFailure(action, args, preview, ctx);
      return { reply: preview.message, intent, result: preview, pending };
    }
    const pending = {
      type: 'confirm',
      action,
      args,
      summary: preview.summary,
      token: newConfirmToken(),
      source: ctx.intentSource || 'deterministic',
      createdAt: new Date().toISOString()
    };
    return {
      reply: `⚠️ Vas a ${preview.summary}\n¿Confirmas? Responde «sí» para ejecutar o «no» para cancelar.`,
      intent,
      result: null,
      pending,
      requiresConfirmation: true
    };
  }

  const result = await runTool(action, args, {
    ...ctx,
    dryRun: ctx.dryRun === true
  });
  const assessment = ctx.dryRun === true
    ? { ok: true, action, issues: [], result }
    : assessToolResult({ action, args, result });
  result.rea = reaSummary({ action, assessment });
  if (!assessment.ok && result.ok === true) {
    return {
      reply: `La acción no quedó confirmada: ${assessment.issues.join(' ')}`,
      intent,
      result: ctx.runtime ? { ...result, ok: false, code: 'REA_UNVERIFIED' } : result,
      pending: null
    };
  }

  if (!result.ok) {
    if (result.code === 'AMBIGUOUS') {
      const pending = pendingFromResolutionFailure(action, args, result, ctx);
      return { reply: result.message, intent, result, pending };
    }
    if (result.code === 'CONFLICT' || result.code === 'FREEBUSY_UNAVAILABLE' || (Array.isArray(result.slots) && result.slots.length)) {
      const explanation = ctx.runtime ? result.message : await explainConflictResult(action, result, ctx);
      const slotText = Array.isArray(result.slots) && result.slots.length
        ? `\nAlternativas:\n${result.slots.map((slot, index) => `${index + 1}) ${when(slot.start, ctx.timezone)}`).join('\n')}\nResponde 1, 2 o 3 para aplicarla.`
        : '';
      const pending = buildConflictPending(action, args, result, ctx);
      return { reply: `${explanation}${slotText}`, intent, result, pending };
    }
    const plainAction = ['crear_tarea', 'cerrar_tarea', 'reabrir_tarea', 'listar_tareas', 'crear_meet', 'enviar_correo', 'enviar_whatsapp', 'enviar_telegram', 'enviar_documento'].includes(action);
    return { reply: plainAction ? result.message : `⚠️ ${result.message}`, intent, result, pending: null };
  }

  let reply = result.message;
  if (['listar_dia', 'resumen_semana'].includes(action) && ctx.dryRun !== true && !ctx.runtime) {
    const polished = await polishSummary(action, result, ctx);
    if (polished) reply = polished;
  }
  return { reply, intent, result, pending: null, label };
}

async function executePending(pending, ctx) {
  if (ctx.signal?.aborted || (ctx.deadlineAt && Date.now() >= ctx.deadlineAt)) {
    return { reply: 'De acuerdo, me detengo.', intent: null, result: { ok: false, code: ctx.signal?.aborted ? 'AGENT_CANCELLED' : 'AGENT_DEADLINE', actions: [] }, pending: null };
  }
  if (pending?.runtime && getMode('agent_runtime') !== 'on') {
    return { reply: 'El agente conversacional está pausado. Conservé la acción pendiente.', intent: null, result: null, pending, errorCode: 'AGENT_RUNTIME_PAUSED' };
  }
  ctx.intentSource = pending.source || 'deterministic';
  if (pending.type === 'confirm') {
    return executeIntent({ action: pending.action, args: pending.args || {}, confidence: 1, issues: [] }, ctx, { confirmed: true });
  }
  if (pending.type === 'choose') {
    if (Array.isArray(pending.slots)) {
      const index = Number(ctx.choiceIndex) - 1;
      const result = await applySlotChoice(pending, index, ctx);
      if (!result.ok) return { reply: `⚠️ ${result.message}`, intent: null, result, pending: null };
      return { reply: result.message, intent: { action: pending.toolAction, args: pending.args, confidence: 1 }, result, pending: null };
    }
    if (Array.isArray(pending.candidates)) {
      const index = Number(ctx.choiceIndex) - 1;
      const candidate = pending.candidates[index];
      if (!candidate) return { reply: 'Esa opción ya no está disponible. Repite la instrucción, por favor.', intent: null, result: null, pending: null };
      const args = { ...(pending.args || {}), id: candidate.id };
      delete args.query;
      return executeIntent({ action: pending.action || pending.toolAction, args, confidence: 1, issues: [] }, ctx, { confirmed: false });
    }
  }
  return { reply: 'No hay una acción pendiente que ejecutar.', intent: null, result: null, pending: null };
}

function wantsGoogleReconnectCheck(raw) {
  const low = String(raw || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim();
  return /\b(?:ya\s+)?(?:reconecte|reconecté|reactive|reactivé|conecte|conecté)\s+(?:google|mi\s+cuenta\s+google|la\s+cuenta\s+google)\b/.test(low)
    || /\bgoogle\s+(?:ya\s+)?(?:reconectado|reactivado|conectado)\b/.test(low);
}

function googleReconnectReply() {
  const connections = publicConnections();
  if (!connections.length) {
    return 'Todavía no hay una cuenta Google conectada. Entra a Integraciones → Google y conecta tu cuenta; cuando termine, dime «ya reconecté Google».';
  }
  const connection = connections[0];
  const missing = Array.isArray(connection.missingScopes) ? connection.missingScopes : [];
  const read = gmailReadStatus(connection.id);
  const friendly = (scope) => {
    const value = String(scope);
    if (value.endsWith('/gmail.modify')) return 'Gmail modify';
    if (value.endsWith('/gmail.settings.basic')) return 'Gmail settings';
    if (value.endsWith('/drive')) return 'Drive';
    if (value.endsWith('/documents')) return 'Docs';
    if (value.endsWith('/spreadsheets')) return 'Sheets';
    if (value.endsWith('/presentations')) return 'Slides';
    if (value.endsWith('/tasks')) return 'Tasks';
    if (value.endsWith('/meetings.space.created')) return 'Meet';
    return value;
  };
  if (missing.length) {
    return `Verifiqué la conexión de ${connection.email || 'tu cuenta Google'}: todavía faltan permisos (${missing.map(friendly).join(', ')}). Abre Integraciones → Google → Reconectar y acepta todos los permisos; después dime «ya reconecté Google».`;
  }
  return `Google reconectado y verificado en ${connection.email || 'tu cuenta'}.\n\nGmail lectura: sí${read.hasGmailReadScope ? '' : ' (falta gmail.readonly)'}\nGmail modify: sí\nDrive/Docs/Sheets/Slides: sí\nTasks/Meet: sí\n\nNo necesitas reconectar otra vez. Ya puedo crear borradores, preparar respuestas y trabajar con Drive/Meet cuando me lo pidas; los envíos externos siguen pasando por tu aprobación.`;
}

/* ------------------------------------------------------------------ */
/* Entrada principal                                                   */
/* ------------------------------------------------------------------ */

/**
 * Comandos explícitos de tareas/Meet en los que el parser determinista debe
 * mandar aunque el LLM proponga otra acción (evita perder la ejecución real).
 */
function shouldPreferDeterministic(text, localIntent, llmIntent) {
  if (!localIntent || localIntent.action === 'preguntar') return false;
  if (!llmIntent || localIntent.action === llmIntent.action) return false;
  if (['cerrar_tarea', 'reabrir_tarea'].includes(localIntent.action)
    && /^(?:cierra|cerrar|completa|completar|termina|terminar|reabre|reabrir|abre|abrir)\s+(?:la\s+)?tarea\b|^(?:cierra|reabre)\s+tk-/i.test(text)) {
    return true;
  }
  if (localIntent.action === 'crear_meet' && /\b(virtual|videollamada|video\s*llamada|meet|google\s*meet)\b/i.test(text)) return true;
  if (localIntent.action === 'crear_tarea' && /^(?:crea|crear|añade|anade|agrega|agregar|nueva?|nuevo)\s+(?:una\s+|un\s+)?tarea\b|^asignar\s+tarea\b|(?:programar|agendar|poner|dejar|registrar|crear|crea)\b[^\n]{0,80}\bcomo\s+tarea\b/i.test(text)) return true;
  if (localIntent.action === 'listar_tareas' && /(?:\bque|\bqué)\s+tareas|mis tareas|lista de tareas|tareas pendientes|tareas tengo|ver tareas/i.test(text)) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Charla natural                                                      */
/* ------------------------------------------------------------------ */

/**
 * Detecta mensajes de conversación (saludo, hora, fecha, capacidades…) para
 * responder con lenguaje natural en lugar de volcar la agenda. Devuelve null
 * si el texto parece una instrucción de agenda (esas van por el motor).
 */
function conversationalKind(raw) {
  const low = String(raw || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim();
  if (!low || low.length > 160) return null;
  if (/\b(cita|citas|agenda|reunion|reuniones|rutina|rutinas|tarea|tareas|correo|correos|whatsapp|telegram|programa|programar|mueve|mover|cancela|cancelar|crea|crear|borra|borrar|elimina|reprograma|reprogramar|meet)\b/.test(low)) {
    return null;
  }
  if (/\b(que hora|hora es|hora tienes|me dices la hora|hora actual|son las)\b/.test(low)) return 'hora';
  if (/\b(que dia es|fecha de hoy|fecha es|a que dia estamos|que fecha)\b/.test(low)) return 'fecha';
  if (/\b(que puedes hacer|para que sirves|capacidades|que sabes hacer|en que me puedes ayudar)\b/.test(low)) return 'capacidades';
  if (/\b(organizacion|organigrama|equipo|equipos|agentes|rol|roles|quienes son|quien forma|quienes forman|que equipo)\b/.test(low)) return 'organizacion';
  if (/^(gracias|muchas gracias|mil gracias|te agradezco)\b/.test(low)) return 'gracias';
  if (/\b(como estas|que tal estas|como va todo)\b/.test(low)) return 'estado';
  if (/\b(como te llamas|tu nombre|quien eres|quien sos|identidad)\b/.test(low)) return 'identidad';
  if (/^(hola|buenas|buenos dias|buenas tardes|buenas noches|hey|saludos|que tal)\b/.test(low)) return 'saludo';
  if (/^(ayuda|help)\b/.test(low)) return 'capacidades';
  return null;
}

function nextEventText(ctx) {
  try {
    const data = ctx.data || {};
    const tz = ctx.timezone;
    const todayKey = dateKeyOfIso(new Date().toISOString(), tz);
    const nowIso = new Date().toISOString();
    const today = (data.agenda || [])
      .filter((event) => event && event.start && String(event.start).startsWith(todayKey))
      .filter((event) => String(event.status || '') !== 'CANCELADA' && String(event.status || '') !== 'COMPLETADA')
      .sort((a, b) => String(a.start).localeCompare(String(b.start)));
    const next = today.find((event) => String(event.start) >= nowIso);
    if (next) {
      const clock = formatTime(next.start, tz).replace(/\.$/, '');
      return `Lo siguiente es «${next.title}» a las ${clock}.`;
    }
    if (today.length) return 'No te quedan citas hoy.';
    return 'Hoy no tienes citas en la agenda.';
  } catch {
    return '';
  }
}

function deterministicNaturalReply(kind, ctx) {
  const now = new Date();
  const iso = now.toISOString();
  const tz = ctx.timezone;
  const clock = formatTime(iso, tz);
  const day = formatShortDate(iso, tz);
  const next = nextEventText(ctx);
  const tail = next ? ` ${next}` : '';
  const ownerName = ctx.owner?.preferredName || 'Héctor';
  switch (kind) {
    case 'hora':
      return `Son las ${clock} del ${day} (${tz}).${tail}`;
    case 'fecha':
      return `Hoy es ${day}.${tail}`;
    case 'identidad':
      return `Soy Jarvis, tu Jefe de Gabinete en NOVAGENDA. Coordino la agenda, las tareas, el correo y a los 24 agentes de tu oficina. ¿Qué quieres que haga ahora?`;
    case 'capacidades':
      return 'Puedo agendar, mover y cancelar citas, crear rutinas, capturar ideas, cerrar tareas, agendar reuniones con Meet y preparar correos o mensajes que tú apruebas. Dime qué necesitas y lo dejo listo.';
    case 'gracias':
      return `Con gusto, ${ownerName}. Aquí sigo cuando me necesites.`;
    case 'estado':
      return `Todo en orden por aquí. Son las ${clock} del ${day}.${tail}`;
    case 'organizacion': {
      const org = organizationSummary();
      if (!org.count) return 'La organización todavía no tiene equipos cargados. Puedes crearlos en Organización.';
      const teams = org.teams.map((team) => `${team.name} (${team.members})`).join(', ');
      return `La oficina tiene ${org.count} perfiles en ${org.teams.length} equipos: ${teams}. Puedo decirte qué hace cada rol o preparar un encargo con el equipo que elijas.`;
    }
    default:
      return `Hola, ${ownerName}. Son las ${clock} del ${day}.${tail} ¿Te doy el plan del día o ajustamos algo?`;
  }
}

/** Revisión de los mensajes que el bot de Telegram recibió del Owner. */
function wantsTelegramReview(text) {
  const low = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /\btelegram\b/.test(low) && /\b(revisa|revisar|verifica|ver|lee|leer|busca|buscar|mensajes|pendientes)\b/.test(low);
}

function telegramReviewReply(ctx) {
  const data = ctx.data || {};
  const messages = (data.channelState?.messages || [])
    .filter((message) => message.channel === 'telegram' && message.direction === 'inbound' && message.text)
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    .slice(0, 8);
  const tasks = (data.tasks || []).filter((task) => !/hech|cerrad|complet|cancel/i.test(String(task.status || '')));
  const lines = [];
  if (messages.length) {
    lines.push(`Revisé los últimos **${messages.length} mensajes** que me enviaste por Telegram:`);
    for (const message of messages) {
      const when = message.timestamp ? new Date(message.timestamp).toLocaleString('es-CO', { dateStyle: 'short', timeStyle: 'short' }) : '';
      lines.push(`• ${when} — ${String(message.text).replace(/\s+/g, ' ').slice(0, 220)}`);
    }
  } else {
    lines.push('No encontré mensajes recientes del bot de Telegram en el registro local.');
  }
  lines.push('');
  if (tasks.length) {
    lines.push(`**Tareas pendientes (${tasks.length}):**`);
    for (const task of tasks.slice(0, 10)) {
      lines.push(`• ${task.id || 'TK'} — ${String(task.title || task.text || 'Tarea').slice(0, 140)}${task.due ? ` · vence ${task.due}` : ''}`);
    }
  } else {
    lines.push('No tienes tareas pendientes registradas.');
  }
  lines.push('');
  lines.push('Solo puedo leer el chat que el bot recibe de ti; no tengo acceso a tus chats personales ni a grupos. ¿Quieres que convierta algún mensaje en tarea o que te proponga fechas antes de sus vencimientos?');
  return lines.join('\n');
}

function wantsGmailReview(text) {
  const low = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /\b(correo|correos|gmail|bandeja|email)\b/.test(low) && /\b(revisa|revisar|verifica|lee|leer|busca|pendientes)\b/.test(low);
}

function gmailReviewReply() {
  return 'Puedo revisar Gmail solo si habilitas el permiso de **lectura** de Gmail. Hoy la cuenta de Google está conectada para Calendar y para **enviar** correo, pero no para leer la bandeja. No voy a inventar mensajes ni tareas que no pueda ver. Si activas ese permiso en Integraciones, los reviso y te propongo tareas con fechas anteriores a sus vencimientos.';
}

/** ¿El Owner pide el organigrama completo, rol por rol? */
function wantsFullRoster(text) {
  const low = String(text || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return /\b(por rol|rol por rol|todos|todas|detalle|funciones|que hace|que hacen|conocerlos|organigrama completo|lista completa)\b/.test(low);
}

/** Respuesta determinista completa: nunca depende del LLM para el organigrama. */
function fullRosterReply() {
  const org = organizationSummary();
  if (!org.count) return 'La organización todavía no tiene perfiles cargados. Puedes crearlos en Organización.';
  const lines = [`La oficina tiene **${org.count} perfiles** en ${org.teams.length} equipos. Este es el detalle por rol:`];
  for (const team of org.teams) {
    const members = org.members.filter((member) => member.team === team.id);
    if (!members.length) continue;
    lines.push(`\n**${team.name}**`);
    for (const member of members) {
      const mission = String(member.mission || '').replace(/\s+/g, ' ').trim().slice(0, 190);
      const caps = (member.capabilities || []).slice(0, 5).join(', ');
      lines.push(`• **${member.name}** — ${member.title || 'Agente'}${mission ? `. ${mission}` : ''}${caps ? ` _Capacidades: ${caps}._` : ''}`);
    }
  }
  lines.push('\n¿Quieres que te detalle un equipo o que prepare un encargo con alguno de ellos?');
  return lines.join('\n');
}

/** Respuesta conversacional: LLM natural cuando está disponible; si no, texto natural determinista. */
async function polishActionReply({ reply, team, text, ctx }) {
  if (!reply || String(reply).length < 12) return reply;
  if (ctx.remainingMs < 1_800) return reply;
  const ids = Array.from(new Set(String(reply).match(/\b(?:AG|OF|IN|R|MT|TK|DOC)[-\s]?\d[\w-]*/gi) || []));
  const owner = ctx.owner && typeof ctx.owner === 'object' ? ctx.owner : {};
  const officeName = owner.fullName || 'Héctor Fabio Riascos C.';
  try {
    const result = await llmComplete({
      profile: 'chat',
      messages: [
        {
          role: 'system',
          content: `Eres Jarvis, el Jefe de Gabinete de la oficina de ${officeName}. Redacta en 1 a 3 frases naturales, en español, cálidas y profesionales, lo que acabas de hacer. Sin listas ni markdown pesado.
Conserva EXACTAMENTE estos identificadores si aparecen: ${ids.join(', ') || '(ninguno)'}. No inventes datos, fechas, importes ni compromisos, y no digas que enviaste algo: todo pasa por su aprobación.
Hecho: ${JSON.stringify({ resultado: String(reply).slice(0, 600), equipo: (team?.roles || []).map((role) => ({ rol: role.nombre, nota: role.note })) })}`
        },
        { role: 'user', content: String(text).slice(0, 500) }
      ],
      json: false,
      fallback: null,
      scope: ctx.scope,
      deadlineMs: ctx.remainingMs,
      workflow: 'chat'
    });
    if (!result.ok || !result.text) return reply;
    const candidate = String(result.text).trim();
    if (!candidate) return reply;
    for (const id of ids) {
      if (!candidate.toUpperCase().includes(String(id).toUpperCase())) return reply;
    }
    return candidate;
  } catch {
    return reply;
  }
}

async function naturalReply(text, kind, ctx) {
  const owner = ctx.owner && typeof ctx.owner === 'object' ? ctx.owner : {};
  const ownerName = owner.preferredName || 'Héctor';
  const facts = {
    ahora: `${formatShortDate(new Date().toISOString(), ctx.timezone)} ${formatTime(new Date().toISOString(), ctx.timezone)}`,
    zona: ctx.timezone,
    proxima: nextEventText(ctx) || null,
    modo: ctx.settings?.office?.mode || 'asistido',
    canal: ctx.voice ? 'nota de voz transcrita' : 'texto',
    organizacion: organizationSummary(),
    contextoCompartido: ctx.sharedContext?.digest || null,
    vistaActual: ctx.sharedContext?.ui?.currentView || null,
    owner: {
      preferredName: ownerName,
      fullName: owner.fullName || null,
      role: owner.role || null,
      priorities: (owner.priorities || []).slice(0, 5),
      commitments: (owner.commitments || []).slice(0, 5),
      locations: (owner.locations || []).slice(0, 5)
    },
    memorias: (ctx.memoryContext?.memoryLines || []).slice(0, 4)
  };
  const officeName = owner.fullName || 'Héctor Fabio Riascos C.';
  if (ctx.remainingMs > 2_500) {
    try {
      const result = await llmComplete({
        profile: 'chat',
        messages: [
          {
            role: 'system',
            content: `Eres Jarvis, el Jefe de Gabinete de la oficina de ${officeName}. Hablas español natural, cálido y profesional, en primera persona, sin sonar a robot ni a formulario.
Responde al mensaje del usuario en 1 a 4 frases (máximo 70 palabras). Sin tablas ni listas largas; puedes usar **negrita** con moderación.
Si te preguntan tu nombre, responde claramente que eres Jarvis. No digas que eres otro asistente ni que eres un "Chief of Staff" genérico.
Hechos verificados (no inventes otros): ${JSON.stringify(facts)}
Dirígete al Owner por su nombre preferido (${ownerName}) cuando sea natural.
Si preguntan la hora o la fecha, respóndela con esos hechos. Si preguntan qué puedes hacer, resume: agendar y mover citas, rutinas, capturas, tareas, reuniones con Meet y preparar correos o mensajes que el jefe aprueba. Nunca digas que ya enviaste algo: todo pasa por su aprobación.
Si el canal es una nota de voz, responde con calidez y naturalidad, confirma en una frase lo que entendiste y termina con una propuesta concreta o una pregunta útil. No menciones que fue transcrita salvo que sea necesario.
Si preguntan por la organización o el equipo, usa el bloque "organizacion" como fuente: menciona los equipos y los roles reales, sin inventar personas ni capacidades.
Puedes usar prioridades/compromisos/memorias para sugerir próximos pasos, pero no crees tareas ni memorias sin una petición explícita.`
          },
          { role: 'user', content: String(text).slice(0, 1500) }
        ],
        json: false,
        fallback: null,
        scope: ctx.scope,
        deadlineMs: ctx.remainingMs,
        workflow: 'chat'
      });
      if (result.ok && result.text && result.text.trim()) {
        return {
          reply: result.text.trim(),
          provider: result.provider,
          model: result.model,
          usage: result.usage,
          llmUsed: true
        };
      }
    } catch {
      /* cae al texto natural determinista */
    }
  }
  return {
    reply: deterministicNaturalReply(kind, ctx),
    provider: null,
    model: null,
    usage: null,
    llmUsed: false
  };
}

/**
 * Procesa un mensaje del usuario y gestiona la agenda.
 *
 * @param {{text:string, channel?:string, userId?:string, dryRun?:boolean, confirmToken?:string|null, confirm?:boolean, scope?:string, ip?:string, signal?:AbortSignal, deadlineMs?:number}} options
 * @returns {Promise<object>} respuesta con `reply`, `actions`, `pending`, `provider`, `fallback`…
 */
export async function handleAgentChat(options = {}) {
  const key = conversationKey(options.channel || 'web', options.userId || 'local');
  const budget = Number.isFinite(Number(options.deadlineMs)) ? Number(options.deadlineMs) : AGENT_BUDGET_MS;
  const deadlineAt = Date.now() + Math.max(3_000, budget || AGENT_BUDGET_MS);
  const prepared = { ...options, deadlineAt };
  // R4: la cola, la interceptación de «PARA» y el deadline que incluye espera
  // son parte del runtime. Con la feature apagada se conserva el flujo anterior.
  if (getMode('agent_runtime') !== 'on') return processAgentChat(prepared);
  return runConversationTurn(key, prepared, processAgentChat);
}

async function processAgentChat(options = {}) {
  const started = Date.now();
  const text = String(options.text || '').trim();
  const channel = String(options.channel || 'web').slice(0, 40);
  const userId = String(options.userId || 'local').slice(0, 80);
  const dryRun = options.dryRun === true;
  const key = conversationKey(channel, userId);
  const { settings, timezone } = settingsNow();
  const todayKey = dateKeyOfIso(new Date().toISOString(), timezone);
  const scope = options.scope || `${channel}:${userId}`;
  const deadlineMs = Math.max(3_000, Number(options.deadlineMs) || AGENT_BUDGET_MS);
  const deadlineAt = options.deadlineAt || started + deadlineMs;
  const runtimeMode = getMode('agent_runtime');
  const conversation = readConversation(key);
  const pending = getPending(key);

  const memoryContext = buildAgentMemoryContext(store.get(), { limit: 4, maxChars: 900 });
  const sharedContext = buildSharedContext({
    data: store.get(), now: started, agentId: 'jarvis', agentName: 'Jarvis', maxChars: 4000
  });
  const ctx = {
    data: store.get(),
    settings,
    timezone,
    channel,
    userId,
    voice: options.voice === true,
    owner: memoryContext.profile,
    memoryContext,
    sharedContext,
    runtime: runtimeMode === 'on',
    dryRun,
    scope,
    signal: options.signal,
    deadlineAt,
    choiceIndex: null,
    originalText: text,
    get remainingMs() { return Math.max(0, deadlineAt - Date.now()); },
    force: false,
    allowUnverified: false
  };

  /** Respuesta final homogénea. */
  const finish = async (payload = {}) => {
    const reply = String(payload.reply || '').trim() || 'No obtuve una respuesta verificable del agente. No puedo confirmar el resultado de esta solicitud.';
    const source = payload.source || (payload.provider ? 'llm' : 'deterministic');
    let publicMeta = null;
    const metaSource = payload.meta && typeof payload.meta === 'object' ? payload.meta : payload.result?.meta;
    if (metaSource && typeof metaSource === 'object') {
      try { publicMeta = JSON.parse(JSON.stringify(metaSource)); } catch { publicMeta = null; }
    }
    const result = {
      reply,
      provider: payload.provider || null,
      model: payload.model || null,
      fallback: payload.fallback === undefined ? !payload.provider : payload.fallback === true,
      source,
      intent: payload.intent ? { action: payload.intent.action, args: payload.intent.args || {} } : null,
      actions: payload.result?.actions || payload.actions || [],
      pending: pendingPublic(payload.pending || null),
      ...(publicMeta ? { meta: publicMeta } : {}),
      dashboard: undefined,
      event: payload.result?.event || payload.event || null,
      conversation: { key, messages: 0 },
      contextDigest: sharedContext?.digest || null,
      latencyMs: Date.now() - started,
      usage: payload.usage || null,
      error: payload.error || null,
      errorCode: payload.errorCode || null,
      dryRun,
      iterations: payload.iterations || 1,
      choice: payload.choice || null
    };
    // Dashboard actualizado (barato y útil para la UI).
    try {
      result.dashboard = computeDashboard();
    } catch {
      result.dashboard = null;
    }
    // Memoria: se guarda el turno completo (salvo simulaciones).
    if (!dryRun) {
      const messages = [
        ...conversation.messages,
        { role: 'user', content: text, at: new Date().toISOString(), source: 'user' },
        { role: 'assistant', content: reply, at: new Date().toISOString(), source }
      ];
      const saved = await saveConversation(key, {
        messages,
        pending: payload.pending || null,
        lastIntent: payload.intent ? { action: payload.intent.action, args: payload.intent.args || {}, source, at: new Date().toISOString() } : conversation.lastIntent,
        agentId: 'jarvis',
        agentName: 'Jarvis'
      });
      result.conversation = { key, messages: saved?.conversation?.messages?.length || messages.length };
      try {
        await captureInteraction({
          channel,
          userId,
          text,
          reply,
          source,
          intent: payload.intent || null,
          actions: result.actions,
          at: new Date().toISOString(),
          agentId: 'jarvis',
          agentName: 'Jarvis',
          result: { status: payload.result?.ok === false ? 'error' : 'ok', actions: result.actions },
          contextDigest: sharedContext?.digest || null
        });
      } catch { /* la memoria no debe romper la respuesta */ }
    } else {
      result.conversation = { key, messages: conversation.messages.length + 2 };
    }
    // Registro de acciones (auditable).
    if (payload.result || payload.pending || payload.intent) {
      recordAction({
        type: payload.intent?.action || 'agent',
        status: payload.result ? (payload.result.ok ? 'ok' : 'error') : 'pending_confirmation',
        agendaId: payload.result?.event?.id || null,
        detail: redactPii(reply).slice(0, 300),
        channel,
        user: userId,
        dryRun,
        source,
        intent: payload.intent?.action || null
      });
    }
    return result;
  };

  const invokeRuntime = async (resume = null, currentPending = pending) => runAgentRuntime({
    text,
    history: conversation.messages,
    context: {
      ...localContext(),
      scope,
      channel,
      voice: ctx.voice,
      dryRun,
      ownerName: memoryContext.ownerName,
      memoryText: memoryContext.text,
      sharedText: sharedContext.text,
      pending: currentPending ? { type: currentPending.type, action: currentPending.action || currentPending.toolAction, args: currentPending.args, summary: currentPending.summary || currentPending.question } : null,
      lastIntent: conversation.lastIntent || null
    },
    resume,
    signal: options.signal,
    deadline: deadlineAt,
    isEnabled: () => getMode('agent_runtime') === 'on',
    validate: (decision, evidence) => validateRuntimeDecision(decision, evidence, { todayKey, timezone, settings }),
    execute: (intent) => executeIntent(intent, { ...ctx, remainingMs: ctx.remainingMs, intentSource: 'llm' })
  });

  const finishPending = async (executed, previousPending) => {
    if (runtimeMode !== 'on' || !previousPending?.runtime) {
      return finish({ ...executed, source: previousPending?.source || 'deterministic', iterations: 2 });
    }
    if (executed.pending) {
      return finish({
        ...executed,
        source: 'llm',
        pending: { ...executed.pending, runtime: previousPending.runtime },
        iterations: 2
      });
    }
    const runtime = previousPending.runtime;
    const observation = {
      action: executed.intent?.action || previousPending.action || previousPending.toolAction,
      args: executed.intent?.args || previousPending.args || {},
      ok: executed.result?.ok === true,
      reply: executed.reply || '',
      result: executed.result || { ok: false, code: 'EMPTY_TOOL_RESULT' }
    };
    const resume = {
      ...runtime,
      observations: [...(runtime.observations || []), observation].slice(-8),
      actions: [...(runtime.actions || []), ...(executed.result?.actions || [])]
    };
    return finish(await invokeRuntime(resume, null));
  };

  if (!text) {
    return finish({ reply: 'Escribe una instrucción.', source: 'deterministic', fallback: true });
  }

  // Interruption is an explicit control, available even if the LLM is down.
  // Preserve the conversation so that the next message can refer to it.
  if (isStopCommand(text)) {
    if (!dryRun && assistantHasPending(channel, userId)) {
      await store.mutate((data) => {
        if (data.pendingActions) delete data.pendingActions[`${channel}:${userId}`];
      }, { label: 'agent-stop-pending' });
    }
    return finish({
      reply: 'De acuerdo, me detengo.',
      source: 'deterministic',
      fallback: false,
      pending: null,
      result: { ok: true, actions: [] },
      meta: { control: 'stopped' }
    });
  }
  if (options.signal?.aborted) {
    return finish({ reply: 'De acuerdo, me detengo.', source: 'deterministic', fallback: false, result: { ok: false, code: 'AGENT_CANCELLED', actions: [] }, errorCode: 'AGENT_CANCELLED' });
  }
  if (Date.now() >= deadlineAt) {
    return finish({ reply: 'Se agotó el tiempo disponible mientras esperaba el turno. No ejecuté esta solicitud.', pending, source: 'deterministic', fallback: false, result: { ok: false, code: 'AGENT_DEADLINE', actions: [] }, errorCode: 'AGENT_DEADLINE' });
  }
  if (pending?.runtime && runtimeMode !== 'on') {
    return finish({ reply: 'El agente conversacional está pausado. Conservé la acción pendiente; reactívalo para continuar o escribe «PARA» para descartarla.', pending, source: 'deterministic', errorCode: 'AGENT_RUNTIME_PAUSED' });
  }

  /* 1. Pendiente de confirmación o elección ------------------------- */
  if (pending) {
    if (pending.type === 'answer' && runtimeMode !== 'on') {
      if (isNegative(text)) {
        return finish({ reply: 'Operación cancelada. No cambié nada.', source: 'deterministic', fallback: true });
      }
      const combined = `${pending.originalText || ''} ${text}`.trim();
      const local = parseLocalIntent(combined, { todayKey, settings });
      ctx.originalText = combined;
      const validated = validateIntent(
        { action: local.action, args: local.args || {}, confidence: local.confidence || 0.8 },
        { text: combined, todayKey, timezone, settings }
      );
      const executed = await executeIntent(validated, ctx);
      return finish({
        ...executed,
        source: 'deterministic',
        fallback: true,
        iterations: 2
      });
    }
    const tokenMatches = options.confirmToken && pending.token && String(options.confirmToken) === String(pending.token);
    if ((pending.type === 'confirm' || pending.type === 'choose') && (tokenMatches || options.confirm === true)) {
      ctx.choiceIndex = /^[1-9]$/.test(text) ? Number(text) : pending.choiceIndex || null;
      const executed = await executePending(pending, ctx);
      return finishPending(executed, pending);
    }
    if (pending.type === 'choose' && /^[1-9]$/.test(text)) {
      ctx.choiceIndex = Number(text);
      const executed = await executePending(pending, ctx);
      return finishPending(executed, pending);
    }
    if (pending.type === 'choose') {
      if (isNegative(text)) {
        return finish({ reply: 'Operación cancelada. No cambié nada.', source: 'deterministic', fallback: true });
      }
      if (isAffirmative(text)) {
        return finish({
          reply: `Necesito que elijas una opción: responde 1, 2 o 3.\n${pending.summary || ''}`.trim(),
          pending,
          source: 'deterministic',
          fallback: true
        });
      }
    }
    if (pending.type === 'confirm') {
      if (isAffirmative(text)) {
        const executed = await executePending(pending, ctx);
        return finishPending(executed, pending);
      }
      if (isNegative(text)) {
        return finish({ reply: 'Operación cancelada. No cambié nada.', source: 'deterministic', fallback: true });
      }
      const correction = runtimeMode === 'on' ? null : correctionForPending(text, pending);
      if (correction) {
        const executed = await executeIntent(correction, ctx, { confirmed: false });
        return finish({ ...executed, source: 'deterministic', iterations: 2 });
      }
      // Cualquier otra frase cancela el pendiente y se procesa como instrucción nueva.
    } else if (isNegative(text)) {
      return finish({ reply: 'Operación cancelada. No cambié nada.', source: 'deterministic', fallback: true });
    }
  }

  /* 2. Verificación explícita de reconexión Google ----------------- */
  if (wantsGoogleReconnectCheck(text)) {
    return finish({
      reply: googleReconnectReply(),
      provider: null,
      model: null,
      fallback: true,
      source: 'deterministic',
      intent: null,
      result: { ok: true, actions: [] }
    });
  }

  /* 2. Comandos históricos garantizados ----------------------------- */
  const hasAssistantPending = assistantHasPending(channel, userId);
  const kind = guaranteedKind(text, { hasAssistantPending });
  if (kind) {
    const dispatched = await dispatchGuaranteed(text, { channel, userId });
    return finish({
      reply: dispatched.reply,
      event: dispatched.event,
      provider: null,
      model: null,
      fallback: true,
      source: 'deterministic',
      intent: null,
      result: { ok: true, actions: [], event: dispatched.event || null }
    });
  }

  // All remaining natural language reaches the same configured LLM. The old
  // semantic regexes are retained only when the new runtime is not enabled.
  if (runtimeMode === 'on') {
    const resume = pending?.runtime || (pending?.type === 'answer' && pending.originalText
      ? { version: 1, originalText: pending.originalText, observations: [], actions: [], steps: 0 }
      : null);
    return finish(await invokeRuntime(resume));
  }
  if (runtimeMode === 'shadow') {
    // Deliberately no LLM call here: llmComplete records usage in the store.
    // Shadow checks the ingress contract without new writes or tool effects;
    // execution behavior is exercised with the mock-provider test suite.
    await runShadow('agent_runtime', async () => ({
      channel,
      hasHistory: conversation.messages.length > 0,
      hasPending: Boolean(pending),
      actionCount: Object.keys(ACTION_CATALOG).filter((action) => action !== 'preguntar').length,
      execution: 'disabled'
    }));
  }

  /* 2.4 Lectura consentida de Telegram y Gmail ---------------------- */
  if (wantsTelegramReview(text)) {
    return finish({
      reply: telegramReviewReply(ctx),
      provider: null,
      model: null,
      fallback: true,
      source: 'deterministic',
      intent: null,
      result: { ok: true, actions: [] }
    });
  }
  if (wantsGmailReview(text)) {
    return finish({
      reply: gmailReviewReply(),
      provider: null,
      model: null,
      fallback: true,
      source: 'deterministic',
      intent: null,
      result: { ok: true, actions: [] }
    });
  }

  /* 2.5 Charla natural: saludo, hora, fecha, capacidades o gracias ---- */
  const chatKind = conversationalKind(text);
  if (chatKind) {
    if (chatKind === 'organizacion' && wantsFullRoster(text)) {
      return finish({
        reply: fullRosterReply(),
        provider: null,
        model: null,
        fallback: true,
        source: 'deterministic',
        intent: null,
        result: { ok: true, actions: [] }
      });
    }
    const natural = await naturalReply(text, chatKind, ctx);
    return finish({
      reply: natural.reply,
      provider: natural.provider,
      model: natural.model,
      fallback: !natural.llmUsed,
      source: natural.llmUsed ? 'llm' : 'deterministic',
      usage: natural.usage,
      intent: null,
      result: { ok: true, actions: [] }
    });
  }

  /* 2.6 Equipo multiagente en modo on -------------------------------- */
  const multiMode = getMode('multi_agent', store.get());
  if (multiMode === 'on') {
    const result = await new TeamOrchestrator().orchestrate(text, {
      data: store.get(),
      settings,
      timezone,
      channel,
      userId,
      dryRun,
      includeGoogle: true
    });
    const pending = result.pending?.type === 'slot_filling'
      ? { ...result.pending, type: 'answer', question: result.pending.question, missingField: result.pending.missingField }
      : result.pending;
    return finish({
      reply: result.reply,
      intent: result.intent,
      result: result.result || { ok: result.ok, actions: result.actions || [] },
      actions: result.actions || [],
      pending,
      provider: null,
      model: null,
      fallback: true,
      source: 'deterministic',
      meta: { teamTrace: result.trace, teamReadable: result.readableTrace },
      iterations: 2
    });
  }

  /* 3. Interpretación (LLM → parser local) -------------------------- */
  let llm = { used: false, provider: null, model: null, latencyMs: null, usage: null, errorCode: 'LLM_NOT_CONFIGURED', error: null, raw: null };
  if (deadlineMs - (Date.now() - started) > 2_500) {
    llm = await interpretWithLlm(text, { conversation, channel, userId, scope, signal: options.signal, deadlineMs: ctx.remainingMs, memoryContext: ctx.memoryContext, sharedContext: ctx.sharedContext });
  }

  let intent;
  let source = 'deterministic';
  if (llm.used) {
    intent = validateIntent(llm.raw, { text, todayKey, timezone, settings });
    intent.source = 'llm';
    source = 'llm';
    // Si el LLM propone "preguntar" pero el parser local ve una acción clara,
    // se prefiere la acción determinista (el LLM no debe bloquear al usuario).
    if (intent.action === 'preguntar') {
      const local = validateIntent(parseLocalIntent(text, { todayKey, timezone, settings }), { text, todayKey, timezone, settings });
      if (local.action !== 'preguntar' || local.originalAction) intent = { ...local, source: 'deterministic' };
    }
    // Guardarraíl determinista para comandos explícitos de tareas y Meet: si el
    // LLM se desvía (p. ej. "cierra la tarea" → listar_tareas), manda el parser
    // local y la ejecución real no se pierde.
    const localIntent = validateIntent(parseLocalIntent(text, { todayKey, timezone, settings }), { text, todayKey, timezone, settings });
    if (shouldPreferDeterministic(text, localIntent, intent)) {
      intent = { ...localIntent, source: 'deterministic' };
      source = 'deterministic';
    }
  } else {
    intent = validateIntent(parseLocalIntent(text, { todayKey, timezone, settings }), { text, todayKey, timezone, settings });
    intent.source = 'deterministic';
    source = 'deterministic';
  }

  // El rango explícito («hasta las 11», «de 5:30 a 11») es más fiable que la
  // interpretación del LLM sobre inicio/fin.
  intent = applyTimeRangeGuard(intent, text);

  if (!intent || intent.action === 'preguntar') {
    const question = intent?.question || intent?.args?.question || helpReply();
    return finish({
      reply: question,
      intent: intent ? { action: 'preguntar', args: { question } } : null,
      pending: pendingForQuestion(intent, ctx),
      provider: llm.used ? llm.provider : null,
      model: llm.used ? llm.model : null,
      fallback: !llm.used,
      source: llm.used ? 'llm' : 'deterministic',
      usage: llm.usage,
      error: llm.used ? null : llm.error,
      errorCode: llm.used ? null : llm.errorCode
    });
  }

  /* 4. Ejecución (con confirmación si es destructiva) --------------- */
  const executed = await executeIntent(intent, ctx, { confirmed: false });

  /* 5. El equipo de la oficina opina antes de dar por lista la tarea --- */
  let reply = executed.reply;
  let team = null;
  let teamShadow = null;
  if (multiMode === 'shadow') {
    try {
      const shadow = await new TeamOrchestrator().orchestrate(text, {
        data: store.get(),
        settings,
        timezone,
        channel,
        userId,
        dryRun: true,
        includeGoogle: false
      });
      teamShadow = {
        ok: shadow.ok,
        intent: shadow.intent,
        trace: shadow.trace,
        readableTrace: shadow.readableTrace
      };
    } catch (error) {
      teamShadow = { ok: false, error: String(error?.message || error).slice(0, 300) };
    }
  }
  if (executed.result && executed.result.ok !== false && !['crear_tarea', 'cerrar_tarea', 'reabrir_tarea', 'listar_tareas'].includes(intent.action) && shouldConsult(intent.action)) {
    const teamInput = { action: intent.action, args: intent.args || {}, text, data: ctx.data };
    try {
      // Opiniones reales del modelo (en paralelo) cuando hay presupuesto; si no, rúbrica.
      team = ctx.remainingMs > 5_000 ? await consultTeamDeep(teamInput) : consultTeam(teamInput);
    } catch {
      team = consultTeam(teamInput);
    }
    if (team.consulted) {
      reply = await polishActionReply({ reply, team, text, ctx });
      if (team.summary) reply = `${reply}\n\n_Equipo: ${team.summary}_`;
    }
  }

  return finish({
    ...executed,
    reply,
    ...((team && team.consulted) || teamShadow ? {
      meta: {
        ...(team && team.consulted ? { team } : {}),
        ...(teamShadow ? { teamTrace: teamShadow.trace, teamReadable: teamShadow.readableTrace, teamShadowOk: teamShadow.ok } : {})
      }
    } : {}),
    provider: llm.used ? llm.provider : null,
    model: llm.used ? llm.model : null,
    fallback: source !== 'llm',
    source,
    usage: llm.usage,
    error: llm.error || null,
    errorCode: llm.errorCode || null,
    iterations: llm.used ? 2 : 1
  });
}

/** Historial de una conversación (para la UI). */
export function agentHistory({ channel = 'web', userId = 'local', limit = 12 } = {}) {
  const key = conversationKey(channel, userId);
  return { key, items: readConversation(key).messages.slice(-Math.max(1, Math.min(50, limit))), pending: pendingPublic(getPending(key)) };
}

/** Confirmación explícita por token (sin depender del texto). */
export async function confirmAgentAction({ token, channel = 'web', userId = 'local', dryRun = false } = {}) {
  return handleAgentChat({ text: 'sí', channel, userId, dryRun, confirmToken: token });
}

export { isDestructive, normalizeAction };

