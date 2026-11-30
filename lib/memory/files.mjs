/**
 * Ingesta consentida de archivos y carpetas del PC hacia la memoria NOVAGENDA (t60).
 *
 * Principios:
 *   - SOLO rutas absolutas que el Owner selecciona en cada petición (allowlist
 *     por petición: cada archivo resuelto debe estar dentro de una raíz elegida).
 *   - Nunca se escanea un disco completo: se listan las raíces indicadas.
 *   - Se rechazan raíces de disco, AppData, .ssh/.git, .env, claves y secretos.
 *   - No se siguen symlinks fuera del árbol elegido.
 *   - Máx. 100 archivos, 5 MB/archivo y 20 MB/lote; el texto se acota para no
 *     superar el límite de item de la memoria.
 *   - Binarios: solo metadatos + SHA-256; NUNCA se copia el binario al store.
 *   - El contenido se escanea por patrones de claves/tokens antes de persistir.
 *   - `dryRun` es el modo por defecto; aplicar exige `confirm:true`.
 *
 * Los items se guardan en `data.memory.items` con el esquema compartido de t59.
 * `data.memory.sources` y `data.memory.profile` se conservan intactos.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { store, nextId } from '../store.mjs';
import { ValidationError } from '../http/errors.mjs';
import { isPlainObject, pickFields } from '../validate.mjs';
import { readZip } from '../docs/zip.mjs';

export const MAX_FILES = 100;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_BATCH_BYTES = 20 * 1024 * 1024;
export const MAX_CONTENT_CHARS = 200_000;
export const MAX_ITEMS = 20_000;
export const MAX_MEMORY_BYTES = 20 * 1024 * 1024;
export const MAX_PATHS = 20;
export const MAX_TAGS = 12;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log',
  '.yaml', '.yml', '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.ts',
  '.py', '.sql', '.ini', '.conf', '.sh', '.bat', '.ps1', '.rst'
]);
const DOC_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
const PDF_EXTENSIONS = new Set(['.pdf']);
const BLOCKED_SEGMENTS = new Set([
  'appdata', '.ssh', '.git', '.aws', '.gnupg', '.docker', '.kube',
  'windows', 'system volume information', '$recycle.bin'
]);
const SECRET_NAME_RE = /^(?:\.env(?:\.(?!example$)[A-Za-z0-9_-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.git-credentials|\.npmrc|\.netrc|\.p12|\.pfx|\.ppk|\.jks|\.keystore|\.master-key|\.pem|\.key)$/i;
const MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024;
const SECRET_CONTENT_PATTERNS = Object.freeze([
  { code: 'private_key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/i },
  { code: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { code: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { code: 'openai_key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { code: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { code: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { code: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { code: 'assigned_secret', re: /(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{16,}/i }
]);

const MIME_BY_EXT = Object.freeze({
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.json': 'application/json', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.log': 'text/plain', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.xml': 'application/xml', '.html': 'text/html', '.htm': 'text/html',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.ts': 'text/typescript', '.py': 'text/x-python', '.sql': 'application/sql',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf': 'application/pdf'
});

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

function cleanText(value, max = 300) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => {
      try { return String.fromCodePoint(parseInt(code, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, code) => {
      try { return String.fromCodePoint(Number(code)); } catch { return ''; }
    })
    .replace(/&amp;/g, '&');
}

function stripXml(xml) {
  return decodeEntities(
    String(xml ?? '')
      .replace(/<w:tab\b[^>]*\/>/gi, '\t')
      .replace(/<w:br\b[^>]*\/>/gi, '\n')
      .replace(/<a:br\b[^>]*\/>/gi, '\n')
      .replace(/<\/w:p>/gi, '\n')
      .replace(/<\/a:p>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  );
}

function normalizeExtracted(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function looksBinary(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0)) return true;
  let controls = 0;
  for (const byte of sample) {
    if (byte < 9 || (byte > 13 && byte < 32)) controls += 1;
  }
  return sample.length > 0 && controls / sample.length > 0.1;
}

function decodeText(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.toString('utf8', 3);
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.toString('utf16le', 2);
  }
  return buffer.toString('utf8');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function mimeOf(ext) {
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function truncateText(text, max = MAX_CONTENT_CHARS) {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n\n[texto truncado a ${max} caracteres]`, truncated: true };
}

function summaryOf(text, fallback) {
  const normalized = cleanText(text, 260);
  return normalized || fallback;
}

function isSecretName(name) {
  return SECRET_NAME_RE.test(String(name || ''));
}

function blockedPathReason(abs) {
  if (typeof abs !== 'string' || !abs) return 'invalid_path';
  if (!path.isAbsolute(abs)) return 'relative_path';
  if (path.parse(abs).root === abs) return 'drive_root';
  if (/^\\\\/.test(abs)) return 'unc_path';
  const segments = abs.split(/[\\/]+/).filter(Boolean).map((segment) => segment.toLowerCase());
  for (const segment of segments) {
    if (BLOCKED_SEGMENTS.has(segment)) return `blocked_segment:${segment}`;
  }
  if (isSecretName(path.basename(abs))) return 'secret_file_name';
  return null;
}

function withinRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function normalizeTags(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ValidationError('tags', 'INVALID_TYPE', 'tags debe ser una lista.');
  const tags = [];
  for (const item of raw.slice(0, MAX_TAGS)) {
    if (typeof item !== 'string') throw new ValidationError('tags', 'INVALID_TYPE', 'Cada tag debe ser texto.');
    const normalized = String(item)
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9 _-]+/g, '')
      .trim().replace(/\s+/g, '-')
      .slice(0, 40);
    if (normalized && !tags.includes(normalized)) tags.push(normalized);
  }
  return tags.slice(0, MAX_TAGS);
}

/* ------------------------------------------------------------------ */
/* Validación de la petición                                           */
/* ------------------------------------------------------------------ */

