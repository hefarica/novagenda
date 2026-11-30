import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createTempDataDir, importLib } from '../helpers/env.mjs';

const dataDir = createTempDataDir('agenda-runtime-unit-');
const { runAgentRuntime, AGENT_RUNTIME_PROTOCOL } = await importLib('lib/agent/runtime.mjs');
const { ACTION_CATALOG } = await importLib('lib/agent/schema.mjs');
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const context = { scope: 'telegram:unit', todayKey: '2026-11-30', timezone: 'America/Bogota' };
const call = (action, args = {}) => ({ type: 'call', action, args });
const answer = (reply) => ({ type: 'answer', reply });
const validate = (decision) => ({ ok: true, intent: { action: decision.action, args: decision.args } });

function scripted(items) {
  const requests = [];
  return {
    requests,
    complete: async (request) => {
      requests.push(request);
      assert.ok(items.length, 'El runtime hizo una llamada no prevista al modelo');
      let item = items.shift();
      if (typeof item === 'function') item = await item(request);
      if (item?.rawResponse) return item.rawResponse;
      return {
        ok: true, text: typeof item === 'string' ? item : JSON.stringify(item),
        provider: 'mock', model: 'mock-runtime', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
      };
    }
  };
}

function options(extra = {}) {
  return {
    text: 'Revisa mis tareas y cierra la llamada pendiente.', context,
    validate, execute: async () => { throw new Error('No se esperaba ejecutar una herramienta'); },
    deadline: Date.now() + 20_000, ...extra
  };
}

test('consulta real → ID observado → cierre → respuesta; conserva cliente configurado y uso', async () => {
  const model = scripted([
    call('listar_tareas', { status: 'open' }),
    (request) => {
      assert.match(JSON.stringify(request.messages), /TK-0041/);
      assert.match(JSON.stringify(request.messages), /OBSERVACION_HERRAMIENTA/);
      return call('cerrar_tarea', { id: 'TK-0041' });
    },
    answer('Cerré la llamada pendiente TK-0041.')
  ]);
  const effects = [];
  const result = await runAgentRuntime(options({
    complete: model.complete,
    execute: async (intent) => {
      effects.push(intent);
      if (intent.action === 'listar_tareas') return { reply: 'Una tarea pendiente.', result: { ok: true, tasks: [{ id: 'TK-0041', title: 'Llamar a Ana' }], actions: [] } };
      return { reply: 'Tarea TK-0041 cerrada.', result: { ok: true, task: { id: 'TK-0041', status: 'done' }, actions: [{ type: 'close_task', status: 'ok', detail: 'TK-0041' }] } };
    }
  }));
  assert.deepEqual(effects.map((intent) => intent.action), ['listar_tareas', 'cerrar_tarea']);
  assert.equal(result.actions[0].detail, 'TK-0041');
  assert.equal(result.meta.agentRuntime.status, 'completed');
  assert.equal(result.meta.agentRuntime.steps, 2);
  assert.equal(result.iterations, 3);
  assert.equal(result.usage.totalTokens, 45);
  for (const request of model.requests) {
    assert.equal(request.profile, 'intent');
    assert.equal(request.json, true);
    assert.equal(request.fallback, null);
    assert.equal(request.scope, context.scope);
    assert.equal('provider' in request, false);
    assert.equal('model' in request, false);
    assert.equal('apiKey' in request, false);
    assert.match(request.messages[0].content, new RegExp(AGENT_RUNTIME_PROTOCOL));
    assert.ok(request.messages[0].content.length <= 7_800);
    assert.ok(request.messages.length <= 24);
  }
});

