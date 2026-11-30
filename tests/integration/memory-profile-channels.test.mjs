/**
 * Tests de perfil digital y memoria de canales opt-in (t61).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempDataDir, importLib, startTestApp, api } from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('agenda-memory-');
await importLib('lib/store.mjs');
const store = (await importLib('lib/store.mjs')).store;
const app = await startTestApp();

test.after(async () => { await app.close(); });

test('perfil: editar, persistir en disco y conservar campos extra', async () => {
  const saved = await api(app.base, 'PUT', '/api/memory/profile', {
    preferredName: 'Camila',
    fullName: 'Camila Restrepo',
    role: 'Directora',
    tone: 'directo',
    priorities: ['cerrar Q4'],
    commitments: ['entregar acta'],
    locations: ['Cali'],
    channels: ['telegram']
  });
  assert.equal(saved.status, 200, saved.text.slice(0, 300));
  assert.equal(saved.json.item.preferredName, 'Camila');
  assert.deepEqual(saved.json.item.priorities, ['cerrar Q4']);

  const fetched = await api(app.base, 'GET', '/api/memory/profile');
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.profile.preferredName, 'Camila');

  // Persistencia real en el store (fsync) para el escenario de reinicio.
  await store.flush();
  const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'agenda-data.json'), 'utf8'));
  assert.equal(raw.memory.profile.preferredName, 'Camila');
  assert.equal(raw.memory.profile.role, 'Directora');
  assert.deepEqual(raw.memory.profile.commitments, ['entregar acta']);
});

test('canales: sin opt-in no se guarda nada', async () => {
  const denied = await api(app.base, 'POST', '/api/memory/channels/ingest', {
    channel: 'telegram',
    messageId: 'denied-1',
    from: 'ana@empresa.com',
    text: 'Mensaje que el Owner no pidió guardar'
  });
  assert.equal(denied.status, 200, denied.text.slice(0, 300));
  assert.equal(denied.json.stored, false);
  assert.equal(denied.json.reason, 'opt-in-required');
  const list = await api(app.base, 'GET', '/api/memory/channels');
  assert.equal(list.status, 200);
  assert.equal(list.json.total, 0);
});

test('canales: consentimiento explícito, dedupe, redacción y borrado por fuente', async () => {
  const text = 'Hola, mi password=SuperSecreto123 y clave sk-1234567890abcdef';
  const stored = await api(app.base, 'POST', '/api/memory/channels/ingest', {
    channel: 'simulator',
    messageId: 'msg-1',
    from: 'ana@empresa.com',
    text,
    consent: true
  });
  assert.equal(stored.status, 201, stored.text.slice(0, 400));
  assert.equal(stored.json.stored, true);
  assert.equal(stored.json.item.visibility, 'agents');
  assert.ok(!stored.json.item.content.includes('SuperSecreto123'));
  assert.ok(!stored.json.item.content.includes('sk-1234567890abcdef'));
  assert.ok(stored.json.item.content.includes('«secreto»'));

  const duplicate = await api(app.base, 'POST', '/api/memory/channels/ingest', {
    channel: 'simulator',
    messageId: 'msg-1',
    from: 'ana@empresa.com',
    text: 'otro texto',
    consent: true
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.duplicate, true);

  const list = await api(app.base, 'GET', '/api/memory/channels?channel=simulator');
  assert.equal(list.json.total, 1);
  assert.match(list.json.items[0].content, /«secreto»/);

  const deleted = await api(app.base, 'DELETE', '/api/memory/channels/source?channel=simulator&contact=ana%40empresa.com');
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.deleted, 1);
  const after = await api(app.base, 'GET', '/api/memory/channels?channel=simulator');
  assert.equal(after.json.total, 0);
});

test('canales: regla opt-in por contacto permite ingerir; Gmail exige scope', async () => {
  const rule = await api(app.base, 'POST', '/api/memory/channels/opt-in', {
    channel: 'whatsapp',
    contact: 'Luis',
    enabled: true
  });
  assert.equal(rule.status, 201, rule.text.slice(0, 300));
  const stored = await api(app.base, 'POST', '/api/memory/channels/ingest', {
    channel: 'whatsapp',
    messageId: 'w-1',
    from: 'Luis',
    text: 'Mensaje de Luis'
  });
  assert.equal(stored.status, 201, stored.text.slice(0, 300));
  assert.equal(stored.json.optInBy || stored.json.optedInBy, 'rule');

  const gmail = await api(app.base, 'POST', '/api/memory/channels/ingest', {
    channel: 'email',
    messageId: 'g-1',
    from: 'ana@empresa.com',
    text: 'Correo',
    consent: true
  });
  assert.equal(gmail.status, 200);
  assert.equal(gmail.json.stored, false);
  assert.equal(gmail.json.reason, 'gmail-read-scope-required');
});

test('agente: usa el nombre preferido del perfil', async () => {
  const chat = await api(app.base, 'POST', '/api/agent/chat', {
    text: 'hola',
    channel: 'web',
    userId: 'memory-test'
  });
  assert.equal(chat.status, 200, chat.text.slice(0, 300));
  assert.match(String(chat.json.reply || ''), /Camila/i);
});
