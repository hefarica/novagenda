/**
 * Verificación del rebranding NOVAGENDA (t55).
 *
 * Uso: node scripts/verify-novagenda-brand.mjs http://127.0.0.1:PUERTO_TEMPORAL
 * Capturas en docs/capturas/novagenda-*.png.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_APP = (process.argv[2] || '').replace(/\/$/, '');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = Number(process.env.CDP_PORT) || 9510 + Math.floor(Math.random() * 50);
const CAPTURES = join(process.cwd(), 'docs', 'capturas');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
let failures = 0;
const exceptions = [];
const consoleErrors = [];

if (!URL_APP) {
  console.error('Uso: node scripts/verify-novagenda-brand.mjs http://127.0.0.1:PUERTO_TEMPORAL');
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

async function waitFor(fn, timeout = 25000, label = 'espera') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const value = await fn(); if (value) return value; } catch { /* sigue */ }
    await sleep(250);
  }
  throw new Error(`Timeout: ${label}`);
}

mkdirSync(CAPTURES, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'agenda-brand-'));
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
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('agenda-p95.onboarding.v1', '1');
        localStorage.setItem('agenda-p95.tutorial.v1', JSON.stringify({ status: 'dismissed' }));
        localStorage.setItem('agenda-p95.theme.v1', 'light');
      } catch (error) {}
    })();`
  });

  await cdp('Page.navigate', { url: `${URL_APP}/#home` }, 120000);
  await sleep(1500);
  await cdp('Page.navigate', { url: `${URL_APP}/#home` }, 120000);
  await waitFor(() => evaluate(`document.querySelector('#p95Value')?.textContent.trim() !== '—' && !/Cargando/.test(document.querySelector('#todayLabel')?.textContent || '')`), 30000, 'datos de Inicio');
  await sleep(900);

  const branding = await evaluate(`(() => {
    const brand = document.querySelector('.brand-head');
    const logo = brand?.querySelector('.brand-mark img');
    const drawerLogo = document.querySelector('.brand-lockup img');
    const authLogo = document.querySelector('.auth-logo');
    const favicon = document.querySelector('link[rel="icon"]');
    const apple = document.querySelector('link[rel="apple-touch-icon"]');
    const before = getComputedStyle(document.querySelector('#view-home'), '::before');
    return {
      title: document.title,
      description: document.querySelector('meta[name="description"]')?.content || '',
      appName: document.querySelector('meta[name="application-name"]')?.content || '',
      brandLabel: brand?.getAttribute('aria-label') || '',
      logoLoaded: !!logo && logo.complete && logo.naturalWidth > 0,
      logoSrc: logo?.getAttribute('src') || '',
      wordmark: brand?.querySelector('.brand-wordmark')?.innerText || '',
      tagline: brand?.querySelector('.brand-tagline')?.innerText || '',
      drawerLoaded: !!drawerLogo && drawerLogo.complete && drawerLogo.naturalWidth > 0,
      authLoaded: !!authLogo && authLogo.complete && authLogo.naturalWidth > 0,
      authSrc: authLogo?.getAttribute('src') || '',
      favicon: favicon?.getAttribute('href') || '',
      apple: apple?.getAttribute('href') || '',
      themeColor: document.querySelector('#metaThemeColor')?.content || '',
      waves: before.backgroundImage,
      waveAnimation: before.animationName,
      bodyHasOldBrand: /Agenda Copilot|Agenda P95/.test(document.body.innerText),
      hasP95Method: /Índice P95/.test(document.body.innerText),
      p95Value: document.querySelector('#p95Value')?.textContent || ''
    };
  })()`);
  check('Título NOVAGENDA', branding.title === 'NOVAGENDA · Tu nueva forma de organizarte', branding.title);
  check('Descripción y application-name de marca', /NOVAGENDA/.test(branding.description) && branding.appName === 'NOVAGENDA', `${branding.description} · ${branding.appName}`);
  check('Lockup de cabecera: mark + wordmark + tagline', branding.logoLoaded && /novagenda-mark\.svg/.test(branding.logoSrc) && branding.wordmark.replace(/\s+/g, '') === 'NOVAGENDA' && /TU NUEVA FORMA DE ORGANIZARTE/i.test(branding.tagline) && /NOVAGENDA/.test(branding.brandLabel), `${branding.logoSrc} · ${branding.wordmark} · ${branding.brandLabel}`);
  check('Logo del menú cargado', branding.drawerLoaded && /novagenda-logo\.svg/.test(await evaluate(`document.querySelector('.brand-lockup img')?.getAttribute('src') || ''`)));
  check('Login con logo animado cargado', branding.authLoaded && /novagenda-logo-animated\.svg/.test(branding.authSrc), branding.authSrc);
  check('Favicon y apple-touch-icon NOVAGENDA', /novagenda-mark\.svg/.test(branding.favicon) && /apple-touch-icon\.png/.test(branding.apple), `${branding.favicon} · ${branding.apple}`);
  check('Color de tema de marca', ['#FFFFFF', '#04101F'].includes(branding.themeColor), branding.themeColor);
  check('Fondo de marca en Inicio (claro)', (/radial-gradient/.test(branding.waves) || /novagenda-cover\.svg/.test(branding.waves)) && ['ngWaves', 'ngWavesLight'].includes(branding.waveAnimation), `${branding.waveAnimation}`);
  check('El nombre antiguo no aparece en la UI', !branding.bodyHasOldBrand);
  check('El método Índice P95 se conserva', branding.hasP95Method && branding.p95Value && branding.p95Value !== '—', branding.p95Value);

  const manifest = await fetch(`${URL_APP}/manifest.webmanifest`).then((response) => response.json());
  const iconPaths = (manifest.icons || []).map((icon) => icon.src);
  check('Manifest con nombre y tema NOVAGENDA', manifest.name === 'NOVAGENDA' && manifest.short_name === 'NOVAGENDA' && manifest.theme_color === '#04101F', `${manifest.name} · ${manifest.short_name}`);
  check('Manifest usa los nuevos iconos', iconPaths.includes('/assets/novagenda-192.png') && iconPaths.includes('/assets/novagenda-512.png') && iconPaths.some((path) => /maskable/.test(path)), iconPaths.join(', '));
  const manifestIconsOk = await evaluate(`Promise.all(${JSON.stringify(iconPaths)}.map((src) => fetch(src).then((r) => r.ok).catch(() => false)))`);
  check('Todos los iconos del manifest responden', Array.isArray(manifestIconsOk) && manifestIconsOk.every(Boolean));

  const animated = await evaluate(`fetch('/assets/novagenda-logo-animated.svg').then((r) => r.text())`);
  check('El SVG animado incluye trazo, estrella y reduced-motion', /@keyframes ngDraw/.test(animated) && /ngStarTurn/.test(animated) && /prefers-reduced-motion/.test(animated));

  await screenshot('novagenda-home.png');

  await evaluate(`(() => { const select = document.querySelector('#themeSelectTop'); select.value = 'dark'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(500);
  check('Tema oscuro conserva las ondas de marca', await evaluate(`getComputedStyle(document.querySelector('#view-home'), '::before').backgroundImage.includes('novagenda-cover.svg') && getComputedStyle(document.querySelector('#view-home'), '::before').animationName === 'ngWaves'`));
  check('Color de tema oscuro de marca', await evaluate(`document.querySelector('#metaThemeColor')?.content === '#04101F'`), await evaluate(`document.querySelector('#metaThemeColor')?.content || ''`));
  await screenshot('novagenda-home-oscuro.png');
  await evaluate(`(() => { const select = document.querySelector('#themeSelectTop'); select.value = 'light'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(400);

  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(400);
  check('prefers-reduced-motion detiene la animación de ondas', await evaluate(`getComputedStyle(document.querySelector('#view-home'), '::before').animationName === 'none'`));
  await cdp('Emulation.setEmulatedMedia', { features: [] });

  await evaluate(`(() => { const gate = document.querySelector('#authGate'); gate.hidden = false; const form = document.querySelector('#loginForm'); if (form) form.hidden = false; })()`);
  await sleep(400);
  check('El login usa el logo NOVAGENDA', await evaluate(`(() => { const logo = document.querySelector('.auth-logo'); return !!logo && logo.complete && logo.naturalWidth > 0; })()`));
  await screenshot('novagenda-login.png');
  await evaluate(`(() => { document.querySelector('#authGate').hidden = true; })()`);

  copyFileSync('public/assets/novagenda-logo.png', join(CAPTURES, 'novagenda-logo.png'));

  /* Archivos PNG: dimensiones reales leídas de la cabecera PNG. */
  const pngSize = (file) => {
    const buffer = readFileSync(file);
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  };
  const sizes = {
    'novagenda-192.png': pngSize('public/assets/novagenda-192.png'),
    'novagenda-512.png': pngSize('public/assets/novagenda-512.png'),
    'novagenda-maskable-512.png': pngSize('public/assets/novagenda-maskable-512.png'),
    'apple-touch-icon.png': pngSize('public/assets/apple-touch-icon.png')
  };
  check('PNG de iconos con dimensiones correctas', sizes['novagenda-192.png'].width === 192 && sizes['novagenda-512.png'].width === 512 && sizes['novagenda-maskable-512.png'].width === 512 && sizes['apple-touch-icon.png'].width === 180, JSON.stringify(sizes));

  const health = await fetch(`${URL_APP}/api/health`).then((response) => response.json());
  const bootstrap = await fetch(`${URL_APP}/api/bootstrap`).then((response) => response.json());
  check('Health y bootstrap siguen respondiendo', health.ok === true && bootstrap.ok !== false && Array.isArray(bootstrap.days || bootstrap.agenda || bootstrap.events || []), `routes=${health.routes}`);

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
