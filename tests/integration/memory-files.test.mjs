/**
 * Tests de ingesta consentida de archivos del PC → memoria (t60).
 *
 * Fixture en el workspace (NO dentro de AppData, que está bloqueado):
 * texto/MD/JSON/CSV, DOCX/XLSX/PPTX reales, binario, PDF, .env, .pem,
 * contenido con token, carpeta .ssh y un enlace fuera del árbol.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createTempDataDir, importLib, startTestApp, api, repoRoot
} from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('agenda-memfiles-');
const { store } = await importLib('lib/store.mjs');
const { renderDocx } = await importLib('lib/docs/docx.mjs');
const { renderXlsx } = await importLib('lib/docs/xlsx.mjs');
const { renderPptx } = await importLib('lib/docs/pptx.mjs');
const app = await startTestApp();

const FIXTURE = fs.mkdtempSync(path.join(repoRoot, '.tmp-memory-files-'));
const OUTSIDE = fs.mkdtempSync(path.join(repoRoot, '.tmp-memory-outside-'));
let linkCreated = false;

function write(relative, content) {
  const target = path.join(FIXTURE, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

write('notas.txt', 'Hola desde la fixture.\nSegunda línea con acentos: ñandú.\n');
write('datos.json', JSON.stringify({ proyecto: 'NOVAGENDA', version: 1, hito: 'ingesta' }, null, 2));
write('reporte.csv', 'nombre,valor\nuno,1\ndos,2\n');
write('sub/archivo.md', '# Nota anidada\n\nContenido dentro de sub/.\n');
write('documento.pdf', Buffer.from('%PDF-1.4\n% fixture no soportada\n'));
write('binario.bin', Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.alloc(64, 0x41)]));
write('grande.bin', Buffer.alloc(5 * 1024 * 1024 + 1, 0x42));
write('.env', 'OPENAI_API_KEY=sk-fixture-no-real-1234567890\n'); // secret-scan:allow fixture
write('clave.pem', '-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----\n'); // secret-scan:allow fixture
write('notas-privadas.txt', 'token de prueba: ghp_1234567890abcdefghij\n'); // secret-scan:allow fixture
write('.ssh/config', 'Host fixture\n  IdentityFile fixture\n');
fs.mkdirSync(path.join(FIXTURE, 'sub'), { recursive: true });
fs.writeFileSync(path.join(FIXTURE, 'sub', 'otro.txt'), 'Otro texto anidado.\n');

fs.writeFileSync(path.join(FIXTURE, 'informe.docx'), renderDocx({
  title: 'Informe fixture DOCX',
  subtitle: 'Prueba de ingesta',
  sections: [
    { heading: 'Resumen', level: 1 },
    { paragraph: 'Contenido DOCX de prueba para la memoria.' }
  ]
}, { now: new Date('2026-10-28T15:00:00Z') }));

fs.writeFileSync(path.join(FIXTURE, 'reporte.xlsx'), renderXlsx({
  title: 'Reporte fixture XLSX',
  sheets: [{
    name: 'Resumen',
    columns: [
      { header: 'Concepto', type: 'text' },
      { header: 'Monto', type: 'currency' }
    ],
    rows: [['Consultoría', 1500], ['Soporte', 800]]
  }]
}, { now: new Date('2026-10-28T15:00:00Z') }));

fs.writeFileSync(path.join(FIXTURE, 'presentacion.pptx'), renderPptx({
  title: 'Presentación fixture PPTX',
  slides: [
    { title: 'Contexto', bullets: ['Punto de prueba'] },
    { title: 'Siguientes pasos', bullets: ['Cerrar ingesta'] }
  ]
}, { now: new Date('2026-10-28T15:00:00Z') }));

fs.writeFileSync(path.join(OUTSIDE, 'secreto-fuera.txt'), 'fuera del árbol\n');
try {
  fs.symlinkSync(OUTSIDE, path.join(FIXTURE, 'enlace-externo'), process.platform === 'win32' ? 'junction' : 'dir');
  linkCreated = true;
} catch {
  // Windows sin developer mode puede impedir symlinks; el test sigue con el resto.
  linkCreated = false;
}

test.after(async () => {
  await app.close();
  fs.rmSync(FIXTURE, { recursive: true, force: true });
  fs.rmSync(OUTSIDE, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

function byPath(list, suffix) {
  return list.find((entry) => String(entry.path || entry.source?.path || '').endsWith(suffix));
}

test('validación: absolutas, confirmación y rutas bloqueadas', async () => {
  const relative = await api(app.base, 'POST', '/api/memory/ingest', { paths: ['notas.txt'], dryRun: true });
  assert.equal(relative.status, 400, relative.text);
  assert.equal(relative.json.code, 'ABSOLUTE_PATH_REQUIRED');

  const noConfirm = await api(app.base, 'POST', '/api/memory/ingest', { paths: [FIXTURE], dryRun: false });
  assert.equal(noConfirm.status, 400, noConfirm.text);
  assert.equal(noConfirm.json.code, 'CONFIRMATION_REQUIRED');

  const extra = await api(app.base, 'POST', '/api/memory/ingest', { paths: [FIXTURE], dryRun: true, admin: true });
  assert.equal(extra.status, 400, extra.text);
  assert.equal(extra.json.code, 'UNKNOWN_FIELD');

  const root = path.parse(FIXTURE).root;
  const rootReport = await api(app.base, 'POST', '/api/memory/ingest', { paths: [root], dryRun: true });
  assert.equal(rootReport.status, 200, rootReport.text);
  assert.ok(byPath(rootReport.json.blocked, root), JSON.stringify(rootReport.json.blocked));

  const appData = path.join(os.homedir(), 'AppData', 'Local', 'AgendaCopilot', 'x.txt');
  const appDataReport = await api(app.base, 'POST', '/api/memory/ingest', { paths: [appData], dryRun: true });
  assert.equal(appDataReport.status, 200, appDataReport.text);
  assert.ok(byPath(appDataReport.json.blocked, 'x.txt'), JSON.stringify(appDataReport.json.blocked));
});

test('dryRun: informe completo, extracción y CERO escrituras', async () => {
  const dry = await api(app.base, 'POST', '/api/memory/ingest', {
    paths: [FIXTURE], recursive: true, tags: ['Equipo X'], dryRun: true
  });
  assert.equal(dry.status, 200, dry.text.slice(0, 500));
  const report = dry.json;
  assert.equal(report.dryRun, true);
  assert.ok(report.ingested.length >= 8, JSON.stringify(report.counts));
  assert.ok(report.bytes > 0);
  assert.ok(report.ingested.every((item) => item.id === null));
  assert.equal(store.get().memory?.items?.length || 0, 0, 'dryRun no debe persistir');

  const text = byPath(report.ingested, 'notas.txt');
  assert.ok(text, 'falta notas.txt');
  assert.match(text.hash, /^[a-f0-9]{64}$/);
  assert.equal(text.bytes, Buffer.byteLength(fs.readFileSync(path.join(FIXTURE, 'notas.txt'))));
  assert.ok(text.content.includes('ñandú'));
  assert.ok(text.tags.includes('equipo-x'));
  assert.ok(text.tags.includes('txt'));
  assert.equal(text.kind, 'file');
  assert.equal(text.source.type, 'file');
  assert.ok(text.source.mtime);

  const docx = byPath(report.ingested, 'informe.docx');
  assert.ok(docx, 'falta informe.docx');
  assert.ok(docx.content.includes('Informe fixture DOCX'), docx.content.slice(0, 200));
  assert.equal(docx.extraction.type, 'docx');

  const xlsx = byPath(report.ingested, 'reporte.xlsx');
  assert.ok(xlsx, 'falta reporte.xlsx');
  assert.ok(xlsx.content.includes('Consultoría'), xlsx.content.slice(0, 300));
  assert.equal(xlsx.extraction.type, 'xlsx');

  const pptx = byPath(report.ingested, 'presentacion.pptx');
  assert.ok(pptx, 'falta presentacion.pptx');
  assert.ok(pptx.content.includes('Contexto'), pptx.content.slice(0, 300));
  assert.equal(pptx.extraction.type, 'pptx');

  const binary = byPath(report.ingested, 'binario.bin');
  assert.ok(binary, 'falta binario.bin');
  assert.equal(binary.content, '');
  assert.equal(binary.extraction.metadataOnly, true);
  assert.ok(binary.summary.includes('Binario'));

  const nested = byPath(report.ingested, 'archivo.md');
  assert.ok(nested, 'falta archivo anidado con recursive:true');

  assert.ok(byPath(report.skipped, 'documento.pdf'), 'PDF debe ir a skipped');
  assert.equal(byPath(report.skipped, 'documento.pdf').reason, 'pdf_not_supported');
  assert.ok(byPath(report.skipped, 'grande.bin'), 'el archivo >5 MB debe ir a skipped');
  assert.equal(byPath(report.skipped, 'grande.bin').reason, 'file_too_large');
  assert.ok(byPath(report.blocked, '.env'), '.env debe bloquearse');
  assert.equal(byPath(report.blocked, '.env').reason, 'secret_file_name');
  assert.ok(byPath(report.blocked, 'clave.pem'));
  assert.match(byPath(report.blocked, 'notas-privadas.txt').reason, /^secret_content:/);
  assert.ok(report.blocked.some((entry) => entry.reason === 'blocked_segment:.ssh'));

  assert.equal(linkCreated, true, 'la fixture necesita un junction/symlink para probar el escape del árbol');
  assert.ok(byPath(report.blocked, 'enlace-externo'), 'el enlace fuera del árbol debe bloquearse');
  assert.equal(byPath(report.blocked, 'enlace-externo').reason, 'outside_selected_tree');
  assert.equal(store.get().memory?.items?.length || 0, 0);
});

test('apply: persiste items, ids MEM, texto y metadatos, sin binarios', async () => {
  const applied = await api(app.base, 'POST', '/api/memory/ingest', {
    paths: [FIXTURE], recursive: true, tags: ['Equipo X'], dryRun: false, confirm: true
  });
  assert.equal(applied.status, 200, applied.text.slice(0, 500));
  const report = applied.json;
  assert.equal(report.dryRun, false);
  assert.ok(report.ingested.length >= 8);
  assert.ok(report.ingested.every((item) => /^MEM-\d+$/.test(item.id)), JSON.stringify(report.ingested.map((item) => item.id)));
  assert.ok(report.bytes > 0);
  assert.equal((store.get().memory?.items || []).length, report.ingested.length);

  const items = store.get().memory.items;
  const text = items.find((item) => item.source?.path?.endsWith('notas.txt'));
  assert.ok(text);
  assert.equal(text.kind, 'file');
  assert.equal(text.visibility, 'private');
  assert.equal(text.owner, 'owner');
  assert.equal(text.archived, false);
  assert.ok(text.content.includes('Hola desde la fixture'));
  assert.match(text.hash, /^[a-f0-9]{64}$/);
  assert.equal(text.bytes, Buffer.byteLength(fs.readFileSync(path.join(FIXTURE, 'notas.txt'))));
  assert.ok(text.source.mtime);
  assert.ok(text.summary.length > 0);
  assert.ok(text.tags.includes('equipo-x'));

  const binary = items.find((item) => item.source?.path?.endsWith('binario.bin'));
  assert.ok(binary);
  assert.equal(binary.content, '', 'el binario no se copia al store');
  assert.ok(binary.bytes > 0);
  assert.match(binary.hash, /^[a-f0-9]{64}$/);

  const serialized = JSON.stringify(items);
  assert.equal(serialized.includes('sk-fixture-no-real'), false);
  assert.equal(serialized.includes('ghp_1234567890'), false);
  assert.equal(serialized.includes('BEGIN PRIVATE KEY'), false);

  // Integración con la API de memoria de t59: los items file se listan y
  // conservan sus extras (mtime/mime/extraction), visibles para el Owner.
  const listed = await api(app.base, 'GET', '/api/memory?kind=file&limit=50');
  assert.equal(listed.status, 200, listed.text.slice(0, 300));
  assert.ok(listed.json.items.length >= report.ingested.length);
  const listedText = listed.json.items.find((item) => item.source?.path?.endsWith('notas.txt'));
  assert.ok(listedText, 'la API de memoria debe listar el item ingerido');
  assert.ok(listedText.mtime);
  assert.equal(listedText.extraction.type, 'text');
  assert.ok(Array.isArray(store.get().memory.sources));
  assert.ok(store.get().memory.sources.some((source) => source.path?.endsWith('notas.txt')));
});

test('idempotencia por hash: segunda pasada no duplica', async () => {
  const before = store.get().memory.items.length;
  const again = await api(app.base, 'POST', '/api/memory/ingest', {
    paths: [FIXTURE], recursive: true, dryRun: false, confirm: true
  });
  assert.equal(again.status, 200, again.text.slice(0, 500));
  assert.equal(again.json.ingested.length, 0);
  assert.ok(again.json.skipped.some((entry) => entry.reason === 'duplicate_hash'));
  assert.equal(store.get().memory.items.length, before);
});

test('reinicio: los items quedan en el archivo del store', async () => {
  const status = store.status();
  assert.ok(fs.existsSync(status.file), status.file);
  const disk = JSON.parse(fs.readFileSync(status.file, 'utf8'));
  assert.ok(Array.isArray(disk.memory.items));
  assert.ok(disk.memory.items.length >= 8);
  assert.ok(disk.memory.items.some((item) => item.source?.path?.endsWith('informe.docx')));
  assert.ok(disk.memory.items.some((item) => item.source?.path?.endsWith('notas.txt')));
});
