/**
 * Organización: 24 perfiles base, equipos editables y jerarquía declarativa.
 */
import { api } from './api.js';
import { $, esc, promptDialog, toast } from './core.js';
import { on } from './state.js';
import { fillVoiceSelect, loadVoiceCatalog, voiceLabel } from './voices.js';
import { getVoicePreference, setVoicePreference, speakAsync } from './voice.js';

let initialized = false;
let cache = null;
let busy = false;
let brainContext = null;
let brainCurrent = null;
let brainError = '';
let agentRuntime = new Map();
let interactionsByAgent = new Map();
let voiceHydrateToken = 0;

/** Normaliza marcas antiguas que llegan en datos ya existentes (solo presentación). */
function brandText(value) {
  return String(value ?? '')
    .replace(/Agenda Copilot(?: P95)?/gi, 'NOVAGENDA')
    .replace(/Agenda P95/gi, 'NOVAGENDA');
}

let connectors = null;
let connectorBusy = false;
const connectorTests = new Map();
const CONNECTOR_CAPS = ['health', 'read', 'write', 'send', 'execute'];

function closeDialog(id) {
  const dialog = document.getElementById(id);
  try { dialog?.close(); } catch { /* nada */ }
}

function openDialog(id) {
  const dialog = document.getElementById(id);
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 32);
}

function teamOptions(selected = '') {
  return (cache?.teams || [])
    .map((team) => `<option value="${esc(team.id)}" ${team.id === selected ? 'selected' : ''}>${esc(team.name)}</option>`)
    .join('');
}

function managerOptions(selected = '', excludeId = '') {
  const options = ['<option value="">Sin jefe directo (Owner)</option>'];
  for (const member of cache?.members || []) {
    if (member.id === excludeId) continue;
    options.push(`<option value="${esc(member.id)}" ${member.id === selected ? 'selected' : ''}>${esc(member.name)} · ${esc(member.title || member.id)}</option>`);
  }
  return options.join('');
}

function renderSummary() {
  const box = $('#orgSummary');
  if (!box) return;
  if (!cache) { box.innerHTML = '<p class="muted">Cargando organización…</p>'; return; }
  const active = cache.members.filter((member) => member.status !== 'paused').length;
  box.innerHTML = `
    <article class="org-stat"><strong>${cache.members.length}</strong><span>perfiles</span><small>${active} activos</small></article>
    <article class="org-stat"><strong>${cache.teams.length}</strong><span>equipos</span><small>con mando declarado</small></article>
    <article class="org-stat"><strong>${cache.jobs?.length || 0}</strong><span>encargos</span><small>en el Estudio</small></article>
    <article class="org-stat org-stat-note"><strong>${esc(brandText(cache.source || 'NOVAGENDA'))}</strong><span>origen</span><small>Los permisos reales pasan por aprobación. <a class="textbutton" href="#memory" data-nav="memory">Memoria y perfil ›</a></small></article>`;
}

function renderTeams() {
  const box = $('#orgTeams');
  if (!box) return;
  if (!cache) { box.innerHTML = ''; return; }
  box.innerHTML = cache.teams.map((team) => {
    const members = cache.members.filter((member) => member.team === team.id);
    return `<article class="org-team">
      <div class="org-team-head"><div><p class="ha-eyebrow">EQUIPO</p><h3>${esc(team.name)}</h3></div>
        <div class="org-team-actions"><button type="button" class="org-delete" data-org-team-edit="${esc(team.id)}" title="Editar equipo">✎</button><button type="button" class="org-delete" data-org-team-delete="${esc(team.id)}" title="Eliminar equipo">×</button></div></div>
      <p class="muted small">${esc(team.mission || 'Sin misión declarada.')}</p>
      <div class="org-team-members">${members.map((member) => `<button type="button" class="org-mini" data-org-edit="${esc(member.id)}"><span>${esc(member.name)}</span><small>${esc(member.title || 'Agente')}</small></button>`).join('') || '<span class="muted small">Sin agentes. Añade uno desde “＋ Agente”.</span>'}</div>
    </article>`;
  }).join('');
}

function runtimeOf(member) {
  return agentRuntime.get(String(member?.id || '').toLowerCase()) || null;
}

function lastInteractionOf(member) {
  return interactionsByAgent.get(String(member?.id || '').toLowerCase()) || null;
}

