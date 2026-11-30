/**
 * Panel de voz del Inicio: habla o escribe con Jarvis.
 *
 * El micrófono no usa el dictado del navegador: graba con MediaRecorder y manda
 * el audio al transcriptor local de la app (Whisper). Así funciona también
 * cuando Chrome bloquea SpeechRecognition con "not-allowed".
 */
import { api } from './api.js';
import { $, esc, toast } from './core.js';
import { refreshAll } from './data.js';
import { speak, speakAsync, stopSpeaking } from './voice.js';

let initialized = false;
let sending = false;
let recorder = null;
let chunks = [];
let stream = null;
let recording = false;
let startedAt = 0;
let tick = null;
let maxTimer = null;

/* Conversación fluida (t64). Solo se activa con una acción explícita. */
let convoActive = false;
let convoState = 'paused';
let convoMuted = false;
let convoRecognition = null;
let convoToken = 0;
let realtimeClient = null;
let realtimeReply = '';
let realtimeStarting = false;
let convoThinking = false;
let convoSpeaking = false;
let convoRestartTimer = null;
let convoStopAfterReply = false;
let convoPendingNavigation = false;
let convoLastFinal = '';
let convoLastFinalAt = 0;
let convoSpeechAbort = null;

function panel() { return $('#homeAgentPanel'); }
function input() { return $('#homeAgentInput'); }
function log() { return $('#homeAgentLog'); }
function status(text, kind = '') {
  const el = $('#homeAgentStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = `home-agent-status${kind ? ` ${kind}` : ''}`;
  el.hidden = !text;
}

function addMessage(role, text) {
  const box = log();
  if (!box) return;
  box.querySelector('.ha-empty')?.remove();
  const row = document.createElement('div');
  row.className = `ha-msg ${role}`;
  const bubble = document.createElement('p');
  bubble.textContent = text;
  row.appendChild(bubble);
  box.appendChild(row);
  while (box.querySelectorAll('.ha-msg').length > 8) box.querySelector('.ha-msg')?.remove();
  box.scrollTop = box.scrollHeight;
}

function setBusy(button, value, label) {
  if (!button) return;
  button.disabled = value;
  button.classList.toggle('busy', value);
  if (label) button.setAttribute('aria-label', label);
}

function humanError(error) {
  if (!error) return 'No se pudo completar la petición.';
  if (error.name === 'NotAllowedError' || /not-allowed|Permission denied/i.test(error.message || '')) {
    return 'Micrófono bloqueado. Abre el candado de la barra de direcciones → Micrófono → Permitir, recarga y vuelve a intentar.';
  }
  if (error.name === 'NotFoundError' || /Requested device not found/i.test(error.message || '')) {
    return 'No encuentro un micrófono conectado. Conecta uno y vuelve a intentar.';
  }
  if (error.name === 'NotReadableError') {
    return 'El micrófono está ocupado por otra aplicación. Ciérrala y vuelve a intentar.';
  }
  if (error.code === 'AUDIO_NO_SPEECH') return 'No te escuché. Acércate al micrófono y vuelve a intentar.';
  if (error.code === 'AUDIO_TOO_LONG') return 'La nota es demasiado larga (máximo 60 segundos).';
  return error.message || 'No se pudo procesar el audio.';
}

async function blobToBase64(blob) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('No se pudo leer el audio.'));
    reader.readAsDataURL(blob);
  });
  return String(dataUrl).split(',')[1] || '';
}

function stopStream() {
  try { stream?.getTracks().forEach((track) => track.stop()); } catch { /* nada */ }
  stream = null;
}

function clearRecordingUi() {
  recording = false;
  if (tick) clearInterval(tick);
  if (maxTimer) clearTimeout(maxTimer);
  tick = null;
  maxTimer = null;
  const button = $('#homeAgentMic');
  button?.classList.remove('recording');
  button?.setAttribute('aria-pressed', 'false');
  button?.setAttribute('aria-label', 'Hablar con Jarvis');
}

