/**
 * Memoria de canales opt-in.
 *
 * Regla de oro: un mensaje solo se guarda si el Owner lo pide explícitamente
 * (`consent:true` / "guardar en memoria") o si existe una regla opt-in para ese
 * canal y contacto. Sin opt-in no se escribe nada. No hay scraping de WhatsApp
 * personal, ni lectura del teléfono, ni acceso a Gmail sin scope de lectura.
 */
import crypto from 'node:crypto';
import { nextId, store } from '../store.mjs';
import { redactString } from '../security/redact.mjs';
import {
  DEFAULT_CHANNEL_SETTINGS, ensureMemory, getProfile, preferredNameOf, profilePrompt
} from './profile.mjs';

export const CHANNEL_MEMORY_CHANNELS = Object.freeze(['email', 'gmail', 'telegram', 'whatsapp', 'simulator', 'web', 'chat', 'api']);
export const CHANNEL_MEMORY_VISIBILITY = 'agents';
export const MAX_CHANNEL_TEXT_CHARS = 20_000;
export const MEMORY_MESSAGE_KIND = 'message';

const SECRET_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/\-]{8,}=*/gi,
  /\b(?:password|contraseña|passwd|token|secret|api[_-]?key|access[_-]?key)\s*[:=]\s*["']?[^\s"']{3,}/gi,
  /\b(?:\d[ -]?){13,19}\b/g
]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Normaliza una cadena para comparar contactos/canales. */
export function normalizeContact(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@._+\-\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function cleanChannel(value) {
  return String(value || '').trim().toLowerCase();
}

function cleanText(value, max = MAX_CHANNEL_TEXT_CHARS) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function safeDate(value, fallback) {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

/** Redacta secretos antes de guardar. */
export function sanitizeMemoryText(value, { maxChars = MAX_CHANNEL_TEXT_CHARS } = {}) {
  const original = cleanText(value, maxChars);
  let text = redactString(original);
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '«secreto»');
  text = text.replace(/\s{3,}/g, ' ').trim().slice(0, maxChars);
  return { text, redacted: text !== original };
}

/** ¿Hay una conexión Google con scope de lectura de Gmail? */
export function gmailReadGranted(data = store.get()) {
  const connections = Array.isArray(data.googleConnections) ? data.googleConnections : [];
  return connections.some((connection) => {
    if (!connection || typeof connection !== 'object') return false;
    if (connection.gmailRead === true || connection.gmailReadScope === true || connection.readGmail === true) return true;
    const scopes = [
      ...(Array.isArray(connection.scopes) ? connection.scopes : []),
      ...(Array.isArray(connection.scope) ? connection.scope : []),
      typeof connection.scope === 'string' ? connection.scope : '',
      typeof connection.tokenScope === 'string' ? connection.tokenScope : ''
    ].join(' ');
    return /gmail\.(?:readonly|modify|metadata)/i.test(scopes);
  });
}

function ruleMatches(rule, { channel, contact }) {
  if (!rule || rule.enabled === false) return false;
  if (cleanChannel(rule.channel) !== channel) return false;
  const ruleContact = normalizeContact(rule.contact || '*');
  if (!ruleContact || ruleContact === '*') return true;
  return ruleContact === normalizeContact(contact);
}

/** Devuelve la regla opt-in aplicable, si existe. */
export function findOptInRule(data, { channel, contact }) {
  const memory = ensureMemory(data);
  const normalizedChannel = cleanChannel(channel);
  return memory.channelRules.rules.find((rule) => ruleMatches(rule, { channel: normalizedChannel, contact })) || null;
}

export function listOptInRules(data = store.get()) {
  const memory = ensureMemory(data);
  return memory.channelRules.rules.map((rule) => ({ ...rule }));
}

/** Crea/actualiza una regla opt-in por canal+contacto. */
export function setOptInRule(data, { channel, contact = '*', enabled = true } = {}, { now = new Date().toISOString() } = {}) {
  const memory = ensureMemory(data);
  const normalizedChannel = cleanChannel(channel);
  if (!CHANNEL_MEMORY_CHANNELS.includes(normalizedChannel)) {
    const error = new Error(`Canal no permitido para memoria: ${channel}`);
    error.code = 'INVALID_VALUE';
    error.field = 'channel';
    error.status = 400;
    throw error;
  }
  const normalizedContact = normalizeContact(contact || '*') || '*';
  const existing = memory.channelRules.rules.find((rule) => (
    cleanChannel(rule.channel) === normalizedChannel && normalizeContact(rule.contact || '*') === normalizedContact
  ));
  if (existing) {
    existing.enabled = enabled !== false;
    existing.updatedAt = now;
    return { item: { ...existing }, created: false };
  }
  const rule = {
    id: nextId('MR', memory.channelRules.rules),
    channel: normalizedChannel,
    contact: normalizedContact,
    enabled: enabled !== false,
    createdAt: now,
    updatedAt: now
  };
  memory.channelRules.rules.push(rule);
  memory.updatedAt = now;
  return { item: { ...rule }, created: true };
}

export function deleteOptInRule(data, id) {
  const memory = ensureMemory(data);
  const index = memory.channelRules.rules.findIndex((rule) => String(rule.id) === String(id));
  if (index < 0) return { deleted: false, item: null };
  const [item] = memory.channelRules.rules.splice(index, 1);
  memory.updatedAt = new Date().toISOString();
  return { deleted: true, item };
}

export function channelSettings(data = store.get()) {
  return { ...ensureMemory(data).channelSettings };
}

export function updateChannelSettings(data, patch = {}, { now = new Date().toISOString() } = {}) {
  const memory = ensureMemory(data);
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_CHANNEL_SETTINGS, key)) {
      const error = new Error(`Ajuste de memoria no permitido: ${key}`);
      error.code = 'UNKNOWN_FIELD';
      error.field = key;
      error.status = 400;
      throw error;
    }
    const n = Number(value);
    const bounds = key === 'retentionDays' ? [1, 3650] : key === 'maxItems' ? [1, 5000] : [100, MAX_CHANNEL_TEXT_CHARS];
    if (!Number.isInteger(n) || n < bounds[0] || n > bounds[1]) {
      const error = new Error(`${key} debe ser un entero entre ${bounds[0]} y ${bounds[1]}.`);
      error.code = 'INVALID_VALUE';
      error.field = key;
      error.status = 400;
      throw error;
    }
    memory.channelSettings[key] = n;
  }
  memory.updatedAt = now;
  return { ...memory.channelSettings };
}

