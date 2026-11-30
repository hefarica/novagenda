/**
 * Voz global: dictado en cualquier campo largo, comandos de voz y lectura en
 * voz alta de las respuestas del asistente.
 *
 * - Botón flotante: dicta en el último campo enfocado (título de cita, rutina,
 *   captura, correo, chat, muestras de estilo…).
 * - Comandos: «nueva cita», «hoy», «captura …», «dictar correo», «aprobar»,
 *   «oficina», «documentos», «estilo», «avisos», etc.
 * - Si el navegador no soporta dictado o se deniega el micrófono, se explica.
 */
import { state, emit } from './state.js';
import { $, toast } from './core.js';
import { api } from './api.js';
import { openEventDialog } from './agenda.js';
import { captureOrQueue } from './offline.js';
import { openCompose } from './compose.js';
import { approveByVoice } from './office.js';

const STORAGE_SPEAK = 'agenda-p95.voice.speak.v1';
const Recognition = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

let initialized = false;
let lastField = null;
let recognition = null;
let listening = false;
let finalText = '';
let handled = false;
let activeAudio = null;

function speechAvailable() {
  return typeof window !== 'undefined'
    && Boolean(window.speechSynthesis)
    && typeof window.SpeechSynthesisUtterance === 'function';
}

function updateSpeakUi() {
  const enabled = state.voice.speak === true;
  const supported = speechAvailable();

  const toggle = $('#voiceSpeakToggle');
  if (toggle) toggle.checked = enabled;

  const button = $('#homeAgentVoice');
  if (button) {
    button.setAttribute('aria-pressed', String(enabled));
    button.classList.toggle('is-on', enabled);
    button.disabled = !supported;
    const label = !supported
      ? 'La voz de Jarvis no está disponible en este navegador'
      : enabled
        ? 'Desactivar voz de Jarvis (activa)'
        : 'Activar voz de Jarvis';
    button.setAttribute('aria-label', label);
    button.title = !supported
      ? 'Este navegador no tiene síntesis de voz; puedes seguir escribiendo a Jarvis.'
      : enabled
        ? 'Voz de Jarvis activa. Pulsa para desactivarla.'
        : 'Voz de Jarvis apagada. Pulsa para activarla.';
  }
}

function setSpeakEnabled(enabled, { persist = true, announce = false, announceText = '' } = {}) {
  const next = enabled === true;
  state.voice.speak = next;
  if (persist) {
    try { localStorage.setItem(STORAGE_SPEAK, next ? '1' : '0'); } catch { /* privado */ }
  }
  if (!next) stopSpeaking();
  updateSpeakUi();
  if (next && announce && speechAvailable()) speak(announceText || 'Voz de Jarvis activada.');
  return next;
}

export function initVoice() {
  if (initialized) return;
  initialized = true;

  state.voice.supported = Boolean(Recognition);
  try { state.voice.speak = localStorage.getItem(STORAGE_SPEAK) === '1'; } catch { state.voice.speak = false; }
  updateSpeakUi();

  const fab = $('#voiceFab');
  if (fab) {
    /* Evita que el botón se lleve el foco del campo que se está dictando. */
    fab.addEventListener('mousedown', (event) => event.preventDefault());
    fab.addEventListener('click', () => {
      if (listening) stopListening();
      else startListening();
    });
    if (!Recognition) {
      fab.classList.add('off');
      fab.title = 'Este navegador no soporta dictado por voz';
    }
  }

  document.addEventListener('focusin', (event) => {
    const target = event.target;
    if (!target) return;
    if (target.matches?.('input, textarea, [contenteditable="true"]')) {
      if (target.disabled || target.readOnly) return;
      if (target.type && ['checkbox', 'radio', 'range', 'color', 'file', 'submit', 'button'].includes(target.type)) return;
      lastField = target;
    }
  });

  const toggle = $('#voiceSpeakToggle');
  if (toggle) {
    toggle.addEventListener('change', () => {
      const enabled = toggle.checked;
      setSpeakEnabled(enabled, {
        persist: true,
        announce: enabled,
        announceText: 'Lectura en voz alta activada.'
      });
      if (enabled) toast('Leeré las respuestas del asistente en voz alta', 'ok');
      else toast('Lectura en voz alta desactivada', 'warn');
    });
  }

  const headerButton = $('#homeAgentVoice');
  if (headerButton) {
    headerButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!speechAvailable()) {
        toast('Este navegador no tiene síntesis de voz; puedes seguir escribiendo a Jarvis.', 'warn');
        return;
      }
      const enabled = !state.voice.speak;
      setSpeakEnabled(enabled, {
        persist: true,
        announce: enabled,
        announceText: 'Voz de Jarvis activada.'
      });
      if (!enabled) toast('Voz de Jarvis desactivada', 'warn');
    });
  }

  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_SPEAK) return;
    setSpeakEnabled(event.newValue === '1', { persist: false, announce: false });
  });

  window.addEventListener('beforeunload', () => { try { recognition?.abort(); } catch { /* ignorado */ } stopLiveDictation(); });
}