function renderMembers() {
  const box = $('#orgMembers');
  const meta = $('#orgMembersMeta');
  if (meta) meta.textContent = cache ? `${cache.members.length} perfiles · ${cache.members.filter((m) => m.status !== 'paused').length} activos` : '';
  if (!box) return;
  if (!cache) { box.innerHTML = ''; return; }
  box.innerHTML = cache.members.map((member) => {
    const team = cache.teams.find((item) => item.id === member.team);
    const manager = cache.members.find((item) => item.id === member.reportsTo);
    const runtime = runtimeOf(member);
    const last = lastInteractionOf(member);
    const status = runtime?.status || member.status || 'active';
    const paused = status === 'paused';
    const load = Number(runtime?.activeJobs ?? runtime?.load ?? 0);
    const free = runtime?.free !== undefined ? runtime.free : status !== 'paused';
    const voice = member.voice || 'system:auto';
    const capabilities = (member.capabilities || []).filter(Boolean);
    const lastText = last
      ? `${fmtShortDate(last.updatedAt || last.createdAt)} · ${last.reply || last.summary || last.text || 'sin detalle'}`
      : 'Sin interacción registrada';
    return `<article class="org-member" data-agent-id="${esc(member.id)}">
      <div class="org-member-top"><div><h4>${esc(member.name)}</h4><p>${esc(member.title || 'Agente')}${team ? ` · ${esc(team.name)}` : ''}</p></div>
        <span class="tag ${paused ? 'off' : 'ok'}">${paused ? 'pausado' : 'activo'}</span></div>
      <div class="org-member-state">
        <span class="org-metric"><b>${load}</b><small>carga</small></span>
        <span class="org-metric"><b>${free ? 'libre' : 'ocupado'}</b><small>disponibilidad</small></span>
        <span class="org-metric"><b>${last ? 'sí' : '—'}</b><small>última interacción</small></span>
      </div>
      <p class="org-member-mission">${esc(member.mission || 'Sin misión declarada.')}</p>
      <div class="org-agent-access" aria-label="Capacidades de contexto">
        <span class="tag ok">Contexto compartido</span>
        <span class="tag">Agenda</span>
        <span class="tag">Memoria</span>
        ${brainContext?.digest ? `<span class="org-agent-context" title="Snapshot compartido: ${esc(brainContext.digest)}">${esc(brainContext.digest)}</span>` : ''}
      </div>
      <div class="caps" title="Capacidades declaradas">${capabilities.map((cap) => `<span>${esc(cap)}</span>`).join('') || '<span>Sin capacidades declaradas</span>'}</div>
      <div class="org-agent-voice-row">
        <label><span>Voz del agente</span><select data-org-agent-voice="${esc(member.id)}" aria-label="Voz de ${esc(member.name)}"><option value="${esc(voice)}">${esc(voiceLabel(voice))}</option></select></label>
        <button type="button" class="ghost small" data-org-voice-test="${esc(member.id)}" aria-label="Probar la voz de ${esc(member.name)}">▶ Probar</button>
      </div>
      <p class="org-last-interaction" title="${esc(lastText)}">Última: ${esc(lastText.slice(0, 140))}${last?.contextDigest ? ` · ${esc(last.contextDigest)}` : ''}</p>
      <footer><small>Reporta a: ${esc(manager?.name || 'Owner')}</small>
        <div class="row-actions"><button type="button" class="ghost small" data-org-edit="${esc(member.id)}">Editar</button><button type="button" class="textbutton danger" data-org-delete="${esc(member.id)}">Eliminar</button></div></footer>
    </article>`;
  }).join('');
  hydrateMemberVoices().catch(() => {});
}

async function hydrateMemberVoices() {
  if (!cache) return;
  const token = ++voiceHydrateToken;
  try { await loadVoiceCatalog(); } catch { return; }
  if (token !== voiceHydrateToken) return;
  const selects = [...document.querySelectorAll('#orgMembers [data-org-agent-voice]')];
  for (const select of selects) {
    const member = cache.members.find((item) => item.id === select.dataset.orgAgentVoice);
    if (!member) continue;
    await fillVoiceSelect(select, member.voice || 'system:auto');
  }
}

