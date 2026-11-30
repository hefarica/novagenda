/**
 * Verificación t57: tutorial guiado opcional con voz y persistencia.
 *
 * Uso: node scripts/verify-tour.mjs http://127.0.0.1:PUERTO_TEMPORAL
 * Capturas en docs/capturas/tour-*.png.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_APP = (process.argv[2] || '').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT) || 9390 + Math.floor(Math.random() * 50);
const CAPTURES = join(process.cwd(), 'docs', 'capturas');
const TOUR_KEY = 'agenda-p95.tutorial.v1';
const ONBOARDING_KEY = 'agenda-p95.onboarding.v1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failures = 0;
const exceptions = [];
const consoleErrors = [];

if (!URL_APP) {
  console.error('Uso: node scripts/verify-tour.mjs http://127.0.0.1:PUERTO_TEMPORAL');
  process.exit(2);
}
if (/^https?:\/\/(127\.0\.0\.1|localhost):3000(?:\/|$)/i.test(URL_APP)) {
  console.error('El puerto 3000 es de solo lectura para las pruebas. Usa una instancia temporal.');
  process.exit(2);
}

function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function waitFor(fn, timeout = 20000, label = 'espera') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const value = await fn(); if (value) return value; } catch { /* sigue */ }
    await sleep(250);
  }
  throw new Error(`Timeout: ${label}`);
}

