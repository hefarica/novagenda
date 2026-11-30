/** Verificación CDP de la UI del autopiloto de Gmail (t67). */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_APP = (process.argv[2] || '').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CDP_PORT = Number(process.env.CDP_PORT) || 9700 + Math.floor(Math.random() * 30);
const CAPTURES = join(process.cwd(), 'docs', 'capturas');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failures = 0;
const exceptions = [];
const consoleErrors = [];
const requests = [];

if (!URL_APP) {
  console.error('Uso: node scripts/verify-email-autopilot-ui.mjs http://127.0.0.1:PUERTO_TEMPORAL');
  process.exit(2);
}
if (/^https?:\/\/(127\.0\.0\.1|localhost):3000(?:\/|$)/i.test(URL_APP)) {
  console.error('El puerto 3000 es de solo lectura para las pruebas. Usa una instancia temporal.');
  process.exit(2);
}
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
async function waitFor(fn, timeout = 25000, label = 'espera') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const value = await fn(); if (value) return value; } catch { /* sigue */ }
    await sleep(180);
  }
  throw new Error(`Timeout: ${label}`);
}

const profile = mkdtempSync(join(tmpdir(), 'agenda-autopilot-ui-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions',
  '--window-size=1335,950', 'about:blank'
], { stdio: 'ignore' });
let ws;
let nextId = 1;
const pending = new Map();
let mock;
let cdpReady = false;