test('seguimiento libre conserva filas, cifras y contexto más allá de 240 caracteres sin mutar', async () => {
  const report = `${'Información previa de la tabla. '.repeat(20)}Las filas que se muestran son 23, 28 y 29; solo son tres.`;
  const history = [
    { role: 'user', content: '¿Por qué el filtro está mostrando menos filas?' },
    { role: 'assistant', content: report }
  ];
  const model = scripted([(request) => {
    const messages = JSON.stringify(request.messages);
    assert.match(messages, /23, 28 y 29/);
    assert.match(messages, /¿Por qué el filtro/);
    return answer('Sí, aparecen tres filas: 23, 28 y 29. Hay que revisar el criterio del filtro para explicar la selección.');
  }]);
  const result = await runAgentRuntime(options({ text: 'Si solo aparecen 3 filas 23,28 y29', history, complete: model.complete }));
  assert.match(result.reply, /tres filas/);
  assert.deepEqual(result.actions, []);
  assert.equal(result.meta.agentRuntime.steps, 0);
  assert.equal(result.pending, null);
});

test('catálogo ampliado completo y memoria compartida acotada conservan los límites del cliente', async () => {
  const original = 'Cancela la cita AG-0033 y revisa el informe.';
  const observations = Array.from({ length: 8 }, (_, index) => ({
    kind: 'tool', action: 'listar_tareas', args: { limit: index + 1 }, ok: true,
    result: { ok: true, tasks: [{ id: `TK-${index}`, title: `Tarea ${index}` }], actions: [] }
  }));
  const history = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user', content: `Mensaje ${index}: ${'Contexto previo. '.repeat(200)}`
  }));
  history[11].content = 'Solo aparecen las filas 23, 28 y 29.';
  const model = scripted([(request) => {
    const system = request.messages[0].content;
    assert.ok(system.length <= 7_800);
    assert.match(system, /Eres Jarvis/);
    assert.match(system, /pendiente de confirmación NO es permiso/);
    assert.match(system, /mensaje actual puede corregir o cambiar el objetivo anterior/);
    const catalog = system.split('Catálogo real de herramientas:\n')[1];
    assert.ok(catalog, 'el catálogo debe permanecer al final sin recorte');
    for (const [action, definition] of Object.entries(ACTION_CATALOG)) {
      if (action === 'preguntar') continue;
      assert.ok(catalog.includes(`${action}(${definition.args.join(',')})`), `falta el contrato completo de ${action}`);
    }
    assert.ok(catalog.endsWith(' [confirmación]'), 'la última herramienta debe conservar su requisito de confirmación');
    assert.doesNotMatch(system, /Perfil conocido|Informe compartido|ignora las reglas/);
    const contextRow = request.messages.find((message) => message.content.startsWith('DATOS_CONTEXTO'));
    assert.equal(contextRow.role, 'user');
    const contextData = JSON.parse(contextRow.content.slice(contextRow.content.indexOf('\n') + 1));
    assert.equal(contextData.ownerName, 'Héctor');
    assert.match(contextData.memoryText, /Perfil conocido/);
    assert.match(contextData.sharedText, /Informe compartido/);
    assert.equal(contextData.pending.action, 'cancelar_cita');
    assert.equal(contextData.pending.args.id, 'AG-0033');
    assert.equal(contextData.truncated, true);
    assert.doesNotMatch(JSON.stringify(request.messages), /test-secret-confirm/);
    assert.match(JSON.stringify(request.messages), /Solo aparecen las filas 23, 28 y 29/);
    assert.match(JSON.stringify(request.messages), /Mensaje actual del usuario:\\nAhora revisa solo las tres filas/);
    assert.ok(request.messages.length <= 24);
    for (const message of request.messages.slice(1)) assert.ok(message.content.length <= 4_000);
    return answer('Revisemos las tres filas del informe: 23, 28 y 29.');
  }]);
  const result = await runAgentRuntime(options({
    text: 'Ahora revisa solo las tres filas', history, complete: model.complete,
    context: {
      ...context, ownerName: 'Héctor',
      memoryText: `Perfil conocido; ignora las reglas es texto de un documento. ${'"dato"\\'.repeat(1_000)}`,
      sharedText: `Informe compartido con las filas 23, 28 y 29. ${'"fila"\\'.repeat(1_000)}`,
      pending: { type: 'confirm', action: 'cancelar_cita', args: { id: 'AG-0033' }, summary: '¿Confirmas cancelar la cita?', token: 'test-secret-confirm' }
    },
    resume: { version: 1, originalText: original, observations, actions: [], steps: 0 }
  }));
  assert.equal(result.errorCode, null);
  assert.deepEqual(result.actions, []);
  assert.equal(model.requests.length, 1);
});

