/**
 * Validación de un paso del runtime LLM. No ejecuta herramientas ni concede
 * confirmaciones. La evidencia procede únicamente de mensajes del usuario;
 * los resultados de herramientas y los textos del modelo nunca son órdenes.
 */
import {
  ACTION_CATALOG, normalizeAction, sanitizeArgs, validateIntent
} from './schema.mjs';
import { foldText, parseDateHint, parseTimeHint, parseTimeRange, todayKeyOf } from './context.mjs';
import { addDaysKey, dateKeyOfIso, isValidIso, timeKeyOf, weekStartKey } from '../agenda/time.mjs';

const MAX_HISTORY = 6;
const MAX_CONTEXT_AGE_MS = 10 * 60 * 1000;
const MAX_TEXT = 16_000;
const DATE_FIELDS = ['date', 'due', 'startDate', 'endDate', 'deadline', 'dueDate'];
const TIME_FIELDS = ['time', 'dueTime', 'endTime'];
const READ_ACTIONS = new Set(['listar_dia', 'listar_semana', 'buscar_huecos']);
const READ_ONLY_ACTIONS = new Set([...READ_ACTIONS, 'listar_tareas', 'resumen_semana', 'balance', 'memoria_buscar']);
const MONTH_NAMES = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';
const DAY_NAMES = 'lunes|martes|miercoles|jueves|viernes|sabado|domingo';
const WEEK_DAYS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'];
const HOUR_WORDS = Object.freeze({
  cero: 0, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6,
  siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13,
  catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18,
  diecinueve: 19, veinte: 20, veintiuna: 21, veintiuno: 21, veintidos: 22, veintitres: 23
});
const MINUTE_WORDS = Object.freeze({
  ...HOUR_WORDS, media: 30, cuarto: 15, veinticuatro: 24, veinticinco: 25,
  veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29,
  treinta: 30, cuarenta: 40, cincuenta: 50
});
const NUMBER_WORDS = Object.keys(MINUTE_WORDS).sort((a, b) => b.length - a.length).join('|');
const SPOKEN_TIME = new RegExp(
  `\\b(?:a\\s+las?|a\\s+la|sobre\\s+las?)\\s+(?<hour>\\d{1,2}|${Object.keys(HOUR_WORDS).join('|')})\\b(?![:\\d])` +
  `(?:\\s+(?<operation>y|menos)\\s+(?<minute>(?:treinta|cuarenta|cincuenta)\\s+y\\s+(?:una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)|${NUMBER_WORDS}|\\d{1,2}))?` +
  `(?:\\s*(?<meridiem>am|pm)\\b|\\s+de\\s+la\\s+(?<period>manana|tarde|noche|madrugada)\\b)?`, 'g'
);
const DATE_TOKENS = new RegExp(
  `\\b(?:20\\d{2}-\\d{1,2}-\\d{1,2}|\\d{1,2}\\/\\d{1,2}(?:\\/20\\d{2})?|` +
  `\\d{1,2}\\s+de\\s+(?:${MONTH_NAMES})(?:\\s+de\\s+20\\d{2})?|` +
  `pasado\\s+manana|manana|hoy|en\\s+\\d{1,2}\\s+dias?|el\\s+(?:dia\\s+)?\\d{1,2}(?!\\d|\\s*[:.])|` +
  `(?:(?:proximo|siguiente)\\s+)?(?:${DAY_NAMES})(?:\\s+(?:proximo|siguiente))?)\\b`, 'g'
);
const TIME_TOKENS = /\b\d{1,2}(?::\d{2})?\s*[ap]\.?\s*m\.?\b|\b\d{1,2}:\d{2}\b|\b(?:a\s+las?|a\s+la)\s*\d{1,2}(?::\d{2})?(?![\d:])(?:\s*[ap]\.?\s*m\.?|\s+de\s+la\s+(?:manana|tarde|noche))?\b|\b(?:medianoche|mediodia)\b/g;

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function rejected(code, message, issues = []) {
  return { ok: false, code, message, issues: issues.length ? issues : [message] };
}

function clarification(action, args, message, code) {
  return {
    ok: true,
    needsClarification: true,
    code,
    intent: {
      action: 'preguntar', originalAction: action,
      args: { question: message }, question: message,
      partialArgs: { ...args }, issues: [code]
    }
  };
}

function isRecent(row) {
  const stamp = row.at ?? row.createdAt ?? row.timestamp;
  if (stamp === undefined || stamp === null) return true;
  const at = typeof stamp === 'number' ? stamp : Date.parse(stamp);
  return Number.isFinite(at) && at <= Date.now() + 60_000 && Date.now() - at <= MAX_CONTEXT_AGE_MS;
}