function setStatus(text, kind = '') {
  const status = $('#voiceStatus');
  if (!status) return;
  status.hidden = !text;
  status.textContent = text;
  status.className = `voice-status${kind ? ` ${kind}` : ''}`;
}

function setListening(value) {
  listening = value;
  state.voice.listening = value;
  const fab = $('#voiceFab');
  if (fab) {
    fab.classList.toggle('listening', value);
    fab.setAttribute('aria-pressed', String(value));
    fab.setAttribute('aria-label', value ? 'Detener dictado' : 'Dictado por voz');
  }
}

export function startListening() {
  if (!Recognition) {
    setStatus('Este navegador no soporta dictado por voz. Prueba Chrome o Edge.', 'bad');
    toast('Este navegador no soporta dictado por voz', 'warn');
    return;
  }
  if (listening) return;
  try { recognition?.abort(); } catch { /* ignorado */ }
  finalText = '';
  handled = false;
  recognition = new Recognition();
  recognition.lang = 'es-CO';
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    setListening(true);
    const target = lastField?.name || lastField?.placeholder || lastField?.getAttribute?.('aria-label') || '';
    setStatus(target ? `Escuchando… dictaré en «${String(target).slice(0, 40)}»` : 'Escuchando… di un comando o enfoca un campo', 'ok');
  };
  recognition.onresult = (event) => {
    let interim = '';
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      const text = result[0]?.transcript || '';
      if (result.isFinal) finalText = `${finalText} ${text}`.trim();
      else interim += text;
    }
    if (interim) setStatus(`Escuchando: ${interim.slice(0, 80)}…`, 'ok');
  };
  recognition.onerror = (event) => {
    const code = event.error || 'error';
    const messages = {
      'not-allowed': 'Permiso de micrófono denegado. Actívalo en el candado del sitio. También puedes usar el panel de Jarvis en Inicio, que graba y transcribe localmente.',
      'service-not-allowed': 'El navegador bloqueó el servicio de dictado. Usa el panel de Jarvis en Inicio para dictar con Whisper local.',
      'no-speech': 'No te escuché. Pulsa el micrófono y vuelve a hablar cerca del equipo.',
      'audio-capture': 'No encuentro un micrófono conectado. Revisa el dispositivo de entrada.',
      network: 'El reconocimiento de voz necesita conexión a internet en este navegador.',
      aborted: ''
    };
    const message = messages[code] ?? `No pude dictar (${code}). Inténtalo de nuevo.`;
    if (message) { setStatus(message, 'bad'); toast(message, 'warn'); }
    else setStatus('');
  };
  recognition.onend = () => {
    setListening(false);
    if (!handled) {
      handled = true;
      const text = finalText.trim();
      if (text) handleVoiceText(text);
      else if ($('#voiceStatus')?.textContent?.startsWith('Escuchando')) setStatus('');
    }
    recognition = null;
  };
  try {
    recognition.start();
    setStatus('Pidiendo micrófono…');
  } catch (error) {
    setListening(false);
    const message = 'No pude iniciar el micrófono. Revisa los permisos del navegador.';
    setStatus(message, 'bad');
    toast(message, 'warn');
  }
}

export function stopListening() {
  try { recognition?.stop(); } catch { /* ignorado */ }
  setListening(false);
}

let liveRecognition = null;
let liveActive = false;

export function liveDictationSupported() {
  return Boolean(Recognition);
}

export function isLiveDictationActive() {
  return liveActive;
}

/**
 * Dictado continuo para la captura de una reunión. No guarda audio: solo
 * entrega texto final e interino mientras la pestaña siga abierta.
 */
