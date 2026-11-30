/**
 * API de perfil digital y memoria de canales opt-in.
 *
 * Vive en `lib/routes/memory-profile.mjs` para no colisionar con el router de
 * memoria persistente/vault (t59) en `lib/routes/memory.mjs`. Auto-discovery.
 *
 *   GET/PUT  /api/memory/profile
 *   GET      /api/memory/channels
 *   POST     /api/memory/channels/ingest
 *   GET/POST /api/memory/channels/opt-in
 *   DELETE   /api/memory/channels/opt-in/:id
 *   DELETE   /api/memory/channels/source
 *   GET/PATCH /api/memory/channels/settings
 */
import {
  bodyOf, paramOf, queryInt, queryString, respond, route
} from '../agenda/http.mjs';
import { isPlainObject, text } from '../validate.mjs';
import { HttpError, ValidationError } from '../http/errors.mjs';
import { store } from '../store.mjs';
import {
  PROFILE_FIELDS, PROFILE_ARRAY_FIELDS, getProfile, memoryProfileSnapshot, updateProfile
} from '../memory/profile.mjs';
import {
  CHANNEL_MEMORY_CHANNELS, buildAgentMemoryContext, channelMemoryStatus, channelSettings, deleteBySource,
  deleteOptInRule, ingestMessage, listChannelMemories, listOptInRules, setOptInRule,
  updateChannelSettings
} from '../memory/channels.mjs';

export const name = 'memory-profile';
export const priority = 120;

const PROFILE_UPDATE_FIELDS = Object.freeze(PROFILE_FIELDS);
const INGEST_FIELDS = Object.freeze([
  'channel', 'messageId', 'text', 'from', 'at', 'consent', 'save', 'saveToMemory', 'optIn',
  'direction', 'official', 'via'
]);
const OPT_IN_FIELDS = Object.freeze(['channel', 'contact', 'enabled']);
const SETTINGS_FIELDS = Object.freeze(['retentionDays', 'maxItems', 'maxTextChars']);

function assertBody(body, allowed, { allowEmpty = false } = {}) {
  if (!isPlainObject(body)) throw new ValidationError('body', 'INVALID_BODY', 'El cuerpo debe ser un objeto JSON.');
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new ValidationError(key, 'UNKNOWN_FIELD', `Campo no permitido: ${key}`);
  }
  if (!allowEmpty && Object.keys(body).length === 0) {
    throw new ValidationError('body', 'EMPTY_PATCH', 'El cuerpo no puede estar vacío.');
  }
  return body;
}

function booleanValue(value, field, fallback = false) {
  if (value === undefined) return fallback;
  if (value === true || value === 'true' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 0 || value === '0') return false;
  throw new ValidationError(field, 'INVALID_TYPE', `${field} debe ser booleano.`);
}

function channelValue(value) {
  const clean = text(value, { field: 'channel', required: true, min: 2, max: 40, allowEmpty: false }).toLowerCase();
  if (!CHANNEL_MEMORY_CHANNELS.includes(clean)) {
    throw new ValidationError('channel', 'INVALID_VALUE', `channel debe ser uno de: ${CHANNEL_MEMORY_CHANNELS.join(', ')}.`);
  }
  return clean;
}

function profileBody(value) {
  const body = assertBody(value, PROFILE_UPDATE_FIELDS, { allowEmpty: false });
  for (const [key, item] of Object.entries(body)) {
    if (PROFILE_ARRAY_FIELDS.includes(key)) {
      if (!Array.isArray(item)) throw new ValidationError(key, 'INVALID_TYPE', `${key} debe ser un array de textos.`);
      if (item.length > 20) throw new ValidationError(key, 'TOO_LONG', `${key} admite 20 elementos.`);
      body[key] = item.map((entry, index) => text(entry, {
        field: `${key}[${index}]`, required: true, min: 1, max: 200, allowEmpty: false
      }));
    } else {
      body[key] = text(item, { field: key, required: key === 'preferredName', max: key === 'fullName' ? 160 : 200, allowEmpty: key !== 'preferredName' });
    }
  }
  return body;
}

