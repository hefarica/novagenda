import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  api, createTempDataDir, importLib, startTestApp
} from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('agenda-email-autopilot-');
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
const { store, encryptJSON, localDateKey } = await importLib('lib/store.mjs');
const google = await importLib('lib/google.mjs');
const autopilot = await importLib('lib/email/autopilot.mjs');
const app = await startTestApp();

const seenUrls = [];
const messageDate = new Date(Date.now() + 3 * 86400000);
const dueDate = localDateKey(messageDate);
const messages = new Map([
  ['m1', {
    id: 'm1', threadId: 't1', labelIds: ['INBOX'],
    snippet: 'Revisar contrato',
    internalDate: String(Date.now()),
    sizeEstimate: 1200,
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: 'Ana <ana@example.com>' },
        { name: 'To', value: 'owner@example.com' },
        { name: 'Subject', value: 'Pendiente de revisión' },
        { name: 'Date', value: new Date().toUTCString() }
      ],
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from(`Por favor revisar el contrato antes del ${dueDate}.`, 'utf8').toString('base64url') } },
        { mimeType: 'text/html', body: { data: Buffer.from(`<p>Por favor <b>revisar</b> el contrato antes del ${dueDate}.</p>`, 'utf8').toString('base64url') } },
        { mimeType: 'application/pdf', filename: 'contrato.pdf', body: { attachmentId: 'att-1', size: 9999 } }
      ]
    }
  }],
  ['m2', {
    id: 'm2', threadId: 't2', labelIds: ['SPAM'],
    snippet: 'Pagar factura',
    internalDate: String(Date.now()),
    sizeEstimate: 200,
    payload: {
      mimeType: 'text/plain',
      headers: [{ name: 'From', value: 'spam@example.com' }, { name: 'Subject', value: 'Oferta' }],
      body: { data: Buffer.from('Pagar factura urgente', 'utf8').toString('base64url') }
    }
  }]
]);

function setConnection(scope) {
  return store.mutate((data) => {
    const token = encryptJSON({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      expires_at: Date.now() + 3_600_000,
      scope
    });
    data.googleConnections = [{
      id: 'g1', label: 'Gmail test', email: 'owner@example.com', createdAt: new Date().toISOString(),
      token, calendars: [], sync: { lastSyncAt: null, lastError: null, calendars: {} }
    }];
    data.settings.defaultGoogle = { connectionId: 'g1' };
  });
}

google.setGoogleTransport(async (url, options = {}) => {
  seenUrls.push({ url: String(url), method: options.method || 'GET' });
  const text = String(url);
  if (text.includes('/gmail/v1/users/me/messages?') || text.endsWith('/gmail/v1/users/me/messages')) {
    return new Response(JSON.stringify({
      messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }],
      resultSizeEstimate: 2
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const id = text.match(/\/messages\/([^/?]+)/)?.[1];
  const message = messages.get(id);
  if (!message) return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404, headers: { 'content-type': 'application/json' } });
  return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } });
});

test.after(async () => {
  google.resetGoogleTransport();
  await app.close();
});

test('Gmail: OAuth pide readonly y una conexión sin scope no lee ni finge', async () => {
  const url = google.googleOAuthUrl({ redirectUri: 'http://127.0.0.1:3000/callback', state: 's1' });
  assert.match(decodeURIComponent(url), /gmail\.readonly/);
  await setConnection('https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/gmail.send');
  assert.equal(google.gmailReadStatus().hasGmailReadScope, false);
  await assert.rejects(
    () => google.listGmailMessages({ connectionId: 'g1' }),
    (error) => error.code === 'GMAIL_READ_SCOPE_REQUIRED' && error.status === 403
  );
  const report = await autopilot.runEmailAutopilot({ dryRun: true, connectionId: 'g1' });
  assert.equal(report.ok, false);
  assert.equal(report.needs_gmail_read_scope, true);
  assert.equal(seenUrls.length, 0, 'no debe llamar a Gmail sin scope');
});