/**
 * @param {unknown} body
 * @returns {{paths:string[], tags:string[], recursive:boolean, confirm:boolean, dryRun:boolean}}
 */
export function validateIngestInput(body) {
  const raw = isPlainObject(body) ? body : {};
  const input = pickFields(raw, ['paths', 'tags', 'recursive', 'confirm', 'dryRun'], { field: 'body', allowEmpty: true });
  if (!Array.isArray(input.paths) || input.paths.length === 0) {
    throw new ValidationError('paths', 'REQUIRED', 'paths debe incluir al menos una ruta absoluta.');
  }
  if (input.paths.length > MAX_PATHS) {
    throw new ValidationError('paths', 'TOO_MANY', `Máximo ${MAX_PATHS} rutas por petición.`);
  }
  const seen = new Set();
  const paths = [];
  for (const value of input.paths) {
    if (typeof value !== 'string') throw new ValidationError('paths', 'INVALID_TYPE', 'Cada ruta debe ser texto.');
    const rawPath = value.trim();
    if (!rawPath || rawPath.length > 1000) {
      throw new ValidationError('paths', 'INVALID_PATH', 'Ruta vacía o demasiado larga.');
    }
    if (rawPath.includes('\u0000') || /[\r\n]/.test(rawPath)) {
      throw new ValidationError('paths', 'INVALID_PATH', 'La ruta contiene caracteres de control.');
    }
    if (!path.isAbsolute(rawPath)) {
      throw new ValidationError('paths', 'ABSOLUTE_PATH_REQUIRED', `La ruta debe ser absoluta: ${rawPath.slice(0, 80)}`);
    }
    const normalized = path.resolve(rawPath);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      paths.push(normalized);
    }
  }
  const recursive = input.recursive === true;
  const confirm = input.confirm === true;
  const dryRun = input.dryRun !== false;
  if (!dryRun && !confirm) {
    throw new ValidationError('confirm', 'CONFIRMATION_REQUIRED', 'La ingesta real exige confirm:true.');
  }
  return { paths, tags: normalizeTags(input.tags), recursive, confirm, dryRun };
}

/* ------------------------------------------------------------------ */
/* Extracción de documentos OOXML                                      */
/* ------------------------------------------------------------------ */