async function saveInlineVoice(memberId, select) {
  const member = cache?.members.find((item) => item.id === memberId);
  if (!member || !select) return;
  const voice = select.value || 'system:auto';
  if (voice === (member.voice || 'system:auto')) return;
  const previous = member.voice || 'system:auto';
  select.disabled = true;
  try {
    const result = await api.post('/api/studio/members', {
      id: member.id,
      name: member.name,
      title: member.title || '',
      team: member.team,
      reportsTo: member.reportsTo || null,
      mission: member.mission || '',
      capabilities: member.capabilities || [],
      tools: member.tools || [],
      voice,
      status: member.status || 'active'
    }, { timeoutMs: 20000 });
    if (result?.organization) {
      cache = result.organization;
      cache.jobs = Array.isArray(cache.jobs) ? cache.jobs : [];
      cache.teams = Array.isArray(cache.teams) ? cache.teams : [];
      cache.members = Array.isArray(cache.members) ? cache.members : [];
    } else {
      member.voice = voice;
    }
    setVoicePreference(voice);
    toast(`Voz de ${member.name} actualizada`, 'ok');
    renderOrganization();
    loadBrainContext().catch(() => {});
  } catch (error) {
    select.value = previous;
    toast(error?.message || 'No se pudo guardar la voz del agente', 'bad');
  } finally {
    select.disabled = false;
  }
}

async function previewInlineVoice(memberId, button) {
  const member = cache?.members.find((item) => item.id === memberId);
  const select = document.querySelector(`[data-org-agent-voice="${CSS.escape(memberId)}"]`);
  if (!member || !select) return;
  const voice = select.value || 'system:auto';
  const previous = getVoicePreference();
  const label = button?.textContent || '▶ Probar';
  if (button) { button.disabled = true; button.textContent = 'Probando…'; }
  setVoicePreference(voice);
  try {
    const ok = await speakAsync(`Hola, soy ${member.name}. Esta es una prueba de mi voz para la oficina.`, { force: true, timeoutMs: 20000 });
    toast(ok ? `Voz de ${member.name}: ${voiceLabel(voice)}` : 'No pude reproducir esa voz. Revisa el permiso de audio o la API key de ElevenLabs.', ok ? 'ok' : 'warn');
  } finally {
    setVoicePreference(previous);
    if (button) { button.disabled = false; button.textContent = label; }
  }
}

function fmtShortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('es-CO');
}

function connectorCatalogEntry(kind) {
  return (connectors?.catalog || []).find((entry) => entry.kind === kind) || null;
}

function connectorAuthLabel(item) {
  if (item.hasToken) return 'token cifrado';
  const kind = String(item.authKind || 'none');
  return ({ none: 'sin auth', token: 'token', vault: 'bóveda', google: 'Google OAuth', mcp: 'MCP' })[kind] || kind;
}

function connectorTestDetails(test) {
  if (!test) return '';
  const ok = test.ok === true;
  return `<span class="tag ${ok ? 'ok' : 'bad'}">${ok ? 'Salud OK' : 'Falló'}</span>
    <span class="muted small">${test.status ? `HTTP ${esc(String(test.status))} · ` : ''}${Number(test.latencyMs) || 0} ms${test.delegated ? ' · delegado' : ''}</span>
    ${test.detail ? `<p class="small">${esc(test.detail)}</p>` : ''}
    ${test.error ? `<p class="small">${esc(test.error)}</p>` : ''}`;
}