function memoryMessageItems(memory) {
  return (Array.isArray(memory.items) ? memory.items : []).filter((item) => item && item.kind === MEMORY_MESSAGE_KIND);
}

export function publicMemoryItem(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    content: item.content,
    summary: item.summary,
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
    source: isPlainObject(item.source) ? { ...item.source } : {},
    links: Array.isArray(item.links) ? [...item.links] : [],
    hash: item.hash || null,
    bytes: Number(item.bytes) || 0,
    createdAt: item.createdAt || null,
    updatedAt: item.updatedAt || null,
    owner: item.owner || null,
    visibility: item.visibility || null,
    archived: item.archived === true
  };
}

function dedupeKey(source) {
  return `${cleanChannel(source?.channel)}|${normalizeContact(source?.from)}|${String(source?.messageId || '')}`;
}

function pruneChannelMessages(memory, { now = Date.now() } = {}) {
  const settings = memory.channelSettings;
  const cutoff = now - Math.max(1, Number(settings.retentionDays) || DEFAULT_CHANNEL_SETTINGS.retentionDays) * 24 * 60 * 60 * 1000;
  const messages = memoryMessageItems(memory).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const remove = new Set();
  for (const item of messages) {
    const created = Date.parse(item.createdAt || '');
    if (Number.isFinite(created) && created < cutoff) remove.add(item.id);
  }
  const remaining = messages.filter((item) => !remove.has(item.id));
  const maxItems = Math.max(1, Number(settings.maxItems) || DEFAULT_CHANNEL_SETTINGS.maxItems);
  if (remaining.length > maxItems) {
    for (const item of remaining.slice(0, remaining.length - maxItems)) remove.add(item.id);
  }
  if (remove.size) {
    memory.items = memory.items.filter((item) => !remove.has(item.id));
  }
  return remove.size;
}

