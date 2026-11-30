import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  api, createTempDataDir, importLib, startTestApp
} from '../helpers/env.mjs';

const DATA_DIR = createTempDataDir('agenda-memory-');
const { store } = await importLib('lib/store.mjs');
const vault = await importLib('lib/memory/vault.mjs');
const { readZip, entryText } = await importLib('lib/docs/zip.mjs');
const app = await startTestApp();

test.after(async () => {
  await app.close();
});

test('memoria: CRUD, búsqueda, archivo, auditoría y límites', async () => {
  const shared = await api(app.base, 'POST', '/api/memory', {
    title: 'Preferencias del Owner',
    content: 'Prefiere reuniones por la mañana y bloques de foco sin interrupciones.',
    tags: ['preferencias', 'foco'],
    visibility: 'shared'
  });
  assert.equal(shared.status, 201, shared.text);
  assert.match(shared.json.item.id, /^MEM-\d+$/);
  assert.equal(shared.json.item.visibility, 'shared');

  const privateItem = await api(app.base, 'POST', '/api/memory', {
    title: 'Dato privado',
    content: 'Este dato solo lo puede leer el Owner.',
    tags: ['privado'],
    visibility: 'private'
  });
  assert.equal(privateItem.status, 201, privateItem.text);

  const list = await api(app.base, 'GET', '/api/memory');
  assert.equal(list.status, 200);
  assert.ok(list.json.items.some((item) => item.id === shared.json.item.id));
  const search = await api(app.base, 'GET', '/api/memory?q=foco&tag=preferencias');
  assert.equal(search.status, 200);
  assert.deepEqual(search.json.items.map((item) => item.id), [shared.json.item.id]);

  const agentResult = vault.searchMemories({ q: 'Owner', actor: 'agent' });
  assert.ok(!agentResult.items.some((item) => item.id === privateItem.json.item.id), 'el agente no debe ver private');

  const missingConfirm = await api(app.base, 'POST', `/api/memory/${shared.json.item.id}/archive`, {});
  assert.equal(missingConfirm.status, 400);
  assert.equal(missingConfirm.json.code, 'CONFIRM_REQUIRED');
  const archived = await api(app.base, 'POST', `/api/memory/${shared.json.item.id}/archive`, { confirm: true });
  assert.equal(archived.status, 200, archived.text);
  assert.equal(archived.json.item.archived, true);
  assert.ok(!(await api(app.base, 'GET', '/api/memory')).json.items.some((item) => item.id === shared.json.item.id));
  assert.ok((await api(app.base, 'GET', '/api/memory?archived=true')).json.items.some((item) => item.id === shared.json.item.id));

  const stats = await api(app.base, 'GET', '/api/memory/stats');
  assert.equal(stats.status, 200);
  assert.equal(stats.json.items, 2);

  const tooLarge = 'x'.repeat(vault.MEMORY_LIMITS.itemBytes + 1);
  await assert.rejects(
    () => vault.createMemory({ title: 'Demasiado', content: tooLarge }),
    (error) => error.code === 'MEMORY_ITEM_TOO_LARGE'
  );
});

test('memoria: perfil, visibilidad de agentes y herramientas', async () => {
  await vault.updateProfile({
    preferredName: 'Héctor',
    fullName: 'Héctor Fabio Riascos',
    role: 'Owner',
    tone: 'directo',
    priorities: ['foco', 'familia']
  });
  const profile = vault.getProfile();
  assert.equal(profile.preferredName, 'Héctor');
  assert.deepEqual(profile.priorities, ['foco', 'familia']);

  const shared = await vault.createMemory({
    title: 'Contexto compartido de agente',
    content: 'El Owner prioriza el foco profundo por la mañana.',
    tags: ['agente'],
    visibility: 'agents'
  });
  const privateItem = await vault.createMemory({
    title: 'Secreto privado',
    content: 'No debe aparecer en el contexto del agente.',
    visibility: 'private'
  });
  const context = vault.agentMemoryContext();
  assert.ok(context.includes('Contexto compartido de agente'));
  assert.ok(!context.includes('Secreto privado'));
  const { buildIntentSystemPrompt } = await importLib('lib/agent/prompts.mjs');
  const prompt = buildIntentSystemPrompt({
    today: '2026-10-30', time: '09:00', timezone: 'America/Bogota', workdayStart: '07:00', workdayEnd: '19:00'
  });
  assert.ok(prompt.includes('Contexto compartido de agente'));
  assert.ok(!prompt.includes('Secreto privado'));

  const { runTool } = await importLib('lib/agent/tools.mjs');
  const result = await runTool('memoria_buscar', { query: 'foco' }, { channel: 'web' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.memories.some((item) => item.id === shared.id));
  assert.ok(!result.memories.some((item) => item.id === privateItem.id));

  const schema = await importLib('lib/agent/schema.mjs');
  assert.equal(schema.requiresConfirmation('memoria_agregar'), true);
  const intent = schema.validateIntent({
    action: 'memoria_agregar',
    args: { title: 'Nueva memoria', content: 'Contenido explícito del Owner' }
  }, { text: 'guarda en memoria', todayKey: '2026-10-30', timezone: 'America/Bogota', settings: {} });
  assert.equal(intent.action, 'memoria_agregar');
  assert.equal(intent.args.visibility, 'private');
});

test('memoria: export ZIP Obsidian con frontmatter', async () => {
  const response = await fetch(`${app.base}/api/memory/export`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /zip/);
  const buffer = Buffer.from(await response.arrayBuffer());
  const archive = readZip(buffer);
  const names = archive.entries.map((entry) => entry.name);
  assert.ok(names.includes('MEMORY_INDEX.md'));
  assert.ok(names.includes('PROFILE.md'));
  assert.ok(names.some((name) => /^MEM-\d+.*\.md$/.test(name)));
  const index = entryText(archive, 'MEMORY_INDEX.md');
  assert.match(index, /MEMORY_INDEX/);
  const itemName = names.find((name) => /^MEM-\d+.*\.md$/.test(name));
  const itemMd = entryText(archive, itemName);
  assert.match(itemMd, /^---/);
  assert.match(itemMd, /id: "MEM-\d+"/);
  assert.match(itemMd, /kind: /);
  assert.match(itemMd, /tags: /);
});

test('memoria: eliminar con confirmación y persistencia tras reinicio', async () => {
  const active = (await vault.listMemories({ actor: 'owner' })).items.find((item) => item.archived !== true);
  assert.ok(active);
  await assert.rejects(() => vault.deleteMemory(active.id, { confirm: false }), (error) => error.code === 'CONFIRM_REQUIRED');
  const removed = await vault.deleteMemory(active.id, { confirm: true });
  assert.equal(removed.id, active.id);
  assert.throws(() => vault.getMemory(active.id), (error) => error.code === 'MEMORY_NOT_FOUND');

  await store.flush();
  const url = new URL('../../lib/memory/vault.mjs', import.meta.url).href;
  const script = `import { listMemories, getProfile, memoryStats } from ${JSON.stringify(url)}; process.stdout.write(JSON.stringify({ items: listMemories().items, profile: getProfile(), stats: memoryStats() }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DATA_DIR },
    encoding: 'utf8',
    timeout: 20_000
  });
  assert.equal(child.status, 0, child.stderr);
  const readback = JSON.parse(child.stdout);
  assert.ok(readback.items.some((item) => item.title === 'Contexto compartido de agente'));
  assert.equal(readback.profile.preferredName, 'Héctor');
  assert.ok(readback.stats.items >= readback.items.length, 'los items activos deben persistir');
});
