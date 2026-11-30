/** Verificación CDP de la conversación fluida de Camila (t64). */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_APP = (process.argv[2] || '').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CDP_PORT = Number(process.env.CDP_PORT) || 9660 + Math.floor(Math.random() * 30);
const CAPTURES = join(process.cwd(), 'docs', 'capturas');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failures = 0;
const exceptions = [];
const consoleErrors = [];

if (!URL_APP) {
  console.error('Uso: node scripts/verify-agent-conversation.mjs http://127.0.0.1:PUERTO_TEMPORAL');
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
    await sleep(200);
  }
  throw new Error(`Timeout: ${label}`);
}

const profile = mkdtempSync(join(tmpdir(), 'agenda-conversation-'));
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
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
      if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }
    }, timeout);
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

async function closeTransientDialogs() {
  await evaluate(`(() => { for (const d of document.querySelectorAll('dialog[open]')) { try { d.close(); } catch (e) {} } })()`);
}

async function goHome() {
  await evaluate(`document.querySelector('.drawer-nav [data-nav="home"]')?.click()`);
  await waitFor(() => evaluate(`document.querySelector('#view-home')?.classList.contains('active')`), 10000, 'Inicio');
  await sleep(250);
}

async function startConversation() {
  await evaluate(`document.querySelector('#homeAgentConverse')?.click()`);
  await waitFor(() => evaluate(`/Escuchando/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 5000, 'conversación escuchando');
}

async function emit(text) {
  const value = await evaluate(`(() => { const rec = window.__lastRecognition; if (!rec) return false; rec.emit(${JSON.stringify(text)}); return true; })()`);
  if (!value) throw new Error('No hay reconocimiento mock activo.');
}

async function stopConversation() {
  await evaluate(`document.querySelector('#homeAgentConvoStop')?.click()`);
  await waitFor(() => evaluate(`/En pausa/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 5000, 'conversación en pausa');
}

try {
  mkdirSync(CAPTURES, { recursive: true });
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
        localStorage.setItem('agenda-p95.voice.speak.v1', '0');
      } catch (error) {}
      window.__recognitions = [];
      window.__recognitionStarts = 0;
      window.__speechDelay = 20;
      class MockRecognition {
        constructor() {
          this.started = false; this.aborted = false; this.ended = false;
          this.lang = ''; this.continuous = false; this.interimResults = false; this.maxAlternatives = 1;
          window.__recognitions.push(this); window.__lastRecognition = this;
        }
        start() {
          if (this.started) throw new Error('already started');
          this.started = true; window.__recognitionStarts += 1;
          try { this.onstart?.(); } catch (error) {}
        }
        emit(text) {
          if (!this.started) throw new Error('not started');
          try { this.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: text }, isFinal: true }] }); } catch (error) {}
          try { this.onend?.(); } catch (error) {}
        }
        abort() {
          this.aborted = true; this.started = false;
          try { this.onend?.(); } catch (error) {}
        }
        stop() { this.aborted = true; this.started = false; try { this.onend?.(); } catch (error) {} }
      }
      window.SpeechRecognition = MockRecognition;
      window.webkitSpeechRecognition = MockRecognition;
      if (window.speechSynthesis) {
        window.speechSynthesis.cancel = () => {};
        window.speechSynthesis.speak = (utterance) => {
          window.__lastUtterance = utterance;
          setTimeout(() => { try { utterance.onend?.(); } catch (error) {} }, window.__speechDelay || 20);
        };
      }
    })();`
  });
  await cdp('Page.navigate', { url: `${URL_APP}/#home` }, 120000);
  await sleep(1600);
  await cdp('Page.navigate', { url: `${URL_APP}/#home` }, 120000);
  await sleep(1900);
  await closeTransientDialogs();
  await waitFor(() => evaluate(`document.querySelector('#homeAgentPanel') !== null`), 20000, 'panel Camila');
  await goHome();
  await waitFor(() => evaluate(`document.querySelectorAll('#homeAgentLog .ha-msg').length > 0`), 15000, 'inicialización de Camila');

  check('Botón Conversar visible junto a Voz', await evaluate(`document.querySelector('#homeAgentConverse') !== null && document.querySelector('#homeAgentVoice') !== null`));
  check('Indicador inicia en pausa y micrófono apagado', await evaluate(`/En pausa/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '') && document.querySelector('#homeAgentConverse')?.getAttribute('aria-pressed') === 'false'`), await evaluate(`document.querySelector('#homeAgentConvoState')?.textContent || ''`));
  check('No hay micrófono ni escucha oculta al cargar', await evaluate(`window.__recognitionStarts === 0 && window.__lastRecognition?.started !== true`), await evaluate(`window.__recognitionStarts`));
  await startConversation();
  check('Conversar activa escucha solo tras pulsar', await evaluate(`window.__recognitionStarts >= 1 && document.querySelector('#homeAgentConverse')?.getAttribute('aria-pressed') === 'true'`), await evaluate(`window.__recognitionStarts`));
  await shot('home-conversacion-escucha.png');

  await emit('abre tareas');
  await waitFor(() => evaluate(`document.querySelector('#view-tasks')?.classList.contains('active') === true`), 12000, 'navegación a Tareas');
  await waitFor(() => evaluate(`/En pausa/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 12000, 'pausa tras navegar');
  check('Comando «abre tareas» navega de verdad y confirma', await evaluate(`[...document.querySelectorAll('.ha-msg.bot')].some((el) => /Abro Tareas/i.test(el.textContent || ''))`));
  check('Al salir de Inicio el botón queda apagado', await evaluate(`document.querySelector('#homeAgentConverse')?.getAttribute('aria-pressed') === 'false' && document.querySelector('#homeAgentConvoStop')?.disabled === true`));
  check('El micrófono no queda activo tras navegar', await evaluate(`window.__lastRecognition?.started !== true`));

  for (const [phrase, view, label] of [
    ['abre configuración', 'view-integrations', 'Integraciones y ajustes'],
    ['abre organización', 'view-organization', 'Organización'],
    ['abre estudio', 'view-studio', 'Estudio']
  ]) {
    await goHome();
    await startConversation();
    await emit(phrase);
    await waitFor(() => evaluate(`document.querySelector('#${view}')?.classList.contains('active') === true`), 12000, `navegación a ${label}`);
    await waitFor(() => evaluate(`/En pausa/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 12000, `pausa tras ${label}`);
    check(`Comando «${phrase}» navega a ${label}`, await evaluate(`[...document.querySelectorAll('.ha-msg.bot')].some((el) => el.textContent.includes(${JSON.stringify(`Abro ${label}`)}))`));
  }

  await goHome();
  await startConversation();
  await evaluate(`window.__speechDelay = 500`);
  await emit('dime qué citas tengo');
  await waitFor(() => evaluate(`/Hablando/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 10000, 'estado hablando');
  check('Mientras habla se pausa el reconocimiento', await evaluate(`window.__lastRecognition?.started !== true`));
  await shot('home-conversacion-hablando.png');
  await waitFor(() => evaluate(`document.querySelector('#view-agenda')?.classList.contains('active') === true`), 15000, 'navegación a Agenda');
  await waitFor(() => evaluate(`/En pausa/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 15000, 'pausa tras consulta');
  check('Consulta de citas navega a Agenda y responde', await evaluate(`(() => { const text = [...document.querySelectorAll('.ha-msg.bot')].slice(-1)[0]?.textContent || ''; return text.length > 20 && !/no pude|error/i.test(text) && /plan|foco|agenda|mañana|revisión|compromiso|cita|día/i.test(text); })()`), await evaluate(`[...document.querySelectorAll('.ha-msg.bot')].slice(-1)[0]?.textContent?.slice(0, 100) || ''`));
  check('No hay reconocimiento activo tras la consulta', await evaluate(`window.__lastRecognition?.started !== true`));

  await goHome();
  await startConversation();
  await emit('cualquier agente libre que me haga una presentación del roadmap');
  await waitFor(() => evaluate(`document.querySelector('#homeAgentLog .ha-delegation') !== null`), 20000, 'tarjeta de delegación');
  check('Delegación muestra agente y estado', await evaluate(`/Frontend|Delegado|Delegada|agente/i.test(document.querySelector('#homeAgentLog .ha-delegation')?.innerText || '')`), await evaluate(`document.querySelector('#homeAgentLog .ha-delegation')?.innerText?.slice(0, 160) || ''`));
  check('Delegación ofrece enlace al job/tarea', await evaluate(`document.querySelector('#homeAgentLog .ha-delegation [data-ha-open-view]') !== null`));
  check('La conversación sigue activa tras delegar', await evaluate(`document.querySelector('#homeAgentConverse')?.getAttribute('aria-pressed') === 'true'`));
  await shot('home-conversacion-delegacion.png');
  await waitFor(() => evaluate(`/Escuchando/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '') && window.__lastRecognition?.started === true`), 8000, 'escucha tras delegación');
  await emit('que el agente Backend revise el contrato de integraciones');
  await waitFor(() => evaluate(`document.querySelectorAll('#homeAgentLog .ha-delegation').length >= 2`), 20000, 'delegación explícita');
  check('Delegación explícita al agente nombrado', await evaluate(`/Backend/i.test([...document.querySelectorAll('#homeAgentLog .ha-delegation')].slice(-1)[0]?.innerText || '')`), await evaluate(`[...document.querySelectorAll('#homeAgentLog .ha-delegation')].slice(-1)[0]?.innerText?.slice(0, 120) || ''`));
  await waitFor(() => evaluate(`/Escuchando/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '') && window.__lastRecognition?.started === true`), 8000, 'escucha tras delegación explícita');
  await emit('que el agente libre revise mi correo');
  await waitFor(() => evaluate(`document.querySelectorAll('#homeAgentLog .ha-delegation').length >= 3`), 20000, 'delegación de correo');
  check('Correo sin permiso no promete lectura', await evaluate(`/Gmail|permiso|No prometo leer correo/i.test([...document.querySelectorAll('#homeAgentLog .ha-delegation')].slice(-1)[0]?.innerText || '')`), await evaluate(`[...document.querySelectorAll('#homeAgentLog .ha-delegation')].slice(-1)[0]?.innerText?.slice(0, 150) || ''`));
  await stopConversation();
  const startsAfterStop = await evaluate(`window.__recognitionStarts`);
  await sleep(1200);
  check('Detener apaga el micrófono y no reinicia solo', await evaluate(`document.querySelector('#homeAgentConverse')?.getAttribute('aria-pressed') === 'false' && window.__recognitionStarts === ${startsAfterStop}`));

  await startConversation();
  await evaluate(`document.querySelector('#homeAgentConvoMute').click()`);
  check('Silenciar no corta la escucha y cambia de estado', await evaluate(`document.querySelector('#homeAgentConvoMute')?.getAttribute('aria-pressed') === 'true' && /Activar voz/i.test(document.querySelector('#homeAgentConvoMute')?.textContent || '') && /Escuchando/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`));
  await evaluate(`document.querySelector('#homeAgentConvoMute').click()`);
  check('Activar voz se puede revertir', await evaluate(`document.querySelector('#homeAgentConvoMute')?.getAttribute('aria-pressed') === 'false' && /Silenciar/i.test(document.querySelector('#homeAgentConvoMute')?.textContent || '')`));
  await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(() => evaluate(`/En pausa/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 5000, 'pausa con Escape');
  check('Escape cancela la conversación y apaga el micrófono', await evaluate(`document.querySelector('#homeAgentConverse')?.getAttribute('aria-pressed') === 'false' && window.__lastRecognition?.started !== true`));

  await startConversation();
  await evaluate(`document.querySelector('#homeAgentCollapse').click()`);
  await waitFor(() => evaluate(`/En pausa/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '')`), 5000, 'pausa al contraer');
  check('Contraer el panel apaga la conversación', await evaluate(`document.querySelector('#homeAgentConverse')?.getAttribute('aria-pressed') === 'false' && window.__lastRecognition?.started !== true`));
  await evaluate(`document.querySelector('#homeAgentCollapse').click()`);

  await startConversation();
  await stopConversation();
  await evaluate(`(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; })()`);
  await evaluate(`document.querySelector('#homeAgentConverse').click()`);
  await sleep(300);
  check('Fallback sin SpeechRecognition explica el micrófono por pulsación', await evaluate(`/Sin conversación continua|micrófono/i.test(document.querySelector('#homeAgentConvoState')?.textContent || '') || /micrófono/i.test(document.querySelector('#homeAgentStatus')?.textContent || '')`), await evaluate(`document.querySelector('#homeAgentStatus')?.textContent || ''`));

  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await goHome();
  await sleep(500);
  const mobileButton = await evaluate(`(() => { const el = document.querySelector('#homeAgentConverse'); el?.scrollIntoView({ block: 'center' }); if (!el) return null; const rect = el.getBoundingClientRect(); return { width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom, viewport: innerHeight, overflow: document.documentElement.scrollWidth > innerWidth + 2 }; })()`);
  check('Conversar visible, accesible y sin desbordamiento a 390px', Boolean(mobileButton) && mobileButton.width > 80 && mobileButton.height >= 34 && mobileButton.top >= 0 && mobileButton.bottom <= mobileButton.viewport && !mobileButton.overflow, JSON.stringify(mobileButton));
  await sleep(1700);
  await shot('home-conversacion-390.png');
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
