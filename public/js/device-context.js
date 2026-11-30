/**
 * Contexto de dispositivo en la barra superior:
 * hora con segundos, ubicación aproximada y clima actual.
 *
 * Privacidad: la geolocalización solo se solicita cuando el Owner pulsa el
 * control. No se envía al servidor de NOVAGENDA; se usa en el navegador para
 * Open-Meteo (clima) y BigDataCloud (nombre aproximado de la ciudad).
 */
const STORAGE_KEY = 'novagenda.deviceContext.v1';
const WEATHER_MS = 15 * 60_000;

const state = {
  root: null,
  timer: null,
  weatherTimer: null,
  geo: null,
  place: '',
  weather: null,
  busy: false
};

function readPrefs() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch { return {}; }
}
function savePrefs(patch) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readPrefs(), ...patch })); } catch { /* privado */ }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function timeNow() {
  try {
    return new Intl.DateTimeFormat('es-CO', {
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Bogota'
    }).format(new Date());
  } catch {
    return new Date().toLocaleTimeString('es-CO', { hour12: false });
  }
}

function weatherText(code) {
  const map = {
    0: 'despejado', 1: 'mayormente despejado', 2: 'parcialmente nublado', 3: 'nublado',
    45: 'niebla', 48: 'niebla helada', 51: 'llovizna ligera', 53: 'llovizna', 55: 'llovizna fuerte',
    56: 'llovizna helada', 57: 'llovizna helada', 61: 'lluvia ligera', 63: 'lluvia', 65: 'lluvia fuerte',
    66: 'lluvia helada', 67: 'lluvia helada', 71: 'nieve ligera', 73: 'nieve', 75: 'nieve fuerte',
    77: 'granos de nieve', 80: 'chubascos', 81: 'chubascos', 82: 'chubascos fuertes',
    85: 'chubascos de nieve', 86: 'chubascos de nieve', 95: 'tormenta', 96: 'tormenta con granizo',
    99: 'tormenta con granizo'
  };
  return map[Number(code)] || 'sin dato';
}

function render() {
  if (!state.root) return;
  const time = el('span', 'dc-time', timeNow());
  const parts = [time];
  if (state.place) {
    const place = el('span', 'dc-place', state.place);
    place.title = state.geo ? `${state.geo.latitude.toFixed(3)}, ${state.geo.longitude.toFixed(3)} · ubicación aproximada` : 'Ubicación aproximada';
    parts.push(el('span', 'dc-sep', '·'), place);
  } else {
    const button = el('button', 'dc-activate', state.busy ? 'Ubicando…' : 'Activar ubicación');
    button.type = 'button';
    button.disabled = state.busy;
    button.title = 'Permite la ubicación aproximada para mostrar clima y ciudad. Puedes desactivarla cuando quieras.';
    button.addEventListener('click', () => locate(true));
    parts.push(el('span', 'dc-sep', '·'), button);
  }
  if (state.weather) {
    parts.push(el('span', 'dc-sep', '·'), el('span', 'dc-weather', `${state.weather.temp}°C · ${state.weather.label}`));
  } else if (state.place) {
    parts.push(el('span', 'dc-sep', '·'), el('span', 'dc-weather muted', 'clima sin datos'));
  }
  state.root.replaceChildren(...parts);
  state.root.title = 'Hora local, ubicación aproximada y clima. La ubicación solo se usa si la autorizas.';
}

async function reversePlace(geo) {
  try {
    const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${geo.latitude}&longitude=${geo.longitude}&localityLanguage=es`;
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    if (!response.ok) return '';
    const json = await response.json();
    return json.city || json.locality || json.principalSubdivision || '';
  } catch {
    return '';
  }
}

async function loadWeather(geo) {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${geo.latitude}&longitude=${geo.longitude}&current=temperature_2m,weather_code&timezone=auto`;
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error('weather');
    const json = await response.json();
    const temp = Number(json?.current?.temperature_2m);
    if (!Number.isFinite(temp)) throw new Error('temp');
    state.weather = { temp: Math.round(temp), label: weatherText(json.current.weather_code) };
  } catch {
    state.weather = null;
  }
  render();
}

function locate(interactive = false) {
  if (!navigator.geolocation) {
    if (interactive) alert('Este dispositivo o navegador no permite ubicación.');
    return;
  }
  if (state.busy) return;
  state.busy = true;
  render();
  navigator.geolocation.getCurrentPosition(async (position) => {
    state.geo = {
      latitude: Number(position.coords.latitude.toFixed(4)),
      longitude: Number(position.coords.longitude.toFixed(4))
    };
    state.busy = false;
    state.place = await reversePlace(state.geo);
    if (!state.place) state.place = 'Ubicación aproximada';
    savePrefs({ enabled: true, place: state.place, at: Date.now() });
    await loadWeather(state.geo);
    clearInterval(state.weatherTimer);
    state.weatherTimer = setInterval(() => { if (state.geo) loadWeather(state.geo); }, WEATHER_MS);
  }, (error) => {
    state.busy = false;
    if (interactive) {
      state.place = '';
      alert(error?.code === 1
        ? 'Ubicación no autorizada. Puedes habilitarla desde el candado del navegador.'
        : 'No pude obtener la ubicación. El reloj sigue funcionando.');
    }
    render();
  }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 10 * 60_000 });
}

function init() {
  const anchor = document.querySelector('#todayLabel');
  if (!anchor || document.querySelector('#deviceContext')) return;
  state.root = el('span', 'device-context');
  state.root.id = 'deviceContext';
  anchor.insertAdjacentElement('afterend', state.root);
  render();
  state.timer = setInterval(render, 1000);
  const prefs = readPrefs();
  state.place = prefs.place || '';
  render();
  if (prefs.enabled) {
    // La preferencia existe; el navegador decidirá si aún permite la ubicación.
    setTimeout(() => locate(false), 900);
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