async function transcribe(blob, durationSec) {
  status('Transcribiendo con Whisper local…', 'busy');
  try {
    const audio = await blobToBase64(blob);
    if (!audio) throw new Error('No se pudo leer el audio grabado.');
    const result = await api.post('/api/voice/transcribe', {
      audio,
      mimeType: blob.type || 'audio/webm',
      durationSec
    }, { timeoutMs: 60000 });
    const text = String(result?.text || '').trim();
    if (!text) throw new Error('No se detectó voz en el audio.');
    const field = input();
    if (field) field.value = text;
    addMessage('user', text);
    status('Te escuché. Jarvis está respondiendo…', 'ok');
    await send(text, { fromVoice: true });
  } catch (error) {
    status(humanError(error), 'bad');
    toast(humanError(error), 'warn');
  }
}

async function stopRecording() {
  if (!recording || !recorder) return;
  const durationSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
  status('Procesando la nota de voz…', 'busy');
  const stopped = new Promise((resolve) => {
    recorder.addEventListener('stop', resolve, { once: true });
  });
  try { recorder.stop(); } catch { /* ya paró */ }
  await stopped;
  const type = recorder.mimeType || chunks[0]?.type || 'audio/webm';
  const blob = new Blob(chunks, { type });
  chunks = [];
  clearRecordingUi();
  stopStream();
  if (blob.size < 700) {
    status('La grabación quedó muy corta. Toca el micrófono y habla un poco más.', 'warn');
    return;
  }
  recorder = null;
  await transcribe(blob, durationSec);
}

async function startRecording() {
  if (recording) return stopRecording();
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    status('Este navegador no permite grabar audio. Usa Chrome o Edge actualizado.', 'bad');
    return;
  }
  const button = $('#homeAgentMic');
  setBusy(button, true, 'Preparando micrófono');
  status('Pidiendo permiso al micrófono…', 'busy');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    const types = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4'];
    const mimeType = types.find((type) => MediaRecorder.isTypeSupported?.(type)) || '';
    recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    chunks = [];
    recorder.addEventListener('dataavailable', (event) => { if (event.data?.size) chunks.push(event.data); });
    recorder.addEventListener('error', (event) => {
      clearRecordingUi();
      stopStream();
      status(`Error al grabar: ${event.error?.message || 'desconocido'}`, 'bad');
    });
    recorder.start(250);
    recording = true;
    startedAt = Date.now();
    button?.classList.add('recording');
    button?.setAttribute('aria-pressed', 'true');
    button?.setAttribute('aria-label', 'Detener y transcribir');
    const paint = () => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      status(`Grabando ${seconds}s · toca el micrófono para terminar`, 'recording');
    };
    paint();
    tick = setInterval(paint, 500);
    maxTimer = setTimeout(() => { if (recording) stopRecording(); }, 60_000);
  } catch (error) {
    clearRecordingUi();
    stopStream();
    status(humanError(error), 'bad');
    toast(humanError(error), 'warn');
  } finally {
    setBusy(button, false, recording ? 'Detener y transcribir' : 'Hablar con Jarvis');
  }
}

/* ------------------------- conversación fluida ------------------------- */

