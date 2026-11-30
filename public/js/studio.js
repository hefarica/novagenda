/**
 * Estudio: encargos asíncronos con cola, QA independiente, sandbox, presets
 * visuales y descarga de artefactos.
 *
 * El POST crea el job (202) y el worker del servidor lo procesa; aquí se hace
 * polling de GET /api/studio/jobs hasta done/failed, con un máximo de 4 min.
 * El seguimiento se cancela al salir de la vista o con «Dejar de seguir».
 */
import { api } from './api.js';
import { $, esc, toast } from './core.js';
import { loadOrganization } from './organization.js';

let initialized = false;
let posting = false;
let jobs = [];
let worker = null;
let selectedJobId = null;
let pollingId = null;
let pollTimer = null;
let pollEndsAt = 0;
let pollFailures = 0;

const POLL_MS = 1200;
const MAX_POLL_MS = 4 * 60 * 1000;
const MAX_ATTEMPTS = 3;

const STATUS_LABEL = {
  queued: 'En cola',
  running: 'Generando',
  retrying: 'Reintentando',
  done: 'Entregado',
  failed: 'Falló'
};

const PRESETS = [
  { id: 'ejecutivo', label: 'Ejecutivo', description: 'Sobrio, institucional y orientado a decisión.', colors: ['#1F3864', '#2E74B5', '#9DC3E6'] },
  { id: 'creativo', label: 'Creativo', description: 'Cálido, editorial y con energía visual.', colors: ['#C2410C', '#0F766E', '#EAB308'] },
  { id: 'datos', label: 'Datos y KPIs', description: 'Analítico, con rejilla y acentos de medición.', colors: ['#0B3B4A', '#E0A100', '#6FD3E0'] },
  { id: 'academico', label: 'Académico', description: 'Serif, riguroso y con jerarquía de ponencia.', colors: ['#6B1D2A', '#B08D3F', '#D8C79B'] }
];

const CHECK_LABELS = {
  'slides-count': 'Diapositivas suficientes',
  cover: 'Portada',
  notes: 'Notas del orador',
  downloadable: 'Descargable',
  document: 'Documento registrado',
  sections: 'Secciones',
  files: 'Archivos del proyecto',
  readme: 'README',
  tests: 'Pruebas incluidas',
  sandbox: 'Sandbox de pruebas'
};

function setStatus(text, kind = '') {
  const el = $('#studioEngine');
  if (!el) return;
  el.textContent = text;
  el.className = `tag${kind ? ` ${kind}` : ''}`;
}

function fmtDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('es-CO');
}

function fmtRelative(value) {
  if (!value) return '';
  const ms = Date.parse(value) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'ahora';
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `en ${seconds} s` : `en ${Math.round(seconds / 60)} min`;
}

function presetById(id) {
  return PRESETS.find((preset) => preset.id === String(id || '').toLowerCase()) || null;
}

function renderPresetSelector() {
  const select = $('#studioStyle');
  if (!select) return;
  const current = presetById(select.value) || PRESETS[0];
  select.value = current.id;
  const hint = $('#studioPresetHint');
  if (hint) hint.textContent = `${current.description} Cambia portada, secciones y paleta en el PPTX.`;
  const swatches = $('#studioPresetSwatches');
  if (swatches) {
    swatches.innerHTML = current.colors.map((color) => `<span class="studio-swatch" style="background:${color}" title="${color}"></span>`).join('')
      + `<small class="muted">${esc(current.label)}</small>`;
  }
}

function fillTeams(org) {
  const select = $('#studioTeam');
  if (!select) return;
  select.innerHTML = '<option value="">Equipo completo / Jarvis</option>' + (org?.teams || [])
    .map((team) => `<option value="${esc(team.id)}">${esc(team.name)}</option>`).join('');
}