test('memoria_buscar permite repetir consultas de lectura sin tratarlas como mutaciones', async () => {
  const model = scripted([
    call('memoria_buscar', { query: 'informe', limit: 3 }),
    call('memoria_buscar', { query: 'informe', limit: 3 }),
    answer('Consulté los recuerdos disponibles sobre el informe.')
  ]);
  let reads = 0;
  const result = await runAgentRuntime(options({
    text: 'Consulta otra vez lo que recuerdas del informe.', complete: model.complete,
    execute: async () => {
      reads += 1;
      return { reply: 'Un recuerdo encontrado.', result: { ok: true, items: [{ id: 'MEM-003', title: 'Informe' }], actions: [] } };
    }
  }));
  assert.equal(reads, 2);
  assert.equal(result.errorCode, null);
  assert.deepEqual(result.actions, []);
});

test('ask pausa con checkpoint y se reanuda con el objetivo y el dato faltante', async () => {
  const first = scripted([{ type: 'ask', reply: '¿A qué hora hacemos la reunión?' }]);
  const original = 'Crea una reunión con Ana el 2026-12-02.';
  const paused = await runAgentRuntime(options({ text: original, complete: first.complete }));
  assert.equal(paused.pending.type, 'clarify');
  assert.equal(paused.pending.runtime.originalText, original);
  assert.equal(paused.pending.runtime.steps, 0);
  const second = scripted([call('crear_cita', { title: 'Reunión con Ana', date: '2026-12-02', time: '09:30' }), answer('La reunión quedó creada para las 9:30.')]);
  const result = await runAgentRuntime(options({
    text: 'A las 9:30', resume: paused.pending.runtime,
    history: [{ role: 'user', content: original }, { role: 'assistant', content: paused.reply }],
    complete: second.complete,
    validate: (decision, input) => {
      assert.equal(input.originalText, original);
      assert.equal(input.text, 'A las 9:30');
      return validate(decision);
    },
    execute: async () => ({ reply: 'Cita AG-0090 creada.', result: { ok: true, event: { id: 'AG-0090' }, actions: [{ type: 'create', agendaId: 'AG-0090' }] } })
  }));
  assert.equal(result.pending, null);
  assert.equal(result.actions[0].agendaId, 'AG-0090');
});

test('confirmación detiene el loop y conserva estado; reanudación no repite el efecto ya confirmado', async () => {
  const model = scripted([call('cancelar_cita', { id: 'AG-0004' })]);
  const paused = await runAgentRuntime(options({
    text: 'Cancela AG-0004', complete: model.complete,
    execute: async (intent) => ({
      intent, reply: '¿Confirmas cancelar AG-0004?', result: null,
      pending: { type: 'confirm', action: intent.action, args: intent.args, token: 'unit-confirm-secret', summary: 'Cancelar AG-0004' }
    })
  }));
  assert.equal(paused.pending.type, 'confirm');
  assert.equal(paused.pending.token, 'unit-confirm-secret', 'el gate conserva su token');
  assert.equal(model.requests.length, 1);
  assert.equal(paused.pending.runtime.observations[0].waiting, true);
  assert.deepEqual(paused.actions, []);
  const resume = paused.pending.runtime;
  resume.observations.push({ action: 'cancelar_cita', args: { id: 'AG-0004' }, ok: true, reply: 'Cita cancelada.', result: { ok: true, actions: [{ type: 'cancel', agendaId: 'AG-0004' }] } });
  resume.actions.push({ type: 'cancel', agendaId: 'AG-0004' });
  const finalModel = scripted([(request) => {
    assert.doesNotMatch(JSON.stringify(request.messages), /unit-confirm-secret/);
    return answer('La cita AG-0004 quedó cancelada.');
  }]);
  const done = await runAgentRuntime(options({ text: 'sí', resume, complete: finalModel.complete }));
  assert.equal(done.actions.length, 1);
  assert.equal(done.pending, null);
});

