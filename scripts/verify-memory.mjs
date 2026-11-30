/** Verificación UI de Memoria (t62). */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_APP = (process.argv[2] || '').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT) || 9550 + Math.floor(Math.random() * 50);
const CAPTURES = join(process.cwd(), 'docs', 'capturas');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failures = 0;
const exceptions = [];
const consoleErrors = [];
const fixture = join(process.cwd(), '..', `t62-fixture-${Date.now()}`);
mkdirSync(fixture, { recursive: true });
writeFileSync(join(fixture, 'nota.txt'), 'Recuerdo de prueba de NOVAGENDA: el equipo cierra el trimestre el viernes.\n', 'utf8');
writeFileSync(join(fixture, '.env'), 'SECRETO=no-debe-guardarse\n', 'utf8');

if (!URL_APP) {
  console.error('Uso: node scripts/verify-memory.mjs http://127.0.0.1:PUERTO_TEMPORAL');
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
    await sleep(250);
  }
  throw new Error(`Timeout: ${label}`);
}

const profile = mkdtempSync(join(tmpdir(), 'agenda-memory-ui-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions',
  '--window-size=1335,950', 'about:blank'
], { stdio: 'ignore' });
let ws;
let nextId = 1;
const pending = new Map();
async function cdp(method, params = {}, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP timeout ' + method)); } }, timeout);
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
async function navMemory() {
  await evaluate(`document.querySelector('.drawer-nav [data-nav="memory"]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#view-memory')?.classList.contains('active') === true`), 10000, 'vista memoria');
  await waitFor(() => evaluate(`!!document.querySelector('#memoryList .memory-item, #memoryList .empty, #memoryList .unavailable')`), 20000, 'lista memoria');
  await sleep(350);
}
async function closeConfirm() {
  await evaluate(`document.querySelector('#confirmOk')?.click()`);
  await sleep(350);
}