function docxText(buffer) {
  const archive = readZip(buffer, { maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES });
  const parts = ['word/document.xml'];
  for (const entry of archive.entries) {
    if (/^word\/(?:header|footer|footnotes|endnotes)\d*\.xml$/i.test(entry.name)) parts.push(entry.name);
  }
  const chunks = [];
  for (const name of parts) {
    if (!archive.map[name]) continue;
    const text = stripXml(archive.map[name].toString('utf8'));
    if (text.trim()) chunks.push(text.trim());
  }
  const content = normalizeExtracted(chunks.join('\n\n'));
  if (!content) throw new Error('DOCX sin texto extraíble.');
  return { text: content, meta: { parts: parts.filter((name) => archive.map[name]).length } };
}

function xlsxText(buffer) {
  const archive = readZip(buffer, { maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES });
  const shared = [];
  const sharedXml = archive.map['xl/sharedStrings.xml'];
  if (sharedXml) {
    const xml = sharedXml.toString('utf8');
    for (const match of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
      shared.push(stripXml(match[1]).trim());
    }
  }
  const workbook = archive.map['xl/workbook.xml']?.toString('utf8') || '';
  const sheetNames = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/gi)].map((match) => decodeEntities(match[1]));
  const sheets = archive.entries
    .filter((entry) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  const chunks = [];
  for (const [index, sheet] of sheets.entries()) {
    const xml = sheet.data.toString('utf8');
    const rows = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cellMatch[1];
        const body = cellMatch[2];
        const type = /\bt="([^"]+)"/i.exec(attrs)?.[1] || '';
        const value = /<v>([\s\S]*?)<\/v>/i.exec(body)?.[1] || '';
        let text = '';
        if (type === 's') text = shared[Number(value)] ?? '';
        else if (type === 'inlineStr') text = stripXml(/<is\b[^>]*>([\s\S]*?)<\/is>/i.exec(body)?.[1] || '');
        else text = decodeEntities(value);
        if (text) cells.push(cleanText(text, 500));
      }
      if (cells.length) rows.push(cells.join('\t'));
    }
    if (rows.length) chunks.push(`[Hoja ${sheetNames[index] || index + 1}]\n${rows.join('\n')}`);
  }
  const content = normalizeExtracted(chunks.join('\n\n'));
  if (!content) throw new Error('XLSX sin texto extraíble.');
  return { text: content, meta: { sheets: sheets.length, sheetNames } };
}