test('Gmail: lista y obtiene cuerpo de texto, HTML→texto y omite adjuntos', async () => {
  await setConnection(`${google.GMAIL_READ_SCOPE} https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar`);
  const list = await google.listGmailMessages({ connectionId: 'g1', query: 'in:anywhere', maxResults: 10 });
  assert.equal(list.messages.length, 2);
  const message = await google.getGmailMessage({ id: 'm1', connectionId: 'g1', format: 'full' });
  assert.match(message.from, /ana@example.com/);
  assert.match(message.bodyText, /revisar el contrato/);
  assert.match(message.bodyText, new RegExp(dueDate));
  assert.equal(message.truncated, false);
  assert.ok(!message.bodyText.includes('att-1'), 'no debe incluir adjunto');
});

test('autopilot: API dry-run no escribe, enable exige scope y apply crea tarea antes del deadline', async () => {
  await setConnection('https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/gmail.send');
  const denied = await api(app.base, 'PATCH', '/api/email/autopilot', { enabled: true });
  assert.equal(denied.status, 409);
  assert.equal(denied.json.code, 'GMAIL_READ_SCOPE_REQUIRED');
  assert.equal((await api(app.base, 'POST', '/api/email/autopilot/enable', {})).status, 409);

  await setConnection(`${google.GMAIL_READ_SCOPE} https://www.googleapis.com/auth/calendar`);
  const view = await api(app.base, 'GET', '/api/email/autopilot');
  assert.equal(view.status, 200);
  assert.equal(view.json.settings.enabled, false);
  assert.equal(view.json.scope.hasGmailReadScope, true);

  const enabled = await api(app.base, 'POST', '/api/email/autopilot/enable', {});
  assert.equal(enabled.status, 200);
  assert.equal(enabled.json.settings.enabled, true);
  const configured = await api(app.base, 'PATCH', '/api/email/autopilot', { readAll: false, createTasks: true, autoSchedule: true, maxMessages: 10, horizonDays: 7 });
  assert.equal(configured.status, 200, configured.text);

  const before = JSON.stringify(store.get().tasks);
  const dry = await api(app.base, 'POST', '/api/email/autopilot/run', { dryRun: true });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(dry.json.dryRun, true);
  assert.ok(dry.json.tasks.length >= 1);
  assert.equal(JSON.stringify(store.get().tasks), before, 'dryRun no debe escribir tareas');
  assert.equal(autopilot.getAutopilotSettings().processedIds.length, 0, 'dryRun no debe marcar processedIds');

  const applied = await api(app.base, 'POST', '/api/email/autopilot/run', { dryRun: false });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.json.dryRun, false);
  assert.ok(applied.json.tasks.length >= 1);
  const settings = autopilot.getAutopilotSettings();
  assert.ok(settings.processedIds.includes('m1'));
  assert.ok(!settings.processedIds.includes('m2'), 'spam no debe procesarse con readAll=false');
  assert.ok(store.get().tasks.some((task) => task.origin === 'correo' && task.title.toLowerCase().includes('revisar')));
  const task = store.get().tasks.find((item) => item.origin === 'correo');
  assert.equal(task.due, dueDate);
  const event = store.get().agenda.find((item) => item.id === task.eventId);
  assert.ok(event, 'debe agendar un bloque');
  const deadline = new Date(`${dueDate}T23:59:00-05:00`).getTime();
  assert.ok(new Date(event.start).getTime() < deadline && new Date(event.end).getTime() <= deadline, 'bloque antes del deadline');

  const second = await api(app.base, 'POST', '/api/email/autopilot/run', { dryRun: false });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.tasks.length, 0, 'idempotencia por messageId');
  assert.equal(store.get().tasks.filter((item) => item.origin === 'correo').length, 1);
  assert.ok(seenUrls.every((item) => item.method === 'GET'), 'solo GET a Gmail');
  assert.ok(!seenUrls.some((item) => /\/send|\/modify|\/trash/.test(item.url)), 'no envía/etiqueta/borra');
});

test('autopilot: settings persisten tras reinicio', async () => {
  await store.flush();
  const url = new URL('../../lib/email/autopilot.mjs', import.meta.url).href;
  const script = `import { getAutopilotSettings } from ${JSON.stringify(url)}; process.stdout.write(JSON.stringify(getAutopilotSettings()));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DATA_DIR },
    encoding: 'utf8',
    timeout: 20_000
  });
  assert.equal(child.status, 0, child.stderr);
  const readback = JSON.parse(child.stdout);
  assert.equal(readback.enabled, true);
  assert.ok(readback.processedIds.includes('m1'));
});







