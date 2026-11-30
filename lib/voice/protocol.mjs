/**
 * Contrato de eventos de voz en tiempo real (carril nativo).
 * Solo validación; no abre sockets ni reproduce audio.
 */
export const PROTOCOL_VERSION = 1;

export const CLIENT_EVENTS = Object.freeze({
  'session.start': { required: ['sessionId', 'channel', 'userId'], optional: ['sampleRate'] },
  'audio.start': { required: ['turnId'], optional: [] },
  'audio.chunk': { required: ['turnId', 'seq', 'pcm16Base64'], optional: [] },
  'audio.end': { required: ['turnId'], optional: [] },
  barge_in: { required: [], optional: ['atMs', 'confidence'] },
  'tts.cancel': { required: [], optional: ['utteranceId'] },
  'session.stop': { required: [], optional: [] }
});

export const SERVER_EVENTS = Object.freeze({
  'session.ready': { required: ['sessionId', 'capabilities'], optional: [] },
  'asr.partial': { required: ['turnId', 'text'], optional: [] },
  'asr.final': { required: ['turnId', 'text'], optional: [] },
  'agent.thinking': { required: ['turnId'], optional: [] },
  'agent.token': { required: ['turnId', 'delta'], optional: [] },
  'tts.start': { required: ['utteranceId', 'turnId'], optional: [] },
  'tts.end': { required: ['utteranceId'], optional: ['interrupted'] },
  'turn.end': { required: ['turnId', 'reason'], optional: [] },
  'agent.pending': { required: ['pending'], optional: [] },
  error: { required: ['code', 'message'], optional: ['recoverable'] }
});

export class ProtocolError extends Error {
  constructor(code, message, field = null) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.field = field;
    this.status = 400;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requiredText(value, field, max = 200) {
  if (typeof value !== 'string' || !value.trim()) throw new ProtocolError('INVALID_EVENT', `${field} es obligatorio.`, field);
  if (value.length > max) throw new ProtocolError('INVALID_EVENT', `${field} excede ${max} caracteres.`, field);
  return value.trim();
}

function optionalNumber(value, field, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new ProtocolError('INVALID_EVENT', `${field} fuera de rango.`, field);
  }
  return number;
}

function parseBase64(value, field) {
  const text = requiredText(value, field, 2_000_000);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new ProtocolError('INVALID_EVENT', `${field} no es base64 válido.`, field);
  }
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length > 64 * 1024) throw new ProtocolError('INVALID_EVENT', `${field} supera 64 KiB.`, field);
  if (bytes.length % 2 !== 0) throw new ProtocolError('INVALID_EVENT', `${field} debe contener PCM16 de 2 bytes por muestra.`, field);
  return bytes;
}

export function validateEvent(raw, { direction = 'client', phase = null } = {}) {
  if (!isObject(raw)) throw new ProtocolError('INVALID_EVENT', 'El evento debe ser un objeto.');
  const type = requiredText(raw.type, 'type', 40);
  const table = direction === 'server' ? SERVER_EVENTS : CLIENT_EVENTS;
  const schema = table[type];
  if (!schema) throw new ProtocolError('UNKNOWN_EVENT', `Evento no permitido: ${type}.`, 'type');
  for (const field of schema.required) {
    if (raw[field] === undefined || raw[field] === null || raw[field] === '') {
      throw new ProtocolError('MISSING_FIELD', `${field} es obligatorio para ${type}.`, field);
    }
  }
  for (const key of Object.keys(raw)) {
    if (key === 'type' || schema.required.includes(key) || schema.optional.includes(key)) continue;
    throw new ProtocolError('UNKNOWN_FIELD', `Campo no permitido en ${type}: ${key}.`, key);
  }

  if (type === 'session.start') {
    requiredText(raw.sessionId, 'sessionId', 120);
    requiredText(raw.channel, 'channel', 40);
    requiredText(raw.userId, 'userId', 80);
    const sampleRate = optionalNumber(raw.sampleRate, 'sampleRate', { min: 8_000, max: 48_000 });
    return { ...raw, sampleRate: sampleRate || 16_000 };
  }
  if (type.startsWith('audio.') || type === 'asr.partial' || type === 'asr.final' || type === 'agent.thinking' || type === 'turn.end') {
    requiredText(raw.turnId, 'turnId', 120);
  }
  if (type === 'audio.chunk') {
    requiredText(raw.turnId, 'turnId', 120);
    const seq = optionalNumber(raw.seq, 'seq', { min: 0, max: 10_000_000 });
    if (!Number.isInteger(seq)) throw new ProtocolError('INVALID_EVENT', 'seq debe ser entero.', 'seq');
    parseBase64(raw.pcm16Base64, 'pcm16Base64');
    return { ...raw, seq };
  }
  if (type === 'session.ready') {
    requiredText(raw.sessionId, 'sessionId', 120);
    if (!isObject(raw.capabilities)) throw new ProtocolError('INVALID_EVENT', 'capabilities debe ser objeto.', 'capabilities');
  }
  if (type === 'agent.token') requiredText(raw.delta, 'delta', 8_000);
  if (type === 'tts.start') {
    requiredText(raw.utteranceId, 'utteranceId', 120);
    requiredText(raw.turnId, 'turnId', 120);
  }
  if (type === 'tts.end') requiredText(raw.utteranceId, 'utteranceId', 120);
  if (type === 'turn.end') requiredText(raw.reason, 'reason', 80);
  if (type === 'agent.pending' && !isObject(raw.pending)) throw new ProtocolError('INVALID_EVENT', 'pending debe ser objeto.', 'pending');
  if (type === 'error') {
    requiredText(raw.code, 'code', 80);
    requiredText(raw.message, 'message', 500);
  }
  return { ...raw };
}

export function parseClientEvent(raw) {
  return validateEvent(raw, { direction: 'client' });
}

export function parseServerEvent(raw) {
  return validateEvent(raw, { direction: 'server' });
}