function slidePreview(slides = []) {
  if (!Array.isArray(slides) || !slides.length) return '<p class="muted small">Sin diapositivas todavía.</p>';
  return `<div class="studio-slides">${slides.map((slide, index) => `
    <article class="studio-slide">
      <span class="studio-slide-number">${String(index + 1).padStart(2, '0')}</span>
      <div>
        <p class="eyebrow">${esc(slide.layout || 'content')}</p>
        <h4>${esc(slide.title || 'Sin título')}</h4>
        ${slide.subtitle ? `<p class="muted small">${esc(slide.subtitle)}</p>` : ''}
        ${Array.isArray(slide.bullets) && slide.bullets.length ? `<ul>${slide.bullets.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
        ${slide.table ? `<p class="small muted">Tabla: ${esc((slide.table.headers || []).join(' · '))}</p>` : ''}
        ${slide.notes ? `<details><summary>Notas del orador</summary><p class="small">${esc(slide.notes)}</p></details>` : ''}
      </div>
    </article>`).join('')}</div>`;
}

function coverPreview(artifact, { large = false } = {}) {
  const preview = artifact?.preview;
  if (!preview?.dataUrl) return '';
  const label = `${artifact?.visual?.label || preview.label || artifact?.preset || 'Preset'} · portada`;
  return `<figure class="studio-cover${large ? ' large' : ''}">
    <img src="${esc(preview.dataUrl)}" alt="${esc(label)}" loading="lazy" />
    <figcaption class="muted small">${esc(label)}</figcaption>
  </figure>`;
}

function paletteStrip(visual) {
  const palette = visual?.palette;
  if (!palette) return '';
  const colors = [palette.primary, palette.accent, palette.secondary, palette.surface].filter(Boolean);
  return `<div class="studio-palette" aria-label="Paleta del preset">${colors.map((color) => `<span style="background:#${esc(String(color).replace('#', ''))}" title="#${esc(String(color).replace('#', ''))}"></span>`).join('')}</div>`;
}

function artifactView(job, { preview = false } = {}) {
  const artifact = job.artifact;
  if (!artifact) return '';
  if (artifact.kind === 'presentation') {
    const presetLabel = artifact.visual?.label || presetById(artifact.preset)?.label || artifact.preset || '';
    return `<div class="studio-artifact${preview ? ' preview' : ''}">
      ${preview ? coverPreview(artifact, { large: true }) : ''}
      <div><p class="eyebrow">PRESENTACIÓN${presetLabel ? ` · ${esc(presetLabel)}` : ''}</p><h4>${esc(artifact.title || job.title)}</h4>
      <p class="muted small">${esc(artifact.subtitle || '')} · ${artifact.slides?.length || 0} diapositivas</p>
      ${paletteStrip(artifact.visual)}</div>
      <a class="primary small" href="${esc(artifact.downloadUrl)}" download>Descargar PPTX</a></div>`;
  }
  if (artifact.kind === 'document') {
    return `<div class="studio-artifact"><div><p class="eyebrow">DOCUMENTO</p><h4>${esc(artifact.filename || job.title)}</h4></div><a class="primary small" href="${esc(artifact.downloadUrl)}" download>Descargar DOCX</a></div>`;
  }
  if (artifact.kind === 'code') {
    return `<div class="studio-artifact"><div><p class="eyebrow">PROYECTO DE CÓDIGO${job.fallback ? ' · BORRADOR PARCIAL' : ''}</p><h4>${esc(artifact.filename || job.title)}</h4><p class="muted small">${(artifact.files || []).length} archivos · el código no se ejecuta fuera del sandbox</p><div class="caps">${(artifact.files || []).slice(0, 12).map((file) => `<span>${esc(file)}</span>`).join('')}</div></div><a class="primary small" href="${esc(artifact.downloadUrl)}" download>Descargar ZIP</a></div>`;
  }
  return '';
}

function qaVerdictClass(verdict) {
  return verdict === 'pass' ? 'ok' : 'bad';
}

function qaView(job) {
  const qa = job.qa;
  if (!qa) {
    if (job.status !== 'done') return '';
    return '<p class="studio-qa-missing">Sin informe de QA registrado para este encargo. <span class="tag bad">No publicable</span></p>';
  }
  const checks = Array.isArray(qa.checks) ? qa.checks : [];
  const findings = Array.isArray(qa.findings) ? qa.findings : [];
  const publishable = job.publishable === true;
  const failed = qa.verdict !== 'pass';
  return `<section class="studio-qa ${failed ? 'failed' : 'passed'}" aria-label="Control de calidad">
    <div class="studio-qa-head">
      <span class="tag ${qaVerdictClass(qa.verdict)}">QA ${qa.verdict === 'pass' ? 'superado' : 'necesita revisión'}</span>
      <span class="tag ${publishable ? 'ok' : 'bad'}">${publishable ? 'Publicable' : 'No publicable'}</span>
      ${qa.reviewerPass === false ? '<span class="tag warn">el revisor pide cambios</span>' : ''}
      ${qa.deterministicFailed ? '<span class="tag bad">fallo determinista</span>' : ''}
    </div>
    ${checks.length ? `<ul class="qa-checks">${checks.map((check) => `<li class="${check.ok ? 'ok' : 'bad'}"><span aria-hidden="true">${check.ok ? '✓' : '✗'}</span> <b>${esc(CHECK_LABELS[check.id] || check.id)}</b> <small>${esc(check.detail || '')}</small></li>`).join('')}</ul>` : ''}
    ${findings.length ? `<ul class="qa-findings">${findings.map((finding) => `<li class="finding ${esc(finding.severity || 'info')}"><b>${esc(finding.severity || 'info')}</b> ${esc(finding.problem || '')}${finding.requiredFix ? ` · <em>${esc(finding.requiredFix)}</em>` : ''}</li>`).join('')}</ul>` : ''}
    <p class="muted small">${esc(qa.reviewer || 'QA independiente')}${qa.provider ? ` · ${esc(qa.provider)}${qa.model ? `/${esc(qa.model)}` : ''}` : ''}${qa.checkedAt ? ` · ${esc(fmtDate(qa.checkedAt))}` : ''}</p>
  </section>`;
}

function sandboxDetail(job) {
  const sandbox = job.sandbox;
  if (!sandbox) return '';
  const scanned = Array.isArray(sandbox.scannedFiles) ? sandbox.scannedFiles : [];
  const findings = Array.isArray(sandbox.findings) ? sandbox.findings : [];
  const tap = sandbox.tap || null;
  const output = [sandbox.stdoutTail, sandbox.stderrTail].filter(Boolean).join('\n').slice(0, 2500);
  return `<div id="sandbox-${esc(job.id)}" class="sandbox-detail" hidden>
    <div class="sandbox-grid">
      <div><span class="muted small">Ejecutado</span><b>${sandbox.executed ? 'sí' : 'no'}</b></div>
      <div><span class="muted small">Duración</span><b>${Number(sandbox.durationMs || 0)} ms</b></div>
      <div><span class="muted small">Salida</span><b>${sandbox.exitCode === null || sandbox.exitCode === undefined ? '—' : esc(String(sandbox.exitCode))}${sandbox.timedOut ? ' · timeout' : ''}</b></div>
      <div><span class="muted small">Pruebas</span><b>${tap ? `${esc(String(tap.pass ?? '?'))} OK · ${esc(String(tap.fail ?? 0))} fallos` : '—'}</b></div>
    </div>
    ${scanned.length ? `<p class="small"><b>Archivos escaneados:</b> ${scanned.slice(0, 30).map((file) => `<code>${esc(file)}</code>`).join(' ')}${scanned.length > 30 ? ` +${scanned.length - 30}` : ''}</p>` : ''}
    ${findings.length ? `<ul class="qa-findings">${findings.map((finding) => `<li class="finding ${esc(finding.severity || 'high')}"><b>${esc(finding.code || finding.severity || 'hallazgo')}</b> ${esc(finding.detail || '')}${finding.file ? ` · <code>${esc(finding.file)}${finding.line ? `:${finding.line}` : ''}</code>` : ''}</li>`).join('')}</ul>` : ''}
    ${output ? `<pre class="sandbox-output">${esc(output)}</pre>` : ''}
    ${sandbox.command ? `<p class="muted small">Comando (informativo, nunca se ejecuta desde el navegador): <code>${esc((sandbox.command || []).join(' '))}</code></p>` : ''}
  </div>`;
}

function sandboxView(job) {
  const sandbox = job.sandbox;
  if (!sandbox) return '';
  const status = String(sandbox.status || 'skipped');
  const kind = status === 'passed' ? 'ok' : ['failed', 'blocked'].includes(status) ? 'bad' : 'warn';
  return `<section class="studio-sandbox" aria-label="Sandbox de código">
    <div class="studio-sandbox-head">
      <span class="tag ${kind}">Sandbox ${esc(status)}</span>
      <small class="muted">${esc(sandbox.summary || sandbox.reason || '')}</small>
      <button type="button" class="ghost small" data-studio-sandbox="${esc(job.id)}" aria-expanded="false" aria-controls="sandbox-${esc(job.id)}">Ver detalle</button>
    </div>
    ${sandbox.findings?.length ? `<p class="small muted">${sandbox.findings.length} hallazgo(s) de seguridad.</p>` : ''}
    ${sandboxDetail(job)}
  </section>`;
}

function jobStatusBadge(job) {
  const kind = job.status === 'done' ? (job.publishable === false ? 'warn' : 'ok') : job.status === 'failed' ? 'bad' : 'warn';
  const suffix = job.status === 'retrying' ? ` · ${Number(job.attempts) || 1}/${MAX_ATTEMPTS}` : '';
  return `<span class="tag ${kind}">${esc(STATUS_LABEL[job.status] || job.status)}${suffix}</span>`;
}

function renderJobs() {
  const box = $('#studioJobs');
  const meta = $('#studioJobsMeta');
  if (meta) {
    const queue = worker ? ` · cola ${worker.running ? 'activa' : 'detenida'}` : '';
    meta.textContent = `${jobs.length} encargo(s)${queue}${worker?.lastError ? ' · error del worker' : ''}`;
  }
  if (!box) return;
  if (!jobs.length) {
    box.innerHTML = '<p class="muted small">Todavía no hay encargos. Describe uno y pulsa “Generar encargo”.</p>';
    return;
  }
  box.innerHTML = jobs.map((job) => `<article class="studio-job${job.id === selectedJobId ? ' selected' : ''}" data-studio-job="${esc(job.id)}">
    <div class="studio-job-head">
      <div><p class="eyebrow">${esc(job.type)}${job.preset || job.artifact?.preset ? ` · ${esc(job.preset || job.artifact?.preset)}` : ''}</p><h4>${esc(job.title)}</h4><p class="muted small">${esc(job.brief)}</p></div>
      <div class="studio-job-status">${jobStatusBadge(job)}</div>
    </div>
    ${['queued', 'running', 'retrying'].includes(job.status) ? `<p class="studio-job-progress" role="status">
      ${job.status === 'queued' ? 'Esperando turno en la cola' : job.status === 'retrying' ? `Reintentando (intento ${Number(job.attempts) || 1}/${MAX_ATTEMPTS})` : 'Generando el entregable'}
      ${job.nextAttemptAt ? ` · siguiente intento ${esc(fmtRelative(job.nextAttemptAt))}` : ''}
      ${job.lastError ? ` · ${esc(job.lastError)}` : ''}
    </p>` : ''}
    ${job.error ? `<p class="notice error">${esc(job.error)}</p>` : ''}
    ${artifactView(job)}
    ${qaView(job)}
    ${sandboxView(job)}
    <div class="studio-job-actions">
      <button type="button" class="ghost small" data-studio-open="${esc(job.id)}">Ver en vista previa</button>
      <small class="muted">${esc(fmtDate(job.createdAt))}${job.attempts ? ` · ${esc(String(job.attempts))} intento(s)` : ''}</small>
    </div>
  </article>`).join('');
}

function renderPreview(job) {
  const box = $('#studioPreviewBody');
  const meta = $('#studioPreviewMeta');
  if (!box) return;
  if (!job) {
    if (meta) meta.textContent = '';
    box.innerHTML = '<p class="muted small">El guion de la presentación aparecerá aquí antes de descargar el PPTX.</p>';
    return;
  }
  const presetLabel = job.artifact?.visual?.label || presetById(job.preset || job.artifact?.preset)?.label || '';
  if (meta) meta.textContent = `${STATUS_LABEL[job.status] || job.status}${presetLabel ? ` · ${presetLabel}` : ''}${job.qa ? ` · QA ${job.qa.verdict}` : ''}`;
  if (['queued', 'running', 'retrying'].includes(job.status)) {
    box.innerHTML = `<div class="studio-preview-progress" role="status">
      <span class="tag warn">${esc(STATUS_LABEL[job.status] || job.status)}</span>
      <p class="muted small">${job.status === 'queued' ? 'Tu encargo está en la cola. La vista previa aparecerá al terminar.' : job.status === 'retrying' ? 'El worker reintentará el encargo automáticamente.' : 'Generando el entregable con el equipo…'}</p>
      ${job.nextAttemptAt ? `<p class="muted small">Siguiente intento ${esc(fmtRelative(job.nextAttemptAt))}</p>` : ''}
      ${job.lastError ? `<p class="notice error">${esc(job.lastError)}</p>` : ''}
    </div>`;
    return;
  }
  if (job.status === 'failed') {
    box.innerHTML = `<p class="notice error">El encargo falló: ${esc(job.error || job.lastError || 'error desconocido')}</p>`;
    return;
  }
  const parts = [];
  if (job.artifact?.kind === 'presentation') {
    parts.push(artifactView(job, { preview: true }));
    parts.push(slidePreview(job.artifact.slides));
  } else {
    parts.push(artifactView(job));
  }
  if (job.qa) {
    parts.push(`<div class="studio-preview-qa"><span class="tag ${qaVerdictClass(job.qa.verdict)}">QA ${esc(job.qa.verdict)}</span>${job.publishable ? '<span class="tag ok">Publicable</span>' : '<span class="tag bad">No publicable</span>'}${job.sandbox ? `<span class="tag ${job.sandbox.status === 'passed' ? 'ok' : ['failed', 'blocked'].includes(job.sandbox.status) ? 'bad' : 'warn'}">Sandbox ${esc(job.sandbox.status)}</span>` : ''}</div>`);
  }
  box.innerHTML = parts.join('') || '<p class="muted small">Sin vista previa para este encargo.</p>';
}

function activeJob() {
  return jobs.find((job) => job.id === pollingId) || jobs.find((job) => job.id === selectedJobId) || null;
}

function renderQueue() {
  const box = $('#studioQueue');
  if (!box) return;
  const job = pollingId ? jobs.find((item) => item.id === pollingId) : null;
  if (!job || !['queued', 'running', 'retrying'].includes(job.status)) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  const workerStopped = worker && worker.running === false;
  const detail = workerStopped
    ? 'El worker del Estudio no está activo en este servidor; el encargo quedará en cola hasta que se inicie.'
    : job.status === 'queued'
      ? 'Esperando un worker libre.'
      : job.status === 'retrying'
        ? `El intento ${Number(job.attempts) || 1}/${MAX_ATTEMPTS} falló${job.lastError ? `: ${job.lastError}` : '.'}`
        : 'Generando el entregable. Puedes seguir usando la app.';
  box.innerHTML = `<div class="studio-queue-head"><span class="tag warn">${esc(STATUS_LABEL[job.status])}</span><span class="muted small">${Number(job.attempts) || 0}/${MAX_ATTEMPTS} intentos${job.nextAttemptAt ? ` · ${esc(fmtRelative(job.nextAttemptAt))}` : ''}</span></div>
    <p class="small">${esc(detail)}</p>
    <div class="row-actions"><button type="button" class="ghost small" id="studioQueueCancel">Dejar de seguir</button></div>`;
}

function isStudioActive() {
  return Boolean(document.querySelector('#view-studio')?.classList.contains('active'));
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
  pollingId = null;
}

function scheduleTick(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollTick, ms);
}

async function pollTick() {
  if (!pollingId) return;
  if (!isStudioActive()) { stopPolling(); renderQueue(); setStatus('Seguimiento pausado', ''); return; }
  if (Date.now() > pollEndsAt) {
    stopPolling();
    renderQueue();
    setStatus('Sigue en cola', 'warn');
    toast('El encargo sigue en la cola. Puedes actualizar con el botón «Actualizar».', 'warn');
    return;
  }
  try {
    const data = await api.get('/api/studio/jobs', { timeoutMs: 15000 });
    jobs = Array.isArray(data?.items) ? data.items : jobs;
    worker = data?.worker || worker;
    const job = jobs.find((item) => item.id === pollingId);
    renderJobs();
    if (!job) { stopPolling(); renderQueue(); return; }
    selectedJobId = job.id;
    renderPreview(job);
    renderQueue();
    if (['done', 'failed'].includes(job.status)) {
      stopPolling();
      renderJobs();
      renderQueue();
      if (job.status === 'done') {
        setStatus(job.publishable ? 'Entregado · publicable' : 'Entregado', job.publishable ? 'ok' : 'warn');
        toast(job.publishable ? 'Encargo completado y publicable' : 'Encargo completado; revisa QA antes de publicar', job.publishable ? 'ok' : 'warn');
      } else {
        setStatus('Falló', 'bad');
        toast('El encargo falló; revisa el detalle.', 'err');
      }
      return;
    }
    pollFailures = 0;
    setStatus(job.status === 'retrying' ? 'Reintentando…' : job.status === 'queued' ? 'En cola…' : 'Generando…', 'warn');
    scheduleTick(POLL_MS);
  } catch (error) {
    pollFailures += 1;
    if (pollFailures >= 5) {
      stopPolling();
      renderQueue();
      setStatus('Sin conexión', 'bad');
      toast('No pude seguir el encargo. Usa «Actualizar» cuando vuelva la conexión.', 'err');
      return;
    }
    scheduleTick(POLL_MS * 2);
  }
}

function startPolling(jobId) {
  if (!jobId) return;
  stopPolling();
  pollingId = jobId;
  pollEndsAt = Date.now() + MAX_POLL_MS;
  pollFailures = 0;
  renderQueue();
  scheduleTick(600);
}

async function refreshJobs({ restartPolling = true } = {}) {
  try {
    const data = await api.get('/api/studio/jobs', { timeoutMs: 20000 });
    jobs = Array.isArray(data?.items) ? data.items : [];
    worker = data?.worker || null;
    if (!selectedJobId || !jobs.some((job) => job.id === selectedJobId)) selectedJobId = jobs[0]?.id || null;
    renderJobs();
    const active = jobs.find((job) => ['queued', 'running', 'retrying'].includes(job.status));
    if (active && restartPolling) {
      selectedJobId = active.id;
      startPolling(active.id);
      renderPreview(active);
    } else {
      renderPreview(jobs.find((job) => job.id === selectedJobId) || null);
    }
    return data;
  } catch (error) {
    const box = $('#studioJobs');
    if (box) box.innerHTML = `<p class="notice error">No pude cargar los encargos: ${esc(error?.message || 'error')}</p>`;
    return null;
  }
}

async function generateJob() {
  if (posting) return;
  const brief = $('#studioBrief')?.value.trim() || '';
  if (brief.length < 10) {
    toast('Escribe un brief de al menos 10 caracteres.', 'warn');
    $('#studioBrief')?.focus();
    return;
  }
  const preset = $('#studioStyle')?.value || 'ejecutivo';
  const payload = {
    type: $('#studioType')?.value || 'presentation',
    title: $('#studioTitleInput')?.value.trim() || undefined,
    brief,
    teamId: $('#studioTeam')?.value || undefined,
    audience: $('#studioAudience')?.value.trim() || undefined,
    style: preset,
    preset,
    slideCount: Number($('#studioSlides')?.value) || 10
  };
  const button = $('#studioGenerate');
  posting = true;
  if (button) { button.disabled = true; button.textContent = 'Encolando…'; }
  setStatus('Encolando…', 'warn');
  try {
    const result = await api.post('/api/studio/jobs', payload, { timeoutMs: 30000 });
    const job = result?.job;
    if (!job?.id) throw new Error(result?.error || 'El servidor no devolvió el encargo.');
    worker = result.worker || worker;
    jobs = [job, ...jobs.filter((item) => item.id !== job.id)];
    selectedJobId = job.id;
    renderJobs();
    renderPreview(job);
    renderQueue();
    toast(`Encargo ${job.id} en la cola`, 'ok');
    if (['done', 'failed'].includes(job.status)) {
      renderPreview(job);
      await refreshJobs({ restartPolling: false });
    } else {
      startPolling(job.id);
      setStatus('En cola…', 'warn');
      $('#studioPreview')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  } catch (error) {
    const message = error?.code === 'STUDIO_BRIEF_REQUIRED' ? 'El brief es demasiado corto.' : (error?.message || 'No se pudo encolar el encargo.');
    toast(message, 'err');
    setStatus('Error al encolar', 'bad');
  } finally {
    posting = false;
    if (button) { button.disabled = false; button.textContent = 'Generar encargo'; }
  }
}

export async function renderStudio() {
  renderPresetSelector();
  try {
    const org = await loadOrganization().catch(() => null);
    if (org) fillTeams(org.organization || org);
  } catch { /* la organización es opcional para encolar */ }
  await refreshJobs();
}

export function initStudio() {
  if (initialized) return;
  initialized = true;

  $('#studioGenerate')?.addEventListener('click', generateJob);
  $('#studioClear')?.addEventListener('click', () => {
    for (const selector of ['#studioTitleInput', '#studioBrief', '#studioAudience']) {
      const field = $(selector);
      if (field) field.value = '';
    }
    setStatus('Listo');
  });
  $('#studioStyle')?.addEventListener('change', renderPresetSelector);
  $('#studioRefresh')?.addEventListener('click', async () => {
    stopPolling();
    await refreshJobs();
    toast('Encargos actualizados', 'ok');
  });
  $('#studioQueue')?.addEventListener('click', (event) => {
    if (!event.target.closest('#studioQueueCancel')) return;
    stopPolling();
    renderQueue();
    setStatus('Seguimiento pausado', '');
    toast('Dejaste de seguir el encargo; sigue en la cola del servidor.', 'warn');
  });
  $('#studioJobs')?.addEventListener('click', (event) => {
    const sandboxButton = event.target.closest('[data-studio-sandbox]');
    if (sandboxButton) {
      const id = sandboxButton.dataset.studioSandbox;
      const detail = document.getElementById(`sandbox-${id}`);
      if (detail) {
        const open = detail.hidden;
        detail.hidden = !open;
        sandboxButton.setAttribute('aria-expanded', String(open));
        sandboxButton.textContent = open ? 'Ocultar detalle' : 'Ver detalle';
      }
      return;
    }
    const openButton = event.target.closest('[data-studio-open]');
    const card = event.target.closest('[data-studio-job]');
    const jobId = openButton?.dataset.studioOpen || card?.dataset.studioJob;
    if (!jobId) return;
    const job = jobs.find((item) => item.id === jobId);
    if (!job) return;
    selectedJobId = job.id;
    renderJobs();
    renderPreview(job);
    renderQueue();
    $('#studioPreview')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  window.addEventListener('hashchange', () => {
    if (!isStudioActive()) stopPolling();
  });
}
