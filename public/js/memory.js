/**
 * Memoria persistente de NOVAGENDA: recuerdos, perfil del Owner, ingesta
 * consentida de archivos y export Obsidian.
 *
 * Todo se lee y escribe por la API de memoria; el navegador nunca recibe
 * secretos ni rutas bloqueadas con contenido.
 */
import { api } from './api.js';
import { $, confirmDialog, esc, openDialog, closeDialog, toast } from './core.js';

const AGENT_VISIBILITIES = new Set(['shared', 'agents']);
const KIND_LABEL = { note: 'Nota', file: 'Archivo', message: 'Mensaje', profile: 'Perfil' };
const VISIBILITY_LABEL = { private: 'Privada', interno: 'Interna', shared: 'Compartida', agents: 'Agentes' };
const VISIBILITY_HINT = {
  private: 'Solo tú',
  interno: 'Solo tú',
  shared: 'Visible para agentes',
  agents: 'Visible para agentes'
};

let initialized = false;
let loading = false;
let items = [];
let stats = null;
let currentProfile = null;
let currentDetail = null;
let ingestPreview = null;
let searchTimer = null;

function errorMessage(error) {
  if (error?.status === 404) return 'La memoria no está disponible en este servidor.';
  return error?.message || 'No pude completar la operación de memoria.';
}

function fmtDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('es-CO');
}

function formatBytes(value) {
  const number = Number(value) || 0;
  if (number < 1024) return `${number} B`;
  if (number < 1024 * 1024) return `${(number / 1024).toFixed(1)} KB`;
  return `${(number / (1024 * 1024)).toFixed(1)} MB`;
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 20);
}

function agentVisible(item) {
  return !item.archived && AGENT_VISIBILITIES.has(String(item.visibility || '').toLowerCase());
}

function setNoteAlert(message = '') {
  const box = $('#memoryNoteAlert');
  if (!box) return;
  box.hidden = !message;
  box.textContent = message;
}

function setProfileStatus(message = '', kind = '') {
  const box = $('#memoryProfileStatus');
  if (!box) return;
  box.textContent = message;
  box.className = `hint${kind ? ` ${kind}` : ''}`;
}

function setIngestBusy(value) {
  for (const id of ['#memoryPreviewBtn', '#memoryIngestBtn']) {
    const button = $(id);
    if (button) button.disabled = value || (id === '#memoryIngestBtn' && !ingestPreview?.counts?.ingested);
  }
}

function renderStats() {
  const box = $('#memoryStats');
  if (!box) return;
  if (!stats) { box.innerHTML = '<p class="muted small">Leyendo memoria…</p>'; return; }
  const agentItems = items.filter(agentVisible).length;
  box.innerHTML = `
    <article class="memory-stat"><strong>${Number(stats.active) || 0}</strong><span>recuerdos activos</span><small>${Number(stats.items) || 0} en total</small></article>
    <article class="memory-stat"><strong>${agentItems}</strong><span>visibles para agentes</span><small>en esta vista</small></article>
    <article class="memory-stat"><strong>${Number(stats.archived) || 0}</strong><span>archivados</span><small>${Number(stats.sources) || 0} fuentes</small></article>
    <article class="memory-stat"><strong>${formatBytes(stats.bytes)}</strong><span>texto guardado</span><small>límite 20 MB</small></article>`;
}

function fillProfile(profile = {}) {
  currentProfile = profile;
  const fields = {
    '#memoryPreferredName': profile.preferredName || '',
    '#memoryFullName': profile.fullName || '',
    '#memoryRole': profile.role || '',
    '#memoryTone': profile.tone || '',
    '#memoryStyle': profile.style || '',
    '#memoryPriorities': (profile.priorities || []).join(', '),
    '#memoryCommitments': (profile.commitments || []).join(', ')
  };
  for (const [selector, value] of Object.entries(fields)) {
    const field = $(selector);
    if (field) field.value = value;
  }
  const meta = $('#memoryProfileMeta');
  if (meta) meta.textContent = profile.updatedAt ? `Actualizado ${fmtDate(profile.updatedAt)}` : 'Perfil inicial';
}

