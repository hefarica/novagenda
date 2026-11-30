import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir } from '../helpers/env.mjs';

createTempDataDir('agenda-email-actions-');
const { ACTION_CATALOG, ACTION_ALIASES, validateIntent } = await import('../../lib/agent/schema.mjs');

test('acciones de correo: borrador y respuesta están registradas', () => {
  assert.ok(ACTION_CATALOG.redactar_correo);
  assert.ok(ACTION_CATALOG.responder_correo);
  assert.equal(ACTION_ALIASES.redactar_correo, 'redactar_correo');
  assert.equal(ACTION_ALIASES.responder_correo, 'responder_correo');
});

test('borrador exige destinatario y cuerpo; respuesta exige mensaje', () => {
  const draft = validateIntent({ action: 'redactar_correo', args: {}, confidence: 0.9 }, { text: 'redacta un correo' });
  assert.equal(draft.action, 'preguntar');
  const reply = validateIntent({ action: 'responder_correo', args: { body: 'Gracias' }, confidence: 0.9 }, { text: 'responde' });
  assert.equal(reply.action, 'preguntar');
});