function pptxText(buffer) {
  const archive = readZip(buffer, { maxEntryBytes: MAX_ZIP_ENTRY_BYTES, maxTotalBytes: MAX_ZIP_TOTAL_BYTES });
  const slides = archive.entries
    .filter((entry) => /^ppt\/slides\/slide\d+\.xml$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  const chunks = [];
  for (const [index, slide] of slides.entries()) {
    const text = stripXml(slide.data.toString('utf8'));
    if (text.trim()) chunks.push(`[Diapositiva ${index + 1}]\n${text.trim()}`);
  }
  const content = normalizeExtracted(chunks.join('\n\n'));
  if (!content) throw new Error('PPTX sin texto extraíble.');
  return { text: content, meta: { slides: slides.length } };
}

async function extractDocument(ext, buffer) {
  if (ext === '.docx') {
    const result = docxText(buffer);
    return { content: result.text, extraction: { type: 'docx', ...result.meta } };
  }
  if (ext === '.xlsx') {
    const result = xlsxText(buffer);
    return { content: result.text, extraction: { type: 'xlsx', ...result.meta } };
  }
  const result = pptxText(buffer);
  return { content: result.text, extraction: { type: 'pptx', ...result.meta } };
}

/* ------------------------------------------------------------------ */
/* Secretos                                                            */
/* ------------------------------------------------------------------ */

function findSecret(text) {
  const sample = String(text || '');
  for (const pattern of SECRET_CONTENT_PATTERNS) {
    if (pattern.re.test(sample)) return pattern.code;
  }
  return null;
}

function scanBufferForSecrets(buffer, extractedText = '') {
  const raw = buffer.toString('utf8');
  return findSecret(`${extractedText}\n${raw}`);
}

/* ------------------------------------------------------------------ */
/* Procesamiento                                                       */
/* ------------------------------------------------------------------ */

function emptyReport(dryRun) {
  return {
    ok: true,
    dryRun,
    ingested: [],
    skipped: [],
    blocked: [],
    errors: [],
    bytes: 0,
    counts: { ingested: 0, skipped: 0, blocked: 0, errors: 0, files: 0 }
  };
}

function pushUnique(list, value, key = 'path') {
  if (!list.some((item) => item[key] === value[key])) list.push(value);
}

async function readMemoryItems(data) {
  return isPlainObject(data.memory) && Array.isArray(data.memory.items) ? data.memory.items : [];
}

function ensureMemory(data) {
  if (!isPlainObject(data.memory)) data.memory = {};
  const memory = data.memory;
  if (!Number.isFinite(Number(memory.version))) memory.version = 1;
  if (!Array.isArray(memory.items)) memory.items = [];
  if (!Array.isArray(memory.sources)) memory.sources = [];
  return memory;
}

function buildItem(record, id = null) {
  const now = new Date().toISOString();
  return {
    id,
    kind: 'file',
    title: record.title,
    content: record.content,
    summary: record.summary,
    tags: [...record.tags],
    source: {
      type: 'file',
      path: record.sourcePath,
      mtime: record.mtime
    },
    links: [],
    hash: record.hash,
    bytes: record.bytes,
    mtime: record.mtime,
    createdAt: now,
    updatedAt: now,
    owner: 'owner',
    visibility: 'private',
    archived: false,
    mime: record.mime,
    extraction: record.extraction
  };
}

function baseRecord(abs, stat, buffer) {
  const ext = path.extname(abs).toLowerCase();
  const base = path.basename(abs, ext) || path.basename(abs);
  return {
    sourcePath: abs,
    title: cleanText(base, 120) || 'Archivo',
    ext,
    bytes: buffer.length,
    mtime: stat.mtime.toISOString(),
    hash: sha256(buffer),
    mime: mimeOf(ext),
    tags: [],
    content: '',
    summary: '',
    extraction: null
  };
}

async function classifySymlink(abs, root, context) {
  // Nunca se sigue un symlink; si apunta fuera del árbol elegido se reporta
  // como bloqueado (no se lee el destino). Si apunta dentro, se omite.
  const target = await fs.realpath(abs).catch(() => null);
  if (target && !withinRoot(root.real, target)) {
    pushUnique(context.report.blocked, { path: abs, reason: 'outside_selected_tree' });
  } else {
    pushUnique(context.report.skipped, { path: abs, reason: 'symlink_skipped' });
  }
}

async function processFile(abs, root, context) {
  const { report, input, existingHashes, batch } = context;
  if (context.visited >= MAX_FILES) {
    pushUnique(report.skipped, { path: abs, reason: 'file_limit' });
    return;
  }
  context.visited += 1;

  const policy = blockedPathReason(abs);
  if (policy) {
    pushUnique(report.blocked, { path: abs, reason: policy });
    return;
  }
  const linkStat = await fs.lstat(abs).catch(() => null);
  if (!linkStat) {
    pushUnique(report.errors, { path: abs, error: 'not_found' });
    return;
  }
  if (linkStat.isSymbolicLink()) {
    await classifySymlink(abs, root, context);
    return;
  }
  const real = await fs.realpath(abs).catch(() => null);
  if (!real) {
    pushUnique(report.errors, { path: abs, error: 'realpath_failed' });
    return;
  }
  if (!withinRoot(root.real, real)) {
    pushUnique(report.blocked, { path: abs, reason: 'outside_selected_tree' });
    return;
  }
  const realPolicy = blockedPathReason(real);
  if (realPolicy) {
    pushUnique(report.blocked, { path: abs, reason: realPolicy });
    return;
  }
  const stat = await fs.stat(real).catch(() => null);
  if (!stat || !stat.isFile()) {
    pushUnique(report.skipped, { path: abs, reason: 'not_a_file' });
    return;
  }
  if (stat.size > MAX_FILE_BYTES) {
    pushUnique(report.skipped, { path: abs, reason: 'file_too_large' });
    return;
  }
  if (batch.bytes + stat.size > MAX_BATCH_BYTES) {
    pushUnique(report.skipped, { path: abs, reason: 'batch_limit' });
    return;
  }
  const ext = path.extname(abs).toLowerCase();
  if (PDF_EXTENSIONS.has(ext)) {
    pushUnique(report.skipped, { path: abs, reason: 'pdf_not_supported' });
    return;
  }
  if (isSecretName(path.basename(abs))) {
    pushUnique(report.blocked, { path: abs, reason: 'secret_file_name' });
    return;
  }

  let buffer;
  try {
    buffer = await fs.readFile(real);
  } catch (error) {
    pushUnique(report.errors, { path: abs, error: cleanText(error?.code || error?.message || 'read_error', 120) });
    return;
  }
  if (buffer.length > MAX_FILE_BYTES) {
    pushUnique(report.skipped, { path: abs, reason: 'file_too_large' });
    return;
  }

  const record = baseRecord(abs, stat, buffer);
  record.tags = [...input.tags];
  for (const tag of ['archivo', ext.replace(/^\./, '')].filter(Boolean)) {
    if (record.tags.length < MAX_TAGS && !record.tags.includes(tag)) record.tags.push(tag);
  }

  if (TEXT_EXTENSIONS.has(ext) && !looksBinary(buffer)) {
    const text = truncateText(normalizeExtracted(decodeText(buffer)));
    const secret = scanBufferForSecrets(buffer, text.text);
    if (secret) {
      pushUnique(report.blocked, { path: abs, reason: `secret_content:${secret}` });
      return;
    }
    record.content = text.text;
    record.extraction = { type: 'text', chars: text.text.length, truncated: text.truncated };
    record.summary = summaryOf(text.text, `Archivo de texto ${ext} (${formatBytes(buffer.length)}).`);
  } else if (DOC_EXTENSIONS.has(ext)) {
    try {
      const extracted = await extractDocument(ext, buffer);
      const secret = scanBufferForSecrets(buffer, extracted.content);
      if (secret) {
        pushUnique(report.blocked, { path: abs, reason: `secret_content:${secret}` });
        return;
      }
      const text = truncateText(extracted.content);
      record.content = text.text;
      record.extraction = { ...extracted.extraction, extracted: true, chars: text.text.length, truncated: text.truncated };
      record.summary = summaryOf(text.text, `Documento ${ext} (${formatBytes(buffer.length)}).`);
    } catch (error) {
      // El documento no se pudo desempaquetar: se conserva solo metadatos/hash.
      const secret = scanBufferForSecrets(buffer);
      if (secret) {
        pushUnique(report.blocked, { path: abs, reason: `secret_content:${secret}` });
        return;
      }
      record.content = '';
      record.extraction = { type: ext.replace(/^\./, ''), extracted: false, error: cleanText(error?.message || 'extract_error', 160) };
      record.summary = `Documento ${ext} sin texto extraíble (${formatBytes(buffer.length)}); solo metadatos y hash.`;
      pushUnique(report.errors, { path: abs, error: record.extraction.error });
    }
  } else {
    const secret = scanBufferForSecrets(buffer);
    if (secret) {
      pushUnique(report.blocked, { path: abs, reason: `secret_content:${secret}` });
      return;
    }
    record.extraction = { type: 'binary', extracted: false, metadataOnly: true };
    record.summary = `Binario ${ext || 'sin extensión'} (${formatBytes(buffer.length)}); solo metadatos y hash, no se copia al store.`;
  }

  if (existingHashes.has(record.hash) || context.batchHashes.has(record.hash)) {
    pushUnique(report.skipped, { path: abs, reason: 'duplicate_hash' });
    return;
  }
  if (context.existingBytes + context.ingestBytes + record.bytes > MAX_MEMORY_BYTES) {
    pushUnique(report.skipped, { path: abs, reason: 'memory_limit_bytes' });
    return;
  }
  if (context.existingCount + report.ingested.length >= MAX_ITEMS) {
    pushUnique(report.skipped, { path: abs, reason: 'memory_limit' });
    return;
  }
  context.batchHashes.add(record.hash);
  const item = buildItem(record);
  report.ingested.push(item);
  report.bytes += record.bytes;
  batch.bytes += record.bytes;
  context.ingestBytes += record.bytes;
  context.records.push(record);
}

async function walkDirectory(dir, root, context) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) {
    pushUnique(context.report.errors, { path: dir, error: 'readdir_failed' });
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  for (const entry of entries) {
    if (context.visited >= MAX_FILES) return;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      context.visited += 1;
      await classifySymlink(full, root, context);
      continue;
    }
    if (entry.isDirectory()) {
      const policy = blockedPathReason(full);
      if (policy) {
        pushUnique(context.report.blocked, { path: full, reason: policy });
        continue;
      }
      if (!context.input.recursive) continue;
      await walkDirectory(full, root, context);
      continue;
    }
    if (entry.isFile()) await processFile(full, root, context);
  }
}

