/**
 * Memoria persistente compartida (NOVAGENDA).
 *
 *   GET    /api/memory?q=&kind=&tag=&source=&limit=&offset=&archived=
 *   GET    /api/memory/search?...
 *   POST   /api/memory                 {title,content,kind?,tags?,links?,source?,visibility?}
 *   GET    /api/memory/:id
 *   PATCH  /api/memory/:id             campos parciales
 *   POST   /api/memory/:id/archive     {confirm:true}
 *   DELETE /api/memory/:id             {confirm:true}
 *   GET    /api/memory/stats
 *   GET    /api/memory/export          ZIP Obsidian
 *
 * El perfil y los canales los expone el módulo memory-profile (t61); aquí no
 * se duplican rutas para evitar conflictos.
 */
import {
  bodyOf, paramOf, queryBool, queryInt, queryString
} from '../agenda/http.mjs';
import { HttpError } from '../http/errors.mjs';
import {
  archiveMemory, createMemory, deleteMemory, exportMemoryZip, getMemory,
  listMemories, memoryStats, updateMemory
} from '../memory/vault.mjs';

export const name = 'memory';
export const priority = 119;

async function bodyObject(ctx, { allowEmpty = true } = {}) {
  const body = await bodyOf(ctx);
  if (body === undefined || body === null) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'INVALID_BODY', 'Se espera un objeto JSON.', { field: 'body' });
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'INVALID_BODY', 'Se espera un objeto JSON.', { field: 'body' });
  }
  return body;
}

function queryOptions(ctx) {
  return {
    q: queryString(ctx, 'q', '') || '',
    kind: queryString(ctx, 'kind', null),
    tag: queryString(ctx, 'tag', null),
    tags: String(queryString(ctx, 'tags', '') || '').split(',').map((item) => item.trim()).filter(Boolean),
    source: queryString(ctx, 'source', null),
    archived: queryBool(ctx, 'archived', false),
    limit: queryInt(ctx, 'limit', 50, { min: 1, max: 200 }),
    offset: queryInt(ctx, 'offset', 0, { min: 0, max: 20_000 })
  };
}

function listRoute(ctx) {
  return ctx.json(200, { ok: true, ...listMemories(queryOptions(ctx)) });
}

function searchRoute(ctx) {
  return ctx.json(200, { ok: true, ...listMemories(queryOptions(ctx)) });
}

async function createRoute(ctx) {
  const body = await bodyObject(ctx, { allowEmpty: false });
  const item = await createMemory({
    title: body.title,
    content: body.content,
    summary: body.summary,
    kind: body.kind,
    tags: body.tags,
    links: body.links,
    source: body.source,
    owner: body.owner,
    visibility: body.visibility
  });
  return ctx.json(201, { ok: true, item, stats: memoryStats() });
}

function getRoute(ctx) {
  return ctx.json(200, { ok: true, item: getMemory(paramOf(ctx, 'id')) });
}

async function patchRoute(ctx) {
  const body = await bodyObject(ctx, { allowEmpty: false });
  const item = await updateMemory(paramOf(ctx, 'id'), {
    title: body.title,
    content: body.content,
    summary: body.summary,
    kind: body.kind,
    tags: body.tags,
    links: body.links,
    source: body.source,
    visibility: body.visibility
  });
  return ctx.json(200, { ok: true, item, stats: memoryStats() });
}

async function archiveRoute(ctx) {
  const body = await bodyObject(ctx);
  const confirm = body.confirm === true || queryBool(ctx, 'confirm', false);
  const item = await archiveMemory(paramOf(ctx, 'id'), { confirm });
  return ctx.json(200, { ok: true, item, archived: true, stats: memoryStats() });
}

async function deleteRoute(ctx) {
  const body = await bodyObject(ctx);
  const confirm = body.confirm === true || queryBool(ctx, 'confirm', false);
  const item = await deleteMemory(paramOf(ctx, 'id'), { confirm });
  return ctx.json(200, { ok: true, item, deleted: true, stats: memoryStats() });
}

function statsRoute(ctx) {
  return ctx.json(200, { ok: true, ...memoryStats() });
}

function exportRoute(ctx) {
  const result = exportMemoryZip({ includeArchived: queryBool(ctx, 'includeArchived', false) });
  ctx.res.statusCode = 200;
  ctx.res.setHeader('content-type', 'application/zip');
  ctx.res.setHeader('content-disposition', `attachment; filename="${result.filename.replace(/"/g, '')}"`);
  ctx.res.setHeader('content-length', String(result.buffer.length));
  ctx.res.end(result.buffer);
}

export const routes = [
  { method: 'GET', path: '/api/memory', name: 'memory.list', handler: listRoute },
  { method: 'GET', path: '/api/memory/search', name: 'memory.search', handler: searchRoute },
  { method: 'POST', path: '/api/memory', name: 'memory.create', maxBodyBytes: 3_200_000, handler: createRoute },
  { method: 'GET', path: '/api/memory/stats', name: 'memory.stats', handler: statsRoute },
  { method: 'GET', path: '/api/memory/export', name: 'memory.export', handler: exportRoute },
  { method: 'GET', path: '/api/memory/:id', name: 'memory.get', handler: getRoute },
  { method: 'PATCH', path: '/api/memory/:id', name: 'memory.update', maxBodyBytes: 3_200_000, handler: patchRoute },
  { method: 'POST', path: '/api/memory/:id/archive', name: 'memory.archive', handler: archiveRoute },
  { method: 'DELETE', path: '/api/memory/:id', name: 'memory.delete', handler: deleteRoute }
];