function foldText(value) {
  return String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function recognitionCtor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function currentView() {
  const active = document.querySelector('.view.active');
  return active?.id?.startsWith('view-') ? active.id.slice(5) : 'home';
}

function setConvoState(state, hint = '') {
  convoState = state;
  const labels = { listening: 'Escuchando', thinking: 'Pensando', speaking: 'Hablando', paused: 'En pausa', fallback: 'Sin conversación continua' };
  const defaults = {
    listening: 'Habla cuando quieras; al terminar tu frase Jarvis responde.',
    thinking: 'Jarvis está preparando la respuesta.',
    speaking: 'Jarvis está hablando. El micrófono está en pausa para no escucharse a sí mismo.',
    paused: 'Toca «Conversar» para hablar sin usar las manos.',
    fallback: 'Este navegador no permite conversación continua. Usa el micrófono 🎙 para una frase por pulsación.'
  };
  const bar = $('#homeAgentConvoBar');
  if (bar) {
    bar.className = `ha-convo-bar ${state}`;
    bar.dataset.state = state;
  }
  const label = $('#homeAgentConvoState');
  if (label) label.textContent = labels[state] || labels.paused;
  const hintEl = $('#homeAgentConvoHint');
  if (hintEl) hintEl.textContent = hint || defaults[state] || '';
  const button = $('#homeAgentConverse');
  if (button) {
    button.setAttribute('aria-pressed', String(convoActive));
    button.classList.toggle('active', convoActive);
    button.setAttribute('aria-label', convoActive ? 'Terminar conversación por voz' : 'Iniciar conversación por voz con Jarvis');
    button.title = convoActive ? 'Terminar conversación por voz' : 'Conversar por voz con Jarvis';
  }
  const mute = $('#homeAgentConvoMute');
  if (mute) {
    mute.disabled = !convoActive;
    mute.textContent = convoMuted ? 'Activar voz' : 'Silenciar';
    mute.setAttribute('aria-pressed', String(convoMuted));
  }
  const stop = $('#homeAgentConvoStop');
  if (stop) stop.disabled = !convoActive;
}

function clearConvoRestart() {
  if (convoRestartTimer) clearTimeout(convoRestartTimer);
  convoRestartTimer = null;
}

function abortConvoRecognition() {
  clearConvoRestart();
  const rec = convoRecognition;
  convoRecognition = null;
  if (!rec) return;
  rec.onstart = null;
  rec.onresult = null;
  rec.onerror = null;
  rec.onend = null;
  try { rec.abort?.(); } catch { /* algunos mocks no exponen abort */ }
  if (typeof rec.abort !== 'function') {
    try { rec.stop?.(); } catch { /* nada */ }
  }
}

function scheduleConvoRestart(delay = 300) {
  clearConvoRestart();
  if (!convoActive) return;
  convoRestartTimer = setTimeout(() => {
    convoRestartTimer = null;
    if (convoActive && !convoThinking && !convoSpeaking) startConvoRecognition(convoToken);
  }, Math.max(120, delay));
}

function startConvoRecognition(token) {
  if (!convoActive || token !== convoToken || convoThinking || convoSpeaking) return;
  const Ctor = recognitionCtor();
  if (!Ctor) {
    setConvoState('fallback');
    status('Sin conversación continua. Usa el micrófono para una frase por pulsación.', 'warn');
    return;
  }
  abortConvoRecognition();
  let rec = null;
  try {
    rec = new Ctor();
    rec.lang = 'es-CO';
    rec.continuous = true;
    rec.interimResults = false;
    rec.maxAlternatives = 1;
  } catch {
    setConvoState('fallback');
    status('No pude iniciar el reconocimiento de voz de este navegador.', 'bad');
    return;
  }
  convoRecognition = rec;
  let handled = false;
  rec.onstart = () => {
    if (convoActive && token === convoToken && !convoThinking && !convoSpeaking) setConvoState('listening');
  };
  rec.onresult = (event) => {
    if (!convoActive || token !== convoToken || handled) return;
    let text = '';
    const results = event?.results || [];
    for (let index = event?.resultIndex || 0; index < results.length; index += 1) {
      const result = results[index];
      if (result?.isFinal) text += String(result[0]?.transcript || '');
    }
    text = text.trim();
    if (!text) return;
    handled = true;
    handleConversationText(text, token).catch((error) => {
      status(humanError(error), 'bad');
    });
  };
  rec.onerror = (event) => {
    if (!convoActive || token !== convoToken) return;
    const code = String(event?.error || '');
    if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
      stopConversation(code === 'audio-capture' ? 'No encuentro un micrófono disponible.' : 'Permiso de micrófono denegado. Actívalo en el candado del navegador.');
      return;
    }
    if (code === 'aborted') return;
    if (code === 'no-speech' || code === 'network') {
      setConvoState('listening', code === 'no-speech' ? 'No te escuché; sigo escuchando.' : 'La red falló; reintentando el micrófono.');
      scheduleConvoRestart(700);
    }
  };
  rec.onend = () => {
    if (convoRecognition === rec) convoRecognition = null;
    if (convoActive && token === convoToken && !handled && !convoThinking && !convoSpeaking) scheduleConvoRestart(320);
  };
  try {
    rec.start();
  } catch {
    convoRecognition = null;
    scheduleConvoRestart(700);
  }
}

