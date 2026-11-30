/**
 * Tests del scheduler de correo autónomo (t66).
 *
 * Verifica que el autopilot t65 se integra en el tick persistente:
 *   - workflow "Correo → tareas" visible y estado,
 *   - off no llama a Gmail, on ejecuta una sola pasada,
 *   - idempotencia y ventana de 10 min,
 *   - error → backoff y el scheduler sigue vivo,
 *   - kill switch global,
 *   - contadores/lastRunAt persistentes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  api, createTempDataDir, importLib, repoRoot, startTestApp
} from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('agenda-email-scheduler-');
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

const { store, encryptJSON, localDateKey } = await importLib('lib/store.mjs');
const google = await importLib('lib/google.mjs');
const autopilot = await importLib('lib/email/autopilot.mjs');
const scheduler = await importLib('lib/workflows/scheduler.mjs');
const app = await startTestApp();

const WORKFLOW_ID = scheduler.EMAIL_AUTOPILOT_WORKFLOW_ID;
const seenUrls = [];
const messageDate = new Date(Date.now() + 4 * 86400000);
const dueDate = localDateKey(messageDate);

const message = {
  id: 'm1',
  threadId: 't1',
  labelIds: ['INBOX'],
  snippet: 'Revisar contrato',
  internalDate: String(Date.now()),
  sizeEstimate: 1200,
  payload: {
    mimeType: 'text/plain',
    headers: [
      { name: 'From', value: 'Ana <ana@example.com>' },
      { name: 'To', value: 'owner@example.com' },
      { name: 'Subject', value: 'Pendiente de revisión' },
      { name: 'Date', value: new Date().toUTCString() }
    ],
    body: {
      data: Buffer.from(`Por favor revisar el contrato antes del ${dueDate}.`, 'utf8').toString('base64url')
    }
  }
};

function setConnection(scope) {
  return store.mutate((data) => {
    const token = encryptJSON({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      expires_at: Date.now() + 3_600_000,
      scope
    });
    data.googleConnections = [{
      id: 'g1',
      label: 'Gmail test',
      email: 'owner@example.com',
      createdAt: new Date().toISOString(),
      token,
      calendars: [],
      sync: { lastSyncAt: null, lastError: null, calendars: {} }
    }];
    data.settings.defaultGoogle = { connectionId: 'g1' };
  });
}

function mockGmailOk() {
  google.setGoogleTransport(async (url, options = {}) => {
    seenUrls.push({ url: String(url), method: options.method || 'GET' });
    const text = String(url);
    if (text.includes('/gmail/v1/users/me/messages?') || text.endsWith('/gmail/v1/users/me/messages')) {
      return new Response(JSON.stringify({
        messages: [{ id: 'm1', threadId: 't1' }],
        resultSizeEstimate: 1
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (text.includes('/messages/m1')) {
      return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404, headers: { 'content-type': 'application/json' } });
  });
}

function mockGmailFailure() {
  google.setGoogleTransport(async (url) => {
    seenUrls.push({ url: String(url), method: 'GET' });
    throw new Error('Gmail caído QA');
  });
}

async function resetBase({ enabled = false } = {}) {
  await scheduler.waitForEmailAutopilot(30_000).catch(() => {});
  await store.reset();
  await scheduler.ensureSeededNow();
  await setConnection(`${google.GMAIL_READ_SCOPE} https://www.googleapis.com/auth/calendar`);
  if (enabled) await autopilot.updateAutopilotSettings({ enabled: true });
  seenUrls.length = 0;
}

function emailHandlerOf(tick) {
  return (tick.handlers || []).find((entry) => entry?.result?.workflowId === WORKFLOW_ID) || null;
}

function gmailCalls() {
  // El workflow de Google también usa el transporte mock; contamos solo Gmail.
  return seenUrls.filter((entry) => entry.url.includes('/gmail/'));
}

const AT = new Date('2026-10-31T10:00:00-05:00');

test.after(async () => {
  google.resetGoogleTransport();
  await app.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('workflow "Correo → tareas" visible con estado y off no lee Gmail', async () => {
  await resetBase({ enabled: false });

  const list = await api(app.base, 'GET', '/api/workflows');
  assert.equal(list.status, 200, list.text.slice(0, 300));
  const item = (list.json.items || []).find((workflow) => workflow.id === WORKFLOW_ID);
  assert.ok(item, 'falta WF-EMAIL-AUTOPILOT en /api/workflows');
  assert.equal(item.name, 'Correo → tareas');
  assert.equal(item.active, true);
  assert.equal(item.runtime.workflowId, WORKFLOW_ID);
  assert.equal(item.runtime.enabled, false);
  assert.equal(list.json.emailAutopilot.workflowId, WORKFLOW_ID);

  const status = await api(app.base, 'GET', '/api/workflows/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.emailAutopilot.enabled, false);
  assert.equal(status.json.scheduler.started, false, 'WORKFLOWS_AUTOSTART=0');

  const tick = await scheduler.workflowTick({ now: AT, dryRun: false, includeSignals: false });
  assert.equal(tick.ok, true, JSON.stringify(tick));
  const email = emailHandlerOf(tick);
  assert.ok(email, 'el handler de correo debe estar en el tick');
  assert.equal(email.ok, true);
  assert.equal(email.result.skipped, true);
  assert.equal(email.result.reason, 'autopilot-disabled');
  assert.equal(gmailCalls().length, 0, 'off no debe llamar a Gmail');
  assert.equal((store.get().tasks || []).filter((task) => task.origin === 'correo').length, 0);
});

test('on ejecuta una pasada, crea tarea y persiste último run/contadores', async () => {
  await resetBase({ enabled: true });
  mockGmailOk();

  const tick = await scheduler.workflowTick({ now: AT, dryRun: false, includeSignals: false });
  assert.equal(tick.ok, true, JSON.stringify(tick));
  const email = emailHandlerOf(tick);
  assert.ok(email?.ok, JSON.stringify(tick.handlers));
  assert.equal(email.result.started, true);
  assert.equal(email.result.workflowId, WORKFLOW_ID);

  const result = await scheduler.waitForEmailAutopilot(60_000);
  assert.ok(result, 'no terminó el autopilot');
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.tasks, 1);
  assert.equal(result.messages, 1);
  assert.equal(result.interactions?.length, 1, 'debe registrar la interacción del correo');
  assert.equal(result.interactions[0].agentId, 'jarvis');

  const tasks = (store.get().tasks || []).filter((task) => task.origin === 'correo');
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].title, /revisar el contrato/i);
  assert.equal(tasks[0].due, dueDate);
  assert.ok(store.get().settings.emailAutopilot.processedIds.includes('m1'));

  const memoryInteractions = (store.get().memory?.items || [])
    .filter((item) => item.source?.type === 'interaction'
      && item.source?.agentId === 'jarvis'
      && item.source?.channel === 'email');
  assert.equal(memoryInteractions.length, 1, 'la memoria debe tener una interacción de correo');
  assert.ok((store.get().agents?.interactions || [])
    .some((item) => item.agentId === 'jarvis' && item.channel === 'email'), 'falta el registro por agente');

  const runtime = store.get().emailAutopilotScheduler;
  assert.ok(runtime);
  assert.equal(runtime.lastStatus, 'ok');
  assert.ok(runtime.lastRunAt);
  assert.ok(runtime.totalRuns >= 1);
  assert.ok(runtime.totalTasks >= 1);
  assert.ok(runtime.totalMessages >= 1);
  assert.equal(runtime.lastError, null);
  assert.ok(seenUrls.length >= 2, 'debe listar y leer el mensaje');
  assert.ok(gmailCalls().every((entry) => entry.method === 'GET'), 'solo GET a Gmail');

  const runs = await api(app.base, 'GET', `/api/workflows/runs?workflowId=${WORKFLOW_ID}&limit=10`);
  assert.equal(runs.status, 200);
  assert.ok(runs.json.items.length >= 1, 'el run debe quedar en el ledger');
  assert.equal(runs.json.items[0].workflowId, WORKFLOW_ID);
  assert.equal(runs.json.items[0].status, 'ok');

  const refreshed = await api(app.base, 'GET', `/api/workflows/${WORKFLOW_ID}`);
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.json.item.runtime.lastRunAt);
  assert.equal(refreshed.json.item.runtime.counters.runs, runtime.totalRuns);

  const disk = JSON.parse(fs.readFileSync(store.status().file, 'utf8'));
  assert.ok(disk.emailAutopilotScheduler);
  assert.ok(disk.emailAutopilotScheduler.totalRuns >= 1);
  assert.ok(disk.emailAutopilotScheduler.lastRunAt);

  // Reinicio real: otro proceso con el mismo DATA_DIR recupera contadores y
  // tareas persistidas (sin volver a leer Gmail).
  const storeUrl = pathToFileURL(path.join(repoRoot, 'lib/store.mjs')).href;
  const script = [
    `const { store } = await import(${JSON.stringify(storeUrl)});`,
    'const data = store.get();',
    'console.log(JSON.stringify({',
    '  runs: data.emailAutopilotScheduler?.totalRuns || 0,',
    '  lastRunAt: data.emailAutopilotScheduler?.lastRunAt || null,',
    "  tasks: (data.tasks || []).filter((task) => task.origin === 'correo').length",
    '}));'
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    env: { ...process.env, DATA_DIR },
    encoding: 'utf8',
    timeout: 30_000
  });
  assert.equal(child.status, 0, child.stderr);
  const restarted = JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1));
  assert.ok(restarted.runs >= 1);
  assert.ok(restarted.lastRunAt);
  assert.equal(restarted.tasks, 1);
});

test('ventana de 10 min e idempotencia: no solapa ni duplica tareas/eventos', async () => {
  // Continúa con el estado del test anterior (m1 ya procesado).
  const beforeTasks = (store.get().tasks || []).filter((task) => task.origin === 'correo').length;
  const beforeEvents = (store.get().agenda || []).length;
  const callsBefore = gmailCalls().length;

  const tooSoon = await scheduler.emailAutopilotTick({ now: new Date(AT.getTime() + 60_000) });
  assert.equal(tooSoon.skipped, true);
  assert.equal(tooSoon.reason, 'not-due');
  assert.equal(gmailCalls().length, callsBefore, 'no debe releer antes de la ventana');

  const later = new Date(AT.getTime() + 11 * 60_000);
  const second = await scheduler.emailAutopilotTick({ now: later });
  assert.equal(second.started, true, JSON.stringify(second));
  const result = await scheduler.waitForEmailAutopilot(60_000);
  assert.equal(result.status, 'ok');
  assert.equal(result.tasks, 0, 'm1 ya estaba procesado');
  assert.equal(result.interactions?.length || 0, 0, 'no debe duplicar la interacción');
  assert.equal((store.get().tasks || []).filter((task) => task.origin === 'correo').length, beforeTasks);
  assert.equal((store.get().agenda || []).length, beforeEvents);
  assert.equal((store.get().memory?.items || [])
    .filter((item) => item.source?.type === 'interaction' && item.source?.agentId === 'jarvis').length, 1,
  'la memoria no debe duplicar la interacción');
  assert.equal(store.get().settings.emailAutopilot.processedIds.filter((id) => id === 'm1').length, 1);
  assert.ok(store.get().emailAutopilotScheduler.totalRuns >= 2);
});

test('error de Gmail no rompe el scheduler y aplica backoff', async () => {
  await resetBase({ enabled: true });
  mockGmailFailure();

  const tick = await scheduler.workflowTick({ now: AT, dryRun: false, includeSignals: false });
  assert.equal(tick.ok, true, JSON.stringify(tick));
  const email = emailHandlerOf(tick);
  assert.equal(email?.ok, true);
  assert.equal(email.result.started, true);
  const result = await scheduler.waitForEmailAutopilot(60_000);
  assert.equal(result.status, 'error');
  assert.match(String(result.error), /Gmail caído QA/);

  const runtime = store.get().emailAutopilotScheduler;
  assert.equal(runtime.lastStatus, 'error');
  assert.match(String(runtime.lastError), /Gmail caído QA/);
  assert.ok(runtime.nextAttemptAt);
  assert.ok(runtime.totalErrors >= 1);
  assert.equal((store.get().tasks || []).filter((task) => task.origin === 'correo').length, 0);
  assert.ok(gmailCalls().some((entry) => entry.method === 'GET'));

  const callsAfterError = gmailCalls().length;
  const backoff = await scheduler.emailAutopilotTick({ now: new Date(AT.getTime() + 30_000) });
  assert.equal(backoff.skipped, true);
  assert.equal(backoff.reason, 'backoff');
  assert.equal(gmailCalls().length, callsAfterError, 'backoff no debe llamar a Gmail');

  const liveTick = await scheduler.workflowTick({ now: new Date(AT.getTime() + 45_000), dryRun: false, includeSignals: false });
  assert.equal(liveTick.ok, true, 'un error de autopilot no debe romper el tick');
  const status = await api(app.base, 'GET', '/api/workflows/status');
  assert.equal(status.status, 200);
  assert.equal(status.json.emailAutopilot.lastStatus, 'error');
});

test('kill switch global apaga el tick sin llamar a Gmail', async () => {
  await resetBase({ enabled: true });
  mockGmailOk();
  process.env.FEATURES_KILLSWITCH = 'all';
  try {
    const tick = await scheduler.workflowTick({ now: AT, dryRun: false, includeSignals: false });
    assert.equal(tick.ok, true);
    const email = emailHandlerOf(tick);
    assert.equal(email?.result?.skipped, true);
    assert.equal(email.result.reason, 'kill-switch');
    assert.equal(gmailCalls().length, 0);
    const status = await api(app.base, 'GET', '/api/workflows/status');
    assert.equal(status.json.emailAutopilot.status, 'kill-switch');
  } finally {
    delete process.env.FEATURES_KILLSWITCH;
  }
});
