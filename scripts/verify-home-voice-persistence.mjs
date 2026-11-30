/**
 * Verificación t56: voz de Camila visible, persistente y sincronizada.
 *
 * Uso: node scripts/verify-home-voice-persistence.mjs http://127.0.0.1:PUERTO_TEMPORAL
 * Capturas en docs/capturas/home-voz-*.png.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_APP = (process.argv[2] || '').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT) || 9360 + Math.floor(Math.random() * 40);
const CAPTURES = join(process.cwd(), 'docs', 'capturas');
const STORAGE_KEY = 'agenda-p95.voice.speak.v1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failures = 0;
const exceptions = [];
const consoleErrors = [];

if (!URL_APP) {
  console.error('Uso: node scripts/verify-home-voice-persistence.mjs http://127.0.0.1:PUERTO_TEMPORAL');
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
const profile = mkdtempSync(join(tmpdir(), 'agenda-voice-'));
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

async function boot() {
  await cdp('Page.navigate', { url: `${URL_APP}/#home` }, 120000);
  await waitFor(() => evaluate(`!!document.querySelector('#homeAgentVoice') && !!document.querySelector('#homeAgentPanel')`), 30000, 'panel de Camila');
  await sleep(800);
}

async function voiceState() {
  return evaluate(`(() => {
    const button = document.querySelector('#homeAgentVoice');
    const toggle = document.querySelector('#voiceSpeakToggle');
    const panel = document.querySelector('#homeAgentPanel');
    const collapse = document.querySelector('#homeAgentCollapse');
    return {
      exists: !!button,
      pressed: button?.getAttribute('aria-pressed'),
      disabled: button?.disabled === true,
      label: button?.getAttribute('aria-label') || '',
      title: button?.title || '',
      checked: toggle?.checked === true,
      stored: localStorage.getItem(${JSON.stringify(STORAGE_KEY)}),
      collapsed: panel?.classList.contains('collapsed') === true,
      expanded: collapse?.getAttribute('aria-expanded'),
      spoken: Array.isArray(window.__spoken) ? window.__spoken.slice(-5) : [],
      cancels: Number(window.__speakCancels) || 0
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

  /* Stub de speechSynthesis antes de cargar la app para observar speak()/cancel(). */
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__spoken = [];
      window.__speakCancels = 0;
      try {
        const synth = window.speechSynthesis;
        if (synth) {
          synth.speak = function (utterance) { window.__spoken.push(String((utterance && utterance.text) || '')); };
          synth.cancel = function () { window.__speakCancels += 1; };
        }
      } catch (error) { window.__speakStubError = String(error); }
      if (typeof window.SpeechSynthesisUtterance !== 'function') {
        window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      }
    })();`
  });

  await boot();

  const initial = await voiceState();
  check('El control de voz está en el header de Camila', await evaluate(`(() => {
    const button = document.querySelector('#homeAgentVoice');
    const actions = button?.parentElement;
    return !!button && actions?.classList.contains('ha-head-actions')
      && button.previousElementSibling?.classList.contains('ha-live')
      && button.nextElementSibling?.id === 'homeAgentCollapse';
  })()`));
  check('Por defecto la voz está apagada y sincronizada', initial.pressed === 'false' && initial.checked === false && initial.stored !== '1', JSON.stringify(initial));
  check('El botón declara aria-pressed y aria-label', initial.pressed === 'false' && /Activar voz de Camila/i.test(initial.label));

  await evaluate(`document.querySelector('#homeAgentVoice').click()`);
  await waitFor(async () => (await voiceState()).pressed === 'true', 4000, 'activar voz');
  const enabled = await voiceState();
  check('Activar enciende el estado, localStorage y el toggle global', enabled.pressed === 'true' && enabled.checked === true && enabled.stored === '1', JSON.stringify(enabled));
  check('Activar reproduce confirmación hablada', enabled.spoken.some((text) => /Voz de Camila activada/i.test(text)), JSON.stringify(enabled.spoken));
  check('El click de voz no contrae el panel', enabled.collapsed === false && enabled.expanded === 'true');
  check('El botón activo tiene estilo y aria-label de desactivar', /Desactivar voz de Camila/i.test(enabled.label));

  await cdp('Page.reload', {}, 60000);
  await waitFor(() => evaluate(`!!document.querySelector('#homeAgentVoice')`), 30000, 'recarga');
  await sleep(900);
  const reloaded = await voiceState();
  check('La voz persiste tras recargar', reloaded.pressed === 'true' && reloaded.checked === true && reloaded.stored === '1', JSON.stringify(reloaded));
  check('Al cargar no vuelve a pedir activación', !reloaded.spoken.some((text) => /Voz de Camila activada/i.test(text)), JSON.stringify(reloaded.spoken));

  /* Respuesta de Camila: stub de fetch y envío del formulario. */
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : ((input && input.url) || '');
      if (url.includes('/api/agent/command')) {
        return new Response(JSON.stringify({ ok: true, reply: 'Respuesta hablada de prueba' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return original(input, init);
    };
    document.querySelector('#homeAgentInput').value = 'Hola Camila';
    document.querySelector('#homeAgentForm').requestSubmit();
  })()`);
  await waitFor(() => evaluate(`[...document.querySelectorAll('#homeAgentLog .ha-msg.bot')].some((el) => el.innerText.includes('Respuesta hablada de prueba'))`), 15000, 'respuesta de Camila');
  await sleep(500);
  const afterReply = await voiceState();
  check('speak() recibe la respuesta de Camila', afterReply.spoken.some((text) => text.includes('Respuesta hablada de prueba')), JSON.stringify(afterReply.spoken));

  const cancelsBefore = afterReply.cancels;
  await evaluate(`document.querySelector('#homeAgentVoice').click()`);
  await sleep(400);
  const disabled = await voiceState();
  check('Desactivar apaga estado, localStorage y toggle global', disabled.pressed === 'false' && disabled.checked === false && disabled.stored === '0', JSON.stringify(disabled));
  check('Desactivar detiene la lectura en curso', disabled.cancels > cancelsBefore, `${cancelsBefore} → ${disabled.cancels}`);

  await evaluate(`(() => { const toggle = document.querySelector('#voiceSpeakToggle'); toggle.checked = true; toggle.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(400);
  const viaGlobal = await voiceState();
  check('El toggle global sincroniza el header', viaGlobal.pressed === 'true' && viaGlobal.checked === true && viaGlobal.stored === '1', JSON.stringify(viaGlobal));
  check('El toggle global confirma por voz', viaGlobal.spoken.some((text) => /Lectura en voz alta activada/i.test(text)), JSON.stringify(viaGlobal.spoken));

  await evaluate(`window.dispatchEvent(new StorageEvent('storage', { key: ${JSON.stringify(STORAGE_KEY)}, newValue: '0' }))`);
  await sleep(300);
  const storageOff = await voiceState();
  await evaluate(`window.dispatchEvent(new StorageEvent('storage', { key: ${JSON.stringify(STORAGE_KEY)}, newValue: '1' }))`);
  await sleep(300);
  const storageOn = await voiceState();
  check('El evento storage entre pestañas sincroniza la voz', storageOff.pressed === 'false' && storageOn.pressed === 'true', `off=${storageOff.pressed} on=${storageOn.pressed}`);

  /* Fallback sin speechSynthesis: botón deshabilitado y explicado. */
  const noSpeech = await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try { Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: undefined }); } catch (error) {}
      try { Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, value: undefined }); } catch (error) {}
    })();`
  });
  await cdp('Page.reload', {}, 60000);
  await waitFor(() => evaluate(`!!document.querySelector('#homeAgentVoice')`), 30000, 'recarga sin voz');
  await sleep(900);
  const unsupported = await voiceState();
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: noSpeech.identifier });
  check('Sin speechSynthesis el control queda deshabilitado', unsupported.disabled === true, JSON.stringify(unsupported));
  check('Sin speechSynthesis se explica en title/aria-label', /no (?:tiene|está disponible).*voz|síntesis de voz/i.test(`${unsupported.label} ${unsupported.title}`), `${unsupported.label} · ${unsupported.title}`);

  await cdp('Page.reload', {}, 60000);
  await waitFor(() => evaluate(`!!document.querySelector('#homeAgentVoice')`), 30000, 'recarga con voz');
  await sleep(900);
  const restored = await voiceState();
  check('Al restaurar speechSynthesis vuelve a estar disponible', restored.disabled === false && restored.pressed === 'true', JSON.stringify(restored));

  /* Capturas claro/oscuro y responsive del header. */
  await evaluate(`document.querySelector('#homeAgentPanel')?.scrollIntoView({ block: 'center' })`);
  await sleep(400);
  await screenshot('home-voz-claro.png');
  if (await evaluate(`!!document.querySelector('#themeSelectTop')`)) {
    await evaluate(`(() => { const select = document.querySelector('#themeSelectTop'); select.value = 'dark'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(600);
    await screenshot('home-voz-oscuro.png');
    await evaluate(`(() => { const select = document.querySelector('#themeSelectTop'); select.value = 'light'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(400);
  }

  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(600);
  await evaluate(`document.querySelector('#homeAgentPanel')?.scrollIntoView({ block: 'center' })`);
  await sleep(300);
  const mobile = await evaluate(`(() => {
    const button = document.querySelector('#homeAgentVoice');
    const rect = button?.getBoundingClientRect();
    return {
      visible: !!rect && rect.width > 20 && rect.height > 15 && rect.top >= 0 && rect.left >= 0,
      overflow: document.documentElement.scrollWidth > innerWidth + 2,
      text: button?.innerText.trim()
    };
  })()`);
  check('El control sigue visible a 390px sin desbordar', mobile.visible && !mobile.overflow, JSON.stringify(mobile));
  await screenshot('home-voz-390.png');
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
