/**
 * Tutorial guiado opcional (t57).
 *
 * - Primera visita: diálogo breve para elegir voz o explorar por cuenta propia.
 * - Recorrido de 6 paradas con spotlight sobre la interfaz real, tarjeta,
 *   teclado (Esc/flechas/Tab), progreso y voz independiente del toggle normal.
 * - Persistencia en localStorage; botón «Repetir tutorial» en el menú.
 *
 * Es una capa de guía: no modifica datos, APIs ni el comportamiento de la app.
 */
import { $ } from './core.js';

const STORAGE_KEY = 'agenda-p95.tutorial.v1';
const STEPS = [
  {
    id: 'p95',
    area: 'Inicio',
    view: 'home',
    target: '#view-home .score-card',
    title: 'Tu Índice P95',
    text: 'Este es el pulso de tu semana: siete componentes y el avance hacia tus metas. Pulsa «Ver desglose de 7 componentes» cuando quieras el detalle.'
  },
  {
    id: 'agenda',
    area: 'Agenda',
    view: 'agenda',
    target: '#view-agenda .toolbar',
    title: 'Tu agenda, sin ruido',
    text: 'Busca, filtra por prioridad o cambia entre lista, semana y viajes. «Nueva cita» está siempre a mano para capturar un compromiso.'
  },
  {
    id: 'tasks',
    area: 'Tareas',
    view: 'tasks',
    target: '#view-tasks .card.glass',
    title: 'Compromisos y tareas',
    text: 'Lo que quedó pendiente de un chat, un correo o un acta vive aquí. Filtra, cierra o reabre sin perder el contexto.'
  },
  {
    id: 'jarvis',
    area: 'Jarvis',
    view: 'home',
    target: '#homeAgentPanel',
    title: 'Jarvis, tu jefe de gabinete',
    text: 'Escríbele o háblale: te escucha y sigue el hilo de la oficina. El botón «Voz» del encabezado lee sus respuestas y recuerda tu elección entre sesiones.'
  },
  {
    id: 'memory',
    area: 'Memoria',
    view: 'memory',
    target: '#view-memory .memory-layout',
    title: 'Memoria y perfil',
    text: 'Aquí decides qué recuerda NOVAGENDA: notas, archivos que tú elijas, tu perfil y qué pueden leer los agentes. Puedes olvidar cualquier recuerdo.'
  },
  {
    id: 'studio',
    area: 'Estudio',
    view: 'studio',
    target: '#studioPreview',
    title: 'Organización y Estudio',
    text: 'Tu equipo de agentes recibe encargos: presentaciones con preset visual, documentos y código con QA y sandbox. Revisa aquí la vista previa y los entregables.'
  },
  {
    id: 'integrations',
    area: 'Ajustes',
    view: 'integrations',
    target: '#view-integrations .section-title',
    title: 'Integraciones y ajustes',
    text: 'Conecta el modelo, los canales y Google; aquí también están la copia de seguridad y la puesta en marcha. Nada sale sin pasar por aprobación.'
  }
];

const TOTAL = STEPS.length;

let session = null;
let introStarting = false;
let lastFocus = null;
let renderToken = 0;
let tourInitialized = false;
let autoScheduled = false;

function readState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { status: String(raw) };
  } catch {
    return { status: 'skipped' };
  }
}

function writeState(patch) {
  const next = { ...(readState() || {}), ...patch, at: new Date().toISOString() };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* modo privado */ }
  return next;
}

function speechAvailable() {
  return typeof window !== 'undefined'
    && Boolean(window.speechSynthesis)
    && typeof window.SpeechSynthesisUtterance === 'function';
}

function stopTourSpeech() {
  try { window.speechSynthesis?.cancel(); } catch { /* ignorado */ }
}

function tourSpeak(text) {
  if (!session?.voice || !speechAvailable()) return;
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return;
  try {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(clean.slice(0, 600));
    utterance.lang = 'es-CO';
    utterance.rate = 1.02;
    utterance.pitch = 1;
    window.speechSynthesis.speak(utterance);
  } catch { /* sin voces */ }
}

function reducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function viewActive(view) {
  return document.querySelector(`#view-${view}`)?.classList.contains('active') === true;
}