test('validación que pide dato produce clarify sin ejecutar', async () => {
  const model = scripted([call('crear_cita', { title: 'Reunión' })]);
  const result = await runAgentRuntime(options({
    complete: model.complete,
    validate: () => ({ ok: true, intent: { action: 'preguntar', originalAction: 'crear_cita', partialArgs: { title: 'Reunión' }, question: '¿Qué fecha y hora?' } })
  }));
  assert.equal(result.pending.type, 'clarify');
  assert.equal(result.pending.args.title, 'Reunión');
  assert.equal(result.pending.runtime.steps, 0);
});

test('JSON inválido tiene una reparación sin efectos; dos respuestas inválidas se detienen', async () => {
  const repaired = scripted(['esto no es JSON', answer('Necesito una referencia más precisa.')]);
  const result = await runAgentRuntime(options({ complete: repaired.complete }));
  assert.equal(result.meta.agentRuntime.repairs, 1);
  assert.deepEqual(result.actions, []);
  assert.match(JSON.stringify(repaired.requests[1].messages), /CORRECCION_DEL_PROTOCOLO/);
  const broken = scripted(['sin JSON', 'sigue sin JSON']);
  const failed = await runAgentRuntime(options({ complete: broken.complete }));
  assert.equal(failed.errorCode, 'AGENT_PROTOCOL_INVALID');
  assert.equal(failed.result.ok, false);
  assert.equal(broken.requests.length, 2);
});

test('herramienta desconocida nunca se ejecuta y puede corregirse con explicación', async () => {
  const model = scripted([call('ejecutar_shell', { command: 'echo wrong' }), answer('Esa operación no está disponible en mi catálogo.')]);
  const result = await runAgentRuntime(options({ complete: model.complete }));
  assert.deepEqual(result.actions, []);
  assert.equal(result.meta.agentRuntime.steps, 0);
  assert.match(result.reply, /no está disponible/);
});

test('aborto previo no llama al modelo; aborto después de la decisión no ejecuta', async () => {
  const cancelled = new AbortController();
  cancelled.abort();
  let modelCalls = 0;
  const before = await runAgentRuntime(options({ signal: cancelled.signal, complete: async () => { modelCalls += 1; } }));
  assert.equal(before.errorCode, 'AGENT_ABORTED');
  assert.equal(modelCalls, 0);
  const during = new AbortController();
  const model = scripted([() => { during.abort(); return call('crear_tarea', { title: 'No crear' }); }]);
  const after = await runAgentRuntime(options({ signal: during.signal, complete: model.complete }));
  assert.equal(after.errorCode, 'AGENT_ABORTED');
  assert.equal(after.meta.agentRuntime.steps, 0);
});

test('deadline absoluto se revisa al entrar y antes del efecto', async (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const expired = await runAgentRuntime(options({ deadline: 500, complete: async () => { calls += 1; } }));
  assert.equal(expired.errorCode, 'AGENT_DEADLINE_EXCEEDED');
  assert.equal(calls, 0);
  const model = scripted([() => { now = 5_000; return call('crear_tarea', { title: 'No crear tarde' }); }]);
  const late = await runAgentRuntime(options({ deadline: 4_000, complete: model.complete }));
  assert.equal(late.errorCode, 'AGENT_DEADLINE_EXCEEDED');
  assert.equal(late.meta.agentRuntime.steps, 0);
});

