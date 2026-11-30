import test from 'node:test';
import assert from 'node:assert/strict';
import { isStopCommand, runConversationTurn } from '../../lib/agent/control.mjs';

test('PARA es control explícito; para mañana y las frases citadas siguen siendo texto', () => {
  assert.equal(isStopCommand('PARA'), true);
  assert.equal(isStopCommand('Por favor, detente.'), true);
  assert.equal(isStopCommand('para mañana a las diez'), false);
  assert.equal(isStopCommand('¿Para qué sirve?'), false);
  assert.equal(isStopCommand('El bot dijo "PARA"'), false);
});

test('los turnos concurrentes se serializan y STOP invalida los que estaban esperando', async () => {
  const effects = [];
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const first = runConversationTurn('control:test', { text: 'trabajo largo' }, async ({ signal }) => {
    started();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    assert.equal(signal.aborted, true);
    return 'interrumpido';
  });
  await ready;
  const queued = runConversationTurn('control:test', { text: 'otra modificación' }, async ({ signal }) => {
    if (!signal.aborted) effects.push('no debe ejecutarse');
    return signal.aborted;
  });
  const stopped = runConversationTurn('control:test', { text: 'PARA' }, async ({ signal }) => {
    assert.equal(signal.aborted, false);
    return 'detenido';
  });
  assert.deepEqual(await Promise.all([first, queued, stopped]), ['interrumpido', true, 'detenido']);
  assert.deepEqual(effects, []);
  assert.equal(await runConversationTurn('control:test', { text: 'nueva pregunta' }, async ({ signal }) => !signal.aborted), true);
});

test('una simulación de PARA no interrumpe una conversación real', async () => {
  let release;
  let observedSignal;
  const running = runConversationTurn('control:dry', { text: 'real' }, async ({ signal }) => {
    observedSignal = signal;
    await new Promise((resolve) => { release = resolve; });
  });
  await new Promise((resolve) => setImmediate(resolve));
  await runConversationTurn('control:dry', { text: 'PARA', dryRun: true }, async () => {});
  assert.equal(observedSignal.aborted, false);
  release();
  await running;
});