async function goToView(view) {
  if (viewActive(view)) return true;
  const button = document.querySelector(`.drawer-nav [data-nav="${view}"]`) || document.querySelector(`[data-nav="${view}"]`);
  if (!button) return false;
  button.click();
  for (let i = 0; i < 30; i += 1) {
    if (viewActive(view)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return viewActive(view);
}

function targetFor(step) {
  const direct = document.querySelector(step.target);
  if (direct && direct.getClientRects().length) return direct;
  const view = document.querySelector(`#view-${step.view}`);
  if (view) {
    const section = view.querySelector('.section-title, .card, .toolbar');
    if (section) return section;
    return view;
  }
  return null;
}

function positionSpotlight(element) {
  const spot = $('#tourSpot');
  if (!spot || !element) return;
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height) { spot.hidden = true; return; }
  spot.hidden = false;
  const pad = 8;
  const top = Math.max(4, rect.top - pad);
  const left = Math.max(4, rect.left - pad);
  const width = Math.min(window.innerWidth - left - 4, rect.width + pad * 2);
  const height = Math.min(window.innerHeight - top - 4, rect.height + pad * 2);
  spot.style.top = `${top}px`;
  spot.style.left = `${left}px`;
  spot.style.width = `${Math.max(24, width)}px`;
  spot.style.height = `${Math.max(24, height)}px`;
}

function updateMuteButton() {
  const button = $('#tourMute');
  if (!button) return;
  const supported = speechAvailable();
  const voice = Boolean(session?.voice) && supported;
  button.disabled = !supported;
  button.setAttribute('aria-pressed', String(voice));
  button.textContent = !supported ? 'Voz no disponible' : voice ? 'Silenciar voz' : 'Activar voz';
  button.title = !supported
    ? 'Este navegador no tiene síntesis de voz; el tutorial funciona igual en pantalla.'
    : voice
      ? 'Silenciar la voz del tutorial'
      : 'Leer este paso en voz alta';
}

function renderStepMeta(step, index) {
  const label = $('#tourStepLabel');
  const area = $('#tourArea');
  const title = $('#tourTitle');
  const text = $('#tourText');
  const progress = $('#tourProgress');
  const bar = $('#tourProgressBar');
  if (label) label.textContent = `Paso ${index + 1} de ${TOTAL}`;
  if (area) area.textContent = step.area;
  if (title) title.textContent = step.title;
  if (text) text.textContent = step.text;
  if (progress) {
    progress.setAttribute('aria-valuenow', String(index + 1));
    progress.setAttribute('aria-valuemax', String(TOTAL));
  }
  if (bar) bar.style.width = `${Math.round(((index + 1) / TOTAL) * 100)}%`;
  const status = $('#tourStatus');
  if (status) status.textContent = `Paso ${index + 1} de ${TOTAL}: ${step.title}`;
  const back = $('#tourBack');
  const next = $('#tourNext');
  if (back) back.disabled = index === 0;
  if (next) next.textContent = index === TOTAL - 1 ? 'Terminar' : 'Siguiente';
}

function setLoading(value) {
  for (const selector of ['#tourBack', '#tourNext', '#tourSkip', '#tourClose', '#tourMute']) {
    const button = $(selector);
    if (button) button.disabled = value;
  }
  if (!value) updateMuteButton();
}

async function renderStep(index) {
  if (!session) return;
  const step = STEPS[index];
  if (!step) return;
  const token = ++renderToken;
  setLoading(true);
  renderStepMeta(step, index);
  const title = $('#tourTitle');
  if (title) title.textContent = step.title;
  session.index = index;
  if (session.voice && speechAvailable()) tourSpeak(`${index + 1}. ${step.title}. ${step.text}`);
  await goToView(step.view);
  if (!session || token !== renderToken) return;
  const target = targetFor(step);
  if (target) {
    const behavior = reducedMotion() ? 'auto' : 'smooth';
    try { target.scrollIntoView({ block: 'center', inline: 'nearest', behavior }); } catch { target.scrollIntoView(); }
    await new Promise((resolve) => setTimeout(resolve, reducedMotion() ? 40 : 280));
  }
  if (!session || token !== renderToken) return;
  positionSpotlight(target);
  setLoading(false);
  updateMuteButton();
  const card = $('#tourCard');
  if (card) card.focus({ preventScroll: true });
  writeState({ status: 'started', voice: Boolean(session.voice), step: index });
}

function nextStep() {
  if (!session) return;
  if (session.index >= TOTAL - 1) { finish('completed'); return; }
  renderStep(session.index + 1);
}

function prevStep() {
  if (!session) return;
  if (session.index <= 0) return;
  renderStep(session.index - 1);
}

function finish(status) {
  if (!session) return;
  const voice = Boolean(session.voice);
  const step = session.index;
  stopTourSpeech();
  writeState({ status, voice, step });
  session = null;
  renderToken += 1;
  const layer = $('#tourLayer');
  if (layer) layer.hidden = true;
  document.documentElement.classList.remove('tour-open');
  if (lastFocus && typeof lastFocus.focus === 'function') {
    try { lastFocus.focus({ preventScroll: true }); } catch { /* nada */ }
  }
  lastFocus = null;
  const statusEl = $('#tourStatus');
  if (statusEl) statusEl.textContent = status === 'completed' ? 'Tutorial completado.' : 'Tutorial cerrado.';
}

function startTour({ voice = false } = {}) {
  const layer = $('#tourLayer');
  if (!layer) return;
  lastFocus = document.activeElement;
  stopTourSpeech();
  session = { index: 0, voice: Boolean(voice) && speechAvailable() };
  document.documentElement.classList.add('tour-open');
  layer.hidden = false;
  updateMuteButton();
  renderStep(0);
}

function closeIntro() {
  const dialog = $('#tourIntro');
  if (!dialog) return;
  try { dialog.close(); } catch { /* nada */ }
}

function openIntro({ manual = false } = {}) {
  const dialog = $('#tourIntro');
  if (!dialog || dialog.open) return false;
  if (!manual && readState()) return false;
  if (!manual && document.querySelector('dialog[open]')) return false;
  try { dialog.showModal(); } catch { return false; }
  if (!speechAvailable()) {
    const hint = $('#tourIntroText');
    if (hint) hint.textContent = 'Un recorrido breve por tu Índice P95, la agenda, las tareas, Jarvis, la memoria, el Estudio y los ajustes. La voz no está disponible en este navegador, pero puedes seguir el tutorial en pantalla.';
  }
  const start = $('#tourStart');
  if (start) setTimeout(() => start.focus({ preventScroll: true }), 80);
  return true;
}

export function maybeAutoOpenTour() {
  if (autoScheduled || readState()) return;
  autoScheduled = true;
  let attempts = 0;
  const tick = () => {
    if (readState()) return;
    if (document.querySelector('dialog[open]')) {
      attempts += 1;
      if (attempts < 80) setTimeout(tick, 500);
      return;
    }
    openIntro();
  };
  setTimeout(tick, 1300);
}

function trapFocus(event) {
  if (event.key !== 'Tab' || !session) return;
  const card = $('#tourCard');
  if (!card) return;
  const focusable = [...card.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((element) => element.getClientRects().length);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!card.contains(document.activeElement)) {
    event.preventDefault();
    first.focus();
    return;
  }
  if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  }
}