function renderAgentsNote() {
  const box = $('#memoryAgentsNote');
  if (!box) return;
  const visible = items.filter(agentVisible);
  box.innerHTML = visible.length
    ? `<b>${visible.length} recuerdo(s) visible(s) para agentes.</b> Se incluyen en el contexto acotado de Jarvis; las notas privadas/internas no salen del Owner.`
    : 'Los agentes solo verán recuerdos con acceso «Compartida» o «Agentes». Privada/Interna queda solo para ti.';
}

function memoryCard(item) {
  const visible = agentVisible(item);
  const tags = (item.tags || []).slice(0, 5).map((tag) => `<span class="tag">${esc(tag)}</span>`).join('');
  const source = item.source?.path || item.source?.channel || item.source?.url || item.source?.type || 'manual';
  return `<article class="memory-item" data-memory-id="${esc(item.id)}" role="listitem">
    <div class="memory-item-head">
      <div><p class="eyebrow">${esc(KIND_LABEL[item.kind] || item.kind || 'Nota')} · ${esc(fmtDate(item.updatedAt || item.createdAt))}</p><h4>${esc(item.title || 'Sin título')}</h4></div>
      <span class="tag ${visible ? 'ok' : 'off'}">${esc(visible ? 'visible para agentes' : 'solo Owner')}</span>
    </div>
    <p class="memory-summary">${esc(item.summary || 'Sin resumen')}</p>
    <div class="memory-item-meta">
      ${tags}
      <span class="memory-source" title="${esc(source)}">${esc(source)}</span>
      ${item.archived ? '<span class="tag warn">archivado</span>' : ''}
    </div>
    <div class="memory-item-actions">
      <button type="button" class="ghost small" data-memory-open="${esc(item.id)}">Ver detalle</button>
      <button type="button" class="textbutton danger" data-memory-forget="${esc(item.id)}">Olvidar</button>
    </div>
  </article>`;
}

function renderList() {
  const box = $('#memoryList');
  const meta = $('#memoryListMeta');
  if (!box) return;
  if (meta) meta.textContent = stats ? `${items.length} de ${stats.total ?? items.length} · ${formatBytes(stats.bytes)}` : '';
  renderAgentsNote();
  if (!items.length) {
    box.innerHTML = '<div class="empty">No hay recuerdos con estos filtros. Añade una nota o ingiere un archivo que tú elijas.</div>';
    return;
  }
  box.innerHTML = items.map(memoryCard).join('');
}

async function loadMemory({ quiet = false } = {}) {
  if (loading) return;
  loading = true;
  if (!quiet) {
    const box = $('#memoryList');
    if (box) box.innerHTML = '<p class="muted small">Leyendo memoria…</p>';
  }
  try {
    const params = new URLSearchParams({ limit: '100', offset: '0' });
    const query = $('#memorySearch')?.value.trim();
    const kind = $('#memoryKindFilter')?.value;
    const visibility = $('#memoryVisibilityFilter')?.value;
    const archived = $('#memoryArchivedFilter')?.value === 'true';
    const tag = $('#memoryTagFilter')?.value.trim();
    const source = $('#memorySourceFilter')?.value.trim();
    if (query) params.set('q', query);
    if (kind) params.set('kind', kind);
    if (archived) params.set('archived', 'true');
    if (tag) params.set('tag', tag);
    if (source) params.set('source', source);
    const list = await api.get(`/api/memory?${params.toString()}`);
    let loadedItems = Array.isArray(list?.items) ? list.items : [];
    if (visibility) loadedItems = loadedItems.filter((item) => String(item.visibility || 'private') === visibility);
    items = loadedItems;
    stats = list?.stats ? { ...list.stats, total: items.length } : null;
    let profile = currentProfile;
    try {
      const profileData = await api.get('/api/memory/profile');
      profile = profileData?.profile || profileData?.item || profile;
    } catch { /* el perfil es opcional para listar */ }
    renderStats();
    fillProfile(profile || {});
    renderList();
  } catch (error) {
    const box = $('#memoryList');
    if (box) box.innerHTML = `<div class="unavailable"><b>Memoria no disponible</b><p class="small">${esc(errorMessage(error))}</p></div>`;
    const statsBox = $('#memoryStats');
    if (statsBox) statsBox.innerHTML = '';
    if (!quiet) toast(errorMessage(error), 'bad');
  } finally {
    loading = false;
  }
}

