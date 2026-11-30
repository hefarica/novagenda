import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir, importLib } from '../helpers/env.mjs';

createTempDataDir('agenda-runtime-validation-');
const { ACTION_CATALOG, normalizeAction, validateIntent } = await importLib('lib/agent/schema.mjs');
const { validateRuntimeDecision } = await importLib('lib/agent/runtime-validation.mjs');

const context = { todayKey: '2026-11-29', timezone: 'America/Bogota', settings: {} };
const call = (action, args = {}, extra = {}) => ({ type: 'call', action, args, ...extra });

test('validateIntent mantiene exactamente el modo inferido predeterminado', () => {
  const raw = { action: 'crear_cita', args: { title: 'Revisión', date: '2026-12-03', time: '11:00', durationMin: 60, priority: 'P3' } };
  const options = { ...context, text: 'Agenda revisión mañana a las 8 durante 30 minutos, urgente' };
  const implicit = validateIntent(raw, options);
  assert.deepEqual(implicit, validateIntent(raw, { ...options, inferFromText: true }));
  assert.equal(implicit.args.date, '2026-11-30');
  assert.equal(implicit.args.time, '08:00');
  assert.equal(implicit.args.durationMin, 30);
  assert.equal(implicit.args.priority, 'P1');
});

test('inferFromText false preserva cada argumento sin usar las primeras pistas globales', () => {
  const raw = { action: 'crear_cita', args: { title: 'Revisión', date: '2026-12-03', time: '11:00', durationMin: 60, priority: 'P3' } };
  const result = validateIntent(raw, { ...context, inferFromText: false, text: 'Agenda revisión mañana a las 8 durante 30 minutos, urgente' });
  assert.equal(result.action, 'crear_cita');
  assert.deepEqual(result.args, raw.args);
  const missing = validateIntent({ action: 'crear_tarea', args: {} }, { ...context, inferFromText: false, text: 'Crear tarea llamar a Ana' });
  assert.equal(missing.action, 'preguntar');
  assert.equal(missing.originalAction, 'crear_tarea');
});

test('inferFromText false no deriva activar/pausar de texto global', () => {
  const raw = { action: 'activar_rutina', args: { id: 'R-001' } };
  assert.equal(validateIntent(raw, { ...context, text: 'Pausa R-001' }).args.active, false);
  assert.equal(validateIntent(raw, { ...context, text: 'Pausa R-001', inferFromText: false }).action, 'preguntar');
});

test('listar_semana es una lectura aditiva y mantiene el alias semanal heredado', () => {
  assert.equal(ACTION_CATALOG.listar_semana.destructive, false);
  assert.equal(normalizeAction('agenda_semanal'), 'listar_semana');
  assert.equal(normalizeAction('semana'), 'resumen_semana');
  const result = validateIntent({ action: 'listar_semana', args: {} }, { ...context, text: 'Agenda semanal del 2026-12-07' });
  assert.equal(result.action, 'listar_semana');
  assert.equal(result.args.date, '2026-12-07');
  const runtime = validateRuntimeDecision(call('listar_semana'), { text: 'Muéstrame mi agenda semanal' }, context);
  assert.equal(runtime.ok, true);
  assert.equal(runtime.intent.action, 'listar_semana');
});

test('dos calls de una solicitud compuesta conservan martes/8 y jueves/10', () => {
  const text = 'Crea cita martes 8 y jueves 10';
  const first = validateRuntimeDecision(call('crear_cita', { title: 'Primera cita', date: '2026-12-01', time: '08:00' }, { evidenceText: 'martes 8' }), { text }, context);
  const second = validateRuntimeDecision(call('crear_cita', { title: 'Segunda cita', date: '2026-12-03', time: '10:00' }, { evidenceText: 'jueves 10' }), { text }, context);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.intent.action, 'crear_cita');
  assert.equal(second.intent.action, 'crear_cita');
  assert.equal(first.intent.args.date, '2026-12-01');
  assert.equal(second.intent.args.date, '2026-12-03');
  assert.equal(second.intent.args.time, '10:00');
  const noQuote = validateRuntimeDecision(call('crear_cita', { title: 'Segunda cita', date: '2026-12-03', time: '10:00' }), { text }, context);
  assert.equal(noQuote.intent.args.date, '2026-12-03');
});