function renderConnectors() {
  const box = $('#connectorsList');
  const meta = $('#connectorsMeta');
  const gateBox = $('#connectorsGate');
  const newButton = $('#connectorNew');
  if (!box) return;
  if (!connectors) {
    box.innerHTML = '<p class="muted small">Cargando conectores…</p>';
    if (meta) meta.textContent = '';
    return;
  }
  if (newButton) newButton.disabled = connectors.unavailable === true;
  if (connectors.unavailable) {
    if (meta) meta.textContent = 'no disponible';
    if (gateBox) gateBox.textContent = connectors.error || 'Este servidor no expone la API de conectores.';
    box.innerHTML = `<div class="unavailable"><b>Conectores no disponibles</b><p class="small">${esc(connectors.error || 'La ruta /api/studio/connectors no está disponible en esta instancia.')}</p></div>`;
    return;
  }
  const items = connectors.items || [];
  if (meta) meta.textContent = `${items.length} conector(es)`;
  if (gateBox) {
    const gate = connectors.gate;
    gateBox.textContent = !gate
      ? ''
      : gate.disabledByEnv
        ? 'El gate de efectos está desactivado por configuración: solo se permiten lecturas.'
        : gate.available
          ? 'Efectos gobernados por la Oficina: cualquier escritura, envío o ejecución requiere aprobación.'
          : 'La Oficina no está disponible ahora mismo; las lecturas siguen funcionando, los efectos no se ejecutarán.';
  }
  if (!items.length) {
    box.innerHTML = '<p class="muted small">Sin conectores. Añade uno para consultar servicios externos con permisos declarados.</p>';
    return;
  }
  box.innerHTML = items.map((item) => {
    const entry = connectorCatalogEntry(item.kind);
    const test = connectorTests.get(item.id) || item.lastTest;
    const testFailed = item.lastTest && item.lastTest.ok === false;
    const lastTest = item.lastTest
      ? `<span class="tag ${item.lastTest.ok ? 'ok' : 'bad'}">${item.lastTest.ok ? 'salud OK' : 'salud falló'}</span> <span class="muted small">${esc(fmtShortDate(item.lastTest.at))}</span>`
      : '<span class="muted small">sin probar</span>';
    return `<article class="connector-row" data-connector-id="${esc(item.id)}">
      <div class="connector-top">
        <div><p class="eyebrow">${esc(entry?.label || item.kind)}${item.effectful ? ' · con efectos' : ''}</p><h4>${esc(item.name)}</h4>
          <p class="muted small">${esc(item.description || entry?.description || '')}</p></div>
        <span class="tag ${item.enabled ? 'ok' : 'off'}">${item.enabled ? 'activo' : 'desactivado'}</span>
      </div>
      <div class="connector-meta">
        <code title="endpoint">${esc(item.endpoint || 'sin endpoint')}</code>
        <span class="tag off">${esc(connectorAuthLabel(item))}</span>
        ${lastTest}
        ${item.secretCount ? '<span class="tag warn">secreto guardado</span>' : ''}
      </div>
      <p class="small muted">Capacidades: ${(item.capabilities || []).map((cap) => `<span class="cap">${esc(cap)}</span>`).join(' ') || 'ninguna'}
        ${item.healthPath ? ` · salud: <code>${esc(item.healthPath)}</code>` : ''} · timeout ${Number(item.timeoutMs) || 0} ms</p>
      ${testFailed ? '<p class="notice error">La última prueba falló; revisa el endpoint o la autenticación.</p>' : ''}
      <div class="connector-actions">
        <button type="button" class="secondary small" data-connector-test="${esc(item.id)}">Probar</button>
        <button type="button" class="textbutton danger" data-connector-delete="${esc(item.id)}">Eliminar</button>
      </div>
      <div class="connector-test" ${connectorTests.has(item.id) ? '' : 'hidden'} data-connector-result="${esc(item.id)}">${connectorTests.has(item.id) ? connectorTestDetails(test) : ''}</div>
    </article>`;
  }).join('');
}

async function loadConnectors({ force = false } = {}) {
  if (connectors && !force) return connectors;
  try {
    const data = await api.get('/api/studio/connectors', { timeoutMs: 20000 });
    connectors = {
      items: Array.isArray(data?.items) ? data.items : [],
      catalog: Array.isArray(data?.catalog) ? data.catalog : [],
      gate: data?.gate || null,
      unavailable: false,
      error: null
    };
  } catch (error) {
    const missing = error?.status === 404 || error?.code === 'NOT_FOUND' || error?.code === 'ROUTE_NOT_FOUND';
    connectors = {
      items: [],
      catalog: [],
      gate: null,
      unavailable: true,
      error: missing
        ? 'La ruta /api/studio/connectors no está disponible en este servidor.'
        : `No pude cargar los conectores: ${error?.message || 'error de conexión'}`
    };
  }
  renderConnectors();
  return connectors;
}

function setConnectorAlert(message = '', kind = 'bad') {
  const box = $('#connectorAlert');
  if (!box) return;
  if (!message) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  box.className = `alert${kind === 'warn' ? ' warn' : ''}`;
  box.textContent = message;
}

function applyConnectorKind(kind) {
  const entry = connectorCatalogEntry(kind);
  const endpoint = $('#connectorEndpoint');
  const health = $('#connectorHealthPath');
  const hint = $('#connectorEndpointHint');
  const authRef = $('#connectorAuthRef');
  const capsBox = $('#connectorCaps');
  if (endpoint) {
    endpoint.value = entry?.endpointDefault || '';
    endpoint.placeholder = entry?.endpointDefault || 'https://…';
    endpoint.disabled = entry?.delegated === true;
  }
  if (health) health.value = entry?.healthPath || '';
  if (hint) {
    hint.textContent = entry?.delegated
      ? `${entry.label} usa una conexión ya registrada; el endpoint lo resuelve la app.`
      : 'Solo http en loopback o https. Sin credenciales en la URL.';
  }
  if (authRef) {
    authRef.placeholder = kind === 'mcp' ? 'mcp:id-del-servidor' : kind === 'drive' ? 'google:id-de-conexion' : 'none | vault:clave | google:id | mcp:id';
  }
  if (capsBox && entry) {
    capsBox.innerHTML = CONNECTOR_CAPS.map((cap) => {
      const active = entry.defaultCapabilities.includes(cap);
      return `<button type="button" class="chip${active ? ' active' : ''}" data-connector-cap="${cap}" aria-pressed="${active}">${cap}</button>`;
    }).join('');
  }
}

