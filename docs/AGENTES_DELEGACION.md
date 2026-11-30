# Router de agentes y delegación contextual

El router convierte una orden hablada o escrita —«delega esto al backend»,
«que lo haga el que esté libre», «prepara una presentación para el viernes»— en
una asignación concreta a uno de los 24 perfiles de `lib/studio/org.mjs`.

No ejecuta efectos externos: los jobs de Studio y las tareas son acciones
internas; el correo queda como `needs_connection`, `needs_consent` o
`ready_read_only` y cualquier envío pasa por propuesta/aprobación.

```
lib/agents/router.mjs       resolución, tipos, fechas y delegación
lib/routes/agents.mjs       GET /api/agents · POST /api/agents/delegate
lib/agent/schema.mjs        acción delegar_agente / alias asignar_agente
lib/agent/tools.mjs         ejecución determinista de la delegación
```

---

## 1. API

### Listar agentes

```bash
curl -s http://127.0.0.1:3000/api/agents
curl -s 'http://127.0.0.1:3000/api/agents?capability=datos'
```

Cada item devuelve `id`, `name`, `title`, `teamId/teamName`, `capabilities`,
`status`, `available`, `activeJobs`, `load` y `free`. La carga se calcula con
los jobs Studio activos (`queued`, `running`, `retrying`) asignados a cada
`agentId`.

### Delegar

```bash
curl -s -X POST http://127.0.0.1:3000/api/agents/delegate \
  -H 'content-type: application/json' \
  -d '{
    "agent":"Backend",
    "type":"presentation",
    "brief":"Preparar una presentación ejecutiva del roadmap de integraciones"
  }'
```

Campos: `agent`/`agentId` (opcional), `brief` (obligatorio), `type`,
`title`, `deadline`, `dueDate`, `priority`, `consent`, `audience`, `style`,
`slideCount`.

La respuesta incluye siempre `ok`, `status`, `message`, `reply`, `agent`,
`actions` y `requiresApproval`. Para jobs/tareas incluye `job`/`task` con IDs
reales; nunca inventa un ID.

---

## 2. Cómo se elige el agente

1. **Explícito**: `agent` o `agentId` por nombre/id; acepta coincidencia parcial
   única. Si hay ambigüedad, pide el id exacto. Si está `paused`, no lo usa.
2. **Cualquier agente libre**: frases como «cualquier agente libre», «el que esté
   libre», `agent:"free"` o `"*"`. Solo considera agentes activos con carga 0;
   si todos están ocupados devuelve `no_agent` con la lista de cargas.
3. **Por capacidad y menor carga**: infiere el tipo y busca capacidades del
   perfil; desempata por `activeJobs` y luego por id.
4. **Sin agente**: `status:"no_agent"` y un mensaje que explica qué falta
   (capacidad, agente libre, id exacto, agente activo). No crea job ni tarea.

Las selecciones y creaciones se serializan con un lock en proceso: dos
peticiones simultáneas no reservan al mismo agente si hay otro libre.

---

## 3. Tipos y acciones

| Tipo inferido | Acción |
|---|---|
| `presentation` | Studio job de presentación, con `teamId` y `agentId` |
| `document` | Studio job de documento |
| `code` | Studio job de código |
| `task` / `research` | Tarea interna `TK-…` con `due` calculado |
| `email` | `needs_connection` / `needs_consent` / `ready_read_only`; nunca envía |

La inferencia usa el `type` explícito o palabras del brief (presentación,
slides, documento, informe, código, script, correo, investigación…). Un brief
sin señales se trata como tarea.

### Jobs Studio

Se crea el job con `teamId` del agente y se persiste `agentId`, `agentName` y
`delegation` en `organization.jobs`. La respuesta trae `jobId`, `jobStatus` y
`agentId`. El worker de Studio lo procesa como cualquier encargo; el router no
genera contenido ni envía nada.

### Tareas y fechas límite

Con `deadline`/`dueDate` (o una frase en el brief: «antes del viernes»,
«para el 6 de noviembre», «próxima semana»), el router calcula el vencimiento
**2 días hábiles antes** del deadline, en `America/Bogota`, saltando fines de
semana/festivos según la configuración de la agenda.

- Si el resultado cae antes de hoy, se usa **hoy**.
- Si el deadline es hoy, el vencimiento es hoy.
- Nunca devuelve una fecha posterior al deadline.
- Un deadline en el pasado devuelve `status:"needs_date"` y **no crea nada**.
- La respuesta incluye `assumption` con el margen explicado.

Ejemplo: deadline viernes 6/11/2026 → vencimiento miércoles 4/11/2026
(2 días hábiles antes). Si se pide el mismo viernes, el vencimiento es hoy.

### Correo

- Sin una conexión Google con scope de lectura (`gmail.readonly`,
  `gmail.modify`, `gmail.metadata` o `gmailRead:true`):
  `status:"needs_connection"`, sin `job`, `task`, `body` ni `subject`.
- Con scope pero sin `consent:true`: `status:"needs_consent"`.
- Con scope y consentimiento: `status:"ready_read_only"`, modo lectura y
  `requiresApproval:true`; el envío siempre es una propuesta de la Oficina.
- El router no inventa contenido de correo en ningún caso.

---

## 4. Integración con el agente

Acciones disponibles en el catálogo del agente:

- `delegar_agente` (canónica)
- `asignar_agente` (alias que se normaliza a `delegar_agente`)

Argumentos: `brief`, `agent`, `agentId`, `type`, `title`, `deadline`,
`dueDate`, `priority`, `consent`, `audience`, `style`, `slideCount`.

Reglas de seguridad:

- No es una acción destructiva ni requiere confirmación: solo crea acciones
  internas o devuelve un estado que pide conexión/consentimiento.
- El schema descarta fechas que el LLM invente y no aparezcan en el texto.
- El prompt del agente recibe la lista de tipos y la zona `America/Bogota`.
- `runTool('delegar_agente', …)` devuelve `ok`, `message`, `agent`,
  `job`/`task`, `assumption`, `requiresApproval` y `actions`.
- Los envíos externos siguen pasando por la Oficina; el router nunca envía.

---

## 5. Garantías

- **No doble reserva**: lock en proceso + conteo de jobs activos + asignación
  persistida antes de liberar el lock.
- **Sin efectos externos**: no llama a Gmail, WhatsApp, Telegram ni a la red;
  solo escribe tareas/jobs internos y estados.
- **No inventa IDs ni fechas**: los IDs salen de Studio/tareas; las fechas se
  validan contra hoy y el deadline.
- **Zona horaria**: `America/Bogota` por defecto, con la configuración de la
  agenda si existe.
- **Trazabilidad**: el job guarda `delegation`; la tarea guarda `origin:"agente"`,
  `person` y `notes` con el margen.

---

## 6. Pruebas

```bash
node --test tests/integration/agents-router.test.mjs
```

Cubre: lista de 24 perfiles, agente explícito, agente libre y no doble reserva,
sin agente, presentación → job, tarea con vencimiento antes del deadline, correo
sin Gmail scope y normalización/ejecución de `asignar_agente`.

`npm test` ejecuta además el resto de la suite con `DATA_DIR` temporal.