/**
 * Ingesta un mensaje SOLO con opt-in explícito o regla. Devuelve el item si se
 * guardó, o `{stored:false, reason}` si no corresponde.
 */
export function ingestMessage(input = {}, { data = store.get(), now = Date.now() } = {}) {
  const channel = cleanChannel(input.channel);
  const messageId = cleanText(input.messageId, 200);
  const from = cleanText(input.from, 200);
  const rawText = input.text;
  if (!CHANNEL_MEMORY_CHANNELS.includes(channel)) {
    return { stored: false, reason: 'channel-not-allowed', message: `Canal no permitido para memoria: ${channel || '(vacío)'}` };
  }
  if (!messageId) return { stored: false, reason: 'message-id-required', message: 'Falta messageId.' };
  if (!from) return { stored: false, reason: 'from-required', message: 'Falta el remitente del mensaje.' };
  if (typeof rawText !== 'string' || !rawText.trim()) return { stored: false, reason: 'text-required', message: 'El mensaje está vacío.' };
  if (String(input.direction || 'inbound').toLowerCase() !== 'inbound') {
    return { stored: false, reason: 'inbound-only', message: 'Solo se guardan mensajes recibidos por la API oficial.' };
  }
  if ((channel === 'email' || channel === 'gmail') && !gmailReadGranted(data)) {
    return { stored: false, reason: 'gmail-read-scope-required', message: 'Gmail requiere un scope de lectura concedido; no se ingiere nada.' };
  }

  const memory = ensureMemory(data);
  const consent = input.consent === true || input.saveToMemory === true || input.save === true || input.optIn === true;
  const rule = findOptInRule(data, { channel, contact: from });
  if (!consent && !rule) {
    return {
      stored: false,
      reason: 'opt-in-required',
      message: 'No se guarda nada sin consentimiento explícito o una regla opt-in para este contacto.',
      optedIn: false
    };
  }

  const dedupe = dedupeKey({ channel, messageId, from });
  const duplicate = memoryMessageItems(memory).find((item) => dedupeKey(item.source) === dedupe);
  if (duplicate) {
    return { stored: false, duplicate: true, reason: 'duplicate', item: publicMemoryItem(duplicate), optedIn: true };
  }

  const settings = memory.channelSettings;
  const sanitized = sanitizeMemoryText(rawText, { maxChars: settings.maxTextChars });
  const at = safeDate(input.at, new Date(now).toISOString());
  const createdAt = new Date(now).toISOString();
  const hash = crypto.createHash('sha256').update(`${channel}|${messageId}|${from}|${sanitized.text}`, 'utf8').digest('hex');
  const item = {
    id: nextId('MEM', memory.items),
    kind: MEMORY_MESSAGE_KIND,
    title: `Mensaje de ${from} en ${channel}`,
    content: sanitized.text,
    summary: sanitized.text.slice(0, 180),
    tags: ['canal', 'mensaje', channel],
    source: {
      type: 'channel',
      channel,
      messageId,
      from,
      at,
      official: input.official === true || String(input.via || '').toLowerCase() === 'official'
    },
    links: [],
    hash,
    bytes: Buffer.byteLength(sanitized.text, 'utf8'),
    createdAt,
    updatedAt: createdAt,
    owner: 'Owner',
    visibility: CHANNEL_MEMORY_VISIBILITY,
    archived: false
  };
  memory.items.push(item);
  memory.updatedAt = createdAt;
  pruneChannelMessages(memory, { now });
  return {
    stored: true,
    duplicate: false,
    item: publicMemoryItem(item),
    redacted: sanitized.redacted,
    optedInBy: consent ? 'explicit' : 'rule',
    reason: null
  };
}