function stopConversation(reason = 'Conversación en pausa.') {
  const wasActive = convoActive;
  convoActive = false;
  convoToken += 1;
  convoThinking = false;
  convoSpeaking = false;
  convoStopAfterReply = false;
  convoPendingNavigation = false;
  clearConvoRestart();
  abortConvoRecognition();
  try { convoSpeechAbort?.(); } catch { /* nada */ }
  convoSpeechAbort = null;
  try { stopSpeaking(); } catch { /* nada */ }
  setConvoState('paused', reason);
  if (wasActive) status(reason, '');
  if (wasActive) toast('Conversación en pausa. El micrófono está apagado.', 'warn');
}

function startConversation() {
  if (convoActive) {
    stopConversation('Conversación terminada.');
    return;
  }
  if (!recognitionCtor()) {
    setConvoState('fallback');
    status('Este navegador no soporta conversación continua. Usa el micrófono 🎙 para una frase por pulsación.', 'warn');
    toast('Conversación continua no disponible; el micrófono funciona por pulsaciones.', 'warn');
    $('#homeAgentMic')?.focus();
    return;
  }
  const root = panel();
  if (root?.classList.contains('collapsed')) {
    root.classList.remove('collapsed');
    $('#homeAgentCollapse')?.setAttribute('aria-expanded', 'true');
  }
  convoActive = true;
  convoMuted = false;
  convoThinking = false;
  convoSpeaking = false;
  convoStopAfterReply = false;
  convoPendingNavigation = false;
  convoLastFinal = '';
  convoLastFinalAt = 0;
  convoSpeechAbort = null;
  convoToken += 1;
  setConvoState('listening');
  status('Conversación activa. Habla y Jarvis responderá.', 'ok');
  startConvoRecognition(convoToken);
}

function navigateView(view) {
  if (!view) return;
  const button = document.querySelector(`.drawer-nav [data-nav="${view}"], [data-nav="${view}"]`);
  if (button) {
    button.click();
    return;
  }
  window.location.hash = `#${view}`;
}

/** Ejecuta la navegación que devuelve el agente (t69), sin efectos externos. */
function applyAgentNavigation(data) {
  const actions = Array.isArray(data?.actions) ? data.actions : [];
  const navigation = actions.find((action) => action && action.type === 'navigate' && action.view);
  if (!navigation) return false;
  convoPendingNavigation = true;
  navigateView(navigation.view);
  return true;
}

function detectNavigation(text) {
  const value = foldText(text);
  if (/^(dime|muestrame|ver|consulta|cuales)\b.{0,30}\b(citas|agenda)\b/.test(value)
    || /^(que|qué)\s+(citas|agenda)\b/.test(value)
    || /^(mis citas|mi agenda|agenda de hoy)\b/.test(value)) {
    return { view: 'agenda', label: 'Agenda', query: true };
  }
  if (/\b(abre|abrir|ir a|vamos a|vamos al|llega a|llevame a|muestrame)\b.{0,40}\b(tareas|pendientes|compromisos)\b/.test(value)) {
    return { view: 'tasks', label: 'Tareas' };
  }
  if (/\b(abre|abrir|ir a|vamos a|vamos al|llega a|llevame a|muestrame)\b.{0,40}\b(organizacion|equipo|agentes)\b/.test(value)) {
    return { view: 'organization', label: 'Organización' };
  }
  if (/\b(abre|abrir|ir a|vamos a|vamos al|llega a|llevame a|muestrame)\b.{0,40}\b(estudio|studio)\b/.test(value)) {
    return { view: 'studio', label: 'Estudio' };
  }
  if (/\b(abre|abrir|ir a|vamos a|vamos al|llega a|llevame a|muestrame)\b.{0,40}\b(configuracion|integraciones|ajustes)\b/.test(value)) {
    return { view: 'integrations', label: 'Integraciones y ajustes' };
  }
  if (/\b(abre|abrir|ir a|vamos a|vamos al|llega a|llevame a|muestrame)\b.{0,40}\b(agenda|calendario)\b/.test(value)) {
    return { view: 'agenda', label: 'Agenda' };
  }
  if (/\b(menu principal|inicio|home)\b/.test(value) && /\b(vamos|ir|abre|menu|llevame|volver|regresa)\b/.test(value)) {
    return { view: 'home', label: 'Inicio' };
  }
  return null;
}