async function saveProfile(event) {
  event.preventDefault();
  const button = $('#memoryProfileSave');
  const payload = {
    preferredName: $('#memoryPreferredName')?.value.trim() || '',
    fullName: $('#memoryFullName')?.value.trim() || '',
    role: $('#memoryRole')?.value.trim() || '',
    tone: $('#memoryTone')?.value.trim() || '',
    style: $('#memoryStyle')?.value.trim() || '',
    priorities: splitList($('#memoryPriorities')?.value),
    commitments: splitList($('#memoryCommitments')?.value)
  };
  if (!payload.preferredName || !payload.role) {
    setProfileStatus('El nombre preferido y el rol son obligatorios.', 'bad');
    return;
  }
  if (button) button.disabled = true;
  setProfileStatus('Guardando…');
  try {
    const result = await api.put('/api/memory/profile', payload, { timeoutMs: 20000 });
    fillProfile(result?.profile || result?.item || payload);
    setProfileStatus('Perfil guardado. Los agentes usarán estos datos.', 'ok');
    toast('Perfil de memoria guardado', 'ok');
  } catch (error) {
    setProfileStatus(errorMessage(error), 'bad');
    toast(errorMessage(error), 'bad');
  } finally {
    if (button) button.disabled = false;
  }
}

function openNoteDialog() {
  setNoteAlert('');
  const form = $('#memoryNoteForm');
  form?.reset();
  const visibility = $('#memoryNoteVisibility');
  if (visibility) visibility.value = 'private';
  openDialog('#dlg-memory-note');
  setTimeout(() => $('#memoryNoteTitle')?.focus(), 80);
}

async function saveNote(event) {
  event.preventDefault();
  const title = $('#memoryNoteTitle')?.value.trim() || '';
  const content = $('#memoryNoteContent')?.value || '';
  if (!title || !content.trim()) { setNoteAlert('El título y el contenido son obligatorios.'); return; }
  const button = $('#memoryNoteSave');
  if (button) button.disabled = true;
  setNoteAlert('');
  try {
    await api.post('/api/memory', {
      title,
      content,
      kind: 'note',
      tags: splitList($('#memoryNoteTags')?.value),
      visibility: $('#memoryNoteVisibility')?.value || 'private'
    }, { timeoutMs: 25000 });
    closeDialog('#dlg-memory-note');
    await loadMemory({ quiet: true });
    toast('Nota guardada en la memoria', 'ok');
  } catch (error) {
    setNoteAlert(errorMessage(error));
  } finally {
    if (button) button.disabled = false;
  }
}

async function openDetail(id) {
  try {
    const result = await api.get(`/api/memory/${encodeURIComponent(id)}`);
    const item = result?.item;
    if (!item) throw new Error('Recuerdo no encontrado.');
    currentDetail = item;
    const title = $('#memoryDetailTitle');
    if (title) title.textContent = item.title || 'Recuerdo';
    const meta = $('#memoryDetailMeta');
    if (meta) {
      meta.innerHTML = `<span class="tag ${agentVisible(item) ? 'ok' : 'off'}">${esc(VISIBILITY_HINT[item.visibility] || item.visibility || 'Privada')}</span>
        <span class="tag">${esc(KIND_LABEL[item.kind] || item.kind || 'Nota')}</span>
        <span class="muted small">${esc(fmtDate(item.updatedAt || item.createdAt))}</span>
        ${item.archived ? '<span class="tag warn">archivado</span>' : ''}`;
    }
    const tags = $('#memoryDetailTags');
    if (tags) tags.innerHTML = (item.tags || []).map((tag) => `<span>${esc(tag)}</span>`).join('');
    const content = $('#memoryDetailContent');
    if (content) content.textContent = item.content || '(sin contenido)';
    const source = $('#memoryDetailSource');
    if (source) {
      const sourceText = item.source?.path || item.source?.channel || item.source?.url || item.source?.type || 'manual';
      source.textContent = `Fuente: ${sourceText}${item.bytes ? ` · ${formatBytes(item.bytes)}` : ''}`;
    }
    const archive = $('#memoryArchiveBtn');
    if (archive) archive.disabled = item.archived === true;
    openDialog('#dlg-memory-detail');
  } catch (error) {
    toast(errorMessage(error), 'bad');
  }
}

