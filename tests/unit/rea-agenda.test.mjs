import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir } from '../helpers/env.mjs';

createTempDataDir('agenda-rea-agenda-');
const { parseLocalIntent } = await import('../../lib/agent/fallback.mjs');
const { validateIntent } = await import('../../lib/agent/schema.mjs');
const { parseDateHint, deriveTaskTitle, parseTimeRange } = await import('../../lib/agent/context.mjs');
const { assessToolResult } = await import('../../lib/agent/rea.mjs');

const TEXT = 'Programar como tarea llamar a Doña Benigna para Proyecto Terranova con plazo máximo del martes 3';
const TODAY = '2026-10-31';

test('el ejemplo se clasifica como tarea, no como cita', () => {
  const local = parseLocalIntent(TEXT, { todayKey: TODAY });
  assert.equal(local.action, 'crear_tarea');
});

test('martes 3 se resuelve a 2026-11-03', () => {
  assert.deepEqual(parseDateHint('con plazo máximo del martes 3', { todayKey: TODAY }), { date: '2026-11-03', source: 'dia_semana_numero' });
});

test('título conserva el proyecto y elimina la orden/plazo', () => {
  assert.equal(deriveTaskTitle(TEXT), 'Llamar a Doña Benigna para Proyecto Terranova');
});

test('validación final conserva due, prioridad y título', () => {
  const local = parseLocalIntent(TEXT, { todayKey: TODAY });
  const validated = validateIntent({ action: local.action, args: local.args, confidence: 0.9 }, { text: TEXT, todayKey: TODAY });
  assert.equal(validated.action, 'crear_tarea');
  assert.equal(validated.args.due, '2026-11-03');
  assert.equal(validated.args.priority, 'P1');
  assert.match(validated.args.title, /Doña Benigna/);
  assert.match(validated.args.title, /Proyecto Terranova/);
});

test('REA verifica una tarea creada y detecta una sin id', () => {
  const good = assessToolResult({ action: 'crear_tarea', args: { due: '2026-11-03' }, result: { ok: true, task: { id: 'TK-0009', title: 'Llamar a Doña Benigna', due: '2026-11-03' } } });
  assert.equal(good.ok, true);
  const bad = assessToolResult({ action: 'crear_tarea', args: {}, result: { ok: true, task: { title: 'Sin id' } } });
  assert.equal(bad.ok, false);
});

test('un rango de horas se separa en inicio y fin', () => {
  assert.deepEqual(parseTimeRange('Es de 05:30 pm hasta las 11 pm'), {
    time: '17:30', endTime: '23:00', endOnly: false, source: 'range'
  });
  assert.deepEqual(parseTimeRange('AG-0004 es hasta las 11 pm'), {
    endTime: '23:00', endOnly: true, source: 'until'
  });
});

test('«hasta las 11» se clasifica como fin de la cita existente, no como inicio', () => {
  const text = 'AG-0004 es hasta las 11 pm';
  const local = parseLocalIntent(text, { todayKey: TODAY });
  assert.equal(local.action, 'mover_cita');
  assert.equal(local.args.id, 'AG-0004');
  assert.equal(local.args.endTime, '23:00');
  const validated = validateIntent({ action: local.action, args: local.args, confidence: 0.9 }, { text, todayKey: TODAY });
  assert.equal(validated.action, 'mover_cita');
  assert.equal(validated.args.endTime, '23:00');
  assert.equal(validated.args.time, undefined, 'no debe mover el inicio a las 23:00');
});