test('evidenceText inventado o citado del asistente no autoriza una acción', () => {
  const decision = call('crear_cita', { title: 'Reunión', date: '2026-11-30', time: '10:00' }, { evidenceText: 'Agenda mañana a las 10' });
  const result = validateRuntimeDecision(decision, {
    text: 'Gracias', history: [{ role: 'assistant', content: 'Agenda mañana a las 10' }]
  }, context);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNVERIFIED_EVIDENCE');
});

test('mencionar una fecha no habilita una fecha distinta propuesta por el modelo', () => {
  const result = validateRuntimeDecision(call('crear_cita', { title: 'Revisión', date: '2027-04-15', time: '10:00' }), { text: 'Agenda revisión mañana a las 10' }, context);
  assert.equal(result.intent.action, 'preguntar');
  assert.equal(result.code, 'UNSUPPORTED_DATE');
  assert.equal(result.intent.partialArgs.date, undefined);
});

test('10am conserva la fecha USER previa después de una aclaración', () => {
  const history = [
    { role: 'user', content: 'Agenda reunión con Ana mañana' },
    { role: 'assistant', content: '¿A qué hora quieres la reunión?' }
  ];
  const result = validateRuntimeDecision(call('crear_cita', { title: 'Reunión con Ana', date: '2026-11-30', time: '10:00' }), { text: '10am', history }, context);
  assert.equal(result.ok, true);
  assert.equal(result.intent.action, 'crear_cita');
  assert.equal(result.intent.args.date, '2026-11-30');
  assert.equal(result.intent.args.time, '10:00');
});

test('un checkpoint de servidor correlacionado con USER permite reanudar', () => {
  const originalText = 'Agenda reunión con Ana mañana';
  const result = validateRuntimeDecision(call('crear_cita', { title: 'Reunión con Ana', date: '2026-11-30', time: '10:00' }), {
    text: '10am', originalText, history: [{ role: 'user', content: originalText }]
  }, context);
  assert.equal(result.intent.action, 'crear_cita');
  const uncorrelated = validateRuntimeDecision(call('crear_cita', { title: 'Reunión con Ana', date: '2026-11-30', time: '10:00' }), { text: '10am', originalText, history: [] }, context);
  assert.equal(uncorrelated.intent.action, 'preguntar');
});

test('una fecha mencionada solamente por el asistente no sirve para completar la cita', () => {
  const result = validateRuntimeDecision(call('crear_cita', { title: 'Reunión con Ana', date: '2026-11-30', time: '10:00' }), {
    text: '10am', history: [
      { role: 'user', content: 'Agenda reunión con Ana' },
      { role: 'assistant', content: 'La haré mañana. ¿A qué hora?' }
    ]
  }, context);
  assert.equal(result.intent.action, 'preguntar');
  assert.equal(result.code, 'UNSUPPORTED_DATE');
});

test('historia antigua y una conversación completada no autorizan fechas nuevas', () => {
  const args = { title: 'Reunión', date: '2026-11-30', time: '10:00' };
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const stale = validateRuntimeDecision(call('crear_cita', args), { text: '10am', history: [
    { role: 'user', content: 'Agenda reunión mañana', at: old },
    { role: 'assistant', content: '¿A qué hora?' }
  ] }, context);
  assert.equal(stale.intent.action, 'preguntar');
  const finished = validateRuntimeDecision(call('crear_cita', args), { text: '10am', history: [
    { role: 'user', content: 'Agenda reunión mañana' },
    { role: 'assistant', content: 'Reunión creada. ¿Algo más?' }
  ] }, context);
  assert.equal(finished.intent.action, 'preguntar');
});

test('una nueva solicitud no hereda fechas de la aclaración anterior', () => {
  const result = validateRuntimeDecision(call('crear_tarea', { title: 'Llamar a Luis', due: '2026-11-30' }), {
    text: 'Crea otra tarea para llamar a Luis', history: [
      { role: 'user', content: 'Agenda reunión con Ana mañana' },
      { role: 'assistant', content: '¿A qué hora?' }
    ]
  }, context);
  assert.equal(result.intent.action, 'preguntar');
  assert.equal(result.code, 'UNSUPPORTED_DATE');
});

