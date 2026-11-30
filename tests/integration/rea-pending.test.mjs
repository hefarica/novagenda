import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir, startTestApp, api } from '../helpers/env.mjs';

createTempDataDir('agenda-rea-pending-');
const app = await startTestApp();

test.after(async () => { await app.close(); });

test('un pendiente conserva la cita y el segundo mensaje aporta fecha/hora', async () => {
  const first = await api(app.base, 'POST', '/api/agent/command', {
    text: 'agenda reunión con Ana',
    channel: 'web',
    userId: 'rea-pending-test'
  });
  assert.equal(first.status, 200, first.text.slice(0, 300));
  assert.equal(first.json.pending?.type, 'answer');
  assert.equal(first.json.pending?.action, 'crear_cita');
  assert.match(first.json.reply, /fecha|día|hora/i);
  assert.doesNotMatch(first.json.reply, /No entendí/i);

  const second = await api(app.base, 'POST', '/api/agent/command', {
    text: 'martes 3 a las 10',
    channel: 'web',
    userId: 'rea-pending-test'
  });
  assert.equal(second.status, 200, second.text.slice(0, 300));
  assert.doesNotMatch(second.json.reply, /No entendí la instrucción/i);
  assert.ok(
    second.json.event?.id
    || second.json.pending?.type === 'choose'
    || /mar,? 3 de nov|martes 3 de noviembre/i.test(second.json.reply),
    `respuesta inesperada: ${second.json.reply}`
  );
});

test('una corrección de rango ajusta la misma cita pendiente', async () => {
  const created = await api(app.base, 'POST', '/api/agenda', {
    title: 'Armado del árbol',
    start: '2026-11-30T03:00:00-05:00',
    end: '2026-11-30T04:00:00-05:00'
  });
  assert.equal(created.status, 201, created.text);
  const id = created.json.item?.id || created.json.event?.id || created.json.id;
  assert.ok(id, 'la cita debe tener id');

  const first = await api(app.base, 'POST', '/api/agent/command', {
    text: `mueve ${id} a las 10 pm`,
    channel: 'web',
    userId: 'range-correction-test'
  });
  assert.equal(first.status, 200, first.text.slice(0, 300));
  assert.equal(first.json.pending?.type, 'confirm');

  const second = await api(app.base, 'POST', '/api/agent/command', {
    text: 'Es de 05:30 pm hasta las 11 pm',
    channel: 'web',
    userId: 'range-correction-test'
  });
  assert.equal(second.status, 200, second.text.slice(0, 300));
  assert.doesNotMatch(second.json.reply, /No entendí la instrucción/i);
  assert.equal(second.json.pending?.type, 'confirm');
  assert.equal(second.json.intent?.args?.time, '17:30');
  assert.equal(second.json.intent?.args?.endTime, '23:00');
  assert.match(second.json.reply, /17:30|23:00|horario/i);

  await api(app.base, 'POST', '/api/agent/command', {
    text: 'no',
    channel: 'web',
    userId: 'range-correction-test'
  });
});