function isDelegationRequest(text) {
  const value = foldText(text);
  if (/^(gen[eé]rame|crea(me)?|agenda(me)?|reserva(me)?).{0,30}(cita|reunion|recordatorio)/.test(value)) return false;
  return /(cualquier agente libre|agente libre|el que este libre|que el agente|delegar|delega|encarga(le|selo)?|pasalo a|que .{0,50}(revise|prepare|haga|elabore|arme|se encargue))/.test(value);
}

function delegationInput(text) {
  const value = foldText(text);
  const free = /(cualquier agente libre|agente libre|el que este libre)/.test(value);
  let agent = free ? 'free' : undefined;
  const explicit = text.match(/que\s+el\s+agente\s+([\p{L}\p{N} ._-]{2,50}?)\s+(?:revise|prepare|haga|elabore|arme|se encargue)/iu);
  if (explicit?.[1]) agent = explicit[1].trim();
  let type = 'task';
  if (/(presentacion|diapositivas|slides|deck|pitch)/.test(value)) type = 'presentation';
  else if (/(documento|informe|acta|propuesta)/.test(value)) type = 'document';
  else if (/(codigo|script|programa|aplicacion|app|bug|refactor)/.test(value)) type = 'code';
  else if (/(correo|gmail|email|mail)/.test(value)) type = 'email';
  else if (/(investiga|investigacion|analisis|benchmark)/.test(value)) type = 'research';
  return { agent, brief: text, type };
}

function addDelegationCard(data) {
  const box = log();
  if (!box) return;
  const agentName = data?.agent?.name || data?.agent?.id || data?.agentName || data?.agent || 'Sin agente asignado';
  const statusLabel = {
    delegated: 'Delegado',
    no_agent: 'Sin agente libre',
    needs_date: 'Fecha límite inválida',
    needs_connection: 'Gmail sin permiso de lectura',
    needs_consent: 'Falta consentimiento',
    ready_read_only: 'Correo en solo lectura',
    job_error: 'No se pudo crear el job'
  }[data?.status] || 'Resultado';
  const jobId = data?.jobId || data?.job?.id;
  const taskId = data?.taskId || data?.task?.id;
  const view = jobId ? 'studio' : taskId ? 'tasks' : null;
  const target = jobId ? `Ver job ${jobId} en Estudio` : taskId ? `Ver tarea ${taskId}` : '';
  const emailNote = ['needs_connection', 'needs_consent', 'ready_read_only'].includes(data?.status)
    ? '<p class="ha-delegation-note">No prometo leer correo sin permiso de Gmail. Si falta, se pide la conexión o el consentimiento.</p>'
    : '';
  const card = document.createElement('article');
  card.className = 'ha-delegation';
  card.innerHTML = `<div class="ha-delegation-head"><span class="tag ${data?.ok ? 'ok' : 'warn'}">${esc(statusLabel)}</span><strong>${esc(agentName)}</strong></div>
    <p class="small">${esc(data?.reply || data?.message || 'Sin detalle adicional.')}</p>
    ${emailNote}
    ${view ? `<button type="button" class="textbutton" data-ha-open-view="${view}">${esc(target)}</button>` : ''}`;
  card.querySelector('[data-ha-open-view]')?.addEventListener('click', (event) => {
    navigateView(event.currentTarget.dataset.haOpenView);
  });
  box.appendChild(card);
  while (box.querySelectorAll('.ha-msg').length > 8) box.querySelector('.ha-msg')?.remove();
  box.scrollTop = box.scrollHeight;
}

async function requestAgentReply(text) {
  const data = await api.post('/api/agent/command', {
    text, channel: 'web', userId: 'owner'
  }, { timeoutMs: 60000 });
  return { reply: String(data?.reply || 'Listo.').trim(), data };
}