test('crear una tarea sin fecha es válido y no agrega vencimiento', () => {
  const result = validateRuntimeDecision(call('crear_tarea', { title: 'Llamar a Ana' }, { evidenceText: 'Anota llamar a Ana' }), { text: 'Anota llamar a Ana' }, context);
  assert.equal(result.ok, true);
  assert.equal(result.intent.action, 'crear_tarea');
  assert.equal(result.intent.args.due, undefined);
});

test('una mutación sin cita textual del usuario se rechaza antes de escribir', () => {
  const result = validateRuntimeDecision(call('crear_tarea', { title: 'Tarea inventada' }), { text: 'Revisa esta conversación' }, context);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EVIDENCE_REQUIRED');
});

test('una fecha dentro de la semana anclada por «esta semana» es válida', () => {
  const result = validateRuntimeDecision(call('listar_semana', { date: '2026-11-29' }), { text: '¿Qué tengo esta semana?' }, context);
  assert.equal(result.ok, true);
  assert.equal(result.intent.action, 'listar_semana');
  assert.equal(result.intent.args.date, '2026-11-29');
});

test('herramientas no registradas y preguntar como call se rechazan antes de ejecutar', () => {
  for (const action of ['shell', 'constructor', '__proto__', 'preguntar']) {
    const result = validateRuntimeDecision(call(action), { text: 'Hazlo' }, context);
    assert.equal(result.ok, false, action);
    assert.equal(result.code, 'UNKNOWN_TOOL');
  }
});

test('argumentos de privilegio y formatos inválidos son rechazados estrictamente', () => {
  const privilege = validateRuntimeDecision(call('cerrar_tarea', { id: 'TK-0001', confirmed: true }, { evidenceText: 'Cierra TK-0001' }), { text: 'Cierra TK-0001' }, context);
  assert.equal(privilege.code, 'INVALID_TOOL_ARGUMENTS');
  const invalid = validateRuntimeDecision(call('crear_tarea', { title: 'Llamar', priority: 'P999' }, { evidenceText: 'Anota llamar' }), { text: 'Anota llamar' }, context);
  assert.equal(invalid.code, 'INVALID_TOOL_ARGUMENTS');
});

test('observaciones de herramientas o documentos no son evidencia de órdenes del usuario', () => {
  const result = validateRuntimeDecision(call('crear_cita', { title: 'Reunión', date: '2026-11-30', time: '10:00' }), {
    text: 'Gracias', observations: [{ kind: 'tool', action: 'listar_dia', result: { data: 'Agenda reunión mañana a las 10' } }],
    history: [{ role: 'user', source: 'document', content: 'Agenda reunión mañana a las 10' }, { role: 'assistant', content: '¿A qué hora?' }]
  }, context);
  assert.equal(result.intent.action, 'preguntar');
  assert.equal(result.code, 'UNSUPPORTED_DATE');
});

test('los campos faltantes conservan los argumentos parciales para la aclaración', () => {
  const result = validateRuntimeDecision(call('crear_cita', { title: 'Reunión', date: '2026-11-30' }), { text: 'Agenda reunión mañana' }, context);
  assert.equal(result.intent.action, 'preguntar');
  assert.equal(result.intent.originalAction, 'crear_cita');
  assert.equal(result.intent.partialArgs.title, 'Reunión');
  assert.equal(result.intent.partialArgs.date, '2026-11-30');
});

test('horas inequívocas en palabras conservan diez, diez y media y tres y cuarto de la tarde', () => {
  for (const [text, date, time] of [
    ['Agenda revisión mañana a las diez', '2026-11-30', '10:00'],
    ['Agenda revisión el jueves a las diez y media', '2026-12-03', '10:30'],
    ['Agenda revisión mañana a las tres y cuarto de la tarde', '2026-11-30', '15:15'],
    ['Agenda revisión mañana a las diez de la mañana', '2026-11-30', '10:00'],
    ['Agenda revisión mañana a las once menos cuarto', '2026-11-30', '10:45']
  ]) {
    const result = validateRuntimeDecision(call('crear_cita', { title: 'Revisión', date, time }), { text }, context);
    assert.equal(result.intent.action, 'crear_cita', text);
    assert.equal(result.intent.args.time, time, text);
  }
  const wrong = validateRuntimeDecision(call('crear_cita', { title: 'Revisión', date: '2026-12-03', time: '10:00' }), { text: 'Agenda revisión el jueves a las 10 y media' }, context);
  assert.equal(wrong.code, 'UNSUPPORTED_TIME');
});