function fromStoreError(error) {
  if (error instanceof HttpError || error instanceof ValidationError) return error;
  return new HttpError(Number(error.status) || 400, error.code || 'VALIDATION', error.message || 'Datos de memoria no válidos.', { field: error.field });
}

async function profileGet(ctx) {
  return respond(ctx, 200, { ok: true, ...memoryProfileSnapshot(store.get()), status: channelMemoryStatus(store.get()) });
}

async function profilePut(ctx) {
  const patch = profileBody(await bodyOf(ctx));
  let item;
  try {
    await store.mutate((data) => { item = updateProfile(data, patch); }, { label: 'memory-profile' });
  } catch (error) {
    throw fromStoreError(error);
  }
  return respond(ctx, 200, { ok: true, item, profile: item, status: channelMemoryStatus(store.get()) });
}

async function profilePatch(ctx) {
  return profilePut(ctx);
}

async function channelsGet(ctx) {
  const channel = queryString(ctx, 'channel', '') || null;
  const contact = queryString(ctx, 'contact', '') || null;
  const limit = queryInt(ctx, 'limit', 50, { min: 1, max: 200 });
  const offset = queryInt(ctx, 'offset', 0, { min: 0, max: 100000 });
  const result = listChannelMemories(store.get(), { channel, contact, limit, offset });
  return respond(ctx, 200, { ok: true, ...result, status: channelMemoryStatus(store.get()) });
}

async function channelsIngest(ctx) {
  const body = assertBody(await bodyOf(ctx), INGEST_FIELDS, { allowEmpty: false });
  const channel = channelValue(body.channel);
  const messageId = text(body.messageId, { field: 'messageId', required: true, min: 1, max: 200, allowEmpty: false });
  const from = text(body.from, { field: 'from', required: true, min: 1, max: 200, allowEmpty: false });
  const messageText = text(body.text, { field: 'text', required: true, min: 1, max: 20_000, allowEmpty: false });
  const direction = body.direction === undefined ? 'inbound' : text(body.direction, { field: 'direction', required: true, max: 20, allowEmpty: false }).toLowerCase();
  if (direction !== 'inbound') throw new ValidationError('direction', 'INVALID_VALUE', 'Solo se aceptan mensajes recibidos (inbound).');
  const input = {
    channel,
    messageId,
    from,
    text: messageText,
    at: body.at === undefined ? undefined : text(body.at, { field: 'at', max: 60, allowEmpty: false }),
    direction,
    consent: booleanValue(body.consent, 'consent') || booleanValue(body.save, 'save') || booleanValue(body.saveToMemory, 'saveToMemory') || booleanValue(body.optIn, 'optIn'),
    official: body.official === undefined ? true : booleanValue(body.official, 'official'),
    via: body.via === undefined ? 'official-api' : text(body.via, { field: 'via', max: 40, allowEmpty: true })
  };
  let result;
  try {
    await store.mutate((data) => { result = ingestMessage(input, { data }); }, { label: 'memory-channel-ingest' });
  } catch (error) {
    throw fromStoreError(error);
  }
  const status = result.stored ? 201 : 200;
  return respond(ctx, status, {
    ok: result.stored === true,
    stored: result.stored === true,
    ...result,
    status: channelMemoryStatus(store.get())
  });
}

async function optInGet(ctx) {
  return respond(ctx, 200, {
    ok: true,
    items: listOptInRules(store.get()),
    gmailReadGranted: channelMemoryStatus(store.get()).gmailReadGranted,
    status: channelMemoryStatus(store.get())
  });
}