async function refreshAutopilotIndicator() {
  const indicator = $('#homeAgentAutopilot');
  if (!indicator) return;
  try {
    const [view, workflow] = await Promise.all([
      api.get('/api/email/autopilot'),
      api.get('/api/workflows/status').catch(() => null)
    ]);
    const active = view?.scope?.hasGmailReadScope === true
      && view?.settings?.enabled === true
      && workflow?.emailAutopilot?.workflowActive !== false;
    indicator.hidden = !active;
    indicator.classList.toggle('warning', workflow?.emailAutopilot?.status === 'error');
    indicator.setAttribute('aria-label', active
      ? `Autopiloto de correo ${workflow?.emailAutopilot?.status === 'error' ? 'con error' : 'activo'}. Abrir Integraciones`
      : 'Autopiloto de correo inactivo');
    indicator.title = active
      ? `Autopiloto de correo ${workflow?.emailAutopilot?.status === 'error' ? 'con error' : 'activo'}`
      : 'Autopiloto de correo inactivo';
  } catch {
    indicator.hidden = true;
  }
}

function isAutopilotPauseCommand(text) {
  const value = foldText(text);
  return /\b(pausa|pausar|deten|detener|apaga|apagar|desactiva|desactivar)\b.{0,30}\bautopiloto\b.{0,20}\b(correo|gmail|email)?\b/.test(value);
}

async function pauseEmailAutopilot() {
  await api.post('/api/email/autopilot/enable', { enabled: false }, { timeoutMs: 30000 });
  await refreshAutopilotIndicator();
  return 'Autopiloto de correo pausado. No se leerá Gmail hasta que lo vuelvas a activar.';
}

async function delegateRequest(text) {
  const input = delegationInput(text);
  const data = await api.post('/api/agents/delegate', input, { timeoutMs: 60000 });
  const reply = String(data?.reply || data?.message || 'No pude delegar la instrucción.').trim();
  return { reply, data, delegated: true };
}

async function handleConversationText(text, token) {
  if (!convoActive || token !== convoToken) return;
  const clean = String(text || '').trim();
  if (!clean) { scheduleConvoRestart(300); return; }
  const value = foldText(clean);
  if (/^(terminar|termina|deten|detente|para|cancela|silencio)$/.test(value)) {
    stopConversation('Conversación terminada.');
    return;
  }
  if (/^(silenciar|mute)$/.test(value)) {
    convoMuted = true;
    try { stopSpeaking(); } catch { /* nada */ }
    setConvoState('listening', 'Voz silenciada. Sigo escuchando tus frases.');
    scheduleConvoRestart(250);
    return;
  }
  if (/^(activar voz|habla|desilenciar|voz)$/.test(value)) {
    convoMuted = false;
    setConvoState('listening', 'Voz activada. Sigo escuchando.');
    scheduleConvoRestart(250);
    return;
  }
  if (convoLastFinal === clean && Date.now() - convoLastFinalAt < 1800) {
    scheduleConvoRestart(400);
    return;
  }
  convoLastFinal = clean;
  convoLastFinalAt = Date.now();
  if (sending) {
    status('Jarvis está terminando una respuesta escrita…', 'busy');
    scheduleConvoRestart(500);
    return;
  }
  abortConvoRecognition();
  convoThinking = true;
  convoSpeaking = false;
  setConvoState('thinking');
  addMessage('user', clean);
  let result = null;
  try {
    const navigation = detectNavigation(clean);
    if (isAutopilotPauseCommand(clean)) {
      result = { reply: await pauseEmailAutopilot(), data: null };
    } else if (navigation) {
      if (navigation.view !== 'home') {
        convoPendingNavigation = true;
        navigateView(navigation.view);
      }
      result = navigation.query
        ? await requestAgentReply(clean)
        : { reply: `Abro ${navigation.label}.`, data: null };
    } else if (isDelegationRequest(clean)) {
      result = await delegateRequest(clean);
    } else {
      result = await requestAgentReply(clean);
    }
    if (!convoActive || token !== convoToken) return;
    applyAgentNavigation(result?.data || result);
    const reply = String(result?.reply || 'Listo.').trim() || 'Listo.';
    addMessage('bot', reply);
    if (result?.delegated) addDelegationCard(result.data);
    refreshAll().catch(() => {});
    convoThinking = false;
    if (!convoMuted) {
      convoSpeaking = true;
      setConvoState('speaking');
      let release = null;
      const spoken = speakAsync(reply, { force: true });
      const interrupted = new Promise((resolve) => { release = resolve; });
      convoSpeechAbort = release;
      await Promise.race([spoken, interrupted]);
      if (convoSpeechAbort === release) convoSpeechAbort = null;
    }
    convoSpeaking = false;
  } catch (error) {
    const message = humanError(error);
    addMessage('bot', message);
    status(message, 'bad');
    toast(message, 'warn');
    convoThinking = false;
    convoSpeaking = false;
  } finally {
    convoThinking = false;
    convoSpeaking = false;
    if (!convoActive || token !== convoToken) return;
    if (convoStopAfterReply || convoPendingNavigation) {
      stopConversation('Conversación en pausa al cambiar de vista.');
      return;
    }
    setConvoState('listening');
    scheduleConvoRestart(300);
  }
}