async function cdp(method, params = {}, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout ${method}`)); } }, timeout);
  });
}
async function evaluate(expression) {
  const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval');
  return res.result?.value;
}
async function shot(name) {
  const image = await cdp('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(CAPTURES, name), Buffer.from(image.data, 'base64'));
}
async function closeDialogs() {
  await evaluate(`(() => { for (const d of document.querySelectorAll('dialog[open]')) { try { d.close(); } catch (e) {} } })()`);
}
async function goIntegrations() {
  await evaluate(`document.querySelector('.drawer-nav [data-nav="integrations"]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#view-integrations')?.classList.contains('active') === true`), 10000, 'vista integraciones');
  await waitFor(() => evaluate(`document.querySelector('#emailAutopilotBody .autopilot-instruction') !== null`), 12000, 'tarjeta autopiloto');
}
function autopilotView() {
  return {
    ok: true,
    settings: { ...mock.settings },
    processedCount: 0,
    scope: { ...mock.scope }
  };
}
function fulfill(requestId, payload, status = 200) {
  return cdp('Fetch.fulfillRequest', {
    requestId,
    responseCode: status,
    responseHeaders: [
      { name: 'content-type', value: 'application/json; charset=utf-8' },
      { name: 'cache-control', value: 'no-store' }
    ],
    body: Buffer.from(JSON.stringify(payload)).toString('base64')
  });
}
async function handleIntercepted(params) {
  if (!cdpReady) return;
  const { requestId, request } = params;
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (path === '/api/workflows/status') {
      await fulfill(requestId, { emailAutopilot: { ...mock.scheduler } });
      return;
    }
    if (path === '/api/email/autopilot' && request.method === 'GET') {
      await fulfill(requestId, autopilotView());
      return;
    }
    if (path === '/api/email/autopilot/enable' && request.method === 'POST') {
      let body = {};
      try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { body = {}; }
      const enabled = body.enabled !== false;
      mock.settings.enabled = enabled;
      mock.scheduler.enabled = enabled;
      mock.scheduler.status = enabled ? 'active' : 'paused';
      mock.scheduler.lastStatus = enabled ? 'ok' : 'idle';
      await fulfill(requestId, { ok: true, enabled, ...autopilotView() });
      return;
    }
    if (path === '/api/email/autopilot/run' && request.method === 'POST') {
      let body = {};
      try { body = request.postData ? JSON.parse(request.postData) : {}; } catch { body = {}; }
      requests.push({ path, body });
      const dryRun = body.dryRun !== false;
      await fulfill(requestId, {
        ok: true,
        dryRun,
        messages: 3,
        skippedProcessed: 0,
        skippedSpamTrash: 0,
        processed: [],
        proposals: [
          { title: 'Revisar propuesta de proveedor', dueDate: null, priority: 'P2' },
          { title: 'Confirmar reunión del lunes', dueDate: null, priority: 'P1' }
        ],
        tasks: [
          { title: 'Revisar propuesta de proveedor', dueDate: null, priority: 'P2' },
          { title: 'Confirmar reunión del lunes', dueDate: null, priority: 'P1' }
        ],
        emailRefs: [],
        emailRef: null,
        fechas: [],
        confidence: 0.8,
        warnings: [],
        lastRunAt: new Date().toISOString(),
        error: null
      });
      return;
    }
    await cdp('Fetch.continueRequest', { requestId });
  } catch (error) {
    console.error('intercept', path, error.message);
    try { await cdp('Fetch.continueRequest', { requestId }); } catch { /* nada */ }
  }
}

try {
  mkdirSync(CAPTURES, { recursive: true });
  mock = {
    scope: {
      connectionId: null,
      email: null,
      hasGmailReadScope: false,
      needs_gmail_read_scope: true,
      instruction: 'Conecta una cuenta Google desde Integraciones para habilitar la lectura de Gmail.'
    },
    settings: {
      enabled: false,
      readAll: false,
      createTasks: true,
      autoSchedule: true,
      maxMessages: 10,
      horizonDays: 7,
      lastRunAt: '2026-10-30T12:00:00.000Z',
      lastError: null,
      processedIds: []
    },
    scheduler: {
      workflowId: 'WF-EMAIL-AUTOPILOT',
      workflowName: 'Correo → tareas',
      workflowActive: true,
      enabled: false,
      status: 'paused',
      lastStatus: 'idle',
      lastRunAt: '2026-10-30T12:00:00.000Z',
      lastError: null,
      counters: { runs: 2, messages: 8, tasks: 2, errors: 0, skipped: 1 },
      lastReport: {
        ok: true,
        dryRun: false,
        messages: 8,
        proposals: [{ title: 'Propuesta A' }, { title: 'Propuesta B' }],
        tasks: [{ taskId: 'TK-9', title: 'Tarea A', eventId: 'EV-9' }]
      }
    }
  };
  let version = null;
  for (let i = 0; i < 80 && !version; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); if (r.ok) version = await r.json(); } catch { /* espera */ }
    if (!version) await sleep(250);
  }
  if (!version) throw new Error('Chrome/CDP no arrancó');
  const created = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' });
  const target = await created.json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'exception');
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push((msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 240));
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push(`${msg.params.entry.text} ${msg.params.entry.url || ''}`.slice(0, 240));
    if (msg.method === 'Fetch.requestPaused') handleIntercepted(msg.params).catch((error) => console.error('paused', error.message));
  });
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Log.enable');
  await cdp('Fetch.enable', {
    patterns: [
      { urlPattern: '*/api/email/autopilot*', requestStage: 'Request' },
      { urlPattern: '*/api/workflows/status*', requestStage: 'Request' }
    ]
  });
  cdpReady = true;
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1335, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('agenda-p95.onboarding.v1', '1');
        localStorage.setItem('agenda-p95.tutorial.v1', JSON.stringify({ status: 'dismissed' }));
      } catch (error) {}
    })();`
  });
  await cdp('Page.navigate', { url: `${URL_APP}/#integrations` }, 120000);
  await sleep(1600);
  await cdp('Page.navigate', { url: `${URL_APP}/#integrations` }, 120000);
  await sleep(1800);
  await closeDialogs();
  await goIntegrations();

  check('Sin permiso muestra conectar lectura', await evaluate(`document.querySelector('#googleBody')?.innerText.includes('Conectar lectura de Gmail') && document.querySelector('#emailAutopilotBody')?.innerText.includes('Sin permiso de lectura')`));
  check('Switch deshabilitado sin scope', await evaluate(`document.querySelector('#emailAutopilotEnabled')?.disabled === true`));
  check('Instrucción persistente visible', await evaluate(`document.querySelector('#emailAutopilotBody')?.innerText.includes('Revisar Gmail y agendar tareas antes de su vencimiento')`));
  check('Aviso de solo lectura visible', await evaluate(`document.querySelector('#emailAutopilotBody')?.innerText.includes('No envía correos') && document.querySelector('#emailAutopilotBody')?.innerText.includes('no borra')`));
  await evaluate(`document.querySelector('#emailAutopilotTitle')?.scrollIntoView({ block: 'start' })`);
  await sleep(350);
  await shot('email-autopilot-sin-permiso.png');

  mock.scope = {
    connectionId: 'G-1',
    email: 'owner@example.com',
    hasGmailReadScope: true,
    needs_gmail_read_scope: false,
    instruction: null
  };
  await evaluate(`document.querySelector('#emailAutopilotBody [data-autopilot-refresh]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#emailAutopilotState')?.textContent === 'Pausado'`), 10000, 'pausado con scope');
  check('Con scope el switch se habilita y estado pausado', await evaluate(`document.querySelector('#emailAutopilotEnabled')?.disabled === false`));
  check('Google refleja el scope de lectura', await evaluate(`document.querySelector('#googleBody')?.innerText.includes('Gmail lectura activa') && document.querySelector('#googleBody')?.innerText.includes('Reconectar Google')`));

  await evaluate(`document.querySelector('#emailAutopilotEnabled').click()`);
  await waitFor(() => evaluate(`document.querySelector('#emailAutopilotState')?.textContent === 'Activo'`), 10000, 'activo');
  check('Activar persiste en settings/mock', mock.settings.enabled === true && mock.scheduler.status === 'active');

  await cdp('Page.reload', {}, 120000);
  await sleep(1800);
  await closeDialogs();
  await goIntegrations();
  check('El switch persiste tras recargar', await evaluate(`document.querySelector('#emailAutopilotEnabled')?.checked === true && document.querySelector('#emailAutopilotState')?.textContent === 'Activo'`));

  await evaluate(`document.querySelector('#emailAutopilotBody [data-autopilot-run]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#emailAutopilotBody .autopilot-result') !== null`), 15000, 'resultado dry-run');
  const runRequest = requests.filter((entry) => entry.path === '/api/email/autopilot/run').slice(-1)[0];
  check('Ejecutar ahora envía dry-run y no crea', runRequest?.body?.dryRun === true && await evaluate(`document.querySelector('#emailAutopilotBody')?.innerText.includes('No se creó ninguna tarea ni evento')`), JSON.stringify(runRequest?.body));
  check('Estadísticas de correos y propuestas visibles', await evaluate(`document.querySelector('#emailAutopilotBody .autopilot-stats')?.innerText.includes('correos analizados') && document.querySelector('#emailAutopilotBody .autopilot-stats')?.innerText.includes('tareas propuestas')`));
  check('Dry-run no marca tarea creada', await evaluate(`document.querySelector('#emailAutopilotBody .autopilot-stats')?.innerText.includes('0\\ntareas creadas')`));
  await evaluate(`document.querySelector('#emailAutopilotTitle')?.scrollIntoView({ block: 'start' })`);
  await sleep(350);
  await shot('email-autopilot-activo.png');

  await evaluate(`document.querySelector('#emailAutopilotBody [data-autopilot-pause]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#emailAutopilotState')?.textContent === 'Pausado'`), 10000, 'pausa');
  check('Pausar apaga el switch y el estado', mock.settings.enabled === false && await evaluate(`document.querySelector('#emailAutopilotEnabled')?.checked === false`));

  mock.settings.enabled = true;
  mock.scheduler.enabled = true;
  mock.scheduler.status = 'active';
  await evaluate(`document.querySelector('.drawer-nav [data-nav="home"]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#view-home')?.classList.contains('active')`), 10000, 'Inicio');
  await sleep(600);
  check('Camila muestra indicador discreto de autopiloto activo', await evaluate(`document.querySelector('#homeAgentAutopilot')?.hidden === false`));
  await evaluate(`(() => { const input = document.querySelector('#homeAgentInput'); input.value = 'pausa el autopiloto de correo'; document.querySelector('#homeAgentForm').requestSubmit(); })()`);
  await waitFor(() => evaluate(`/pausado/i.test([...document.querySelectorAll('.ha-msg.bot')].slice(-1)[0]?.textContent || '')`), 15000, 'comando pausa Camila');
  check('Camila pausa el autopiloto y oculta el indicador', mock.settings.enabled === false && await evaluate(`document.querySelector('#homeAgentAutopilot')?.hidden === true`));

  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await evaluate(`document.querySelector('.drawer-nav [data-nav="integrations"]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#view-integrations')?.classList.contains('active')`), 10000, 'integraciones 390');
  await sleep(500);
  check('Integraciones sin desbordamiento a 390px', await evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`));
  await evaluate(`document.querySelector('#emailAutopilotTitle')?.scrollIntoView({ block: 'center' })`);
  await sleep(300);
  await shot('email-autopilot-390.png');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1335, height: 950, deviceScaleFactor: 1, mobile: false });

  check('Sin excepciones JS', exceptions.length === 0, JSON.stringify(exceptions.slice(0, 3)));
  check('Sin errores de consola', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 3)));
  console.log(`\n${results.length - failures}/${results.length} PASS`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (error) {
  console.error(`\nERROR: ${error?.stack || error?.message || error}`);
  process.exitCode = 2;
} finally {
  try { spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* nada */ }
  try { chrome.kill('SIGKILL'); } catch { /* nada */ }
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* nada */ }
  if (ws) try { ws.close(); } catch { /* nada */ }
}