function fillConnectorDialog() {
  if (connectors?.unavailable) { toast('Los conectores no están disponibles en este servidor.', 'warn'); return; }
  if (!connectors?.catalog?.length) { toast('No hay catálogo de conectores disponible.', 'warn'); return; }
  const select = $('#connectorKind');
  if (!select) return;
  select.innerHTML = connectors.catalog.map((entry) => `<option value="${esc(entry.kind)}">${esc(entry.label)}</option>`).join('');
  $('#connectorName').value = '';
  $('#connectorDescription').value = '';
  $('#connectorAuthRef').value = '';
  $('#connectorToken').value = '';
  $('#connectorEnabled').checked = true;
  $('#connectorTimeout').value = '8000';
  $('#connectorMaxBytes').value = '262144';
  setConnectorAlert('');
  applyConnectorKind(select.value);
  openDialog('dlg-connector');
}

async function saveConnector(event) {
  event.preventDefault();
  if (connectorBusy) return;
  const kind = $('#connectorKind')?.value || '';
  const name = $('#connectorName')?.value.trim() || '';
  if (!kind || !name) { setConnectorAlert('Tipo y nombre son obligatorios.'); return; }
  const authRef = $('#connectorAuthRef')?.value.trim() || '';
  const token = $('#connectorToken')?.value || '';
  if (authRef && token) { setConnectorAlert('Envía token o referencia de autenticación, no ambos.'); return; }
  const capabilities = [...document.querySelectorAll('#connectorCaps [data-connector-cap].active')]
    .map((button) => button.dataset.connectorCap);
  const payload = {
    kind,
    name,
    description: $('#connectorDescription')?.value.trim() || '',
    enabled: $('#connectorEnabled')?.checked !== false,
    timeoutMs: Number($('#connectorTimeout')?.value) || 8000,
    maxBytes: Number($('#connectorMaxBytes')?.value) || 262144
  };
  const endpoint = $('#connectorEndpoint')?.value.trim() || '';
  const healthPath = $('#connectorHealthPath')?.value.trim() || '';
  if (endpoint) payload.endpoint = endpoint;
  if (healthPath) payload.healthPath = healthPath;
  if (authRef) payload.authRef = authRef;
  if (token) payload.token = token;
  if (capabilities.length) payload.capabilities = capabilities;
  const button = $('#connectorSave');
  connectorBusy = true;
  if (button) { button.disabled = true; button.textContent = 'Guardando…'; }
  try {
    await api.post('/api/studio/connectors', payload, { timeoutMs: 25000 });
    const tokenField = $('#connectorToken');
    if (tokenField) tokenField.value = '';
    closeDialog('dlg-connector');
    await loadConnectors({ force: true });
    toast('Conector guardado. El token, si lo enviaste, queda cifrado.', 'ok');
  } catch (error) {
    setConnectorAlert(error?.field ? `${error.field}: ${error.message || 'valor inválido'}` : (error?.message || 'No pude guardar el conector.'));
    toast(error?.message || 'No pude guardar el conector.', 'bad');
  } finally {
    connectorBusy = false;
    if (button) { button.disabled = false; button.textContent = 'Guardar conector'; }
  }
}

async function testConnector(id) {
  const item = connectors?.items.find((entry) => entry.id === id);
  if (!item) return;
  const button = document.querySelector(`[data-connector-test="${id}"]`);
  if (button) { button.disabled = true; button.textContent = 'Probando…'; }
  try {
    const result = await api.post(`/api/studio/connectors/${encodeURIComponent(id)}/test`, {}, { timeoutMs: 35000 });
    const updated = result?.item;
    if (updated) connectors.items = connectors.items.map((entry) => (entry.id === updated.id ? updated : entry));
    if (result?.test) connectorTests.set(id, result.test);
    renderConnectors();
    toast(result?.test?.ok ? 'Conector saludable.' : 'El conector respondió con error; revisa el detalle.', result?.test?.ok ? 'ok' : 'warn');
  } catch (error) {
    connectorTests.set(id, { ok: false, error: error?.message || 'Error de red', detail: error?.code || '' });
    renderConnectors();
    toast(error?.message || 'No pude probar el conector.', 'bad');
  }
}