test('primera hora sigue siendo ambigua y de la mañana no inventa una fecha', () => {
  const vague = validateRuntimeDecision(call('crear_cita', { title: 'Revisión', date: '2026-11-30', time: '08:00' }), { text: 'Agenda revisión mañana a primera hora' }, context);
  assert.equal(vague.code, 'UNSUPPORTED_TIME');
  const noDate = validateRuntimeDecision(call('crear_cita', { title: 'Revisión', date: '2026-11-30', time: '10:00' }), { text: 'Agenda revisión a las diez de la mañana' }, context);
  assert.equal(noDate.code, 'UNSUPPORTED_DATE');
});

test('próxima semana respalda el jueves de esa semana, no el jueves más próximo', () => {
  const monday = { ...context, todayKey: '2026-11-30' };
  const args = { title: 'Revisión', date: '2026-12-10', time: '10:00' };
  const input = { text: 'Agenda revisión el jueves de la próxima semana a las diez' };
  assert.equal(validateRuntimeDecision(call('crear_cita', args), input, monday).intent.action, 'crear_cita');
  const wrong = validateRuntimeDecision(call('crear_cita', { ...args, date: '2026-12-03' }), input, monday);
  assert.equal(wrong.code, 'UNSUPPORTED_DATE');
  const week = validateRuntimeDecision(call('listar_semana', { date: '2026-12-07' }), { text: 'Muestra la agenda de la próxima semana' }, monday);
  assert.equal(week.intent.action, 'listar_semana');
});

test('una hora explícita en palabras no desaparece del vencimiento de la tarea', () => {
  const result = validateRuntimeDecision(call('crear_tarea', { title: 'Entregar informe', due: '2026-11-30', dueTime: '10:30' }), { text: 'Crea tarea entregar informe con plazo mañana a las diez y media' }, context);
  assert.equal(result.intent.action, 'crear_tarea');
  assert.equal(result.intent.args.dueTime, '10:30');
  assert.ok(!result.intent.issues.some((issue) => issue.includes('hora de la tarea descartada')));
});

test('la aclaración «A las 10:30.» conserva minutos y no autoriza 10:00', () => {
  const history = [
    { role: 'user', content: 'Agenda reunión con Ana mañana' },
    { role: 'assistant', content: '¿A qué hora quieres la reunión?' }
  ];
  for (const [text, time, incorrectTime] of [
    ['A las 10:30.', '10:30', '10:00'],
    ['A las 7:30 pm.', '19:30', '19:00']
  ]) {
    const args = { title: 'Reunión con Ana', date: '2026-11-30', time };
    const valid = validateRuntimeDecision(call('crear_cita', args), { text, history }, context);
    assert.equal(valid.intent.action, 'crear_cita', text);
    assert.equal(valid.intent.args.time, time, text);
    const wrong = validateRuntimeDecision(call('crear_cita', { ...args, time: incorrectTime }), { text, history }, context);
    assert.equal(wrong.intent.action, 'preguntar', text);
    assert.equal(wrong.code, 'UNSUPPORTED_TIME', text);
  }
});

test('el modo inferido conserva rangos y delegaciones de upstream', () => {
  const endOnly = validateIntent(call('mover_cita', { id: 'AG-0004', endTime: '23:00' }), {
    ...context, text: 'AG-0004 es hasta las 11 pm'
  });
  assert.equal(endOnly.action, 'mover_cita');
  assert.equal(endOnly.args.endTime, '23:00');
  assert.equal(endOnly.args.time, undefined);
  const legacy = validateIntent(call('delegar_agente', { agent: 'Documental' }), {
    ...context, text: 'Prepara el informe para mañana'
  });
  assert.equal(legacy.args.deadline, '2026-11-30');
  assert.equal(legacy.args.brief, 'Prepara el informe para mañana');
  const step = validateIntent(call('delegar_agente', { agent: 'Documental' }), {
    ...context, text: 'Prepara el informe para mañana', inferFromText: false
  });
  assert.equal(step.action, 'preguntar', 'Un paso sin brief no debe delegar toda la orden compuesta.');
});

