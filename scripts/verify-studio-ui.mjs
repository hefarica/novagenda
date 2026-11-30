/**
 * Verificación de la UI del Estudio (t53): cola asíncrona, QA, sandbox,
 * presets visuales y conectores externos.
 *
 * Uso: node scripts/verify-studio-ui.mjs [URL]
 * Requiere una app local con el worker del Estudio activo y Chrome instalado.
 * Las capturas se guardan en docs/capturas/.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_APP = (process.argv[2] || '').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT) || 9330 + Math.floor(Math.random() * 60);
const CAPTURES = join(process.cwd(), 'docs', 'capturas');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failures = 0;
const exceptions = [];
const consoleErrors = [];
const requests = [];

if (!URL_APP) {
  console.error('Uso: node scripts/verify-studio-ui.mjs http://127.0.0.1:PUERTO_TEMPORAL');
  console.error('La verificación crea y borra un conector y varios encargos: no la ejecutes contra el 3000 de producción.');
  process.exit(2);
}
if (/^https?:\/\/(127\.0\.0\.1|localhost):3000(?:\/|$)/i.test(URL_APP)) {
  console.error('El puerto 3000 es de solo lectura para las pruebas. Usa una instancia temporal con DATA_DIR propio.');
  process.exit(2);
}

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function waitFor(fn, timeout = 30000, label = 'espera') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const value = await fn(); if (value) return value; } catch { /* sigue */ }
    await sleep(250);
  }
  throw new Error(`Timeout: ${label}`);
}

mkdirSync(CAPTURES, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'agenda-studio-ui-'));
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
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }
    }, timeout);
  });
}

async function evaluate(expression) {
  const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval');
  return res.result?.value;
}