/** Lista memorias de canal (sin contenido de otros tipos). */
export function listChannelMemories(data = store.get(), { channel, contact, limit = 50, offset = 0 } = {}) {
  const memory = ensureMemory(data);
  const normalizedChannel = channel ? cleanChannel(channel) : null;
  const normalizedContact = contact ? normalizeContact(contact) : null;
  const rows = memoryMessageItems(memory)
    .filter((item) => {
      if (item.archived === true) return false;
      if (normalizedChannel && cleanChannel(item.source?.channel) !== normalizedChannel) return false;
      if (normalizedContact && normalizeContact(item.source?.from) !== normalizedContact) return false;
      return true;
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const size = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)));
  const skip = Math.max(0, Math.round(Number(offset) || 0));
  return {
    items: rows.slice(skip, skip + size).map(publicMemoryItem),
    count: Math.max(0, Math.min(rows.length - skip, size)),
    total: rows.length,
    channel: normalizedChannel,
    contact: normalizedContact
  };
}

/** Borrado por fuente (canal y, opcionalmente, contacto/mensaje). */
export function deleteBySource(data, { channel, contact, messageId } = {}) {
  const memory = ensureMemory(data);
  const normalizedChannel = cleanChannel(channel);
  if (!normalizedChannel) {
    const error = new Error('channel es obligatorio para borrar por fuente.');
    error.code = 'REQUIRED';
    error.field = 'channel';
    error.status = 400;
    throw error;
  }
  const normalizedContact = contact ? normalizeContact(contact) : null;
  const before = memoryMessageItems(memory);
  const ids = new Set();
  for (const item of before) {
    if (cleanChannel(item.source?.channel) !== normalizedChannel) continue;
    if (normalizedContact && normalizeContact(item.source?.from) !== normalizedContact) continue;
    if (messageId && String(item.source?.messageId || '') !== String(messageId)) continue;
    ids.add(item.id);
  }
  if (ids.size) {
    memory.items = memory.items.filter((item) => !ids.has(item.id));
    memory.updatedAt = new Date().toISOString();
  }
  return { deleted: ids.size, ids: [...ids] };
}

export function channelMemoryStatus(data = store.get()) {
  const memory = ensureMemory(data);
  return {
    enabled: true,
    gmailReadGranted: gmailReadGranted(data),
    visibility: CHANNEL_MEMORY_VISIBILITY,
    rules: memory.channelRules.rules.length,
    items: memoryMessageItems(memory).length,
    settings: { ...memory.channelSettings },
    updatedAt: memory.updatedAt || null
  };
}

/**
 * Contexto acotado para el agente: perfil + últimas memorias de canal.
 * No expone contenido de otros tipos de memoria ni secretos (los items ya
 * están redactados).
 */
export function buildAgentMemoryContext(data = store.get(), { limit = 4, maxChars = 1_200 } = {}) {
  const profile = getProfile(data);
  const profileText = profilePrompt(profile, { maxChars: 700 });
  const items = listChannelMemories(data, { limit }).items;
  const lines = [];
  let used = 0;
  for (const item of items) {
    const when = item.source?.at || item.createdAt || '';
    const line = `- ${item.source?.channel || 'canal'} · ${item.source?.from || 'contacto'}${when ? ` · ${String(when).slice(0, 10)}` : ''}: ${item.summary || item.content || ''}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  const text = [`Perfil del Owner:\n${profileText}`, lines.length ? `Memorias recientes (canales):\n${lines.join('\n')}` : '']
    .filter(Boolean).join('\n\n').slice(0, maxChars);
  return {
    profile,
    ownerName: preferredNameOf(profile),
    profileText,
    memoryLines: lines,
    items,
    text,
    count: items.length,
    truncated: items.length >= limit && used >= maxChars
  };
}

/** Alias explícito para prompts. */
export const buildOwnerContext = buildAgentMemoryContext;