test('deadline y dueDate de delegaciones necesitan la fecha realmente indicada', () => {
  for (const field of ['deadline', 'dueDate']) {
    const args = { agent: 'Documental', brief: 'Preparar informe', [field]: '2026-11-30' };
    const accepted = validateRuntimeDecision(call('delegar_agente', args), { text: 'Delega preparar el informe para mañana' }, context);
    assert.equal(accepted.intent.action, 'delegar_agente', field);
    assert.equal(accepted.intent.args[field], '2026-11-30', field);
    const invented = validateRuntimeDecision(call('delegar_agente', { ...args, [field]: '2026-12-05' }), { text: 'Delega preparar el informe para mañana' }, context);
    assert.equal(invented.code, 'UNSUPPORTED_DATE', field);
    assert.equal(invented.intent.partialArgs[field], undefined, field);
    const absent = validateRuntimeDecision(call('delegar_agente', args), { text: 'Delega preparar el informe' }, context);
    assert.equal(absent.code, 'UNSUPPORTED_DATE', field);
  }
});

test('el runtime conserva un rango explícito y diferencia fin de inicio', () => {
  const text = 'Mueve AG-0004 de 05:30 pm hasta las 11 pm';
  const range = validateRuntimeDecision(call('mover_cita', { id: 'AG-0004', time: '17:30', endTime: '23:00' }), { text }, context);
  assert.equal(range.intent.action, 'mover_cita');
  assert.deepEqual(range.intent.args, { id: 'AG-0004', time: '17:30', endTime: '23:00' });
  const onlyEnd = validateRuntimeDecision(call('mover_cita', { id: 'AG-0004', endTime: '23:00' }), { text: 'AG-0004 es hasta las 11 pm' }, context);
  assert.equal(onlyEnd.intent.action, 'mover_cita');
  assert.equal(onlyEnd.intent.args.time, undefined);
  const wrongStart = validateRuntimeDecision(call('mover_cita', { id: 'AG-0004', time: '23:00' }), { text: 'AG-0004 es hasta las 11 pm' }, context);
  assert.equal(wrongStart.code, 'UNSUPPORTED_TIME');
  const wrongEnd = validateRuntimeDecision(call('mover_cita', { id: 'AG-0004', endTime: '17:30' }), { text }, context);
  assert.equal(wrongEnd.code, 'UNSUPPORTED_TIME');
});

test('start y end ISO verifican fecha y hora locales en vez de eludir la evidencia', () => {
  const args = { id: 'AG-0004', start: '2026-11-30T15:00:00Z', end: '2026-11-30T17:00:00Z' };
  const input = { text: 'Mueve AG-0004 mañana de 10:00 a 12:00' };
  const accepted = validateRuntimeDecision(call('mover_cita', args), input, context);
  assert.equal(accepted.intent.action, 'mover_cita');
  assert.deepEqual(accepted.intent.args, args);
  const wrongDate = validateRuntimeDecision(call('mover_cita', { ...args, start: '2026-12-01T15:00:00Z' }), input, context);
  assert.equal(wrongDate.code, 'UNSUPPORTED_DATE');
  const wrongTime = validateRuntimeDecision(call('mover_cita', { ...args, end: '2026-11-30T18:00:00Z' }), input, context);
  assert.equal(wrongTime.code, 'UNSUPPORTED_TIME');
  const noDate = validateRuntimeDecision(call('mover_cita', args), { text: 'Mueve AG-0004 de 10:00 a 12:00' }, context);
  assert.equal(noDate.code, 'UNSUPPORTED_DATE');
});

test('ISO explícito del usuario se acepta y un ISO inválido o sin zona se rechaza', () => {
  const start = '2026-12-01T03:30:00Z';
  const literal = validateRuntimeDecision(call('mover_cita', { id: 'AG-0004', start }), { text: `Mueve AG-0004 a ${start}` }, context);
  assert.equal(literal.intent.action, 'mover_cita');
  for (const invalid of ['2026-02-30T10:00:00Z', '2026-11-30T10:00:00', 'mañana a las diez']) {
    const rejected = validateRuntimeDecision(call('mover_cita', { id: 'AG-0004', start: invalid }), { text: 'Mueve AG-0004 mañana a las 10' }, context);
    assert.equal(rejected.code, 'INVALID_TOOL_ARGUMENTS', invalid);
  }
});