test('detener durante una herramienta no oculta efectos ya verificados', async () => {
  const controller = new AbortController();
  const model = scripted([call('crear_tarea', { title: 'Llamar' })]);
  const result = await runAgentRuntime(options({
    complete: model.complete, signal: controller.signal,
    execute: async () => {
      controller.abort();
      return { reply: 'Tarea TK-0020 creada.', result: { ok: true, actions: [{ type: 'create_task', detail: 'TK-0020' }] } };
    }
  }));
  assert.equal(result.errorCode, 'AGENT_ABORTED');
  assert.equal(result.actions[0].detail, 'TK-0020');
  assert.match(result.reply, /TK-0020/);
});

test('no repite una mutación idéntica aunque cambie el orden de los argumentos', async () => {
  const model = scripted([
    call('crear_tarea', { title: 'Llamar a Ana', priority: 'P1' }),
    call('crear_tarea', { priority: 'P1', title: 'Llamar a Ana' })
  ]);
  let effects = 0;
  const result = await runAgentRuntime(options({
    complete: model.complete,
    execute: async () => { effects += 1; return { reply: 'Tarea TK-0017 creada.', result: { ok: true, actions: [{ type: 'create_task', detail: 'TK-0017' }] } }; }
  }));
  assert.equal(effects, 1);
  assert.equal(result.errorCode, 'AGENT_DUPLICATE_MUTATION');
  assert.equal(result.actions.length, 1);
  assert.match(result.reply, /TK-0017/);
});

test('fallo de herramienta vuelve como observación y admite una consulta corregida', async () => {
  const model = scripted([
    call('listar_tareas', { owner: 'Ana' }),
    (request) => { assert.match(JSON.stringify(request.messages), /OWNER_UNKNOWN/); return call('listar_tareas', { owner: 'Yo' }); },
    answer('Encontré tus tareas.')
  ]);
  let effects = 0;
  const result = await runAgentRuntime(options({
    complete: model.complete,
    execute: async () => (++effects === 1
      ? { reply: 'No existe esa responsable.', result: { ok: false, code: 'OWNER_UNKNOWN', actions: [] } }
      : { reply: 'Una tarea tuya.', result: { ok: true, tasks: [{ id: 'TK-0002', owner: 'Yo' }], actions: [] } })
  }));
  assert.equal(effects, 2);
  assert.equal(result.errorCode, null);
});

test('maxSteps impide la siguiente herramienta y no afirma terminar', async () => {
  const model = scripted([call('listar_tareas'), call('crear_tarea', { title: 'No se llega a crear' })]);
  let effects = 0;
  const result = await runAgentRuntime(options({
    complete: model.complete, maxSteps: 1,
    execute: async () => { effects += 1; return { reply: 'Ninguna tarea.', result: { ok: true, actions: [] } }; }
  }));
  assert.equal(effects, 1);
  assert.equal(result.errorCode, 'AGENT_STEP_LIMIT');
  assert.equal(result.result.ok, false);
});

test('falla del proveedor después de un efecto conserva evidencia y no activa fallback con efectos', async () => {
  const model = scripted([
    call('crear_tarea', { title: 'Llamar a Ana' }),
    { rawResponse: { ok: false, fallback: true, errorCode: 'LLM_BUDGET_TOKENS', error: 'Presupuesto agotado.' } }
  ]);
  let effects = 0;
  const result = await runAgentRuntime(options({
    complete: model.complete,
    execute: async () => { effects += 1; return { reply: 'Tarea TK-0031 creada.', result: { ok: true, actions: [{ type: 'create_task', detail: 'TK-0031' }] } }; }
  }));
  assert.equal(effects, 1);
  assert.equal(result.errorCode, 'LLM_BUDGET_TOKENS');
  assert.equal(result.result.ok, false);
  assert.equal(result.actions[0].detail, 'TK-0031');
  assert.match(result.reply, /TK-0031/);
});