export function startLiveDictation({ onFinal, onInterim, onStatus, lang = 'es-CO' } = {}) {
  if (!Recognition) {
    onStatus?.('Este navegador no soporta captura en vivo. Usa Chrome o Edge.', 'bad');
    return false;
  }
  stopListening();
  stopLiveDictation();
  const rec = new Recognition();
  liveRecognition = rec;
  liveActive = true;
  rec.lang = String(lang || 'es-CO');
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  rec.onstart = () => {
    if (!liveActive || liveRecognition !== rec) return;
    onStatus?.('Captura en vivo activa. Habla con claridad; el audio no se guarda.', 'ok');
  };
  rec.onresult = (event) => {
    if (!liveActive || liveRecognition !== rec) return;
    let interim = '';
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      const text = result[0]?.transcript || '';
      if (result.isFinal) onFinal?.(text.trim());
      else interim += text;
    }
    if (interim) onInterim?.(interim.trim());
  };
  rec.onerror = (event) => {
    const code = event.error || 'error';
    if (code !== 'aborted') liveActive = false;
    const messages = {
      'not-allowed': 'Permiso de micrófono denegado. Actívalo en el candado del sitio.',
      'service-not-allowed': 'El navegador bloqueó el servicio de voz.',
      'audio-capture': 'No encuentro un micrófono conectado.',
      network: 'La captura en vivo necesita conexión a internet.'
    };
    onStatus?.(messages[code] || `Captura detenida (${code}).`, 'bad');
  };
  rec.onend = () => {
    if (liveActive && liveRecognition === rec) {
      setTimeout(() => {
        if (!liveActive || liveRecognition !== rec) return;
        try { rec.start(); } catch { liveActive = false; onStatus?.('Captura detenida.', 'bad'); }
      }, 250);
    } else if (liveRecognition === rec) {
      liveRecognition = null;
      onStatus?.('Captura en vivo detenida.', '');
    }
  };
  try {
    rec.start();
    return true;
  } catch {
    liveActive = false;
    liveRecognition = null;
    onStatus?.('No pude iniciar el micrófono. Revisa los permisos.', 'bad');
    return false;
  }
}

export function stopLiveDictation() {
  const rec = liveRecognition;
  liveActive = false;
  liveRecognition = null;
  try { rec?.stop(); } catch { /* ignorado */ }
}

const EDITABLE_SELECTOR = 'input, textarea, [contenteditable="true"]';

function focusFieldForDictation() {
  let field = lastField;
  if (!field || !document.contains(field) || field.disabled || field.readOnly) {
    /* Respaldo: si el navegador no emitió focusin (p. ej. ventana sin foco),
       usamos el elemento activo siempre que siga siendo un campo editable. */
    const active = document.activeElement;
    if (!active || !active.matches?.(EDITABLE_SELECTOR) || active.disabled || active.readOnly) return null;
    field = active;
  }
  /* offsetParent es null dentro de un <dialog> modal (position: fixed):
     usamos los rectángulos para saber si está realmente visible. */
  if (!field.getClientRects().length && field.type !== 'hidden') return null;
  return field;
}

function insertText(text) {
  const field = focusFieldForDictation();
  if (!field) return false;
  if (field.isContentEditable) {
    field.textContent = `${field.textContent || ''}${text}`;
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  } else {
    const start = typeof field.selectionStart === 'number' ? field.selectionStart : field.value.length;
    const end = typeof field.selectionEnd === 'number' ? field.selectionEnd : start;
    const value = field.value || '';
    field.value = `${value.slice(0, start)}${text}${value.slice(end)}`;
    const position = start + text.length;
    try { field.setSelectionRange(position, position); } catch { /* tipos sin selección */ }
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  field.focus();
  return true;
}

const COMMANDS = [
  { pattern: /^(nueva|crear|agendar|añadir|anadir)\s+(cita|reunión|reunion|evento|compromiso)/i, label: 'nueva cita', run: () => { openEventDialog({}); toast('Nueva cita por voz', 'ok'); } },
  { pattern: /^(dictar|redactar|escribir|nuevo)\s+(un\s+)?(correo|email|mensaje)/i, label: 'dictar correo', run: () => { openCompose({}); $('#composeForm')?.elements.body.focus(); } },
  { pattern: /^aprobar\b/i, label: 'aprobar', run: (text) => { emit('navigate', 'office'); approveByVoice(text); } },
  { pattern: /^(oficina|documentos|estilo|avisos|agenda|rutinas|asistente|inicio|automatizaciones|integraciones)\b/i, label: 'navegar', run: (text) => {
    const map = { oficina: 'office', documentos: 'docs', estilo: 'style', avisos: 'nudges', agenda: 'agenda', rutinas: 'routines', asistente: 'assistant', inicio: 'home', automatizaciones: 'workflows', integraciones: 'integrations' };
    const word = text.trim().toLowerCase().split(/\s+/)[0];
    emit('navigate', map[word] || 'home');
  } }
];

function handleVoiceText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return;
  const capture = /^(captura|capturar|apunta|apuntar|recuerda|recuérdame)\b[\s:,-]*(.+)$/i.exec(text);
  if (capture && capture[2]) {
    const value = capture[2].trim();
    captureOrQueue(value, { source: 'Voz' }).then((result) => {
      toast(result?.queued ? 'Guardado en la cola (sin conexión)' : 'Captura enviada al inbox', result?.queued ? 'warn' : 'ok');
    }).catch(() => toast('No pude guardar la captura', 'err'));
    return;
  }
  if (/^hoy\b/i.test(text) || /^qué tengo hoy/i.test(text)) {
    emit('navigate', 'assistant');
    emit('assistant-command', 'HOY');
    return;
  }
  for (const command of COMMANDS) {
    if (command.pattern.test(text)) {
      command.run(text);
      return;
    }
  }
  if (insertText(text)) {
    setStatus(`Texto dictado: ${text.slice(0, 60)}${text.length > 60 ? '…' : ''}`, 'ok');
    setTimeout(() => { if (!listening) setStatus(''); }, 2200);
    return;
  }
  setStatus('Dictado listo: enfoca un campo de texto y vuelve a dictar, o di un comando.', '');
  toast('Enfoca un campo para dictar o di «nueva cita», «hoy» o «captura …»', 'warn');
}