try {
  mkdirSync(CAPTURES, { recursive: true });
  let version = null;
  for (let i = 0; i < 80 && !version; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) version = await r.json(); } catch { /* espera */ }
    if (!version) await sleep(250);
  }
  if (!version) throw new Error('Chrome/CDP no arrancó');
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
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
  });
  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Log.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1335, height: 950, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('agenda-p95.onboarding.v1', '1');
        localStorage.setItem('agenda-p95.tutorial.v1', JSON.stringify({ status: 'dismissed' }));
      } catch (error) {}
    })();`
  });
  await cdp('Page.navigate', { url: `${URL_APP}/#memory` }, 120000);
  await sleep(1600);
  await cdp('Page.navigate', { url: `${URL_APP}/#memory` }, 120000);
  await sleep(1900);
  await waitFor(() => evaluate(`document.querySelector('#view-memory')?.classList.contains('active') === true`), 20000, 'vista memoria');
  await evaluate(`(() => { for (const dialog of document.querySelectorAll('dialog[open]')) { try { dialog.close(); } catch (error) {} } })()`);
  await waitFor(() => evaluate(`!!document.querySelector('#memoryList .memory-item, #memoryList .empty, #memoryList .unavailable')`), 20000, 'memoria cargada');

  check('Vista Memoria accesible desde el menú', await evaluate(`document.querySelector('.drawer-nav [data-nav="memory"]') !== null && document.querySelector('#view-memory') !== null`));
  check('Perfil del Owner cargado', await evaluate(`(document.querySelector('#memoryPreferredName')?.value || '').length > 0 && (document.querySelector('#memoryRole')?.value || '').length > 0`), `${await evaluate(`document.querySelector('#memoryPreferredName')?.value || ''`)} · ${await evaluate(`document.querySelector('#memoryRole')?.value || ''`)}`);
  check('Stats y acceso de agentes visibles', await evaluate(`document.querySelectorAll('#memoryStats .memory-stat').length === 4 && !!document.querySelector('#memoryAgentsNote')`));

  const noteTitle = `Nota E2E Memoria ${Date.now()}`;
  await evaluate(`(() => {
    try { localStorage.setItem('agenda-p95.tutorial.v1', JSON.stringify({ status: 'dismissed' })); } catch (error) {}
    for (const dialog of document.querySelectorAll('dialog[open]')) { try { dialog.close(); } catch (error) {} }
  })()`);
  await evaluate(`document.querySelector('#memoryNewBtn').click()`);
  await waitFor(() => evaluate(`document.querySelector('#dlg-memory-note')?.open === true`), 5000, 'diálogo nota');
  await evaluate(`(() => {
    document.querySelector('#memoryNoteTitle').value = ${JSON.stringify(noteTitle)};
    document.querySelector('#memoryNoteContent').value = 'Contenido de prueba con una decisión de equipo y una fecha límite.';
    document.querySelector('#memoryNoteTags').value = 'e2e, equipo';
    document.querySelector('#memoryNoteVisibility').value = 'shared';
    document.querySelector('#memoryNoteForm').requestSubmit();
  })()`);
  await waitFor(() => evaluate(`[...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes(${JSON.stringify(noteTitle)}))`), 15000, 'nota creada');
  check('Crear nota compartida', true);
  check('La nota avisa que los agentes pueden leerla', await evaluate(`(() => { const card = [...document.querySelectorAll('#memoryList .memory-item')].find((el) => el.innerText.includes(${JSON.stringify(noteTitle)})); return /visible para agentes/i.test(card?.innerText || ''); })()`));

  await evaluate(`(() => { const input = document.querySelector('#memorySearch'); input.value = 'Nota E2E'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(700);
  check('Buscar encuentra la nota', await evaluate(`[...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes(${JSON.stringify(noteTitle)}))`));
  await evaluate(`(() => { const input = document.querySelector('#memorySearch'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(500);
  await waitFor(() => evaluate(`[...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes(${JSON.stringify(noteTitle)}))`), 8000, 'nota visible tras limpiar búsqueda');

  await evaluate(`(() => { const card = [...document.querySelectorAll('#memoryList .memory-item')].find((el) => el.innerText.includes(${JSON.stringify(noteTitle)})); card.querySelector('[data-memory-open]').click(); })()`);
  await waitFor(() => evaluate(`document.querySelector('#dlg-memory-detail')?.open === true`), 5000, 'detalle');
  check('Detalle muestra el contenido', await evaluate(`document.querySelector('#memoryDetailContent')?.textContent.includes('decisión de equipo')`));
  await evaluate(`document.querySelector('#memoryArchiveBtn').click()`);
  await waitFor(() => evaluate(`document.querySelector('#dlg-confirm')?.open === true`), 5000, 'confirmar archivo');
  await closeConfirm();
  await sleep(600);
  check('Archivar quita la nota de activos', await evaluate(`![...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes(${JSON.stringify(noteTitle)}))`));
  await evaluate(`(() => { const select = document.querySelector('#memoryArchivedFilter'); select.value = 'true'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(700);
  check('Archivados muestra la nota', await evaluate(`[...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes(${JSON.stringify(noteTitle)}))`));
  await evaluate(`(() => { const select = document.querySelector('#memoryArchivedFilter'); select.value = 'false'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(500);

  const forgetTitle = `Nota privada E2E ${Date.now()}`;
  await evaluate(`document.querySelector('#memoryNewBtn').click()`);
  await waitFor(() => evaluate(`document.querySelector('#dlg-memory-note')?.open === true`), 5000, 'diálogo nota 2');
  await evaluate(`(() => {
    document.querySelector('#memoryNoteTitle').value = ${JSON.stringify(forgetTitle)};
    document.querySelector('#memoryNoteContent').value = 'Nota privada de prueba.';
    document.querySelector('#memoryNoteTags').value = 'privada';
    document.querySelector('#memoryNoteVisibility').value = 'private';
    document.querySelector('#memoryNoteForm').requestSubmit();
  })()`);
  await waitFor(() => evaluate(`[...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes(${JSON.stringify(forgetTitle)}))`), 15000, 'nota privada');
  check('Nota privada marcada solo Owner', await evaluate(`(() => { const card = [...document.querySelectorAll('#memoryList .memory-item')].find((el) => el.innerText.includes(${JSON.stringify(forgetTitle)})); return /solo Owner/i.test(card?.innerText || ''); })()`));
  await evaluate(`(() => { const card = [...document.querySelectorAll('#memoryList .memory-item')].find((el) => el.innerText.includes(${JSON.stringify(forgetTitle)})); card.querySelector('[data-memory-forget]').click(); })()`);
  await waitFor(() => evaluate(`document.querySelector('#dlg-confirm')?.open === true`), 5000, 'confirmar olvido');
  await closeConfirm();
  await sleep(600);
  check('Olvidar elimina la nota', await evaluate(`![...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes(${JSON.stringify(forgetTitle)}))`));

  await evaluate(`(() => {
    document.querySelector('#memoryPreferredName').value = 'Camila E2E';
    document.querySelector('#memoryRole').value = 'Directora E2E';
    document.querySelector('#memoryStyle').value = 'frases cortas y directas';
    document.querySelector('#memoryPriorities').value = 'cerrar Q4, cuidar al equipo';
    document.querySelector('#memoryCommitments').value = 'entregar acta el viernes';
    document.querySelector('#memoryProfileForm').requestSubmit();
  })()`);
  await waitFor(() => evaluate(`/guardado/i.test(document.querySelector('#memoryProfileStatus')?.textContent || '')`), 15000, 'perfil guardado');
  const savedProfile = await evaluate(`fetch('/api/memory/profile').then((r) => r.json()).then((d) => d.profile).catch(() => null)`);
  check('Guardar perfil persistente', savedProfile?.preferredName === 'Camila E2E' && savedProfile?.role === 'Directora E2E', JSON.stringify(savedProfile));
  await cdp('Page.reload', {}, 60000);
  await sleep(1800);
  await navMemory();
  check('El perfil persiste tras recargar', await evaluate(`document.querySelector('#memoryPreferredName')?.value === 'Camila E2E' && document.querySelector('#memoryRole')?.value === 'Directora E2E'`));

  await evaluate(`(() => {
    document.querySelector('#memoryPaths').value = ${JSON.stringify(join(fixture, 'nota.txt') + '\n' + join(fixture, '.env'))};
    document.querySelector('#memoryIngestTags').value = 'e2e, proyecto';
    document.querySelector('#memoryPreviewBtn').click();
  })()`);
  await waitFor(() => evaluate(`!document.querySelector('#memoryIngestReport')?.hidden`), 20000, 'preview ingesta');
  const preview = await evaluate(`document.querySelector('#memoryIngestReport')?.innerText || ''`);
  check('Previsualización de archivos con bloqueo de secretos', /Previsualización/.test(preview) && /ingeridos/i.test(preview) && /bloqueados/i.test(preview), preview.slice(0, 180));
  check('El .env bloqueado no muestra su secreto', !preview.includes('no-debe-guardarse') && preview.includes('.env'));
  check('Ingerir solo se habilita tras preview', await evaluate(`document.querySelector('#memoryIngestBtn')?.disabled === false`));
  await evaluate(`document.querySelector('#memoryIngestBtn').click()`);
  await waitFor(() => evaluate(`document.querySelector('#dlg-confirm')?.open === true`), 5000, 'confirmar ingesta');
  await closeConfirm();
  await waitFor(() => evaluate(`/Ingesta aplicada/.test(document.querySelector('#memoryIngestReport')?.innerText || '')`), 30000, 'ingesta aplicada');
  check('La ingesta aplica el archivo permitido', await evaluate(`[...document.querySelectorAll('#memoryList .memory-item')].some((el) => el.innerText.includes('nota'))`), await evaluate(`document.querySelector('#memoryIngestReport')?.innerText.slice(0, 180) || ''`));
  check('El secreto sigue sin guardarse', !(await evaluate(`document.body.innerText`)).includes('no-debe-guardarse'));

  check('Export Obsidian disponible', await evaluate(`document.querySelector('#memoryExportBtn') !== null`));
  await evaluate(`document.querySelector('#memoryExportBtn').click()`);
  const exportResult = await evaluate(`fetch('/api/memory/export?includeArchived=true').then(async (r) => ({ ok: r.ok, type: r.headers.get('content-type') || '', bytes: (await r.arrayBuffer()).byteLength })).catch((e) => ({ ok: false, error: String(e) }))`);
  check('El ZIP Obsidian responde', exportResult.ok && /zip/.test(exportResult.type) && exportResult.bytes > 100, JSON.stringify(exportResult));

  const tour = await evaluate(`import('/js/tour.js').then((m) => ({ total: m.TOUR_STEPS.length, memory: m.TOUR_STEPS.some((s) => s.id === 'memory') }))`);
  check('El tutorial incluye el paso de Memoria', tour.memory === true && tour.total === 7, JSON.stringify(tour));

  await shot('memory-vista.png');
  await evaluate(`document.querySelector('#memoryProfileForm')?.scrollIntoView({ block: 'center' })`);
  await sleep(300);
  await shot('memory-perfil.png');
  await evaluate(`document.querySelector('#memoryIngestReport')?.scrollIntoView({ block: 'center' })`);
  await sleep(300);
  await shot('memory-ingesta.png');

  for (const [width, height, label] of [[960, 900, '960'], [390, 844, '390']]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: width === 390 ? 2 : 1, mobile: width === 390 });
    await navMemory();
    await sleep(600);
    const overflow = await evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`);
    check(`Memoria sin desbordamiento a ${label}px`, overflow);
    if (label === '390') await shot('memory-390.png');
  }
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
  try { rmSync(fixture, { recursive: true, force: true }); } catch { /* nada */ }
  if (ws) try { ws.close(); } catch { /* nada */ }
}