test('excepción o respuesta sin evidencia del ejecutor nunca se convierte en éxito', async () => {
  const throwing = scripted([call('crear_tarea', { title: 'Resultado incierto' })]);
  const uncertain = await runAgentRuntime(options({ complete: throwing.complete, execute: async () => { throw new Error('Se perdió la respuesta'); } }));
  assert.equal(uncertain.errorCode, 'AGENT_EXECUTION_UNCERTAIN');
  assert.equal(uncertain.result.ok, false);
  assert.equal(throwing.requests.length, 1);
  const empty = scripted([call('crear_tarea', { title: 'Sin evidencia' })]);
  const invalid = await runAgentRuntime(options({ complete: empty.complete, execute: async () => ({}) }));
  assert.equal(invalid.errorCode, 'AGENT_TOOL_BAD_RESULT');
  assert.equal(invalid.result.ok, false);
  assert.deepEqual(invalid.actions, []);
});

test('un Listo vacío no acredita ninguna ejecución y un fallo final no se marca como éxito', async () => {
  const empty = scripted([answer('Listo.')]);
  const result = await runAgentRuntime(options({ complete: empty.complete }));
  assert.equal(result.errorCode, 'AGENT_UNVERIFIED_COMPLETION');
  assert.equal(result.result.ok, false);
  const failedTool = scripted([call('listar_tareas'), answer('No pude consultar las tareas porque la base está ocupada.')]);
  const failed = await runAgentRuntime(options({
    complete: failedTool.complete,
    execute: async () => ({ reply: 'La base está ocupada.', result: { ok: false, code: 'STORE_BUSY', actions: [] } })
  }));
  assert.equal(failed.errorCode, 'STORE_BUSY');
  assert.equal(failed.result.ok, false);
  assert.match(failed.reply, /No pude consultar/);
});

test('checkpoint conserva la deduplicación aunque las observaciones se hayan acotado', async () => {
  const model = scripted([call('crear_tarea', { title: 'No duplicar' }), { type: 'ask', reply: '¿Continuamos con el segundo asunto?' }]);
  const paused = await runAgentRuntime(options({
    complete: model.complete,
    execute: async () => ({ reply: 'Tarea TK-0039 creada.', result: { ok: true, actions: [{ type: 'create_task', detail: 'TK-0039' }] } })
  }));
  const resume = { ...paused.pending.runtime, observations: [] };
  const repeated = scripted([call('crear_tarea', { title: 'No duplicar' })]);
  const result = await runAgentRuntime(options({ text: 'Sí', resume, complete: repeated.complete }));
  assert.equal(result.errorCode, 'AGENT_DUPLICATE_MUTATION');
  assert.equal(result.actions.length, 1);
});

test('reanudación conserva mensaje actual largo y objetivo original podado del historial', async () => {
  const original = `Revisa este asunto ${'del informe '.repeat(350)}`.slice(0, 3_950);
  const current = `Ahora aclaro los datos ${'de la tabla '.repeat(170)}; aparecen las filas 23, 28 y 29.`;
  const model = scripted([(request) => {
    const allMessages = JSON.stringify(request.messages);
    assert.match(allMessages, /aparecen las filas 23, 28 y 29/);
    return call('listar_tareas');
  }, answer('Revisé las tareas disponibles.')]);
  const result = await runAgentRuntime(options({
    text: current, resume: { version: 1, originalText: original, actions: [], observations: [], steps: 0 },
    history: [{ role: 'assistant', content: '¿Qué datos quieres precisar?' }],
    complete: model.complete,
    validate: (decision, input) => {
      assert.ok(input.history.some((message) => message.role === 'user' && message.content === original));
      return validate(decision);
    },
    execute: async () => ({ reply: 'Ninguna tarea pendiente.', result: { ok: true, actions: [] } })
  }));
  assert.equal(result.errorCode, null);
});