/**
 * Ingesta archivos/carpetas seleccionadas.
 *
 * @param {unknown} body {paths, tags?, recursive?, confirm?, dryRun?}
 * @param {{actor?:string}} [options]
 * @returns {Promise<object>} informe {ok,dryRun,ingested,skipped,blocked,errors,bytes,counts}
 */
export async function ingestFiles(body, options = {}) {
  const input = validateIngestInput(body);
  const report = emptyReport(input.dryRun);
  const existingItems = await readMemoryItems(store.get());
  const existingHashes = new Set(existingItems.map((item) => item?.hash).filter(Boolean));
  const existingBytes = existingItems.reduce((sum, item) => sum + (Number(item?.bytes) || 0), 0);
  const context = {
    input,
    report,
    existingHashes,
    existingBytes,
    existingCount: existingItems.length,
    ingestBytes: 0,
    batchHashes: new Set(),
    visited: 0,
    records: [],
    batch: { bytes: 0 }
  };

  for (const selected of input.paths) {
    const policy = blockedPathReason(selected);
    if (policy) {
      pushUnique(report.blocked, { path: selected, reason: policy });
      continue;
    }
    const linkStat = await fs.lstat(selected).catch(() => null);
    if (!linkStat) {
      pushUnique(report.errors, { path: selected, error: 'not_found' });
      continue;
    }
    if (linkStat.isSymbolicLink()) {
      pushUnique(report.skipped, { path: selected, reason: 'symlink_skipped' });
      continue;
    }
    const real = await fs.realpath(selected).catch(() => null);
    if (!real) {
      pushUnique(report.errors, { path: selected, error: 'realpath_failed' });
      continue;
    }
    const root = { selected, real };
    if (linkStat.isDirectory()) {
      await walkDirectory(real, root, context);
    } else if (linkStat.isFile()) {
      await processFile(selected, root, context);
    } else {
      pushUnique(report.skipped, { path: selected, reason: 'not_a_file' });
    }
  }

  if (!input.dryRun && context.records.length > 0) {
    await store.mutate((data) => {
      const memory = ensureMemory(data);
      const stamp = new Date().toISOString();
      for (const record of context.records) {
        if (memory.items.length >= MAX_ITEMS) {
          pushUnique(report.skipped, { path: record.sourcePath, reason: 'memory_limit' });
          continue;
        }
        const item = buildItem(record, nextId('MEM', memory.items));
        item.createdAt = stamp;
        item.updatedAt = stamp;
        memory.items.push(item);
        const exists = memory.sources.some((source) => source
          && source.type === 'file'
          && source.path === record.sourcePath);
        if (!exists) {
          memory.sources.push({ type: 'file', path: record.sourcePath, mtime: record.mtime });
        }
      }
      memory.sources = memory.sources.slice(0, 500);
      memory.updatedAt = stamp;
    }, { label: 'memory-ingest-files' });
    // La vista de `ingested` debe reflejar los ids realmente persistidos.
    const changed = await readMemoryItems(store.get());
    for (const item of report.ingested) {
      const stored = changed.find((entry) => entry.hash === item.hash && entry.source?.path === item.source?.path);
      if (stored) item.id = stored.id;
    }
    void options;
  }

  report.counts = {
    ingested: report.ingested.length,
    skipped: report.skipped.length,
    blocked: report.blocked.length,
    errors: report.errors.length,
    files: context.visited
  };
  return report;
}
