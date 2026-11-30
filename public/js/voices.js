/**
 * Catálogo de voces para el editor de agentes.
 *
 * Combina las voces instaladas en el navegador/SO con la Voice Library de
 * ElevenLabs. No descarga muestras ni clona voces: las voces de ElevenLabs se
 * usan solo si el Owner configuró su API key en la bóveda.
 */
import { api } from './api.js';

const CACHE_MS = 10 * 60_000;
let cache = null;
let cachedAt = 0;

function systemVoices() {
  if (typeof window === 'undefined' || !window.speechSynthesis) return [];
  return window.speechSynthesis.getVoices()
    .filter((voice) => /^es\b|^es[-_]/i.test(String(voice.lang || '')))
    .map((voice) => ({
      id: `system:${voice.voiceURI || voice.name}`,
      provider: 'system',
      name: voice.name,
      locale: voice.lang || 'es',
      tone: voice.localService ? 'instalada, sin internet' : 'voz del navegador',
      description: voice.default ? 'Voz predeterminada del dispositivo' : 'Voz instalada en el dispositivo'
    }));
}

function waitForVoices() {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return resolve();
    if (window.speechSynthesis.getVoices().length) return resolve();
    const timer = setTimeout(resolve, 1200);
    window.speechSynthesis.addEventListener('voiceschanged', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export async function loadVoiceCatalog({ force = false } = {}) {
  if (!force && cache && Date.now() - cachedAt < CACHE_MS) return cache;
  await waitForVoices();
  let remote = null;
  try {
    remote = await api.get('/api/voices', { timeoutMs: 8000 });
  } catch { /* el catálogo local sigue disponible */ }
  cache = {
    providers: remote?.providers || {},
    elevenlabs: (remote?.voices || []).filter((voice) => voice.provider === 'elevenlabs'),
    system: systemVoices()
  };
  cachedAt = Date.now();
  return cache;
}

export function voiceLabel(id) {
  if (!id || id === 'system:auto') return 'Automática del dispositivo';
  if (!cache) return String(id).replace(/^el:/, '').replace(/^system:/, '');
  const all = [...cache.system, ...cache.elevenlabs];
  return all.find((voice) => voice.id === id)?.name || String(id).replace(/^el:/, '').replace(/^system:/, '');
}

export async function fillVoiceSelect(select, selected = 'system:auto') {
  if (!select) return;
  const data = await loadVoiceCatalog();
  const groups = [];
  const system = document.createElement('optgroup');
  system.label = 'Voces instaladas en el dispositivo';
  for (const voice of [{ id: 'system:auto', name: 'Automática del dispositivo', locale: 'es' }, ...data.system]) {
    const option = document.createElement('option');
    option.value = voice.id;
    option.textContent = `${voice.name}${voice.locale ? ` · ${voice.locale}` : ''}`;
    system.append(option);
  }
  groups.push(system);
  if (data.elevenlabs.length) {
    const eleven = document.createElement('optgroup');
    eleven.label = data.providers.elevenlabs?.configured
      ? 'ElevenLabs · biblioteca licenciada'
      : 'ElevenLabs · requiere API key en la bóveda';
    for (const voice of data.elevenlabs) {
      const option = document.createElement('option');
      option.value = voice.id;
      option.textContent = `${voice.name} · ${voice.tone || voice.locale}`;
      if (!data.providers.elevenlabs?.configured) option.disabled = true;
      eleven.append(option);
    }
    groups.push(eleven);
  }
  select.replaceChildren(...groups);
  select.value = selected || 'system:auto';
  if (select.value !== (selected || 'system:auto')) select.value = 'system:auto';
  const hint = document.querySelector('#orgVoiceHint');
  if (hint) {
    hint.textContent = data.providers.elevenlabs?.configured
      ? 'Voces instaladas + ElevenLabs. La voz se guarda por agente.'
      : 'Voces instaladas. Para ElevenLabs, configura ELEVENLABS_API_KEY en la bóveda.';
  }
}

export function currentVoiceLabel() {
  return voiceLabel('system:auto');
}