async function deleteConnector(id) {
  const item = connectors?.items.find((entry) => entry.id === id);
  if (!item || !window.confirm(`¿Eliminar el conector ${item.name}? Esta acción no se puede deshacer.`)) return;
  const button = document.querySelector(`[data-connector-delete="${id}"]`);
  if (button) { button.disabled = true; button.textContent = 'Eliminando…'; }
  try {
    await api.del(`/api/studio/connectors/${encodeURIComponent(id)}`, { timeoutMs: 20000 });
    connectorTests.delete(id);
    connectors.items = connectors.items.filter((entry) => entry.id !== id);
    renderConnectors();
    toast('Conector eliminado.', 'ok');
  } catch (error) {
    toast(error?.message || 'No pude eliminar el conector.', 'bad');
    if (button) { button.disabled = false; button.textContent = 'Eliminar'; }
  }
}

export function renderOrganization() {
  renderSummary();
  renderTeams();
  renderMembers();
  renderConnectors();
}

async function loadBrainContext() {
  const box = $('#orgBrainMeta');
  if (!box) return;
  try {
    const [snapshot, current] = await Promise.all([
      api.get('/api/agents/context', { timeoutMs: 8000 }),
      api.get('/api/agents/context/current', { timeoutMs: 8000 })
    ]);
    const members = snapshot?.context?.organization?.members?.length || snapshot?.counts?.organizationMembers || 0;
    const teamCount = snapshot?.context?.organization?.teams?.length || snapshot?.counts?.organizationTeams || 0;
    const view = current?.currentView || snapshot?.ui?.view || snapshot?.context?.ui?.view || 'inicio';
    const agendaCount = snapshot?.counts?.agendaWeek ?? snapshot?.context?.agenda?.week?.length ?? 0;
    const taskCount = snapshot?.counts?.tasksOpen ?? snapshot?.context?.tasks?.openCount ?? 0;
    box.innerHTML = `<span class="tag ok">Cerebro compartido</span> ${members} agentes · ${teamCount} equipos · vista <b>${esc(view)}</b> · ${agendaCount} citas y ${taskCount} tareas en contexto`;
  } catch {
    box.innerHTML = '<span class="tag off">Contexto compartido no disponible</span>';
  }
}

async function runParallel(event) {
  event.preventDefault();
  const button = $('#orgParallelRun');
  const box = $('#orgParallelResults');
  const orders = String($('#orgParallelOrders')?.value || '')
    .split(/\n+/).map((line) => line.trim()).filter(Boolean).slice(0, 8);
  if (orders.length < 2) { toast('Escribe al menos dos órdenes, una por línea.', 'warn'); return; }
  if (button) button.disabled = true;
  if (box) box.innerHTML = '<p class="hint">Los agentes están trabajando en paralelo…</p>';
  try {
    const result = await api.post('/api/agents/delegate/batch', { orders: orders.map((brief) => ({ brief })), limit: 4 }, { timeoutMs: 45000 });
    const items = result?.results || result?.items || [];
    if (box) {
      box.innerHTML = items.map((item, index) => `<div class="org-parallel-row">
        <b>${index + 1}. ${esc(item.agent?.name || item.agentId || 'Agente libre')}</b>
        <span class="tag ${item.ok === false ? 'off' : 'ok'}">${esc(item.status || (item.ok === false ? 'sin agente' : 'listo'))}</span>
        <p>${esc(item.reply || item.message || item.error || 'Sin respuesta')}</p>
      </div>`).join('') || '<p class="hint">No hubo resultados.</p>';
    }
    toast('Lote paralelo completado.', 'ok');
  } catch (error) {
    if (box) box.innerHTML = `<p class="hint bad">${esc(error?.message || 'No pude ejecutar el lote.')}</p>`;
    toast(error?.message || 'No pude ejecutar el lote.', 'bad');
  } finally {
    if (button) button.disabled = false;
  }
}

export async function loadOrganization({ force = false } = {}) {
  if (cache && !force) return cache;
  const data = await api.get('/api/studio/org', { timeoutMs: 20000 });
  cache = data?.organization || null;
  if (cache) {
    cache.jobs = Array.isArray(cache.jobs) ? cache.jobs : [];
    cache.teams = Array.isArray(cache.teams) ? cache.teams : [];
    cache.members = Array.isArray(cache.members) ? cache.members : [];
  }
  renderOrganization();
  loadBrainContext().catch(() => {});
  return cache;
}

