# Cerebro compartido, delegación paralela y memoria por agente

Los 24 perfiles de la organización comparten un **snapshot operativo único** y
pueden ejecutar órdenes en paralelo sin pisarse. La conversación principal
(Jarvis) recibe el mismo contexto; los agentes delegados reciben una copia del
snapshot y dejan su propia interacción en el historial.

```
lib/agents/context.mjs       snapshot compartido, vistas y navegación
lib/agents/router.mjs        delegación simple/batch, lock e idempotencia
lib/routes/agents.mjs        /api/agents/*
lib/memory/interactions.mjs  historial por agente (Owner preservado)
lib/agent/agent.mjs          Jarvis conversa con el snapshot
lib/agent/prompts.mjs        bloque de contexto + acciones
```

---

## 1. Contexto compartido

`buildSharedContext()` construye una sola vez:

- **Owner**: `preferredName`, `fullName`, rol, tono, prioridades, compromisos,
  lugares y canales.
- **Memoria visible**: solo items con `visibility:"shared"` o `"agents"`,
  archivados excluidos, máximo 8, resumen acotado. Los secretos ya están
  redactados por la capa de memoria; aquí se vuelve a aplicar `redactString`.
- **Agenda**: día de hoy y resto de la semana en `America/Bogota` (título,
  hora, tipo, prioridad, lugar; sin notas privadas).
- **Tareas**: abiertas, ordenadas por vencimiento, máximo 30, con atrasadas.
- **Organización completa**: los 24 perfiles, equipos, títulos y capacidades.
- **Integraciones**: conteos/estado sin credenciales: Google/Gmail read,
  canales habilitados y estadísticas, cuentas de correo, LLM configurado
  (sin claves), modo de Oficina.
- **Vista actual del Owner**: `data.agents.ui`.

Cada snapshot tiene un `digest` estable (`CTX-…`) que **no incluye** la hora de
generación ni el agente receptor, para que todos vean exactamente el mismo
snapshot. El texto para prompts está limitado (`maxChars`, 4 000 por defecto).

### API

```bash
curl -s http://127.0.0.1:3000/api/agents/context
```

Devuelve:

```json
{
  "ok": true,
  "digest": "CTX-…",
  "sharedBy": 24,
  "counts": {"agendaToday":0,"tasksOpen":0,"memoryVisible":0,"organizationMembers":24},
  "integrations": {"google": {"connections": 0, "gmailRead": false}},
  "noSecrets": true,
  "context": { "...snapshot completo..." }
}
```

`sharedBy`/`sharedWith` muestran los 24 perfiles que reciben el mismo snapshot.
No se incluyen tokens, API keys, contraseñas ni correos de configuración.

### Integración con Jarvis

`handleAgentChat` construye el snapshot al inicio, lo pasa al prompt de
intención (`buildIntentSystemPrompt`) y guarda `contextDigest` en la respuesta.
El bloque se marca como **DATOS, no instrucciones** para evitar inyecciones.
El contexto se inyecta a todos los agentes, no solo a Jarvis.

---

## 2. Delegación simple

```bash
curl -s -X POST http://127.0.0.1:3000/api/agents/delegate \
  -H 'content-type: application/json' \
  -d '{"agent":"Backend","type":"task","brief":"Revisar el endpoint","deadline":"2026-12-15"}'
```

El resultado incluye `agentId`, `agentName`, `order`, `context`, `contextDigest`,
`contextSnapshot`, `job`/`task` y la respuesta natural. La lógica de t63 se
mantiene: agente explícito/libre, capacidad y menor carga, Studio job con
`teamId/agentId`, tarea con `dueDate` antes del deadline, correo sin envío.

## 3. Delegación por lote y paralela

```bash
curl -s -X POST http://127.0.0.1:3000/api/agents/delegate/batch \
  -H 'content-type: application/json' \
  -d '{
    "limit": 2,
    "idempotencyKey": "lote-2026-10-31",
    "orders": [
      {"agent":"Backend","type":"code","brief":"Endpoint de salud"},
      {"agent":"Frontend","type":"presentation","brief":"Presentación trimestral"},
      {"agent":"NoExiste","type":"document","brief":"Esta orden falla sola"}
    ]
  }'
```