/* ------------------------------ lectura ------------------------------ */

const MONTHS = /^(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)$/i;
const UNITS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince'];
const TENS = ['', '', 'veinte', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const HUNDREDS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];

function cardinalNumber(n) {
  const value = Math.trunc(Number(n));
  if (!Number.isFinite(value) || value < 0 || value > 9999) return String(n);
  if (value < 16) return UNITS[value];
  if (value < 20) return `dieci${UNITS[value - 10]}`;
  if (value < 30) return ({ 22: 'veintidós', 23: 'veintitrés', 26: 'veintiséis' })[value] || (value === 20 ? 'veinte' : `veinti${UNITS[value - 20]}`);
  if (value < 100) {
    const tens = Math.floor(value / 10);
    const rest = value % 10;
    return rest ? `${TENS[tens]} y ${UNITS[rest]}` : TENS[tens];
  }
  if (value === 100) return 'cien';
  if (value < 1000) {
    const hundreds = Math.floor(value / 100);
    const rest = value % 100;
    return `${HUNDREDS[hundreds]}${rest ? ` ${cardinalNumber(rest)}` : ''}`;
  }
  const thousands = Math.floor(value / 1000);
  const rest = value % 1000;
  const prefix = thousands === 1 ? 'mil' : `${cardinalNumber(thousands)} mil`;
  return rest ? `${prefix} ${cardinalNumber(rest)}` : prefix;
}

function normalizeSpeechText(text) {
  let value = String(text || '');
  value = value.replace(/\b(\d{1,2})\s+de\s+([a-záéíóúñ]+)(?=\s+de\s+\d{4}|\b)/gi, (match, day, month) => {
    return MONTHS.test(month) ? `${Number(day) === 1 ? 'primero' : cardinalNumber(day)} de ${month}` : match;
  });
  value = value.replace(/\b(?:19|20)\d{2}\b/g, (year) => cardinalNumber(year));
  value = value.replace(/\b\d{1,3}(?:[.,]\d{3})+\b/g, (number) => cardinalNumber(number.replace(/[.,]/g, '')));
  value = value.replace(/\b(\d+),(\d+)\b/g, '$1 coma $2');
  value = value.replace(/\b(\d{1,3})\s*%/g, (match, number) => `${cardinalNumber(number)} por ciento`);
  value = value.replace(/(^|[^\w-])(\d{1,4})(?=$|[^\w-])/g, (match, before, number) => `${before}${cardinalNumber(number)}`);
  return value;
}