function onKeydown(event) {
  if (!session) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    finish('skipped');
    return;
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    nextStep();
    return;
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    prevStep();
    return;
  }
  trapFocus(event);
}

export function initTour() {
  if (tourInitialized) return;
  tourInitialized = true;
  const drawerButton = $('#drawerTour');
  drawerButton?.addEventListener('click', () => {
    if (session) return;
    openIntro({ manual: true });
  });

  const intro = $('#tourIntro');
  intro?.addEventListener('close', () => {
    if (introStarting) return;
    if (readState()) return;
    writeState({ status: 'dismissed' });
  });

  $('#tourIntroClose')?.addEventListener('click', () => {
    writeState({ status: 'dismissed' });
    closeIntro();
  });
  $('#tourIntroSkip')?.addEventListener('click', () => {
    writeState({ status: 'dismissed' });
    closeIntro();
  });
  $('#tourStart')?.addEventListener('click', () => {
    introStarting = true;
    writeState({ status: 'started', voice: speechAvailable(), step: 0 });
    closeIntro();
    introStarting = false;
    startTour({ voice: speechAvailable() });
  });

  $('#tourClose')?.addEventListener('click', () => finish('skipped'));
  $('#tourSkip')?.addEventListener('click', () => finish('skipped'));
  $('#tourBack')?.addEventListener('click', prevStep);
  $('#tourNext')?.addEventListener('click', nextStep);
  $('#tourMute')?.addEventListener('click', () => {
    if (!session) return;
    session.voice = !session.voice;
    updateMuteButton();
    if (session.voice) {
      const step = STEPS[session.index];
      if (step) tourSpeak(`${session.index + 1}. ${step.title}. ${step.text}`);
    } else {
      stopTourSpeech();
    }
    writeState({ status: 'started', voice: session.voice, step: session.index });
  });

  document.addEventListener('keydown', onKeydown, true);
  window.addEventListener('resize', () => {
    if (!session) return;
    const step = STEPS[session.index];
    positionSpotlight(step ? targetFor(step) : null);
  });
  document.addEventListener('scroll', () => {
    if (!session) return;
    const step = STEPS[session.index];
    positionSpotlight(step ? targetFor(step) : null);
  }, { passive: true });
}

export { STORAGE_KEY as TOUR_STORAGE_KEY, STEPS as TOUR_STEPS };