mkdirSync(CAPTURES, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'agenda-tour-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-extensions',
  '--window-size=1280,960', 'about:blank'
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

async function waitTourReady(timeout = 8000) {
  await waitFor(() => evaluate(`document.querySelector('#tourNext')?.disabled === false`), timeout, 'tour listo');
}

async function reloadAndWaitIntro() {
  await cdp('Page.reload', {}, 60000);
  await sleep(1800);
  return waitFor(() => evaluate(`document.querySelector('#tourIntro')?.open === true`), 15000, 'intro del tutorial');
}

async function tourState() {
  return evaluate(`(() => {
    const intro = document.querySelector('#tourIntro');
    const layer = document.querySelector('#tourLayer');
    const card = document.querySelector('#tourCard');
    const title = document.querySelector('#tourTitle');
    return {
      introOpen: intro?.open === true,
      layerVisible: !!layer && !layer.hidden,
      title: title?.textContent || '',
      step: document.querySelector('#tourStepLabel')?.textContent || '',
      area: document.querySelector('#tourArea')?.textContent || '',
      progress: document.querySelector('#tourProgress')?.getAttribute('aria-valuenow'),
      spoken: Array.isArray(window.__tourSpoken) ? window.__tourSpoken.slice(-8) : [],
      stored: (() => { try { return JSON.parse(localStorage.getItem(${JSON.stringify(TOUR_KEY)}) || 'null'); } catch { return null; } })(),
      activeInside: !!card && card.contains(document.activeElement),
      cardRect: card ? { width: card.getBoundingClientRect().width, top: card.getBoundingClientRect().top, bottom: card.getBoundingClientRect().bottom } : null,
      overflow: document.documentElement.scrollWidth > innerWidth + 2
    };
  })()`);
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
  });

  await cdp('Runtime.enable');
  await cdp('Page.enable');
  await cdp('Log.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });

  /* Aislar el tutorial del onboarding y observar la voz del tour. */
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try { localStorage.setItem(${JSON.stringify(ONBOARDING_KEY)}, '1'); } catch (error) {}
      window.__tourSpoken = [];
      try {
        const synth = window.speechSynthesis;
        if (synth) {
          synth.speak = function (utterance) { window.__tourSpoken.push(String((utterance && utterance.text) || '')); };
          synth.cancel = function () { /* sin audio real */ };
        }
      } catch (error) {}
      if (typeof window.SpeechSynthesisUtterance !== 'function') {
        window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      }
    })();`
  });

  await cdp('Page.navigate', { url: `${URL_APP}/#home` }, 120000);
  await waitFor(() => evaluate(`document.querySelector('#tourIntro')?.open === true`), 20000, 'primer modal del tutorial');
  await sleep(300);
  const intro = await evaluate(`({
    title: document.querySelector('#tourIntroTitle')?.textContent || '',
    start: document.querySelector('#tourStart')?.textContent || '',
    skip: document.querySelector('#tourIntroSkip')?.textContent || '',
    hasVoice: /voz alta/i.test(document.querySelector('#tourIntroTitle')?.textContent || '')
  })`);
  check('La primera visita muestra el modal de bienvenida', /voz alta/i.test(intro.title), intro.title);
  check('El modal ofrece guiarme o explorar', /Sí, guíame/i.test(intro.start) && /Explorar por mi cuenta/i.test(intro.skip), `${intro.start} / ${intro.skip}`);
  await screenshot('tour-intro.png');

  await evaluate(`document.querySelector('#tourIntroSkip').click()`);
  await sleep(300);
  const skipped = await evaluate(`(() => { try { return JSON.parse(localStorage.getItem(${JSON.stringify(TOUR_KEY)}) || 'null'); } catch { return null; } })()`);
  check('«Explorar por mi cuenta» persiste la elección', skipped?.status === 'dismissed', JSON.stringify(skipped));
  await cdp('Page.reload', {}, 60000);
  await sleep(2600);
  check('Tras descartarlo no se repite automáticamente', await evaluate(`document.querySelector('#tourIntro')?.open !== true`));

  await evaluate(`localStorage.removeItem(${JSON.stringify(TOUR_KEY)})`);
  await reloadAndWaitIntro();

  await evaluate(`document.querySelector('#tourStart').click()`);
  await waitFor(async () => (await tourState()).layerVisible, 8000, 'tour visible');
  await waitTourReady();
  const step1 = await tourState();
  check('«Sí, guíame» abre el recorrido en el paso 1', step1.layerVisible && /Paso 1 de 7/.test(step1.step) && /Índice P95/i.test(step1.title), `${step1.step} · ${step1.title}`);
  check('El tour lee el paso en voz alta', step1.spoken.some((text) => /Índice P95/i.test(text)), JSON.stringify(step1.spoken));
  check('La voz del tour es independiente del toggle de Camila', await evaluate(`document.querySelector('#voiceSpeakToggle')?.checked === false`));
  check('El spotlight está visible y la tarjeta tiene foco', await evaluate(`!!document.querySelector('#tourSpot') && !document.querySelector('#tourSpot').hidden && document.querySelector('#tourCard').contains(document.activeElement)`));
  for (let i = 0; i < 10; i += 1) {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await sleep(40);
  }
  check('Tab queda atrapado dentro de la tarjeta', await evaluate(`document.querySelector('#tourCard').contains(document.activeElement)`));
  await screenshot('tour-paso1.png');

  await evaluate(`document.querySelector('#tourNext').click()`);
  await waitFor(async () => /Agenda, sin ruido/i.test((await tourState()).title), 8000, 'paso 2');
  await waitTourReady();
  const step2 = await tourState();
  check('Siguiente avanza y navega a Agenda', /Paso 2 de 7/.test(step2.step) && step2.spoken.some((text) => /agenda/i.test(text)) && await evaluate(`document.querySelector('#view-agenda')?.classList.contains('active') === true`), `${step2.step} · ${step2.title}`);

  await evaluate(`document.querySelector('#tourBack').click()`);
  await waitFor(async () => /Índice P95/i.test((await tourState()).title), 8000, 'volver al paso 1');
  await waitTourReady();

  const beforeMute = (await tourState()).spoken.length;
  await evaluate(`document.querySelector('#tourMute').click()`);
  const muted = await tourState();
  check('Silenciar apaga la voz del tutorial', muted.spoken.length === beforeMute && await evaluate(`document.querySelector('#tourMute').getAttribute('aria-pressed') === 'false'`), `${beforeMute} → ${muted.spoken.length}`);
  await evaluate(`document.querySelector('#tourNext').click()`);
  await waitFor(async () => /Agenda, sin ruido/i.test((await tourState()).title), 8000, 'paso 2 silenciado');
  await waitTourReady();
  check('Sin voz el paso no reproduce audio', (await tourState()).spoken.length === beforeMute);
  await evaluate(`document.querySelector('#tourMute').click()`);
  await sleep(200);
  check('Reactivar la voz reproduce el paso actual', (await tourState()).spoken.length > beforeMute);

  await evaluate(`document.querySelector('#tourSkip').click()`);
  await sleep(300);
  const afterSkip = await tourState();
  check('Saltar cierra el tour y persiste skipped', !afterSkip.layerVisible && afterSkip.stored?.status === 'skipped', JSON.stringify(afterSkip.stored));
  await cdp('Page.reload', {}, 60000);
  await sleep(2600);
  check('Tras saltar no se abre automáticamente', await evaluate(`document.querySelector('#tourIntro')?.open !== true`));

  await evaluate(`document.querySelector('#drawerTour').click()`);
  await waitFor(() => evaluate(`document.querySelector('#tourIntro')?.open === true`), 5000, 'repetir tutorial');
  check('«Repetir tutorial» reabre el diálogo', true);
  await evaluate(`document.querySelector('#tourStart').click()`);
  await waitFor(async () => (await tourState()).layerVisible, 8000, 'tour repetido');
  await waitTourReady();
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(500);
  const afterEsc = await tourState();
  check('Escape cierra el tutorial', !afterEsc.layerVisible && afterEsc.stored?.status === 'skipped', JSON.stringify(afterEsc.stored));

  /* Recorrido completo y finalización. */
  await evaluate(`document.querySelector('#drawerTour').click()`);
  await waitFor(() => evaluate(`document.querySelector('#tourIntro')?.open === true`), 5000, 'tour completo');
  await evaluate(`document.querySelector('#tourStart').click()`);
  await waitFor(async () => (await tourState()).layerVisible, 8000, 'inicio completo');
  await waitTourReady();
  const titles = ['Índice P95', 'agenda, sin ruido', 'Compromisos y tareas', 'Camila, tu jefa de gabinete', 'Memoria y perfil', 'Organización y Estudio', 'Integraciones y ajustes'];
  for (let index = 1; index < titles.length; index += 1) {
    await evaluate(`document.querySelector('#tourNext').click()`);
    await waitFor(async () => (await tourState()).title.includes(titles[index]), 10000, `paso ${index + 1}`);
    await waitTourReady();
    if (index === 3) await screenshot('tour-camila.png');
    if (index === 4) await screenshot('tour-memoria.png');
  }
  const final = await tourState();
  check('El recorrido cubre los 7 pasos', /Paso 7 de 7/.test(final.step) && final.title.includes('Integraciones'), `${final.step} · ${final.title}`);
  await evaluate(`document.querySelector('#tourNext').click()`);
  await sleep(400);
  const completed = await tourState();
  check('Terminar guarda completed y cierra', !completed.layerVisible && completed.stored?.status === 'completed', JSON.stringify(completed.stored));
  await cdp('Page.reload', {}, 60000);
  await sleep(2600);
  check('Tras completar no se repite automáticamente', await evaluate(`document.querySelector('#tourIntro')?.open !== true`));

  /* Móvil. */
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await evaluate(`document.querySelector('#drawerTour').click()`);
  await waitFor(() => evaluate(`document.querySelector('#tourIntro')?.open === true`), 5000, 'intro móvil');
  await evaluate(`document.querySelector('#tourStart').click()`);
  await waitFor(async () => (await tourState()).layerVisible, 8000, 'tour móvil');
  await waitTourReady();
  await sleep(600);
  const mobile = await tourState();
  check('El tour no desborda a 390px', !mobile.overflow && mobile.cardRect && mobile.cardRect.width <= 390 && mobile.cardRect.top >= 0 && mobile.cardRect.bottom <= 844 + 2, JSON.stringify(mobile.cardRect));
  check('La tarjeta del tour mantiene el foco en móvil', mobile.activeInside);
  await screenshot('tour-mobile.png');
  await evaluate(`document.querySelector('#tourSkip').click()`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });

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
