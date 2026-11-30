/**
 * Limpieza segura de registros de ejemplo.
 *
 * Uso:
 *   node scripts/clean-demo.mjs            # dry-run
 *   node scripts/clean-demo.mjs --apply    # backup + escritura atómica
 *
 * Solo elimina semillas conocidas y conserva los registros reales:
 * AG-0001, TK-0001, IN-0002, rooms, documentos, base, wiki, ajustes,
 * secretos y conexiones.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'agenda-data.json');
const APPLY = process.argv.includes('--apply');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');

const SEED_RECURRENCES = new Map([
  ['R-001', 'Plan diario + Top 3'],
  ['R-002', 'Bloque de foco #1'],
  ['R-003', 'Procesar INBOX'],
  ['R-004', 'Cierre diario'],
  ['R-0007', 'Revisión semanal P95'],
  ['R-0001', 'Plan diario + Top 3'],
  ['R-0002', 'Bloque de foco #1'],
  ['R-0003', 'Procesar INBOX'],
  ['R-0004', 'Cierre diario'],
  ['R-0005', 'Revisión semanal P95'],
  ['R-0006', 'Revisión mensual y OKR']
]);
const SEED_MEETINGS = new Map([
  ['MT-001', 'Daily de operación'],
  ['MT-002', 'Weekly de resultados'],
  ['MT-003', '1:1'],
  ['MT-004', 'Revisión estratégica mensual']
]);
const SEED_OKRS = new Map([
  ['OKR-001', 'Elevar ejecución personal'],
  ['OKR-002', 'Proteger concentración']
]);

function sameTitle(item, expected) {
  return String(item?.title || item?.name || item?.objective || '').trim() === expected;
}

function readData() {
  if (!fs.existsSync(DATA_FILE)) throw new Error(`No existe ${DATA_FILE}`);
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function backup(data) {
  const dir = path.join(DATA_DIR, 'backups', `pre-clean-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agenda-data.json'), JSON.stringify(data, null, 2), 'utf8');
  const journal = path.join(DATA_DIR, 'journal.jsonl');
  if (fs.existsSync(journal)) fs.copyFileSync(journal, path.join(dir, 'journal.jsonl'));
  return dir;
}

function clean(data) {
  const removed = { inbox: [], recurrences: [], meetings: [], okrs: [], agenda: [], activity: [] };
  const kept = { protectedAgenda: [], protectedTasks: [], protectedInbox: [], warnings: [] };

  for (const id of ['AG-0001']) {
    const found = (data.agenda || []).find((item) => item.id === id);
    if (found) kept.protectedAgenda.push(id);
  }
  for (const id of ['TK-0001']) {
    const found = (data.tasks || []).find((item) => item.id === id);
    if (found) kept.protectedTasks.push(id);
  }
  for (const id of ['IN-0002']) {
    const found = (data.inbox || []).find((item) => item.id === id);
    if (found) kept.protectedInbox.push(id);
  }

  data.inbox = (data.inbox || []).filter((item) => {
    const sample = item.id === 'IN-0001' && (/^Ejemplo:/i.test(String(item.input || '')) || /fila ejemplo/i.test(String(item.notes || '')));
    if (sample) removed.inbox.push(item.id);
    return !sample;
  });

  data.recurrences = (data.recurrences || []).filter((item) => {
    const expected = SEED_RECURRENCES.get(item.id);
    if (expected && sameTitle(item, expected)) { removed.recurrences.push(item.id); return false; }
    if (expected) kept.warnings.push(`${item.id} conservada: título editado por el Owner (${item.title})`);
    return true;
  });

  data.meetings = (data.meetings || []).filter((item) => {
    const expected = SEED_MEETINGS.get(item.id);
    if (expected && sameTitle(item, expected)) { removed.meetings.push(item.id); return false; }
    if (expected) kept.warnings.push(`${item.id} conservada: nombre editado por el Owner (${item.name})`);
    return true;
  });

  data.okrs = (data.okrs || []).filter((item) => {
    const expected = SEED_OKRS.get(item.id);
    if (expected && sameTitle(item, expected)) { removed.okrs.push(item.id); return false; }
    if (expected) kept.warnings.push(`${item.id} conservado: objetivo editado por el Owner (${item.objective})`);
    return true;
  });

  // Semillas de agenda con marca explícita, nunca la cita real AG-0001.
  data.agenda = (data.agenda || []).filter((item) => {
    if (item.id === 'AG-0001') return true;
    const sampleTitle = /^(Plan diario \+ Top 3|Bloque de foco #1|Procesar INBOX|Cierre diario|Revisión semanal P95)$/i.test(String(item.title || ''));
    const sample = sampleTitle || (/plantilla p95/i.test(String(item.notes || '')) && /plan diario \+ top 3/i.test(String(item.title || '')));
    if (sample) { removed.agenda.push(item.id); return false; }
    return true;
  });

  data.tasks = (data.tasks || []).filter((task) => {
    if (task.origin === 'correo') { removed.activity.push(`Tarea de autopiloto eliminada: ${task.id} ${task.title}`); return false; }
    return true;
  });

  data.activity = (data.activity || []).filter((entry) => {
    const text = String(entry.text || '');
    const seedRoutine = /^Rutina\s+(generada|eliminada|pausada|actualizada):/i.test(text)
      && /R-\d{3,4}|Plan diario \+ Top 3|Bloque de foco #1|Procesar INBOX|Cierre diario|Revisión semanal P95/i.test(text);
    const seedCalendar = /^Cita\s+(eliminada|editada|creada):\s*(Plan diario \+ Top 3|Bloque de foco #1|Procesar INBOX|Cierre diario|Revisión semanal P95)/i.test(text);
    const testArtifact = /QA t33|QA t\\d|E2E|smoke|prueba|\\btest\\b|demo/i.test(text);
    const sample = seedRoutine || seedCalendar || testArtifact || /fila ejemplo|reset de demo|plantilla p95|semilla/i.test(text);
    if (sample) { removed.activity.push(text.slice(0, 120)); return false; }
    return true;
  });

  return { removed, kept };
}

const data = readData();
const before = {
  agenda: (data.agenda || []).length,
  tasks: (data.tasks || []).length,
  inbox: (data.inbox || []).length,
  recurrences: (data.recurrences || []).length,
  meetings: (data.meetings || []).length,
  okrs: (data.okrs || []).length,
  rooms: (data.rooms || []).length,
  documents: (data.documents || []).length,
  wiki: (data.wiki || []).length
};
const result = clean(data);
const after = {
  agenda: (data.agenda || []).length,
  tasks: (data.tasks || []).length,
  inbox: (data.inbox || []).length,
  recurrences: (data.recurrences || []).length,
  meetings: (data.meetings || []).length,
  okrs: (data.okrs || []).length,
  rooms: (data.rooms || []).length,
  documents: (data.documents || []).length,
  wiki: (data.wiki || []).length
};
const report = { at: new Date().toISOString(), dryRun: !APPLY, dataFile: DATA_FILE, before, after, ...result };
console.log(JSON.stringify(report, null, 2));

if (APPLY) {
  const backupDir = backup(readData());
  const temp = `${DATA_FILE}.clean-${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(temp, DATA_FILE);
  fs.writeFileSync(path.join(backupDir, 'clean-report.json'), JSON.stringify({ ...report, backupDir }, null, 2));
  console.log(`\nAPPLIED. Backup: ${backupDir}`);
}