async function optInPost(ctx) {
  const body = assertBody(await bodyOf(ctx), OPT_IN_FIELDS, { allowEmpty: false });
  const channel = channelValue(body.channel);
  const contact = body.contact === undefined ? '*' : text(body.contact, { field: 'contact', max: 200, allowEmpty: false });
  const enabled = booleanValue(body.enabled, 'enabled', true);
  let result;
  try {
    await store.mutate((data) => { result = setOptInRule(data, { channel, contact, enabled }); }, { label: 'memory-opt-in' });
  } catch (error) {
    throw fromStoreError(error);
  }
  return respond(ctx, result.created ? 201 : 200, { ok: true, ...result, status: channelMemoryStatus(store.get()) });
}

async function optInDelete(ctx) {
  const id = paramOf(ctx, 'id');
  if (!/^MR-\d{1,6}$/i.test(String(id || ''))) throw new ValidationError('id', 'INVALID_FORMAT', 'El id de regla debe ser MR-0001.');
  let result;
  await store.mutate((data) => { result = deleteOptInRule(data, id); }, { label: 'memory-opt-in-delete' });
  if (!result.deleted) throw new HttpError(404, 'MEMORY_RULE_NOT_FOUND', `No encontré la regla ${id}.`);
  return respond(ctx, 200, { ok: true, ...result });
}

async function sourceDelete(ctx) {
  const channel = channelValue(queryString(ctx, 'channel', ''));
  const contact = queryString(ctx, 'contact', '') || null;
  const messageId = queryString(ctx, 'messageId', '') || null;
  let result;
  await store.mutate((data) => { result = deleteBySource(data, { channel, contact, messageId }); }, { label: 'memory-channel-delete' });
  return respond(ctx, 200, { ok: true, ...result, status: channelMemoryStatus(store.get()) });
}

async function settingsGet(ctx) {
  return respond(ctx, 200, { ok: true, settings: channelSettings(store.get()), status: channelMemoryStatus(store.get()) });
}

async function settingsPatch(ctx) {
  const body = assertBody(await bodyOf(ctx), SETTINGS_FIELDS, { allowEmpty: false });
  let settings;
  try {
    await store.mutate((data) => { settings = updateChannelSettings(data, body); }, { label: 'memory-channel-settings' });
  } catch (error) {
    throw fromStoreError(error);
  }
  return respond(ctx, 200, { ok: true, settings, status: channelMemoryStatus(store.get()) });
}

export const routes = [
  { method: 'GET', path: '/api/memory/profile', name: 'memory.profile.get', handler: route(profileGet) },
  { method: 'PUT', path: '/api/memory/profile', name: 'memory.profile.put', handler: route(profilePut) },
  { method: 'PATCH', path: '/api/memory/profile', name: 'memory.profile.patch', handler: route(profilePatch) },
  { method: 'GET', path: '/api/memory/channels', name: 'memory.channels.list', handler: route(channelsGet) },
  { method: 'POST', path: '/api/memory/channels/ingest', name: 'memory.channels.ingest', handler: route(channelsIngest) },
  { method: 'GET', path: '/api/memory/channels/opt-in', name: 'memory.channels.optin.list', handler: route(optInGet) },
  { method: 'POST', path: '/api/memory/channels/opt-in', name: 'memory.channels.optin.set', handler: route(optInPost) },
  { method: 'DELETE', path: '/api/memory/channels/opt-in/:id', name: 'memory.channels.optin.delete', handler: route(optInDelete) },
  { method: 'DELETE', path: '/api/memory/channels/source', name: 'memory.channels.source.delete', handler: route(sourceDelete) },
  { method: 'GET', path: '/api/memory/channels/settings', name: 'memory.channels.settings.get', handler: route(settingsGet) },
  { method: 'PATCH', path: '/api/memory/channels/settings', name: 'memory.channels.settings.patch', handler: route(settingsPatch) }
];

export { getProfile, ingestMessage, buildAgentMemoryContext };

export default { name, priority, routes };