function userRow(row) {
  return row?.role === 'user' && typeof row.content === 'string' && isRecent(row) &&
    !/^(?:assistant|system|tool|document|attachment)$/i.test(String(row.source || row.kind || ''));
}

function asksForDetail(row) {
  if (row?.role !== 'assistant' || typeof row.content !== 'string' || !isRecent(row)) return false;
  const text = foldText(row.content);
  // Examinar la pregunta, no un posible «cita creada» anterior a «¿algo más?».
  const question = text.includes('¿') ? text.slice(text.lastIndexOf('¿')) : text.split(/[.!\n]/).pop();
  return /[?¿]|\b(?:dime|indica|elige|selecciona|responde|falta)\b/.test(question) &&
    /\b(?:hora|fecha|dia|titulo|nombre|cual|cuando|quien|donde|duracion|plazo|vence|vencimiento|responsable|participante|correo|numero|documento|activar|pausar|confirmas|confirmar|opcion)\b/.test(question);
}

function isContinuation(text) {
  const value = foldText(text);
  if (!value || value.length > 300) return false;
  // Una orden nueva no puede reutilizar por defecto las fechas de una anterior.
  if (/^(?:crea|crear|agenda|agendar|programa|programar|anade|agrega|captura|lista|listar|muestra|consulta|busca|enviar|envia|cancela|cancelar|para|detente|olvida)\b/.test(value)) return false;
  return true;
}

/** Historial acotado solo cuando el mensaje completa una aclaración activa. */
function evidenceSources({ text, history, originalText }) {
  const current = typeof text === 'string' ? text.slice(0, MAX_TEXT) : '';
  const sources = [{ type: 'current', text: current }];
  if (!isContinuation(current)) return sources;

  const rows = (Array.isArray(history) ? history : []).slice(-MAX_HISTORY);
  while (rows.length && rows.at(-1)?.role === 'user' && rows.at(-1)?.content === current) rows.pop();

  // originalText es un checkpoint del servidor, no un campo de la decisión.
  // Aun así debe coincidir exactamente con un mensaje USER del historial.
  const resumed = typeof originalText === 'string' && originalText !== current
    ? rows.findLast((row) => userRow(row) && row.content === originalText)
    : null;
  if (resumed) sources.push({ type: 'history', text: resumed.content.slice(0, MAX_TEXT) });

  let index = rows.length - 1;
  let inherited = 0;
  while (index >= 1 && inherited < 3 && asksForDetail(rows[index])) {
    const previous = rows[index - 1];
    if (!userRow(previous)) break;
    if (!sources.some((source) => source.text === previous.content)) {
      sources.push({ type: 'history', text: previous.content.slice(0, MAX_TEXT) });
    }
    inherited += 1;
    index -= 2;
  }
  return sources;
}