async function send(text, { fromVoice = false } = {}) {
  const clean = String(text || '').trim();
  if (!clean || sending) return;
  sending = true;
  const field = input();
  const submit = $('#homeAgentForm button[type="submit"]');
  if (field) field.value = '';
  setBusy(submit, true, 'Enviando');
  if (!fromVoice) addMessage('user', clean);
  status('Jarvis está pensando…', 'busy');
  try {
    if (isAutopilotPauseCommand(clean)) {
      const reply = await pauseEmailAutopilot();
      addMessage('bot', reply);
      status('', '');
      speak(reply);
      return;
    }
    const data = await api.post('/api/agent/command', {
      text: clean, channel: 'web', userId: 'owner'
    }, { timeoutMs: 45000 });
    const reply = String(data?.reply || 'Listo.').trim();
    applyAgentNavigation(data);
    addMessage('bot', reply);
    status('', '');
    speak(reply);
    refreshAll().catch(() => {});
  } catch (error) {
    const message = error?.status === 404
      ? 'El agente no está disponible. Abre la vista Asistente para revisar el motor.'
      : (error?.message || 'No pude comunicarme con Jarvis.');
    addMessage('bot', message);
    status(message, 'bad');
  } finally {
    sending = false;
    setBusy(submit, false, 'Enviar');
    if (field) field.focus();
  }
}

function stopRealtime(reason = '') {
  try { realtimeClient?.stop(); } catch { /* noop */ }
  realtimeClient = null;
  realtimeReply = '';
  const button = $('#homeAgentRealtime');
  if (button) {
    button.setAttribute('aria-pressed', 'false');
    button.classList.remove('active');
  }
  if (reason) status(reason, '');
  setConvoState('paused');
}

async function toggleRealtime() {
  if (realtimeClient) { stopRealtime('Voz en tiempo real terminada.'); return; }
  if (realtimeStarting) return;
  realtimeStarting = true;
  status('Preparando micrófono y sesión de voz…', '');
  try {
    if (convoActive) stopConversation('Cambiando a voz en tiempo real.');
    const { RealtimeVoiceClient } = await import('/voice/realtime.js');
    realtimeReply = '';
    realtimeClient = new RealtimeVoiceClient({
      onState: (state) => {
        const map = { listening: 'listening', thinking: 'thinking', speaking: 'speaking', idle: 'paused', starting: 'thinking' };
        setConvoState(map[state] || 'listening', state === 'speaking' ? 'Puedes interrumpir hablando; Jarvis se callará.' : '');
        status(state === 'listening' ? 'Te escucho en tiempo real.' : state === 'speaking' ? 'Jarvis habla; puedes interrumpir.' : '', state === 'speaking' ? 'ok' : '');
      },
      onPartial: (text, final) => {
        if (final && text) addMessage('user', text);
      },
      onReply: (delta) => { realtimeReply += String(delta || ''); },
      onPending: (pending) => {
        if (pending?.question) addMessage('bot', pending.question);
      },
      onTurnEnd: () => {
        if (realtimeReply.trim()) addMessage('bot', realtimeReply.trim());
        realtimeReply = '';
      },
      onError: (error) => status(humanError(error), 'bad')
    });
    await realtimeClient.start();
    const button = $('#homeAgentRealtime');
    button?.setAttribute('aria-pressed', 'true');
    button?.classList.add('active');
    status('Voz en tiempo real activa. Habla y Jarvis responderá.', 'ok');
  } catch (error) {
    realtimeClient = null;
    status(humanError(error), 'bad');
  } finally {
    realtimeStarting = false;
  }
}

