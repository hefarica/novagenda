/**
 * Registro permanente de interacciones Owner ↔ agentes.
 *
 * Cada turno se guarda como una memoria más (kind note), no solo en la ventana
 * rodante de 12 mensajes. Se redactan secretos antes de tocar disco y el
 * resultado queda disponible para búsqueda, agentes y export Obsidian.
 */
import crypto from 'node:crypto';
import { store } from '../store.mjs';
import { createMemory, memoryState } from './vault.mjs';

const MAX_TOTAL = 20_000;

function redact(value) {
  return String(value || '')
    .replace(/(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/xox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SLACK_TOKEN]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]')
    .replace(/(?:password|passwd|contrase(?:n|ñ)a|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED_SECRET]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, '[REDACTED_CARD]');
}

function settingEnabled() {
  const data = store.get();
  const value = data?.memory?.settings?.captureInteractions;
  return value !== false; // el Owner pidió persistencia total; se puede apagar por API
}

function interactionId(seed) {
  return `INT-${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12).toUpperCase()}`;
}

function agentRecords(data = store.get()) {
  if (!data.agents || typeof data.agents !== 'object' || Array.isArray(data.agents)) data.agents = {};
  if (!Array.isArray(data.agents.interactions)) data.agents.interactions = [];
  return data.agents.interactions;
}

async function persistAgentRecord(record) {
  try {
    await store.mutate((data) => {
      const records = agentRecords(data);
      if (records.some((item) => item.id === record.id || item.interactionId === record.interactionId)) return;
      records.push(record);
      while (records.length > 2000) records.shift();
    }, { label: 'agent-interaction' });
  } catch { /* la memoria no debe romper la respuesta */ }
}

/**
 * Guarda una interacción completa. Devuelve el item o null si está desactivada.
 * Incluye agentId/agentName/order/contextDigest para consultar por agente.
 */
export async function captureInteraction({
  channel = 'web', userId = 'local', text = '', reply = '', source = 'deterministic',
  intent = null, actions = [], at = new Date().toISOString(),
  agentId = 'owner', agentName = 'Owner', order = null, result = null, contextDigest = null
}) {
  if (!settingEnabled()) return null;
  const user = redact(text).replace(/\s+/g, ' ').trim().slice(0, 4000);
  const answer = redact(reply).replace(/\s+/g, ' ').trim().slice(0, 6000);
  if (!user && !answer) return null;
  const cleanAgentId = String(agentId || 'owner').trim().slice(0, 80) || 'owner';
  const cleanAgentName = String(agentName || (cleanAgentId === 'owner' ? 'Owner' : cleanAgentId)).trim().slice(0, 120);
  const cleanOrder = Number.isInteger(Number(order)) ? Number(order) : null;
  const resultText = result === null || result === undefined
    ? ''
    : (typeof result === 'string' ? redact(result) : redact(JSON.stringify(result))).slice(0, 2000);
  const conversation = `${channel}:${userId}`;
  const id = interactionId(`${conversation}|${cleanAgentId}|${at}|${user}|${answer}`);
  const existing = memoryState().items?.some((item) => item.source?.interactionId === id)
    || (agentRecords(store.get()) || []).some((item) => item.interactionId === id);
  if (existing) return null;
  let item = null;
  try {
    item = await createMemory({
      kind: 'note',
      title: `Interacción ${at.slice(0, 16).replace('T', ' ')} · ${cleanAgentId} · ${channel}`,
      content: [
        `**Agente:** ${cleanAgentName} (${cleanAgentId})`,
        cleanOrder ? `**Orden:** ${cleanOrder}` : null,
        `**Usuario:** ${user || '(vacío)'}`,
        `**Agente responde:** ${answer || '(sin respuesta)'}`,
        resultText ? `**Resultado:** ${resultText}` : null,
        contextDigest ? `**Contexto:** ${contextDigest}` : null
      ].filter(Boolean).join('\n\n'),
      summary: `${cleanAgentName}: ${user || answer}`.slice(0, 240),
      tags: ['interaction', channel, `agent:${cleanAgentId}`],
      source: {
        type: 'interaction', channel, userId, conversation, interactionId: id,
        agentId: cleanAgentId, agentName: cleanAgentName, order: cleanOrder,
        result: resultText || null, contextDigest: contextDigest ? String(contextDigest).slice(0, 80) : null
      },
      visibility: 'agents',
      owner: 'Owner'
    }, { actor: 'owner' });
  } catch { /* el registro por agente sigue disponible */ }
  await persistAgentRecord({
    id: item?.id || `INT-${id.slice(4, 16)}`,
    interactionId: id,
    agentId: cleanAgentId,
    agentName: cleanAgentName,
    channel,
    userId,
    conversation,
    text: user,
    reply: answer,
    summary: `${cleanAgentName}: ${user || answer}`.slice(0, 240),
    order: cleanOrder,
    result: resultText || null,
    contextDigest: contextDigest ? String(contextDigest).slice(0, 80) : null,
    at
  });
  return item;
}