function cleanForSpeech(text) {
  const raw = normalizeSpeechText(String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_#>`]/g, ' ')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim());
  return raw;
}

function splitSpeech(text) {
  const value = String(text || '').trim();
  if (!value) return [];
  const parts = value.match(/[^.!?…;]+[.!?…;]*/g) || [value];
  const out = [];
  let pending = '';
  for (const part of parts) {
    const piece = part.trim();
    if (!piece) continue;
    pending = pending ? `${pending} ${piece}` : piece;
    if (/[.!?…;]$/.test(pending) && pending.length >= 12) {
      out.push(pending);
      pending = '';
    }
  }
  if (pending) out.push(pending);
  return out;
}

function pauseFor(text) {
  const tail = String(text || '').trimEnd().slice(-1);
  if (tail === '?' || tail === '!') return 580;
  if (tail === '.') return 520;
  if (tail === ';') return 300;
  return 0;
}

function browserVoice() {
  if (!speechAvailable()) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  let selected = 'system:auto';
  try { selected = localStorage.getItem('agenda-p95.voice.id.v1') || selected; } catch { /* privado */ }
  if (selected.startsWith('system:') && selected !== 'system:auto') {
    const uri = selected.slice(7);
    return voices.find((voice) => voice.voiceURI === uri || voice.name === uri) || null;
  }
  return voices.find((voice) => /^es[-_]CO/i.test(voice.lang))
    || voices.find((voice) => /^es[-_]419/i.test(voice.lang))
    || voices.find((voice) => /^es\b/i.test(voice.lang))
    || null;
}

export function getVoicePreference() {
  try { return localStorage.getItem('agenda-p95.voice.id.v1') || 'system:auto'; } catch { return 'system:auto'; }
}

export function setVoicePreference(id) {
  const value = String(id || 'system:auto');
  try { localStorage.setItem('agenda-p95.voice.id.v1', value); } catch { /* privado */ }
}

function speakBrowser(text, { onEnd } = {}) {
  if (!speechAvailable()) { onEnd?.(false); return; }
  const chunks = splitSpeech(text);
  if (!chunks.length) { onEnd?.(false); return; }
  window.speechSynthesis.cancel();
  const voice = browserVoice();
  let index = 0;
  const next = () => {
    if (index >= chunks.length) { onEnd?.(true); return; }
    const chunk = chunks[index++];
    const utterance = new SpeechSynthesisUtterance(chunk);
    utterance.lang = 'es-CO';
    utterance.rate = 1.02;
    utterance.pitch = 1;
    if (voice) utterance.voice = voice;
    utterance.onend = () => {
      const pause = pauseFor(chunk);
      if (pause > 0) setTimeout(next, pause);
      else next();
    };
    utterance.onerror = () => onEnd?.(false);
    window.speechSynthesis.speak(utterance);
  };
  next();
}

async function speakCloud(text, voiceId) {
  const response = await api.post('/api/voices/tts', { text, voiceId }, { timeoutMs: 60000 });
  if (!response?.audio) throw new Error('Sin audio');
  const audio = new Audio(`data:${response.mime || 'audio/mpeg'};base64,${response.audio}`);
  activeAudio = audio;
  return await new Promise((resolve, reject) => {
    audio.onended = () => { if (activeAudio === audio) activeAudio = null; resolve(true); };
    audio.onerror = () => { if (activeAudio === audio) activeAudio = null; reject(new Error('No se pudo reproducir')); };
    audio.play().catch(reject);
  });
}

export function speak(text) {
  if (!state.voice.speak) return;
  const clean = cleanForSpeech(text);
  if (!clean) return;
  const selected = getVoicePreference();
  if (selected.startsWith('el:')) {
    speakCloud(clean, selected).catch(() => speakBrowser(clean));
    return;
  }
  speakBrowser(clean);
}

export function stopSpeaking() {
  try { window.speechSynthesis?.cancel(); } catch { /* ignorado */ }
  try { if (activeAudio) { activeAudio.pause(); activeAudio = null; } } catch { /* ignorado */ }
}

/**
 * Variante que espera al final de la locución. La conversación fluida la usa
 * para no reactivar el micrófono mientras Jarvis está hablando.
 * `force` permite hablar en el modo Conversar aunque el toggle global esté
 * apagado; el botón Silenciar de la conversación sigue teniendo prioridad.
 */
export function speakAsync(text, { force = false, timeoutMs = 15000 } = {}) {
  if (!force && !state.voice.speak) return Promise.resolve(false);
  const clean = cleanForSpeech(text);
  if (!clean) return Promise.resolve(false);
  const selected = getVoicePreference();
  if (selected.startsWith('el:')) {
    return Promise.race([
      speakCloud(clean, selected).then(() => true).catch(() => false),
      new Promise((resolve) => setTimeout(() => resolve(false), Math.max(5000, timeoutMs)))
    ]).then((ok) => ok || (speechAvailable() ? speakBrowserAsync(clean, timeoutMs) : false));
  }
  if (!speechAvailable()) return Promise.resolve(false);
  return speakBrowserAsync(clean, timeoutMs);
}

function speakBrowserAsync(clean, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), Math.max(2000, timeoutMs));
    try {
      speakBrowser(clean, { onEnd: finish });
    } catch {
      finish(false);
    }
  });
}

export function voiceSupported() {
  return Boolean(Recognition);
}
