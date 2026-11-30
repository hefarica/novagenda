/**
 * Watchdog local de NOVAGENDA.
 *
 * - Comprueba /api/health cada 5 s.
 * - Si no hay listener en 3000, arranca start.mjs.
 * - Si el puerto está tomado pero la salud falla 3 veces, reinicia el proceso
 *   que escucha (sólo Windows) con cuidado y deja evidencia en logs.
 * - No se auto-mata si ya hay otro watchdog.
 *
 * Uso:
 *   node scripts/watchdog.mjs
 *   node scripts/watchdog.mjs --once
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 3000);
const HEALTH = `http://127.0.0.1:${PORT}/api/health`;
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'watchdog.log');
const PID_FILE = path.join(LOG_DIR, 'watchdog.pid');
const ONCE = process.argv.includes('--once');
const INTERVAL = 5000;
const MAX_BACKOFF = 30000;

fs.mkdirSync(LOG_DIR, { recursive: true });
function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* sin permisos */ }
  console.log(line.trim());
}

function alreadyRunning() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8'));
    if (!pid || pid === process.pid) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}
if (alreadyRunning()) {
  log('watchdog ya está activo; salgo');
  process.exit(0);
}
fs.writeFileSync(PID_FILE, String(process.pid));

async function healthy() {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(HEALTH, { signal: controller.signal, cache: 'no-store' });
    clearTimeout(timeout);
    if (!res.ok) return false;
    const body = await res.json();
    return body?.ok === true;
  } catch { return false; }
}

function listeningPid() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)`],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    return out ? Number(out) : null;
  } catch { return null; }
}

function killListener(pid) {
  if (!pid) return false;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    log(`proceso ${pid} del puerto ${PORT} reiniciado por watchdog`);
    return true;
  } catch (error) {
    log(`no pude reiniciar pid ${pid}: ${error.message}`);
    return false;
  }
}

let child = null;
let nextStartAt = 0;
let unhealthySince = 0;

function startApp() {
  if (child && !child.killed) return;
  const out = fs.openSync(path.join(LOG_DIR, 'watchdog-app.out.log'), 'a');
  const err = fs.openSync(path.join(LOG_DIR, 'watchdog-app.err.log'), 'a');
  child = spawn(process.execPath, ['start.mjs', '--no-open'], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', out, err],
    env: { ...process.env, NO_OPEN: '1' }
  });
  child.on('exit', (code, signal) => {
    log(`app terminó code=${code} signal=${signal || '-'}`);
    child = null;
    nextStartAt = Date.now() + Math.min(MAX_BACKOFF, 3000);
  });
  log(`app iniciada pid=${child.pid}`);
}

async function tick() {
  if (await healthy()) {
    unhealthySince = 0;
    return;
  }
  if (!unhealthySince) unhealthySince = Date.now();
  const pid = listeningPid();
  if (!pid) {
    if (Date.now() >= nextStartAt) startApp();
    else log('puerto libre; esperando backoff antes de arrancar');
    return;
  }
  // Hay listener pero no responde: dar margen y luego reiniciar.
  if (Date.now() - unhealthySince > 15000) {
    log(`health falla con listener ${pid}; reiniciando`);
    killListener(pid);
    unhealthySince = 0;
    nextStartAt = Date.now() + 1500;
  } else {
    log(`listener ${pid} presente pero /api/health no responde; esperando margen`);
  }
}

log(`watchdog pid=${process.pid} puerto=${PORT} root=${ROOT}`);
if (ONCE) {
  await tick();
  fs.rmSync(PID_FILE, { force: true });
  process.exit(0);
}
await tick();
setInterval(() => { tick().catch((error) => log(`error tick: ${error.message}`)); }, INTERVAL);