/** Alias en español para integraciones nuevas. */
export const capturarInteraccion = captureInteraction;

/** Lista interacciones, filtrables por agente/canal; conserva las del Owner. */
export function listInteractions({ agentId = null, ownerOnly = false, channel = null, limit = 50, offset = 0 } = {}) {
  const wantedAgent = agentId === null || agentId === undefined ? null : String(agentId).trim().toLowerCase();
  const wantedChannel = channel ? String(channel).trim().toLowerCase() : null;
  const records = agentRecords(store.get());
  const rows = new Map();
  for (const record of records) {
    const key = record.interactionId || record.id;
    if (!key) continue;
    rows.set(key, {
      id: record.id || `INT-${String(key).slice(4, 16)}`,
      title: record.title || `Interacción · ${record.agentId || 'owner'}`,
      summary: record.summary || '',
      createdAt: record.at || record.createdAt || null,
      updatedAt: record.at || record.updatedAt || record.createdAt || null,
      channel: record.channel || null,
      userId: record.userId || null,
      conversation: record.conversation || null,
      agentId: record.agentId || 'owner',
      agentName: record.agentName || 'Owner',
      order: record.order ?? null,
      result: record.result || null,
      contextDigest: record.contextDigest || null,
      text: record.text || '',
      reply: record.reply || ''
    });
  }
  // Interacciones heredadas del vault (t59) que aún no tengan registro
  // por agente: se conservan, con agente `owner` si no hay dato.
  for (const item of memoryState().items || []) {
    if (item.source?.type !== 'interaction') continue;
    const key = item.source.interactionId || item.id;
    if (!key || rows.has(key)) continue;
    rows.set(key, {
      id: item.id,
      title: item.title,
      summary: item.summary,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      channel: item.source?.channel || null,
      userId: item.source?.userId || null,
      conversation: item.source?.conversation || null,
      agentId: item.source?.agentId || 'owner',
      agentName: item.source?.agentName || 'Owner',
      order: item.source?.order ?? null,
      result: item.source?.result || null,
      contextDigest: item.source?.contextDigest || null,
      text: item.content || '',
      reply: ''
    });
  }
  const filtered = [...rows.values()]
    .filter((item) => {
      if (ownerOnly && String(item.agentId).toLowerCase() !== 'owner') return false;
      if (wantedAgent && String(item.agentId).toLowerCase() !== wantedAgent) return false;
      if (wantedChannel && String(item.channel || '').toLowerCase() !== wantedChannel) return false;
      return true;
    })
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  const max = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)));
  const skip = Math.max(0, Math.round(Number(offset) || 0));
  return {
    items: filtered.slice(skip, skip + max),
    total: filtered.length,
    count: Math.max(0, Math.min(filtered.length - skip, max)),
    offset: skip,
    agentId: wantedAgent,
    ownerOnly: ownerOnly === true
  };
}

/** Estadística rápida para la UI/API. */
export function interactionStats() {
  const rows = listInteractions({ limit: 200 });
  const byAgent = {};
  for (const item of rows.items) {
    const id = item.agentId || 'owner';
    byAgent[id] = (byAgent[id] || 0) + 1;
  }
  return { total: rows.total, limit: MAX_TOTAL, owner: byAgent.owner || 0, byAgent };
}