function temporalEvidence(sources, todayKey) {
  const dates = new Set();
  const times = new Set();
  const endTimes = new Set();
  const weekAnchors = new Set();
  for (const { text } of sources) {
    const folded = foldText(text);
    // Reutilizar el rango del motor: «hasta las 11» prueba un fin, no el inicio.
    const range = parseTimeRange(text);
    if (range?.time) times.add(range.time);
    if (range?.endTime) endTimes.add(range.endTime);
    const addTime = (time, index) => {
      const isEnd = /\bhasta\s+(?:las?\s+)?$/.test(folded.slice(0, index));
      (isEnd ? endTimes : times).add(time);
    };
    const nextWeek = /\b(?:proxima semana|semana (?:proxima|que viene|siguiente))\b/.test(folded);
    const thisWeek = /\b(?:esta semana|semana actual)\b/.test(folded);
    const explicitWeek = nextWeek ? addDaysKey(weekStartKey(todayKey), 7) : thisWeek ? weekStartKey(todayKey) : null;
    if (explicitWeek) weekAnchors.add(explicitWeek);
    for (const match of folded.matchAll(DATE_TOKENS)) {
      // «de la mañana» define un meridiano; no menciona el día de mañana.
      if (match[0] === 'manana' && /\bde\s+la\s*$/.test(folded.slice(0, match.index))) continue;
      const weekday = match[0].match(new RegExp(`^(?:(?:proximo|siguiente)\\s+)?(${DAY_NAMES})(?:\\s+(?:proximo|siguiente))?$`));
      if (explicitWeek && weekday) {
        dates.add(addDaysKey(explicitWeek, WEEK_DAYS.indexOf(weekday[1])));
        continue;
      }
      const hint = parseDateHint(match[0], { todayKey });
      if (hint) dates.add(hint.date);
    }
    const spokenSpans = [];
    for (const match of folded.matchAll(SPOKEN_TIME)) {
      const { hour: hourText, operation, minute: minuteText, meridiem, period } = match.groups;
      let hour = /^\d+$/.test(hourText) ? Number(hourText) : HOUR_WORDS[hourText];
      let minute = 0;
      if (minuteText) {
        const compound = minuteText.split(' y ');
        minute = /^\d+$/.test(minuteText) ? Number(minuteText)
          : compound.length === 2 ? MINUTE_WORDS[compound[0]] + MINUTE_WORDS[compound[1]] : MINUTE_WORDS[minuteText];
      }
      if (!Number.isFinite(hour) || hour > 23 || !Number.isFinite(minute) || minute > 59) continue;
      if (meridiem === 'pm' || period === 'tarde' || period === 'noche') {
        if (hour < 12) hour += 12;
      } else if (meridiem === 'am' || period === 'manana' || period === 'madrugada') {
        if (hour === 12) hour = 0;
      } else if (hour >= 1 && hour <= 5) {
        hour += 12; // Misma convención laboral que parseTimeHint, sin inventar un número.
      }
      if (operation === 'menos' && minute > 0) {
        hour = (hour + 23) % 24;
        minute = 60 - minute;
      }
      addTime(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`, match.index);
      spokenSpans.push([match.index, match.index + match[0].length]);
    }
    for (const match of folded.matchAll(TIME_TOKENS)) {
      if (spokenSpans.some(([start, end]) => match.index >= start && match.index < end)) continue;
      const hint = parseTimeHint(match[0]);
      if (hint) addTime(hint.time, match.index);
    }
    // «martes 8 y jueves 10» puede expresar horas abreviadas. Solo admitir el
    // número efectivamente dicho, sin tomar otros números del mensaje por horas.
    const shortHours = new RegExp(`\\b(?:${DAY_NAMES})\\s+(\\d{1,2})(?!\\d|\\s*[:/.-])\\b`, 'g');
    for (const match of folded.matchAll(shortHours)) {
      const hint = parseTimeHint(`a las ${match[1]}`);
      if (hint) times.add(hint.time);
    }
  }
  return { dates, times, endTimes, weekAnchors };
}

/**
 * @param {object} decision Decisión normalizada {type:'call', action, args, evidenceText?}.
 * @param {{text:string, history?:Array, observations?:Array, originalText?:string}} input
 * @param {{todayKey?:string, timezone?:string, settings?:object}} context
 * @returns {{ok:boolean, intent?:object, code?:string, message?:string, issues?:string[]}}
 */
export function validateRuntimeDecision(decision, { text = '', history = [], observations = [], originalText } = {}, context = {}) {
  if (!isObject(decision) || (decision.type !== undefined && decision.type !== 'call')) {
    return rejected('INVALID_RUNTIME_DECISION', 'Se esperaba una decisión call con una acción registrada.');
  }
  if (typeof decision.action !== 'string') return rejected('UNKNOWN_TOOL', 'Falta el nombre de una acción registrada.');
  const action = normalizeAction(decision.action);
  if (typeof action !== 'string' || !Object.hasOwn(ACTION_CATALOG, action) || action === 'preguntar') {
    return rejected('UNKNOWN_TOOL', 'La acción solicitada no es una herramienta ejecutable registrada.');
  }
  const rawArgs = decision.args === undefined ? {} : decision.args;
  if (!isObject(rawArgs)) return rejected('INVALID_TOOL_ARGUMENTS', 'Los argumentos de la herramienta deben ser un objeto.');
  const allowed = new Set(ACTION_CATALOG[action].args);
  const unknown = Object.keys(rawArgs).filter((key) => !allowed.has(key));
  if (unknown.length) return rejected('INVALID_TOOL_ARGUMENTS', 'La herramienta recibió argumentos no permitidos.', unknown.map((key) => `argumento no permitido: ${key}`));
  const sanitized = sanitizeArgs(action, rawArgs);
  const invalid = sanitized.issues.filter((issue) => /^valor inválido en /.test(issue));
  if (invalid.length) return rejected('INVALID_TOOL_ARGUMENTS', 'Hay argumentos con formato o valor inválido.', invalid);

  let sources = evidenceSources({ text, history, originalText });
  const mutating = !READ_ONLY_ACTIONS.has(action);
  const hasTemporalArgs = [...DATE_FIELDS, ...TIME_FIELDS, 'start', 'end']
    .some((field) => sanitized.args[field] !== undefined && sanitized.args[field] !== null);
  if (mutating && !hasTemporalArgs && (typeof decision.evidenceText !== 'string' || !decision.evidenceText.trim())) {
    return rejected('EVIDENCE_REQUIRED', 'Toda acción que escribe sin fecha/hora debe citar evidenceText: un fragmento literal del mensaje del usuario que la autoriza.');
  }
  if (decision.evidenceText !== undefined) {
    const quote = decision.evidenceText;
    if (typeof quote !== 'string' || !quote.trim() || quote.length > MAX_TEXT) {
      return rejected('INVALID_EVIDENCE', 'evidenceText debe ser una cita textual no vacía del usuario.');
    }
    const found = sources.find((source) => source.text.includes(quote));
    if (!found) return rejected('UNVERIFIED_EVIDENCE', 'La evidencia no aparece en el mensaje actual ni en una aclaración reciente del usuario.');
    sources = found.type === 'current'
      ? [{ type: 'current', text: quote }, ...sources.filter((source) => source.type === 'history')]
      : [sources[0], { type: 'history', text: quote }];
  }

  // Las observaciones se reciben para mantener el contrato del runtime, pero
  // NO se convierten en evidencia de una instrucción o fecha dada por el usuario.
  void observations;
  const timezone = context.timezone || 'America/Bogota';
  const todayKey = context.todayKey || todayKeyOf(timezone);
  const proof = temporalEvidence(sources, todayKey);
  const args = { ...sanitized.args };
  for (const field of DATE_FIELDS) {
    if (!args[field]) continue;
    const sameAnchoredWeek = action === 'listar_semana'
      && [...proof.weekAnchors].some((anchor) => weekStartKey(args[field]) === anchor);
    const implicitReadDate = READ_ACTIONS.has(action) && (proof.weekAnchors.has(args[field]) || sameAnchoredWeek ||
      (proof.dates.size === 0 && proof.weekAnchors.size === 0 &&
      (args[field] === todayKey || (action === 'listar_semana' && args[field] === weekStartKey(todayKey)))));
    if (!proof.dates.has(args[field]) && !implicitReadDate) {
      delete args[field];
      if (field === 'due') delete args.dueTime;
      return clarification(action, args, '¿Qué fecha debo usar? No encuentro esa fecha en tu instrucción ni en la aclaración pendiente.', 'UNSUPPORTED_DATE');
    }
  }
  for (const field of TIME_FIELDS) {
    if (!args[field]) continue;
    const supported = field === 'endTime' && proof.endTimes.size
      ? proof.endTimes.has(args[field])
      : proof.times.has(args[field]) || (field === 'dueTime' && proof.endTimes.has(args[field]));
    if (supported) continue;
    delete args[field];
    return clarification(action, args, '¿A qué hora debo hacerlo? No encuentro esa hora en tu instrucción ni en la aclaración pendiente.', 'UNSUPPORTED_TIME');
  }
  for (const field of ['start', 'end']) {
    if (!args[field]) continue;
    // Un instante absoluto no puede eludir la evidencia de fecha/hora. Para
    // cambiar solo la hora del día existente, el modelo usa time/endTime.
    if (!isValidIso(args[field]) || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(args[field])) {
      return rejected('INVALID_TOOL_ARGUMENTS', `${field} debe ser un instante ISO válido con zona u offset explícito.`);
    }
    if (sources.some((source) => source.text.includes(args[field]))) continue;
    const localDate = dateKeyOfIso(args[field], timezone);
    if (!proof.dates.has(localDate)) {
      delete args[field];
      return clarification(action, args, '¿Qué fecha debo usar? No encuentro esa fecha en tu instrucción ni en la aclaración pendiente.', 'UNSUPPORTED_DATE');
    }
    const localTime = timeKeyOf(new Date(args[field]), timezone);
    const supported = field === 'end' && proof.endTimes.size ? proof.endTimes.has(localTime) : proof.times.has(localTime);
    if (!supported) {
      delete args[field];
      return clarification(action, args, '¿A qué hora debo hacerlo? No encuentro esa hora en tu instrucción ni en la aclaración pendiente.', 'UNSUPPORTED_TIME');
    }
  }

  const evidenceText = sources.map((source) => source.text).join('\n');
  const intent = validateIntent({ action, args: rawArgs }, {
    ...context, todayKey, timezone, text: evidenceText, inferFromText: false
  });
  if (intent.action === 'preguntar') {
    return { ok: true, needsClarification: true, intent: { ...intent, originalAction: action, partialArgs: args } };
  }
  // El guardarraíl legado de tareas solo reconoce horas numéricas. La hora
  // en palabras ya fue comprobada arriba contra evidencia USER independiente;
  // conservarla evita perder un vencimiento explícito sin alterar ese legado.
  if (intent.action === 'crear_tarea' && args.due && args.dueTime && proof.times.has(args.dueTime)) {
    intent.args.dueTime = args.dueTime;
    intent.issues = intent.issues.filter((issue) => issue !== 'hora de la tarea descartada: no estaba en el texto');
  }
  return { ok: true, intent };
}