async function archiveDetail() {
  if (!currentDetail) return;
  const ok = await confirmDialog({
    title: 'Archivar recuerdo',
    text: `«${currentDetail.title}» dejará de aparecer en la memoria activa. Podrás verlo en Archivados.`,
    okLabel: 'Archivar',
    danger: false
  });
  if (!ok) return;
  try {
    await api.post(`/api/memory/${encodeURIComponent(currentDetail.id)}/archive`, { confirm: true }, { timeoutMs: 20000 });
    closeDialog('#dlg-memory-detail');
    currentDetail = null;
    await loadMemory({ quiet: true });
    toast('Recuerdo archivado', 'ok');
  } catch (error) {
    toast(errorMessage(error), 'bad');
  }
}

async function deleteDetail() {
  if (!currentDetail) return;
  const ok = await confirmDialog({
    title: 'Olvidar definitivamente',
    text: `«${currentDetail.title}» se eliminará de la memoria y no se podrá recuperar. Los agentes dejarán de verlo.`,
    okLabel: 'Olvidar',
    danger: true
  });
  if (!ok) return;
  try {
    await api.del(`/api/memory/${encodeURIComponent(currentDetail.id)}`, { body: { confirm: true }, timeoutMs: 20000 });
    closeDialog('#dlg-memory-detail');
    currentDetail = null;
    await loadMemory({ quiet: true });
    toast('Recuerdo olvidado', 'warn');
  } catch (error) {
    toast(errorMessage(error), 'bad');
  }
}

async function forgetFromList(id) {
  const item = items.find((entry) => entry.id === id);
  if (!item) return;
  const ok = await confirmDialog({
    title: 'Olvidar recuerdo',
    text: `«${item.title}» se eliminará de la memoria. Esta acción no se puede deshacer.`,
    okLabel: 'Olvidar',
    danger: true
  });
  if (!ok) return;
  try {
    await api.del(`/api/memory/${encodeURIComponent(id)}`, { body: { confirm: true }, timeoutMs: 20000 });
    await loadMemory({ quiet: true });
    toast('Recuerdo olvidado', 'warn');
  } catch (error) {
    toast(errorMessage(error), 'bad');
  }
}

function ingestPaths() {
  return String($('#memoryPaths')?.value || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 20);
}

function ingestPayload(dryRun) {
  const paths = ingestPaths();
  if (!paths.length) {
    toast('Escribe al menos una ruta absoluta que quieras revisar.', 'warn');
    return null;
  }
  return {
    paths,
    tags: splitList($('#memoryIngestTags')?.value),
    recursive: $('#memoryRecursive')?.checked === true,
    dryRun,
    ...(dryRun ? {} : { confirm: true })
  };
}

function reportGroup(title, entries, kind) {
  if (!Array.isArray(entries) || !entries.length) return '';
  return `<section class="memory-report-group ${kind}"><h4>${esc(title)} (${entries.length})</h4>
    <ul>${entries.slice(0, 20).map((entry) => `<li><span>${esc(entry.path || entry.title || entry.file || '—')}</span><small>${esc(entry.reason || entry.error || entry.detail || '')}</small></li>`).join('')}</ul>
  </section>`;
}

function renderIngestReport(report) {
  const box = $('#memoryIngestReport');
  if (!box) return;
  box.hidden = false;
  const counts = report?.counts || {};
  box.innerHTML = `<div class="memory-report-head">
      <span class="tag ${report?.dryRun ? 'warn' : 'ok'}">${report?.dryRun ? 'Previsualización · no se guardó nada' : 'Ingesta aplicada'}</span>
      <span class="muted small">${counts.ingested || 0} ingeridos · ${counts.skipped || 0} omitidos · ${counts.blocked || 0} bloqueados · ${counts.errors || 0} errores</span>
    </div>
    ${reportGroup('Ingeridos', report?.ingested, 'ok')}
    ${reportGroup('Omitidos', report?.skipped, 'warn')}
    ${reportGroup('Bloqueados por seguridad', report?.blocked, 'bad')}
    ${reportGroup('Errores', report?.errors, 'bad')}
    <p class="hint">Solo se leen las rutas seleccionadas. Los secretos bloqueados no se muestran ni se guardan.</p>`;
}