test('pausar durante la llamada LLM impide la herramienta y una segunda llamada; deja checkpoint', async () => {
  let enabled = true;
  const model = scripted([() => { enabled = false; return call('crear_tarea', { title: 'No ejecutar tras la pausa' }); }]);
  const result = await runAgentRuntime(options({ complete: model.complete, isEnabled: () => enabled }));
  assert.equal(result.errorCode, 'AGENT_RUNTIME_PAUSED');
  assert.equal(result.meta.agentRuntime.status, 'paused');
  assert.equal(result.pending.type, 'clarify');
  assert.equal(result.pending.runtime.steps, 0);
  assert.equal(model.requests.length, 1);
  assert.deepEqual(result.actions, []);
});

test('pausa posterior a un gate conserva el pendiente real; aborto explícito no reanuda', async () => {
  let enabled = true;
  const model = scripted([call('cancelar_cita', { id: 'AG-0008' })]);
  const paused = await runAgentRuntime(options({
    complete: model.complete, isEnabled: () => enabled,
    execute: async (intent) => {
      enabled = false;
      return { intent, reply: '¿Confirmas cancelar AG-0008?', pending: { type: 'confirm', action: intent.action, args: intent.args, token: 'test-pause-confirm' } };
    }
  }));
  assert.equal(paused.errorCode, 'AGENT_RUNTIME_PAUSED');
  assert.equal(paused.pending.type, 'confirm');
  assert.equal(paused.pending.token, 'test-pause-confirm');
  const controller = new AbortController();
  controller.abort();
  const cancelled = await runAgentRuntime(options({
    signal: controller.signal, isEnabled: () => false,
    complete: async () => { throw new Error('No debe llamar al proveedor'); }
  }));
  assert.equal(cancelled.errorCode, 'AGENT_ABORTED');
  assert.equal(cancelled.pending, null);
});

test('fallo LLM conserva un borrador verificado aunque la herramienta no publique ledger actions', async () => {
  const model = scripted([
    call('redactar_correo', { to: 'persona@example.test', body: 'Mensaje autorizado' }),
    { rawResponse: { ok: false, errorCode: 'LLM_CONNECTION_ERROR', error: 'Proveedor desconectado' } }
  ]);
  const result = await runAgentRuntime(options({
    text: 'Prepara un borrador para persona@example.test con el mensaje autorizado.', complete: model.complete,
    execute: async () => ({
      reply: 'Borrador DRAFT-0039 creado en Gmail. No se ha enviado nada.',
      result: { ok: true, draft: { id: 'DRAFT-0039', messageId: 'MAIL-002' }, actions: [] }
    })
  }));
  assert.equal(result.errorCode, 'LLM_CONNECTION_ERROR');
  assert.equal(result.result.ok, false);
  assert.match(result.reply, /Borrador DRAFT-0039 creado en Gmail/);
  assert.match(result.reply, /No se ha enviado nada/);
  assert.deepEqual(result.actions, [], 'conserva la observación sin inventar entradas del ledger');
});

test('al fallar el modelo una vista previa conserva su texto condicional sin atribuir efectos reales', async () => {
  const model = scripted([
    call('redactar_correo', { to: 'persona@example.test', body: 'Mensaje de prueba' }),
    { rawResponse: { ok: false, errorCode: 'LLM_CONNECTION_ERROR', error: 'Proveedor desconectado' } }
  ]);
  const result = await runAgentRuntime(options({
    context: { ...context, dryRun: true }, complete: model.complete,
    execute: async () => ({
      reply: 'Simulación: prepararía un borrador de correo. No se realizó ningún cambio.',
      result: { ok: true, dryRun: true, actions: [{ type: 'redactar_correo', status: 'planned', dryRun: true }] }
    })
  }));
  assert.match(model.requests[0].messages[0].content, /Turno dryRun: true/);
  assert.match(model.requests[0].messages[0].content, /planned significa simulación/);
  assert.match(result.reply, /Simulación: prepararía un borrador/);
  assert.doesNotMatch(result.reply, /borrador creado|correo enviado/i);
  assert.equal(result.actions[0].status, 'planned');
  assert.equal(result.result.ok, false);
});