function fillAgentDialog(member = null) {
  if (!cache) return;
  const teamSelect = $('#orgAgentTeam');
  const reportSelect = $('#orgAgentReports');
  if (teamSelect) teamSelect.innerHTML = teamOptions(member?.team || cache.teams[0]?.id || '');
  if (reportSelect) reportSelect.innerHTML = managerOptions(member?.reportsTo || '', member?.id || '');
  $('#orgAgentId').value = member?.id || '';
  $('#orgAgentName').value = member?.name || '';
  $('#orgAgentTitle').value = member?.title || '';
  $('#orgAgentMission').value = member?.mission || '';
  $('#orgAgentCaps').value = (member?.capabilities || []).join(', ');
  $('#orgAgentTools').value = (member?.tools || []).join(', ');
  const voice = member?.voice || 'system:auto';
  fillVoiceSelect($('#orgAgentVoice'), voice).catch(() => {});
  setVoicePreference(voice);
  $('#orgAgentDialogTitle').textContent = member ? `Editar ${member.name}` : 'Nuevo agente';
}

function fillTeamDialog(team = null) {
  $('#orgTeamId').value = team?.id || '';
  $('#orgTeamName').value = team?.name || '';
  $('#orgTeamMission').value = team?.mission || '';
  $('#orgTeamDialogTitle').textContent = team ? `Editar ${team.name}` : 'Nuevo equipo';
}

async function saveMember(event) {
  event.preventDefault();
  if (busy) return;
  const id = $('#orgAgentId').value.trim()
    || $('#orgAgentName').value.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const payload = {
    id,
    name: $('#orgAgentName').value.trim(),
    title: $('#orgAgentTitle').value.trim(),
    team: $('#orgAgentTeam').value,
    reportsTo: $('#orgAgentReports').value || null,
    mission: $('#orgAgentMission').value.trim(),
    capabilities: splitList($('#orgAgentCaps').value),
    tools: splitList($('#orgAgentTools').value),
    voice: $('#orgAgentVoice').value || 'system:auto'
  };
  if (!payload.id || !payload.name) { toast('El agente necesita nombre.', 'warn'); return; }
  setVoicePreference(payload.voice);
  busy = true;
  try {
    await api.post('/api/studio/members', payload, { timeoutMs: 20000 });
    closeDialog('dlg-org-agent');
    await loadOrganization({ force: true });
    toast('Agente guardado.', 'ok');
  } catch (error) {
    toast(error?.message || 'No pude guardar el agente.', 'bad');
  } finally { busy = false; }
}

async function saveTeam(event) {
  event.preventDefault();
  if (busy) return;
  const name = $('#orgTeamName').value.trim();
  if (!name) return;
  const existing = $('#orgTeamId').value.trim();
  const id = existing || name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  busy = true;
  try {
    await api.post('/api/studio/teams', { id, name, mission: $('#orgTeamMission').value.trim() }, { timeoutMs: 20000 });
    closeDialog('dlg-org-team');
    await loadOrganization({ force: true });
    toast(existing ? 'Equipo actualizado.' : 'Equipo creado.', 'ok');
  } catch (error) {
    toast(error?.message || 'No pude guardar el equipo.', 'bad');
  } finally { busy = false; }
}

async function deleteMember(id) {
  const member = cache?.members.find((item) => item.id === id);
  if (!member || !window.confirm(`¿Eliminar a ${member.name} de la organización?`)) return;
  try {
    await api.del(`/api/studio/members/${encodeURIComponent(id)}`, { timeoutMs: 20000 });
    await loadOrganization({ force: true });
    toast('Agente eliminado.', 'ok');
  } catch (error) { toast(error?.message || 'No pude eliminar el agente.', 'bad'); }
}

async function deleteTeam(id) {
  const team = cache?.teams.find((item) => item.id === id);
  if (!team || !window.confirm(`¿Eliminar el equipo ${team.name}?`)) return;
  try {
    await api.del(`/api/studio/teams/${encodeURIComponent(id)}`, { timeoutMs: 20000 });
    await loadOrganization({ force: true });
    toast('Equipo eliminado.', 'ok');
  } catch (error) { toast(error?.message || 'No pude eliminar el equipo.', 'bad'); }
}

async function importOrgDna(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const result = await api.post('/api/studio/import', data, { timeoutMs: 30000 });
    await loadOrganization({ force: true });
    toast(`Importados ${result.imported || 0} perfiles de OrgDNA.`, 'ok');
  } catch (error) {
    toast(error?.message || 'No pude importar el JSON de OrgDNA.', 'bad');
  } finally {
    const input = $('#orgImportFile');
    if (input) input.value = '';
  }
}