async function previewIngest() {
  const payload = ingestPayload(true);
  if (!payload) return;
  setIngestBusy(true);
  try {
    const report = await api.post('/api/memory/ingest', payload, { timeoutMs: 60000 });
    ingestPreview = report;
    renderIngestReport(report);
    const apply = $('#memoryIngestBtn');
    if (apply) apply.disabled = !(report?.counts?.ingested > 0);
    toast('Previsualización lista; aún no se guardó nada.', 'ok');
  } catch (error) {
    toast(errorMessage(error), 'bad');
  } finally {
    setIngestBusy(false);
  }
}

async function applyIngest() {
  if (!ingestPreview) return;
  const payload = ingestPayload(false);
  if (!payload) return;
  const ok = await confirmDialog({
    title: 'Guardar archivos en memoria',
    text: `Se leerán ${payload.paths.length} ruta(s) y se guardará el texto extraído de los archivos permitidos. Los secretos se bloquearán. ¿Continuar?`,
    okLabel: 'Ingerir',
    danger: false
  });
  if (!ok) return;
  setIngestBusy(true);
  try {
    const report = await api.post('/api/memory/ingest', payload, { timeoutMs: 120000 });
    renderIngestReport(report);
    ingestPreview = null;
    const apply = $('#memoryIngestBtn');
    if (apply) apply.disabled = true;
    await loadMemory({ quiet: true });
    toast('Archivos añadidos a la memoria', 'ok');
  } catch (error) {
    toast(errorMessage(error), 'bad');
  } finally {
    setIngestBusy(false);
  }
}

function exportMemory() {
  const link = document.createElement('a');
  link.href = '/api/memory/export?includeArchived=true';
  link.download = 'novagenda-memory.zip';
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  toast('Preparando export Obsidian…', 'ok');
}

export async function renderMemory() {
  if (!initialized) initMemory();
  await loadMemory();
}

export function initMemory() {
  if (initialized) return;
  initialized = true;

  $('#memoryNewBtn')?.addEventListener('click', openNoteDialog);
  $('#memoryNoteForm')?.addEventListener('submit', saveNote);
  $('#memoryProfileForm')?.addEventListener('submit', saveProfile);
  $('#memoryArchiveBtn')?.addEventListener('click', archiveDetail);
  $('#memoryDeleteBtn')?.addEventListener('click', deleteDetail);
  $('#memoryExportBtn')?.addEventListener('click', exportMemory);
  $('#memoryTutorialBtn')?.addEventListener('click', () => $('#drawerTour')?.click());
  $('#memoryPreviewBtn')?.addEventListener('click', previewIngest);
  $('#memoryIngestBtn')?.addEventListener('click', applyIngest);
  $('#memoryRefresh')?.addEventListener('click', () => loadMemory());

  $('#memoryList')?.addEventListener('click', (event) => {
    const forget = event.target.closest('[data-memory-forget]');
    if (forget) { event.stopPropagation(); forgetFromList(forget.dataset.memoryForget); return; }
    const open = event.target.closest('[data-memory-open]');
    if (open) { openDetail(open.dataset.memoryOpen); return; }
    const card = event.target.closest('[data-memory-id]');
    if (card) openDetail(card.dataset.memoryId);
  });

  const scheduleSearch = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadMemory(), 280);
  };
  $('#memorySearch')?.addEventListener('input', scheduleSearch);
  $('#memoryTagFilter')?.addEventListener('input', scheduleSearch);
  $('#memorySourceFilter')?.addEventListener('input', scheduleSearch);
  for (const selector of ['#memoryKindFilter', '#memoryVisibilityFilter', '#memoryArchivedFilter']) {
    $(selector)?.addEventListener('change', () => loadMemory());
  }

  loadMemory().catch(() => {});
}