async function refreshRealtimeCapability() {
  try {
    const caps = await api.get('/api/voice/capabilities');
    const button = $('#homeAgentRealtime');
    if (button && caps?.feature !== 'off') button.hidden = false;
  } catch { /* silencioso: la app sigue con la voz actual */ }
}

export function initHomeAgent() {
  if (initialized) return;
  initialized = true;
  const form = $('#homeAgentForm');
  if (!form) return;
  setConvoState('paused');
  refreshAutopilotIndicator().catch(() => {});
  addMessage('bot', 'Hola, Héctor. Puedes hablarme o escribirme: te escucho y sigo el hilo de la oficina.');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    send(input()?.value || '');
  });
  refreshRealtimeCapability().catch(() => {});
  $('#homeAgentRealtime')?.addEventListener('click', () => { toggleRealtime().catch((error) => status(humanError(error), 'bad')); });
  $('#homeAgentConverse')?.addEventListener('click', startConversation);
  $('#homeAgentConvoStop')?.addEventListener('click', () => stopConversation('Conversación terminada por el Owner.'));
  $('#homeAgentConvoMute')?.addEventListener('click', () => {
    convoMuted = !convoMuted;
    if (convoMuted) {
      try { convoSpeechAbort?.(); } catch { /* nada */ }
      try { stopSpeaking(); } catch { /* nada */ }
      setConvoState('listening', 'Voz silenciada. Sigo escuchando tus frases.');
      status('Voz de la conversación silenciada.', '');
    } else {
      setConvoState('listening', 'Voz activada. Jarvis leerá sus respuestas.');
      status('Voz de la conversación activada.', 'ok');
    }
  });
  $('#homeAgentMic')?.addEventListener('click', () => {
    if (convoActive) stopConversation('Cambiando al micrófono de una frase.');
    startRecording().catch((error) => status(humanError(error), 'bad'));
  });
  for (const chip of document.querySelectorAll('[data-ha-prompt]')) {
    chip.addEventListener('click', () => send(chip.dataset.haPrompt || chip.textContent || ''));
  }
  $('#homeAgentCollapse')?.addEventListener('click', () => {
    const root = panel();
    const collapsed = root?.classList.toggle('collapsed');
    $('#homeAgentCollapse')?.setAttribute('aria-expanded', String(!collapsed));
    if (collapsed) {
      if (convoActive) stopConversation('Conversación en pausa al contraer el panel.');
      status('', '');
    }
  });
  document.addEventListener('agenda:view', (event) => {
    if (event.detail?.view === 'home') {
      refreshAutopilotIndicator().catch(() => {});
      return;
    }
    if (recording) stopRecording().catch(() => {});
    if (realtimeClient) stopRealtime('Voz en tiempo real en pausa al salir de Inicio.');
    if (!convoActive) return;
    if (convoPendingNavigation) convoStopAfterReply = true;
    else stopConversation('Conversación en pausa al salir de Inicio.');
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && realtimeClient) {
      event.stopPropagation();
      stopRealtime('Voz en tiempo real terminada.');
      return;
    }
    if (event.key === 'Escape' && convoActive) {
      event.stopPropagation();
      stopConversation('Conversación en pausa.');
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && realtimeClient) stopRealtime('Voz en tiempo real en pausa al ocultar la pestaña.');
    if (document.hidden && convoActive) stopConversation('Conversación en pausa al ocultar la pestaña.');
  });
  window.addEventListener('beforeunload', () => {
    if (recording) stopRecording().catch(() => {});
    if (realtimeClient) stopRealtime();
    if (convoActive) stopConversation('Conversación cerrada.');
  });
}

