/**
 * Perfil digital del Owner y base compartida de memoria.
 *
 * Modelo (compatible con la memoria persistente t59):
 *
 *   data.memory = {
 *     version: 1,
 *     items: [],
 *     sources: [],
 *     profile: {
 *       preferredName: 'Héctor',
 *       fullName: 'Héctor Fabio Riascos C.',
 *       role: 'Gerente Comercial',
 *       tone: 'cercano y profesional',
 *       priorities: [],
 *       commitments: [],
 *       locations: [],
 *       channels: [],
 *       updatedAt: null
 *     },
 *     channelRules: { rules: [] },
 *     channelSettings: { retentionDays: 90, maxItems: 500, maxTextChars: 4000 }
 *   }
 *
 * No hay migración: `data.memory` se crea de forma perezosa. Este módulo solo
 * toca el perfil y las reglas/ajustes de canales; los items son compartidos con
 * el vault de memoria (t59) y los archivos (t60).
 */
import { store } from '../store.mjs';

export const MEMORY_VERSION = 1;
export const PROFILE_FIELDS = Object.freeze([
  'preferredName', 'fullName', 'role', 'tone', 'style', 'priorities', 'commitments', 'locations', 'channels', 'sources'
]);
export const PROFILE_ARRAY_FIELDS = Object.freeze(['priorities', 'commitments', 'locations', 'channels', 'sources']);
export const DEFAULT_CHANNEL_SETTINGS = Object.freeze({
  retentionDays: 90,
  maxItems: 500,
  maxTextChars: 4000
});
export const MAX_ARRAY_ITEMS = 20;
export const MAX_FIELD_LENGTH = 200;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, max = MAX_FIELD_LENGTH) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanList(value, max = MAX_ARRAY_ITEMS) {
  const rows = Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const text = cleanText(typeof row === 'object' && row ? row.text ?? row.name ?? '' : row);
    if (!text) continue;
    const key = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

export function defaultProfile() {
  return {
    preferredName: 'Héctor',
    fullName: 'Héctor Fabio Riascos C.',
    role: 'Gerente Comercial',
    tone: 'cercano y profesional',
    style: '',
    priorities: [],
    commitments: [],
    locations: [],
    channels: [],
    sources: [],
    updatedAt: null
  };
}

/** Garantiza la forma compartida de `data.memory` (idempotente). */
export function ensureMemory(data = store.get()) {
  if (!isPlainObject(data.memory)) data.memory = {};
  const memory = data.memory;
  if (memory.version !== MEMORY_VERSION) memory.version = MEMORY_VERSION;
  if (!Array.isArray(memory.items)) memory.items = [];
  if (!Array.isArray(memory.sources)) memory.sources = [];
  if (!isPlainObject(memory.profile)) memory.profile = defaultProfile();
  if (!isPlainObject(memory.channelRules)) memory.channelRules = { rules: [] };
  if (!Array.isArray(memory.channelRules.rules)) memory.channelRules.rules = [];
  if (!isPlainObject(memory.channelSettings)) memory.channelSettings = { ...DEFAULT_CHANNEL_SETTINGS };
  for (const [key, value] of Object.entries(DEFAULT_CHANNEL_SETTINGS)) {
    if (!Number.isFinite(Number(memory.channelSettings[key])) || Number(memory.channelSettings[key]) <= 0) {
      memory.channelSettings[key] = value;
    }
  }
  return memory;
}

/** Perfil público saneado (rellena defaults sin perder campos existentes). */
export function getProfile(data = store.get()) {
  const memory = ensureMemory(data);
  const defaults = defaultProfile();
  const source = isPlainObject(memory.profile) ? memory.profile : {};
  const profile = {
    preferredName: cleanText(source.preferredName, 80) || defaults.preferredName,
    fullName: cleanText(source.fullName, 160) || defaults.fullName,
    role: cleanText(source.role, 100) || defaults.role,
    tone: cleanText(source.tone, 200) || defaults.tone,
    style: cleanText(source.style, 200),
    priorities: cleanList(source.priorities),
    commitments: cleanList(source.commitments),
    locations: cleanList(source.locations),
    channels: cleanList(source.channels),
    sources: cleanList(source.sources),
    updatedAt: source.updatedAt || null
  };
  return profile;
}

/** Valida y aplica un patch de perfil sobre `data.memory.profile`. */
export function updateProfile(data, patch = {}, { now = new Date().toISOString() } = {}) {
  if (!isPlainObject(patch)) throw new Error('El perfil debe ser un objeto.');
  const current = getProfile(data);
  const next = { ...(isPlainObject(data.memory?.profile) ? data.memory.profile : {}), ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!PROFILE_FIELDS.includes(key)) {
      const error = new Error(`Campo de perfil no permitido: ${key}`);
      error.code = 'UNKNOWN_FIELD';
      error.field = key;
      error.status = 400;
      throw error;
    }
    if (PROFILE_ARRAY_FIELDS.includes(key)) {
      next[key] = cleanList(value);
      continue;
    }
    const max = key === 'preferredName' ? 80 : key === 'fullName' ? 160 : key === 'role' ? 100 : 200;
    const clean = cleanText(value, max);
    if ((key === 'preferredName' || key === 'fullName' || key === 'role') && !clean) {
      const error = new Error(`${key} no puede estar vacío.`);
      error.code = 'REQUIRED';
      error.field = key;
      error.status = 400;
      throw error;
    }
    next[key] = clean;
  }
  next.updatedAt = now;
  const memory = ensureMemory(data);
  memory.profile = next;
  if (!Number.isFinite(Number(memory.updatedAt ? Date.parse(memory.updatedAt) : NaN))) memory.updatedAt = now;
  else memory.updatedAt = now;
  return getProfile(data);
}

/** Nombre corto que los agentes usan para dirigirse al Owner. */
export function preferredNameOf(profile) {
  const value = cleanText(profile?.preferredName, 80);
  return value || 'Héctor';
}

/** Contexto textual acotado del perfil para prompts del agente. */
export function profilePrompt(profile, { maxChars = 700 } = {}) {
  if (!profile) return '';
  const lines = [];
  if (profile.preferredName) lines.push(`Nombre preferido: ${profile.preferredName}`);
  if (profile.fullName && profile.fullName !== profile.preferredName) lines.push(`Nombre completo: ${profile.fullName}`);
  if (profile.role) lines.push(`Rol: ${profile.role}`);
  if (profile.tone) lines.push(`Tono preferido: ${profile.tone}`);
  if (profile.style) lines.push(`Estilo: ${profile.style}`);
  if (profile.priorities?.length) lines.push(`Prioridades: ${profile.priorities.join('; ')}`);
  if (profile.commitments?.length) lines.push(`Compromisos abiertos: ${profile.commitments.join('; ')}`);
  if (profile.locations?.length) lines.push(`Lugares habituales: ${profile.locations.join('; ')}`);
  if (profile.channels?.length) lines.push(`Canales declarados: ${profile.channels.join(', ')}`);
  return lines.join('\n').slice(0, maxChars);
}

/** Resumen público del perfil + reglas/ajustes para la API. */
export function memoryProfileSnapshot(data = store.get()) {
  const memory = ensureMemory(data);
  return {
    profile: getProfile(data),
    channelRules: memory.channelRules.rules.map((rule) => ({ ...rule })),
    channelSettings: { ...memory.channelSettings },
    updatedAt: memory.updatedAt || null
  };
}