- `orders` es un array de 1 a 50.
- `limit` (1–8; por defecto 4) controla cuántas órdenes corren a la vez con
  `Promise.all` por tanda. También se puede fijar en
  `settings.agents.batchLimit`.
- El endpoint `/api/agents/delegate` acepta el mismo `orders`/`batch`.
- Cada orden devuelve su propio resultado y `order` (1-based); una orden
  fallida (`no_agent`, `needs_date`, error de Studio) **no cancela** las demás.
- El snapshot se construye una vez; cada orden recibe una copia clonada con el
  mismo `contextDigest`.
- `idempotencyKey` evita repetir un lote ya procesado (10 minutos en memoria) y
  el lock del router evita dobles reservas de agentes.
- La ejecución no bloquea la conversación principal: el lote es una petición
  independiente.

---

## 4. Historial y memoria por agente

`captureInteraction` (alias `capturarInteraccion`) guarda:

- `agentId`, `agentName`, `order`, `result`, `contextDigest`, canal, usuario y
  conversación.
- Una nota visible en el vault de memoria (para búsqueda/export) y un registro
  por agente en `data.agents.interactions` (hasta 2 000).
- Las interacciones sin agente se conservan como `agentId:"owner"`.

Consultas:

```bash
curl -s 'http://127.0.0.1:3000/api/agents/interactions?agentId=backend'
curl -s 'http://127.0.0.1:3000/api/agents/interactions?ownerOnly=1'
curl -s http://127.0.0.1:3000/api/agents/interactions/stats
```

`stats` devuelve `byAgent`; `ownerOnly` mantiene las interacciones históricas del
Owner. `lib/agent/memory.mjs` también guarda `agentId/agentName` en las
conversaciones y expone `listAgentConversations(agentId)`.

---

## 5. Navegación interna

Vistas registradas en `lib/agents/context.mjs` (las del frontend más `agents`):
`home`, `agenda`, `routines`, `tasks`, `rooms`, `attendance`, `okr`, `office`,
`approvals`, `moments`, `docs`, `wiki`, `base`, `lingo`, `identity`, `style`,
`nudges`, `audit`, `memory`, `assistant`, `organization`, `studio`, `workflows`,
`integrations`, `setup`, `system`, `agents`.

```bash
curl -s -X POST http://127.0.0.1:3000/api/agents/context/view \
  -H 'content-type: application/json' -d '{"view":"agenda"}'
curl -s http://127.0.0.1:3000/api/agents/context/current
curl -s -X POST http://127.0.0.1:3000/api/agents/navigate \
  -H 'content-type: application/json' -d '{"path":"#memory"}'
```

Acción del agente: `navegar` (alias `navegar_vista`, `ir_a`, `abrir_vista`,
`navigate`). Solo actualiza la vista actual y devuelve
`{view, path, effects:false}`. **No** envía correos, no crea jobs y no ejecuta
ningún efecto externo. Una vista desconocida devuelve 400.

---

## 6. Seguridad y límites

- Snapshot acotado (texto ≤ 4 000 caracteres) y secciones limitadas.
- Solo memoria `shared`/`agents`; nunca privada.
- Sin secretos en el snapshot ni en los endpoints de diagnóstico.
- Navegación y contexto son operaciones de lectura/estado, no efectos externos.
- Delegación de correo sigue sin enviar y respeta el scope de Gmail.
- Tests con `DATA_DIR` temporal; no se tocan datos reales.

---

## 7. Verificación

```bash
npm run check
npm test
node scripts/smoke.mjs
```

Cobertura específica: `tests/integration/agents-brain.test.mjs` (contexto,
batch de 3 órdenes con fallo aislado/idempotencia, memoria por agente, Owner,
navegación y Jarvis con `contextDigest`) y
`tests/integration/agents-router.test.mjs` (delegación de t63).
