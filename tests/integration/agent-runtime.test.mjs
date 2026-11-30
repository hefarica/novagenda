/**
 * Flujo real handleAgentChat -> cliente LLM -> proveedor HTTP local -> herramientas.
 * Nunca usa el bot de Telegram ni proveedores externos. El store se aísla antes
 * de importar cualquier módulo de la aplicación.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDataDir, importLib, startMockServer, clone } from '../helpers/env.mjs';

createTempDataDir('agenda-agent-runtime-');
process.env.FEATURE_AGENT_RUNTIME = 'on';
process.env.STUDIO_WORKER = 'off';

const { store } = await importLib('lib/store.mjs');
const { updateLlmConfig } = await importLib('lib/llm/config.mjs');
const { handleAgentChat } = await importLib('lib/agent/agent.mjs');
const { conversationKey, readConversation, saveConversation } = await importLib('lib/agent/memory.mjs');
const { runTool } = await importLib('lib/agent/tools.mjs');

const requests = [];
const decisions = [];
const model = 'mock-agent-runtime';
const READ_ONLY_ACTIONS = new Set(['listar_dia', 'listar_semana', 'listar_tareas', 'resumen_semana', 'balance', 'buscar_huecos', 'memoria_buscar']);
let activeText = '';
const mock = await startMockServer(async (req, body, reply) => {
  if (req.method === 'GET' && req.url === '/v1/models') {
    return reply(200, { object: 'list', data: [{ id: model }] });
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    return reply(404, { error: { message: 'Solo se admite el proveedor local de prueba.' } });
  }
  const payload = JSON.parse(body.toString('utf8'));
  requests.push(payload);
  const decision = decisions.shift();
  if (!decision) return reply(400, { error: { message: 'Llamada LLM no prevista por el caso de prueba.' } });
  let response = typeof decision === 'function' ? await decision(payload) : decision;
  // El runtime real exige evidencia para mutaciones. Los escenarios de flujo
  // declaran la autorización con el texto del turno; el caso R1 la omite a propósito.
  if (response && response.type === 'call' && !READ_ONLY_ACTIONS.has(response.action) && response.evidenceText === undefined && response.noEvidence !== true) {
    response = { ...response, evidenceText: activeText };
  }
  if (response && response.noEvidence === true) delete response.noEvidence;
  return reply(200, {
    id: `mock-runtime-${requests.length}`,
    model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(response) } }],
    usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 }
  });
});

test.before(async () => {
  await updateLlmConfig({
    provider: 'openai',
    baseUrl: `${mock.url}/v1`,
    model,
    apiKey: 'sk-test-runtime',
    enabled: true,
    killSwitch: false,
    ollamaEnabled: false,
    maxRetries: 0,
    limits: { dailyCalls: 1000, dailyTokens: 1000000, ratePerMin: 600 },
    memory: { maxMessages: 20 }
  });
});

test.beforeEach(async () => {
  process.env.FEATURE_AGENT_RUNTIME = 'on';
  process.env.FEATURE_MULTI_AGENT = 'off';
  requests.length = 0;
  decisions.length = 0;
  await store.mutate((data) => {
    data.settings.timezone = 'America/Bogota';
    data.agenda = [];
    data.tasks = [];
    data.inbox = [];
    data.metrics = [];
    data.pendingActions = {};
    data.llm.conversations = {};
  });
});

test.after(async () => {
  await store.flush();
  await mock.close();
  delete process.env.FEATURE_AGENT_RUNTIME;
  delete process.env.FEATURE_MULTI_AGENT;
  delete process.env.STUDIO_WORKER;
});

function turn(text, userId = 'runtime-test') {
  activeText = String(text);
  return handleAgentChat({ text, channel: 'telegram', userId, deadlineMs: 15000 });
}

function assertRuntimeRequest(payload) {
  assert.equal(payload.model, model, 'Debe reutilizar el modelo configurado en la aplicación.');
  assert.ok(payload.messages.some((message) => message.role === 'system' && /NOVAGENDA_AGENT_RUNTIME_V1/.test(message.content)), 'La solicitud debe proceder del runtime nuevo.');
}

function observations(payload) {
  return payload.messages.filter((message) => message.role === 'user' && /OBSERVACION_HERRAMIENTA/.test(message.content));
}

function fixtureEvent(id, start, title = id, status = 'Pendiente') {
  return {
    id, title, start,
    end: new Date(Date.parse(start) + 30 * 60000).toISOString(),
    status, type: 'Compromiso', priority: 'P2', impact: 3, urgency: 3,
    energy: 'Media', attendees: [], notes: ''
  };
}

test('lenguaje libre conserva el hilo y responde una observación sin menú', async () => {
  const userId = 'followup';
  const priorUser = 'Muéstrame la semana del 23 al 29 de noviembre.';
  const priorReply = 'El reporte contiene registros de los días 23, 28 y 29; no equivale a la lista completa de citas.';
  await saveConversation(conversationKey('telegram', userId), {
    messages: [{ role: 'user', content: priorUser }, { role: 'assistant', content: priorReply }]
  });
  const followup = 'Si solo aparecen 3 filas de registro 2328 y 29.';
  const naturalReply = 'Esas tres filas son los registros de los días 23, 28 y 29. No permiten concluir que solo tengas tres citas en la semana.';
  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    const contents = payload.messages.map((message) => message.content).join('\n');
    assert.ok(contents.includes(priorUser), 'Falta la pregunta anterior en el contexto LLM.');
    assert.ok(contents.includes(priorReply), 'Falta la respuesta anterior en el contexto LLM.');
    assert.ok(contents.includes(followup), 'Falta la observación literal del usuario.');
    return { type: 'answer', reply: naturalReply };
  });
  const response = await turn(followup, userId);
  assert.equal(response.reply, naturalReply);
  assert.equal(response.provider, 'openai');
  assert.equal(response.fallback, false);
  assert.deepEqual(response.actions, []);
  assert.equal(requests.length, 1);
  assert.doesNotMatch(response.reply, /CAPTURA|HOY,|No entendí|elige una opción/i);
  assert.equal(readConversation(conversationKey('telegram', userId)).messages.at(-1).content, naturalReply);
});

test('PARA detiene el pendiente sin LLM, sin borrar agenda y conserva memoria', async () => {
  const userId = 'stop';
  const event = fixtureEvent('AG-8101', '2030-04-08T14:00:00Z', 'Reunión que debe conservarse');
  await store.mutate((data) => { data.agenda.push(event); });
  const originalAgenda = clone(store.get().agenda);
  const key = conversationKey('telegram', userId);
  await saveConversation(key, {
    messages: [{ role: 'user', content: 'Cancela mi reunión' }, { role: 'assistant', content: '¿Confirmas cancelar AG-8101?' }],
    pending: { type: 'confirm', action: 'cancelar_cita', args: { id: event.id }, token: 'stop-fixture-token', createdAt: new Date().toISOString() }
  });
  const stopped = await turn('PARA', userId);
  assert.match(stopped.reply, /detenid|detengo|cancelad|pausad/i);
  assert.equal(requests.length, 0, 'PARA debe ser un control local inmediato.');
  assert.deepEqual(store.get().agenda, originalAgenda);
  assert.equal(readConversation(key).pending, null);
  assert.ok(readConversation(key).messages.some((message) => message.content === 'Cancela mi reunión'));

  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    const contents = payload.messages.map((message) => message.content).join('\n');
    assert.ok(contents.includes('Cancela mi reunión'));
    assert.ok(contents.includes('PARA'));
    return { type: 'answer', reply: 'Estábamos revisando la cancelación de tu reunión. Detuviste esa operación y la cita se conserva.' };
  });
  const followup = await turn('¿Qué estábamos revisando?', userId);
  assert.match(followup.reply, /cita se conserva/);
  assert.deepEqual(store.get().agenda, originalAgenda);
});

test('listar_semana consulta citas de lunes a domingo con fechas locales y no filas P95', async () => {
  await store.mutate((data) => {
    data.agenda = [
      fixtureEvent('AG-8206', '2026-11-30T05:00:00Z', 'Lunes siguiente'),
      fixtureEvent('AG-8203', '2026-11-28T14:00:00Z', 'Visita sábado'),
      fixtureEvent('AG-8200', '2026-11-23T00:30:00Z', 'Domingo anterior'),
      fixtureEvent('AG-8204', '2026-11-30T04:30:00Z', 'Cierre domingo', 'Hecho'),
      fixtureEvent('AG-8201', '2026-11-23T05:00:00Z', 'Inicio lunes'),
      fixtureEvent('AG-8205', '2026-11-25T14:00:00Z', 'Cita cancelada', 'Cancelada'),
      fixtureEvent('AG-8202', '2026-11-27T14:00:00Z', 'Reunión viernes')
    ];
    data.metrics = [{ date: '2026-11-23', p95: 10 }, { date: '2026-11-28', p95: 20 }, { date: '2026-11-29', p95: 30 }];
  });
  const before = clone(store.get().agenda);
  const listing = await runTool('listar_semana', { date: '2026-11-25' }, { timezone: 'America/Bogota' });
  assert.equal(listing.ok, true);
  assert.equal(listing.data.from, '2026-11-23');
  assert.equal(listing.data.to, '2026-11-29');
  assert.equal(listing.data.total, 4);
  assert.deepEqual(listing.events.map((event) => event.id), ['AG-8201', 'AG-8202', 'AG-8203', 'AG-8204']);
  assert.equal(listing.events.at(-1).status, 'Hecho');
  assert.doesNotMatch(listing.message, /P95|score|registros/i);
  assert.deepEqual(store.get().agenda, before, 'La consulta semanal no debe materializar ni modificar eventos.');

  decisions.push({ type: 'call', action: 'listar_semana', args: { date: '2026-11-25' } });
  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    const observed = observations(payload).map((message) => message.content).join('\n');
    assert.match(observed, /listar_semana/);
    for (const id of ['AG-8201', 'AG-8202', 'AG-8203', 'AG-8204']) assert.ok(observed.includes(id), `Falta la cita real ${id} en la observación LLM.`);
    assert.doesNotMatch(observed, /AG-8200|AG-8205|AG-8206/);
    return { type: 'answer', reply: 'Del lunes 23 al domingo 29 hay cuatro citas registradas: inicio del lunes, reunión del viernes, visita del sábado y cierre del domingo.' };
  });
  const response = await turn('Muéstrame las citas de la semana que contiene 2026-11-25.', 'week');
  assert.match(response.reply, /cuatro citas/);
  assert.equal(requests.length, 2);
  assert.ok(response.actions.some((action) => action.type === 'list_week'));
  assert.deepEqual(store.get().agenda, before);
});

test('el agente ejecuta dos tareas y recibe los resultados antes de responder', async () => {
  decisions.push({ type: 'call', action: 'crear_tarea', args: { title: 'Llamar a Ana' } });
  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    const observed = observations(payload).map((message) => message.content).join('\n');
    assert.match(observed, /crear_tarea/);
    assert.match(observed, /Llamar a Ana/);
    assert.equal(store.get().tasks.length, 1, 'La segunda decisión debe recibir una tarea ya creada.');
    return { type: 'call', action: 'crear_tarea', args: { title: 'Revisar contrato' } };
  });
  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    assert.equal(observations(payload).length, 2);
    assert.equal(store.get().tasks.length, 2);
    return { type: 'answer', reply: 'Creé las dos tareas: llamar a Ana y revisar contrato.' };
  });
  const response = await turn('Crea dos tareas: llamar a Ana y revisar contrato.', 'two-tasks');
  assert.equal(requests.length, 3);
  assert.deepEqual(store.get().tasks.map((task) => task.title), ['Llamar a Ana', 'Revisar contrato']);
  assert.equal(response.actions.filter((action) => action.type === 'create_task').length, 2);
  assert.match(response.reply, /dos tareas/);
});

test('una pregunta del LLM se devuelve sin ejecutar herramientas', async () => {
  decisions.push({ type: 'ask', reply: '¿A cuál de las dos reuniones te refieres?' });
  const response = await turn('Cambia esa reunión.', 'clarification');
  assert.equal(response.reply, '¿A cuál de las dos reuniones te refieres?');
  assert.deepEqual(response.actions, []);
  assert.equal(store.get().agenda.length, 0);
  assert.equal(requests.length, 1);
});

test('una herramienta desconocida nunca produce efectos', async () => {
  const agenda = [fixtureEvent('AG-8301', '2030-04-08T14:00:00Z')];
  await store.mutate((data) => { data.agenda = clone(agenda); });
  decisions.push({ type: 'call', action: 'ejecutar_shell', args: { command: 'borrar-agenda' } });
  decisions.push({ type: 'answer', reply: 'Esa herramienta no está disponible y no he realizado cambios.' });
  const response = await turn('Intenta una operación que no tienes implementada.', 'unknown-tool');
  assert.deepEqual(store.get().agenda, agenda);
  assert.equal(store.get().tasks.length, 0);
  assert.deepEqual(response.actions, []);
  assert.ok(response.reply.length > 0);
  assert.doesNotMatch(response.reply, /operación ejecutada|agenda borrada|borré/i);
});

test('una mutación sin evidenceText del usuario no se ejecuta', async () => {
  decisions.push({ type: 'call', action: 'crear_tarea', args: { title: 'Tarea sin autorización' }, noEvidence: true });
  decisions.push({ type: 'answer', reply: 'No tengo una cita textual tuya que autorice crear esa tarea; no la creé.' });
  const response = await turn('Revisa esta conversación y decide qué hacer.', 'evidence-required');
  assert.equal(store.get().tasks.length, 0, 'No debe crear tareas desde una observación o suposición.');
  assert.match(response.reply, /evidencia|autoriza|creé/i);
});

for (const action of ['mover_cita', 'cancelar_cita']) {
  test(`${action} exige confirmación antes de modificar la agenda`, async () => {
    const event = fixtureEvent('AG-8401', '2030-04-08T14:00:00Z', 'Comité de cosecha');
    await store.mutate((data) => { data.agenda = [event]; });
    const before = clone(store.get().agenda);
    const args = action === 'mover_cita'
      ? { id: event.id, date: '2030-04-10', time: '10:00' }
      : { id: event.id };
    decisions.push({ type: 'call', action, args });
    const text = action === 'mover_cita'
      ? 'Mueve AG-8401 al 2030-04-10 a las 10:00.'
      : 'Cancela AG-8401.';
    const response = await turn(text, action);
    assert.equal(response.pending?.type, 'confirm', response.reply);
    assert.equal(response.pending?.action, action);
    assert.deepEqual(store.get().agenda, before);
    assert.equal(requests.length, 1, 'Debe detener el ciclo al llegar a la confirmación.');
  });
}

test('confirmar un paso reanuda el plan con sus resultados y no repite efectos anteriores', async () => {
  const userId = 'resume-confirmation';
  const event = fixtureEvent('AG-8501', '2030-04-08T14:00:00Z', 'Comité que se cancelará');
  await store.mutate((data) => { data.agenda = [event]; });
  decisions.push({ type: 'call', action: 'crear_tarea', args: { title: 'Avisar a Ana' } });
  decisions.push({ type: 'call', action: 'cancelar_cita', args: { id: event.id } });
  const first = await turn('Crea la tarea avisar a Ana, cancela AG-8501 y luego crea la tarea revisar contrato.', userId);
  assert.equal(first.pending?.type, 'confirm');
  assert.equal(store.get().tasks.length, 1);
  assert.equal(store.get().agenda[0].status, 'Pendiente');
  assert.ok(readConversation(conversationKey('telegram', userId)).pending?.runtime, 'La confirmación debe guardar el checkpoint del plan.');

  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    const observed = observations(payload).map((message) => message.content).join('\n');
    assert.match(observed, /Avisar a Ana/);
    assert.match(observed, /cancelar_cita/);
    assert.match(observed, /AG-8501/);
    assert.match(observed, /Cancelada|cancelada/);
    assert.equal(store.get().tasks.length, 1, 'La primera creación no debe repetirse al reanudar.');
    assert.equal(store.get().agenda[0].status, 'Cancelada', 'El LLM debe recibir el resultado de la cancelación confirmada.');
    return { type: 'call', action: 'crear_tarea', args: { title: 'Revisar contrato' } };
  });
  decisions.push({ type: 'answer', reply: 'Quedaron creadas las tareas avisar a Ana y revisar contrato; la cita AG-8501 está cancelada.' });
  const completed = await turn('sí', userId);
  assert.equal(completed.pending, null);
  assert.deepEqual(store.get().tasks.map((task) => task.title), ['Avisar a Ana', 'Revisar contrato']);
  assert.equal(completed.actions.filter((action) => action.type === 'create_task').length, 2);
  assert.equal(completed.actions.filter((action) => action.type === 'cancel' && action.agendaId === event.id).length, 1);
  assert.equal(requests.length, 4);
  assert.equal(readConversation(conversationKey('telegram', userId)).pending, null);
});

test('una hora corta completa la cita con la fecha del usuario en el turno previo', async () => {
  const userId = 'complete-time';
  const original = 'Agenda el comité de cosecha el 2030-04-10 por 30 minutos.';
  decisions.push({ type: 'ask', reply: '¿A qué hora quieres el comité de cosecha?' });
  const first = await turn(original, userId);
  assert.equal(first.pending?.type, 'clarify');
  assert.equal(store.get().agenda.length, 0);

  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    const contents = payload.messages.map((message) => message.content).join('\n');
    assert.ok(contents.includes(original));
    assert.ok(contents.includes('A las 10:30.'));
    return { type: 'call', action: 'crear_cita', args: { title: 'Comité de cosecha', date: '2030-04-10', time: '10:30', durationMin: 30 } };
  });
  decisions.push((payload) => {
    const observed = observations(payload).map((message) => message.content).join('\n');
    assert.match(observed, /crear_cita/);
    assert.match(observed, /Comité de cosecha/);
    assert.equal(store.get().agenda.length, 1);
    return { type: 'answer', reply: 'Agendé el comité de cosecha para el 10 de abril de 2030 a las 10:30, por 30 minutos.' };
  });
  const completed = await turn('A las 10:30.', userId);
  assert.equal(completed.pending, null, completed.reply);
  assert.equal(store.get().agenda.length, 1, completed.reply);
  const created = store.get().agenda[0];
  assert.equal(created.title, 'Comité de cosecha');
  assert.equal(Date.parse(created.start), Date.parse('2030-04-10T10:30:00-05:00'));
  assert.equal(Date.parse(created.end) - Date.parse(created.start), 30 * 60000);
  assert.equal(completed.actions.filter((action) => action.type === 'create').length, 1);
  assert.equal(requests.length, 3);
});

test('feature apagada conserva HOY y no consulta al proveedor', async () => {
  process.env.FEATURE_AGENT_RUNTIME = 'off';
  const response = await turn('HOY', 'legacy');
  assert.match(response.reply, /NOVAGENDA/);
  assert.equal(response.fallback, true);
  assert.equal(requests.length, 0);
});

test('runtime encendido conserva el LLM aunque multi_agent esté encendido', async () => {
  process.env.FEATURE_MULTI_AGENT = 'on';
  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    return { type: 'call', action: 'crear_tarea', args: { title: 'Preparar ensayo' } };
  });
  decisions.push({ type: 'answer', reply: 'Creé la tarea preparar ensayo.' });
  const response = await turn('Necesito una tarea llamada preparar ensayo.', 'runtime-precedence');
  assert.equal(response.provider, 'openai');
  assert.equal(response.source, 'llm');
  assert.equal(response.fallback, false);
  assert.equal(requests.length, 2);
  assert.deepEqual(store.get().tasks.map((task) => task.title), ['Preparar ensayo']);
  assert.equal(response.actions.filter((action) => action.type === 'create_task').length, 1);
});

test('apagar el runtime durante la respuesta del modelo detiene las escrituras y guarda el estado', async () => {
  const userId = 'pause-inflight';
  const text = 'Crea la tarea preparar ensayo.';
  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    process.env.FEATURE_AGENT_RUNTIME = 'off';
    return { type: 'call', action: 'crear_tarea', args: { title: 'Preparar ensayo' } };
  });
  const response = await turn(text, userId);
  assert.equal(response.errorCode, 'AGENT_RUNTIME_PAUSED');
  assert.equal(response.meta?.agentRuntime?.status, 'paused');
  assert.equal(requests.length, 1, 'Después de apagarlo no debe pedir otra decisión.');
  assert.equal(store.get().tasks.length, 0, 'La decisión recibida tras apagarlo no debe ejecutarse.');
  assert.equal(store.get().agenda.length, 0);
  assert.deepEqual(response.actions, []);
  const pending = readConversation(conversationKey('telegram', userId)).pending;
  assert.equal(pending?.runtime?.originalText, text);
  assert.equal(pending?.runtime?.steps, 0);
  assert.deepEqual(pending?.runtime?.actions, []);
});

test('corregir un pendiente con «hasta las 11» conserva el inicio y vuelve a pedir confirmación', async () => {
  const userId = 'correct-end-time';
  const event = fixtureEvent('AG-8601', '2030-04-08T14:00:00Z', 'Comité de cosecha');
  await store.mutate((data) => { data.agenda = [event]; });
  const before = clone(store.get().agenda);
  decisions.push({ type: 'call', action: 'mover_cita', args: { id: event.id, time: '10:00' } });
  const first = await turn('Mueve AG-8601 a las 10:00.', userId);
  assert.equal(first.pending?.type, 'confirm');
  assert.deepEqual(store.get().agenda, before);

  decisions.push((payload) => {
    assertRuntimeRequest(payload);
    const contents = payload.messages.map((message) => message.content).join('\n');
    assert.match(contents, /AG-8601/);
    assert.match(contents, /hasta las 11 am/);
    return { type: 'call', action: 'mover_cita', args: { id: event.id, endTime: '11:00' } };
  });
  const corrected = await turn('Es hasta las 11 am.', userId);
  assert.equal(corrected.pending?.type, 'confirm');
  assert.equal(corrected.pending?.action, 'mover_cita');
  assert.deepEqual(store.get().agenda, before, 'La corrección aún necesita confirmación.');
  const pending = readConversation(conversationKey('telegram', userId)).pending;
  assert.equal(pending.args.endTime, '11:00');
  assert.equal(pending.args.time, undefined, 'Hasta define el fin; no cambia el inicio.');
  assert.ok(pending.runtime);

  decisions.push((payload) => {
    const observed = observations(payload).map((message) => message.content).join('\n');
    assert.match(observed, /mover_cita/);
    assert.equal(Date.parse(store.get().agenda[0].start), Date.parse(event.start));
    assert.equal(Date.parse(store.get().agenda[0].end), Date.parse('2030-04-08T11:00:00-05:00'));
    return { type: 'answer', reply: 'La cita conserva su inicio y termina a las 11:00.' };
  });
  const confirmed = await turn('sí', userId);
  assert.equal(confirmed.pending, null, confirmed.reply);
  assert.equal(Date.parse(store.get().agenda[0].start), Date.parse(event.start));
  assert.equal(Date.parse(store.get().agenda[0].end), Date.parse('2030-04-08T11:00:00-05:00'));
  assert.equal(confirmed.actions.filter((action) => action.type === 'move').length, 1);
  assert.equal(requests.length, 3);
});
