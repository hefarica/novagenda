import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir } from '../helpers/env.mjs';

createTempDataDir('agenda-orchestrator-');
const { TeamOrchestrator } = await import('../../lib/agent/teamOrchestrator.mjs');

const TODAY = '2026-10-31';
const TZ = 'America/Bogota';
const EXAMPLE = 'Programar como tarea llamar a Doña Benigna para Proyecto Terranova con plazo máximo del martes 3';

test('orquestador: cinco fases y tarea del ejemplo en simulación', async () => {
  const orchestrator = new TeamOrchestrator();
  const result = await orchestrator.orchestrate(EXAMPLE, { todayKey: TODAY, timezone: TZ, dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.intent.action, 'crear_tarea');
  assert.equal(result.intent.args.due, '2026-11-03');
  assert.equal(result.intent.args.priority, 'P1');
  assert.match(result.intent.args.title, /Doña Benigna/);
  assert.match(result.intent.args.title, /Proyecto Terranova/);
  const phases = result.trace.map((entry) => entry.phase);
  for (const phase of ['reason', 'validate', 'execute', 'communicate']) assert.ok(phases.includes(phase), `falta ${phase}`);
  assert.ok(phases.indexOf('validate') < phases.indexOf('execute'));
  assert.ok(result.readableTrace.length > 0);
  assert.doesNotMatch(result.reply, /No entendí la instrucción/);
});

test('orquestador: validator crea slot_filling sin ejecutar', async () => {
  const orchestrator = new TeamOrchestrator();
  const result = await orchestrator.orchestrate('agenda reunión con Ana', { todayKey: TODAY, timezone: TZ, dryRun: true });
  assert.equal(result.pending?.type, 'slot_filling');
  assert.equal(result.pending?.action, 'crear_cita');
  assert.equal(result.pending?.missingField, 'date');
  assert.match(result.reply, /fecha|día/i);
  assert.ok(!result.trace.some((entry) => entry.phase === 'execute'));
});

test('orquestador: segundo mensaje conserva la cita pendiente', async () => {
  const first = await new TeamOrchestrator().orchestrate('agenda reunión con Ana', { todayKey: TODAY, timezone: TZ, dryRun: true });
  const second = await new TeamOrchestrator().orchestrate('martes 3 a las 10', {
    todayKey: TODAY, timezone: TZ, dryRun: true, pending: first.pending, includeGoogle: false
  });
  assert.equal(second.intent.action, 'crear_cita');
  assert.equal(second.intent.args.title, 'Reunión con Ana');
  assert.equal(second.intent.args.date, '2026-11-03');
  assert.equal(second.intent.args.time, '10:00');
  assert.ok(second.trace.some((entry) => entry.phase === 'schedule'));
  assert.doesNotMatch(second.reply, /No entendí la instrucción/);
});