export function initOrganization() {
  if (initialized) return;
  initialized = true;
  $('#orgNewAgent')?.addEventListener('click', () => { fillAgentDialog(); openDialog('dlg-org-agent'); });
  $('#orgNewTeam')?.addEventListener('click', () => { fillTeamDialog(); openDialog('dlg-org-team'); });
  $('#orgAgentForm')?.addEventListener('submit', saveMember);
  $('#orgParallelBtn')?.addEventListener('click', () => {
    const box = $('#orgParallelResults');
    if (box) box.innerHTML = '';
    openDialog('dlg-org-parallel');
  });
  $('#orgParallelForm')?.addEventListener('submit', runParallel);
  on('navigate', (name) => {
    if (!name) return;
    api.post('/api/agents/context/view', { view: name, source: 'owner' }, { timeoutMs: 5000 }).catch(() => {});
  });
  $('#orgVoicePreview')?.addEventListener('click', async () => {
    const voice = $('#orgAgentVoice')?.value || 'system:auto';
    setVoicePreference(voice);
    const ok = await speakAsync('Hola, soy Jarvis. Reunión el 1 de noviembre a las 10:30; revisaré el punto y coma.', { force: true, timeoutMs: 25000 });
    if (!ok) toast('No pude reproducir esa voz. Revisa el permiso de audio o la API key de ElevenLabs.', 'warn');
  });
  $('#orgVoiceConfigure')?.addEventListener('click', async () => {
    const key = await promptDialog({
      title: 'ElevenLabs · API key',
      text: 'Se guarda cifrada en la bóveda y no se muestra de nuevo. Se usa solo en el servidor para sintetizar las voces de la biblioteca.',
      label: 'API key',
      type: 'password'
    });
    if (!key) return;
    try {
      await api.put('/api/secrets/voice.elevenlabs.apiKey', { value: key });
      await loadVoiceCatalog({ force: true });
      await fillVoiceSelect($('#orgAgentVoice'), $('#orgAgentVoice')?.value || 'system:auto');
      toast('ElevenLabs configurado. Ya puedes elegir sus voces.', 'ok');
    } catch (error) {
      toast(error?.message || 'No pude guardar la API key.', 'bad');
    }
  });
  $('#orgTeamForm')?.addEventListener('submit', saveTeam);
  $('#orgImportBtn')?.addEventListener('click', () => $('#orgImportFile')?.click());
  $('#orgImportFile')?.addEventListener('change', (event) => importOrgDna(event.target.files?.[0]));

  $('#connectorNew')?.addEventListener('click', fillConnectorDialog);
  $('#connectorKind')?.addEventListener('change', (event) => applyConnectorKind(event.target.value));
  $('#connectorCaps')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-connector-cap]');
    if (!chip) return;
    const active = chip.getAttribute('aria-pressed') !== 'true';
    chip.classList.toggle('active', active);
    chip.setAttribute('aria-pressed', String(active));
  });
  $('#connectorForm')?.addEventListener('submit', saveConnector);
  $('#dlg-connector')?.addEventListener('close', () => {
    const token = $('#connectorToken');
    if (token) token.value = '';
  });
  $('#connectorsCard')?.addEventListener('click', (event) => {
    const test = event.target.closest('[data-connector-test]');
    if (test) { testConnector(test.dataset.connectorTest); return; }
    const remove = event.target.closest('[data-connector-delete]');
    if (remove) { deleteConnector(remove.dataset.connectorDelete); }
  });

  $('#view-organization')?.addEventListener('click', (event) => {
    const edit = event.target.closest('[data-org-edit]');
    if (edit) {
      const member = cache?.members.find((item) => item.id === edit.dataset.orgEdit);
      if (member) { fillAgentDialog(member); openDialog('dlg-org-agent'); }
      return;
    }
    const teamEdit = event.target.closest('[data-org-team-edit]');
    if (teamEdit) {
      const team = cache?.teams.find((item) => item.id === teamEdit.dataset.orgTeamEdit);
      if (team) { fillTeamDialog(team); openDialog('dlg-org-team'); }
      return;
    }
    const remove = event.target.closest('[data-org-delete]');
    if (remove) { deleteMember(remove.dataset.orgDelete); return; }
    const teamRemove = event.target.closest('[data-org-team-delete]');
    if (teamRemove) { deleteTeam(teamRemove.dataset.orgTeamDelete); return; }
  });
  document.addEventListener('click', (event) => {
    const close = event.target.closest('[data-close-dialog]');
    if (close) closeDialog(close.dataset.closeDialog);
  });
  loadOrganization().catch((error) => {
    const box = $('#orgSummary');
    if (box) box.innerHTML = `<p class="muted">No pude cargar la organización: ${esc(error?.message || 'error')}</p>`;
  });
  loadConnectors().catch(() => { /* el panel muestra su propio estado */ });
}