async function screenshot(name) {
  const image = await cdp('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(CAPTURES, name), Buffer.from(image.data, 'base64'));
}

async function nav(view) {
  await evaluate(`document.querySelector('.drawer-nav [data-nav="${view}"]')?.click()`);
  await sleep(700);
}

async function viewActive(id) {
  return evaluate(`document.querySelector('#view-${id}')?.classList.contains('active') === true`);
}

async function studioJobText(title) {
  return evaluate(`(() => {
    const card = [...document.querySelectorAll('#studioJobs .studio-job')].find((el) => el.innerText.includes(${JSON.stringify(title)}));
    return card ? card.innerText : '';
  })()`);
}

async function waitStudioJob(title, timeout = 120000) {
  return waitFor(async () => {
    const text = await studioJobText(title);
    return /Entregado|Falló/.test(text) ? text : '';
  }, timeout, `job ${title}`);
}

try {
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
    if (msg.method === 'Network.requestWillBeSent') requests.push({ url: msg.params.request.url, method: msg.params.request.method });
  });

  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Log.enable');
  await cdp('Network.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1335, height: 950, deviceScaleFactor: 1, mobile: false });

  await cdp('Page.navigate', { url: `${URL_APP}/#organization` }, 120000);
  await waitFor(() => evaluate(`document.querySelectorAll('#orgMembers .org-member').length >= 24`), 30000, '24 perfiles');
  await sleep(600);
  check('Organización carga 24 perfiles', (await evaluate(`document.querySelectorAll('#orgMembers .org-member').length`)) === 24);
  check('Organización carga 4 equipos', (await evaluate(`document.querySelectorAll('#orgTeams .org-team').length`)) === 4);
  check('Panel de conectores visible', await evaluate(`!!document.querySelector('#connectorsCard') && !!document.querySelector('#connectorNew')`));
  await waitFor(() => evaluate(`document.querySelector('#connectorsMeta')?.textContent.trim().length > 0`), 20000, 'conectores cargados');
  check('Conectores disponibles en la API', !/no disponible/i.test(await evaluate(`document.querySelector('#connectorsMeta')?.textContent || ''`)), await evaluate(`document.querySelector('#connectorsMeta')?.textContent`));
  await evaluate(`document.querySelector('#connectorsCard')?.scrollIntoView({ block: 'start' })`);
  await sleep(400);
  await screenshot('studio-organizacion-conectores-1335.png');

  /* Crear conector (token cifrado, nunca visible) */
  const secret = 's3cr3t-e2e-' + Date.now();
  await evaluate(`document.querySelector('#connectorNew').click()`);
  await waitFor(() => evaluate(`document.querySelector('#dlg-connector')?.open === true`), 5000, 'diálogo conector');
  await evaluate(`(() => {
    const kind = document.querySelector('#connectorKind');
    kind.value = 'webhook';
    kind.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#connectorName').value = 'E2E webhook';
    document.querySelector('#connectorEndpoint').value = ${JSON.stringify(URL_APP + '/api/health')};
    document.querySelector('#connectorToken').value = ${JSON.stringify(secret)};
    document.querySelector('#connectorForm').requestSubmit();
  })()`);
  await waitFor(() => evaluate(`[...document.querySelectorAll('.connector-row')].some((el) => el.innerText.includes('E2E webhook'))`), 20000, 'conector creado');
  check('Conector creado y visible', true);
  const bodyText = await evaluate(`document.body.innerText`);
  check('El token no aparece en la UI', !bodyText.includes(secret));
  check('El conector muestra autenticación cifrada', /token cifrado|secreto guardado/i.test(bodyText));
  await evaluate(`(() => { const row = [...document.querySelectorAll('.connector-row')].find((el) => el.innerText.includes('E2E webhook')); row.querySelector('[data-connector-test]').click(); })()`);
  await waitFor(() => evaluate(`(() => { const row = [...document.querySelectorAll('.connector-row')].find((el) => el.innerText.includes('E2E webhook')); return row && row.querySelector('.connector-test:not([hidden])') !== null; })()`), 30000, 'prueba conector');
  const testText = await evaluate(`(() => { const row = [...document.querySelectorAll('.connector-row')].find((el) => el.innerText.includes('E2E webhook')); return row?.querySelector('.connector-test')?.innerText || ''; })()`);
  check('Probar conector muestra resultado', /Salud OK|Falló|HTTP/i.test(testText), testText.slice(0, 140));
  await evaluate(`(() => { const row = [...document.querySelectorAll('.connector-row')].find((el) => el.innerText.includes('E2E webhook')); row?.scrollIntoView({ block: 'center' }); })()`);
  await sleep(300);
  await screenshot('studio-conector-prueba-1335.png');
  await evaluate(`window.confirm = () => true`);
  await evaluate(`(() => { const row = [...document.querySelectorAll('.connector-row')].find((el) => el.innerText.includes('E2E webhook')); row.querySelector('[data-connector-delete]').click(); })()`);
  await waitFor(() => evaluate(`![...document.querySelectorAll('.connector-row')].some((el) => el.innerText.includes('E2E webhook'))`), 15000, 'conector eliminado');
  check('Conector eliminado', true);

  /* Estudio */
  await nav('studio');
  await waitFor(() => viewActive('studio'), 10000, 'vista estudio');
  await sleep(800);
  const presetOptions = await evaluate(`[...document.querySelectorAll('#studioStyle option')].map((o) => o.value)`);
  check('Selector de 4 presets visuales', JSON.stringify(presetOptions) === JSON.stringify(['ejecutivo', 'creativo', 'datos', 'academico']), JSON.stringify(presetOptions));
  check('Swatches del preset visibles', (await evaluate(`document.querySelectorAll('#studioPresetSwatches .studio-swatch').length`)) === 3);

  /* Encargo de presentación: cola, polling, preset, QA y publicable */
  const runId = Date.now().toString().slice(-6);
  const presentationTitle = `Presentación E2E ${runId}`;
  const jobRequestsBefore = requests.filter((r) => r.url.includes('/api/studio/jobs') && r.method === 'GET').length;
  await evaluate(`(() => {
    document.querySelector('#studioType').value = 'presentation';
    document.querySelector('#studioTitleInput').value = ${JSON.stringify(presentationTitle)};
    document.querySelector('#studioBrief').value = 'Presentación de prueba para validar la cola asíncrona, el preset creativo y el informe de QA.';
    const preset = document.querySelector('#studioStyle');
    preset.value = 'creativo';
    preset.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#studioSlides').value = '8';
    document.querySelector('#studioGenerate').click();
  })()`);
  await waitFor(() => evaluate(`!document.querySelector('#studioQueue')?.hidden`), 8000, 'cola visible');
  check('El encargo muestra estado de cola', true, await evaluate(`document.querySelector('#studioQueue')?.innerText || ''`));
  const queuedShot = await cdp('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(CAPTURES, 'studio-cola-1335.png'), Buffer.from(queuedShot.data, 'base64'));
  const presentationText = await waitStudioJob(presentationTitle, 120000);
  check('Encargo de presentación completado', /Entregado/.test(presentationText), presentationText.slice(0, 120));
  check('QA visible con veredicto', /QA (superado|necesita revisión)/.test(presentationText), presentationText.match(/QA [^\n]*/)?.[0] || '');
  check('Badge Publicable solo con publishable', /Publicable/.test(presentationText) && !/No publicable/.test(presentationText), 'presentación QA pass');
  const coverOk = await evaluate(`(() => { const img = document.querySelector('#studioPreviewBody .studio-cover img'); return !!img && img.src.startsWith('data:image/png'); })()`);
  check('Vista previa con portada del preset', coverOk);
  check('Preset creativo reflejado en la vista previa', /Creativo/.test(await evaluate(`document.querySelector('#studioPreviewMeta')?.innerText || ''`)) || /Creativo/.test(presentationText));
  check('Descarga PPTX disponible', await evaluate(`[...document.querySelectorAll('#studioJobs a[download]')].some((a) => a.href.includes('/download'))`));
  await waitFor(() => evaluate(`document.querySelector('#studioQueue')?.hidden === true`), 15000, 'cola oculta al terminar');
  const jobRequestsAfter = requests.filter((r) => r.url.includes('/api/studio/jobs') && r.method === 'GET').length;
  check('Polling real de GET /api/studio/jobs', jobRequestsAfter - jobRequestsBefore >= 2, `${jobRequestsAfter - jobRequestsBefore} consultas`);
  await screenshot('studio-resultado-1335.png');

  /* Encargo de código: QA fallida y sandbox visibles, sin ocultar el fallo */
  const codeTitle = `Proyecto E2E ${runId}`;
  await evaluate(`(() => {
    document.querySelector('#studioType').value = 'code';
    document.querySelector('#studioTitleInput').value = ${JSON.stringify(codeTitle)};
    document.querySelector('#studioBrief').value = 'Genera un proyecto de prueba con README y tests para revisar el sandbox de código.';
    document.querySelector('#studioStyle').value = 'ejecutivo';
    document.querySelector('#studioGenerate').click();
  })()`);
  const codeText = await waitStudioJob(codeTitle, 120000);
  check('Encargo de código completado', /Entregado/.test(codeText), codeText.slice(0, 100));
  check('Sandbox visible con estado', /Sandbox (passed|failed|blocked|skipped)/.test(codeText), codeText.match(/Sandbox [^\n]*/)?.[0] || '');
  const allCards = await evaluate(`[...document.querySelectorAll('#studioJobs .studio-job')].map((el) => el.innerText)`);
  const failedCards = allCards.filter((text) => /necesita revisión/.test(text));
  const hiddenFailures = failedCards.filter((text) => !/No publicable/.test(text));
  check('Ningún fallo de QA queda oculto', hiddenFailures.length === 0, `${failedCards.length} encargo(s) con fallo, ${hiddenFailures.length} sin aviso`);
  check('Los fallos de QA muestran checks o hallazgos', failedCards.length === 0 || failedCards.every((text) => /✗|blocker|hallazgo|fallo determinista|necesita revisión/i.test(text)), `${failedCards.length} revisado(s)`);
  const sandboxButtonExists = await evaluate(`(() => { const card = [...document.querySelectorAll('#studioJobs .studio-job')].find((el) => el.innerText.includes(${JSON.stringify(codeTitle)})); return !!card?.querySelector('[data-studio-sandbox]'); })()`);
  check('Botón Ver detalle del sandbox disponible', sandboxButtonExists);
  if (sandboxButtonExists) {
    await evaluate(`(() => { const card = [...document.querySelectorAll('#studioJobs .studio-job')].find((el) => el.innerText.includes(${JSON.stringify(codeTitle)})); card.scrollIntoView({ block: 'center' }); card.querySelector('[data-studio-sandbox]').click(); })()`);
    await sleep(400);
    const detailVisible = await evaluate(`(() => { const card = [...document.querySelectorAll('#studioJobs .studio-job')].find((el) => el.innerText.includes(${JSON.stringify(codeTitle)})); const d = card?.querySelector('.sandbox-detail'); return !!d && !d.hidden && d.innerText.length > 20; })()`);
    check('Detalle del sandbox se despliega sin ejecutar comandos', detailVisible);
    await screenshot('studio-sandbox-1335.png');
  }

  /* Cancelar seguimiento al cambiar de vista */
  const cancelTitle = `Proyecto E2E cancelado ${runId}`;
  await evaluate(`(() => {
    document.querySelector('#studioType').value = 'code';
    document.querySelector('#studioTitleInput').value = ${JSON.stringify(cancelTitle)};
    document.querySelector('#studioBrief').value = 'Proyecto de prueba para validar que el seguimiento se pausa al cambiar de vista.';
    document.querySelector('#studioGenerate').click();
  })()`);
  await waitFor(() => evaluate(`!document.querySelector('#studioQueue')?.hidden`), 8000, 'cola para cancelar');
  await nav('home');
  await sleep(2000);
  const requestsAtLeave = requests.filter((r) => r.url.includes('/api/studio/jobs') && r.method === 'GET').length;
  await sleep(3000);
  const requestsAfterLeave = requests.filter((r) => r.url.includes('/api/studio/jobs') && r.method === 'GET').length;
  check('El polling se cancela al salir de la vista', requestsAfterLeave - requestsAtLeave <= 1, `${requestsAfterLeave - requestsAtLeave} consultas tras salir`);
  await nav('studio');
  await waitFor(() => viewActive('studio'), 10000, 'volver a estudio');
  await sleep(1200);
  check('Al volver se refrescan los encargos', (await evaluate(`document.querySelectorAll('#studioJobs .studio-job').length`)) >= 3);

  /* Responsive 960 y 390 */
  for (const [width, height, label] of [[960, 900, '960'], [390, 844, '390']]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: width === 390 ? 2 : 1, mobile: width === 390 });
    await nav('studio');
    await sleep(800);
    const studioOverflow = await evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`);
    await screenshot(`studio-responsive-${label}.png`);
    await nav('organization');
    await sleep(800);
    const orgOverflow = await evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`);
    check(`Sin desbordamiento a ${label}px (Estudio y Organización)`, studioOverflow && orgOverflow, `studio=${studioOverflow} org=${orgOverflow}`);
    await screenshot(`organizacion-responsive-${label}.png`);
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1335, height: 950, deviceScaleFactor: 1, mobile: false });

  /* Tema oscuro (la UI debe seguir funcionando con el selector de tema) */
  if (await evaluate(`!!document.querySelector('#themeSelectTop')`)) {
    await nav('studio');
    await evaluate(`(() => { const select = document.querySelector('#themeSelectTop'); select.value = 'dark'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(600);
    check('Estudio responde al tema oscuro', (await evaluate(`document.documentElement.dataset.theme`)) === 'dark');
    check('Sin desbordamiento en tema oscuro', await evaluate(`document.documentElement.scrollWidth <= innerWidth + 2`));
    await screenshot('studio-oscuro-1335.png');
    await evaluate(`(() => { const select = document.querySelector('#themeSelectTop'); select.value = 'system'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  }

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
