# Autopilot de correo (Gmail → tareas)

El Owner autoriza expresamente la lectura de su Gmail para detectar tareas.
La app pide `gmail.readonly`, conserva Calendar y `gmail.send`, y **nunca**
envía, borra, etiqueta ni modifica labels desde este motor.

## OAuth y permiso de lectura

`googleOAuthUrl` solicita:

```
openid email
https://www.googleapis.com/auth/userinfo.email
https://www.googleapis.com/auth/calendar
https://www.googleapis.com/auth/gmail.send
https://www.googleapis.com/auth/gmail.readonly
```

Una conexión anterior sin `gmail.readonly` se muestra con
`gmailRead:false`/`needs_gmail_read_scope:true`. Para habilitar la lectura hay
que **Reconectar Google** desde Integraciones y aceptar el consentimiento; no se
simula ni se finge lectura. `GET /api/email/autopilot` devuelve
`scope.instruction` con el paso exacto.

## Lectura Gmail (solo GET)

- `listGmailMessages({connectionId, query='in:anywhere', maxResults<=50, pageToken})`:
  lista IDs/threadId, `nextPageToken`, `resultSizeEstimate`.
- `getGmailMessage({id, format:'full'|'metadata', connectionId})`: cabeceras
  (`from`, `to`, `cc`, `subject`, `date`), `labelIds`, `snippet`, `internalDate`,
  cuerpo texto. Multipart: prefiere `text/plain`, convierte HTML a texto si no
  hay plano; ignora adjuntos y binarios.
- Límite de cuerpo: **200 KB**; se marca `truncated`. Timeout/errores tipados
  (`GoogleApiError`, `GmailReadScopeError`).
- Sin `gmail.readonly` no hay llamada a Gmail: `GMAIL_READ_SCOPE_REQUIRED`
  (403) y `needs_gmail_read_scope:true`.

## Settings

`settings.emailAutopilot` (sin migración):

```json
{
  "enabled": false,
  "readAll": false,
  "createTasks": true,
  "autoSchedule": true,
  "maxMessages": 10,
  "horizonDays": 7,
  "lastRunAt": null,
  "lastError": null,
  "processedIds": []
}
```

- `enabled` por defecto **false**; activarlo exige el scope de lectura.
- `readAll:false` excluye spam/trash y los salta aunque aparezcan en la lista;
  `readAll:true` los admite pero no los etiqueta.
- `maxMessages` 1–50; `horizonDays` 1–60.
- `processedIds` es la idempotencia por `messageId` (máx. 5000).

## Ejecución

`runEmailAutopilot({dryRun=true, now, connectionId})`:

1. Verifica scope. Si falta, devuelve `needs_gmail_read_scope:true` sin leer.
2. Lee los últimos N mensajes con `in:anywhere -in:spam -in:trash` (o
   `in:anywhere` si `readAll`).
3. Omite `processedIds` y correos spam/trash cuando no hay `readAll`.
4. Extrae tareas con el LLM configurado o reglas deterministas. Solo acepta una
   `dueDate` si aparece explícitamente en el correo (`parseDateHint`); si no,
   la tarea queda sin fecha y no se agenda nada. El reporte incluye `tasks`,
   `fechas`, `confidence`, `emailRefs` y el `emailRef` de la primera extracción.
5. Si `createTasks:true` y no es dry-run: crea tareas con `origin:'correo'`,
   marca `processedIds`, y si `autoSchedule:true` busca un hueco **antes del
   final del día de vencimiento** (`findSlotsDetailed`, 30 min, sin Google
   externo ni envíos) y crea el bloque con `syncGoogle:false`.
   Si no hay hueco antes del deadline, deja la tarea sin bloque y lo reporta;
   nunca agenda después del vencimiento.
6. Si `createTasks:false`, devuelve propuestas y no crea tareas.
7. `dryRun` no escribe tareas, eventos, `processedIds`, settings ni actividad.

La ejecución no envía correos, no borra, no etiqueta y no modifica Gmail.

## API

Todas autenticadas:

| Método | Ruta | Uso |
|---|---|---|
| GET | `/api/email/autopilot` | settings + scope + instrucción |
| PATCH | `/api/email/autopilot` | `{enabled?,readAll?,createTasks?,autoSchedule?,maxMessages?,horizonDays?}` |
| POST | `/api/email/autopilot/enable` | habilita (requiere scope); `{enabled:false}` deshabilita |
| POST | `/api/email/autopilot/run` | `{dryRun?:true,connectionId?}`; **dryRun por defecto true** |

Errores propios: `GMAIL_READ_SCOPE_REQUIRED` (409 en enable/patch),
`AUTOPILOT_DISABLED` (409 al ejecutar sin dryRun), `AUTOPILOT_ERROR`,
`INVALID_TYPE`, `OUT_OF_RANGE`.

Ejemplo:

```powershell
curl.exe -X PATCH http://127.0.0.1:3000/api/email/autopilot -H "content-type: application/json" -d "{\"maxMessages\":20}"
curl.exe -X POST http://127.0.0.1:3000/api/email/autopilot/enable
curl.exe -X POST http://127.0.0.1:3000/api/email/autopilot/run -H "content-type: application/json" -d "{\"dryRun\":true}"
curl.exe -X POST http://127.0.0.1:3000/api/email/autopilot/run -H "content-type: application/json" -d "{\"dryRun\":false}"
```

## Tests

`tests/integration/email-autopilot.test.mjs` cubre:

- OAuth incluye reader; conexión sin scope no lee ni llama a Gmail.
- Mock Gmail: list/get, cuerpo texto/HTML y exclusión de adjuntos.
- API enable exige scope; dry-run no escribe; apply crea tarea con vencimiento
  y bloque antes del deadline.
- Idempotencia por `messageId`, spam omitido, solo GET (sin send/delete/label),
  settings persistentes tras reinicio.

```powershell
node --test tests/integration/email-autopilot.test.mjs
npm test
```

---

## Scheduler persistente (t66)

El autopilot también se ejecuta desde el scheduler de workflows, sin timers
propios y sin bloquear el tick.

### Opt-in y autorización única

1. El Owner conecta Google desde Integraciones y acepta `gmail.readonly`.
   **Esto se hace una sola vez**; la autorización queda en la conexión OAuth
   cifrada y no se vuelve a pedir en cada ejecución.
2. La instrucción exacta de reconexión queda guardada en
   `data.emailAutopilotScheduler.lastScopeInstruction` y se expone en
   `GET /api/email/autopilot` (`scope.instruction`) y en
   `GET /api/workflows/status` (`emailAutopilot.scope.instruction`). Sin scope
   no se lee Gmail: el estado muestra `needs_gmail_read_scope`.
3. Activar el autopilot (`POST /api/email/autopilot/enable`) es el opt-in real.
   `enabled:false` (botón **Pausar**) lo detiene sin borrar `processedIds` ni el
   historial.

### Ventana, concurrencia, backoff y kill switch

- Máximo una pasada cada **10 minutos** (constante
  `EMAIL_AUTOPILOT_INTERVAL_MS`); el scheduler despierta cada 30 s y el handler
  solo arranca cuando la ventana venció.
- Solo corre si `settings.emailAutopilot.enabled === true`, hay conexión con
  `gmail.readonly` y `WF-EMAIL-AUTOPILOT` está activo.
- **No solapa**: `inFlight` + `lastStatus:"running"`; otro tick responde
  `already-running`. La lectura real se lanza en segundo plano y el handler del
  scheduler retorna de inmediato (no bloquea el event loop).
- **Backoff** si Gmail/LLM falla: 1 min, 5 min y 15 min
  (`EMAIL_AUTOPILOT_BACKOFF_MS`); queda `lastError` y `nextAttemptAt`, y el
  scheduler sigue vivo. Mientras `nextAttemptAt` esté vigente: `backoff`.
- **Kill switch global**: `FEATURES_KILLSWITCH=all` o
  `settings.features.globalPaused=true` → `kill-switch`, sin llamar a Gmail.
- Sin scope, workflow desactivado o autopilot apagado → `skipped` con motivo,
  sin cuenta como error.

### Estado persistido

`data.emailAutopilotScheduler` (sin cuerpos de correo ni tokens):

```json
{
  "lastAttemptAt": "…",
  "lastRunAt": "…",
  "lastSuccessAt": "…",
  "lastStatus": "ok|error|skipped|running|idle",
  "lastError": null,
  "lastSkipReason": null,
  "lastScopeInstruction": null,
  "nextAttemptAt": null,
  "consecutiveErrors": 0,
  "totalRuns": 3,
  "totalMessages": 4,
  "totalTasks": 2,
  "totalErrors": 0,
  "totalSkipped": 0,
  "lastReport": { "ok": true, "messages": 4, "tasks": 2 },
  "history": [{ "at": "…", "status": "ok", "tasks": 2 }]
}
```

Se recupera al arrancar y sobrevive reinicios. Cada pasada también queda en
`data.workflowRuns` con `workflowId: "WF-EMAIL-AUTOPILOT"`.

### Workflow visible

`WF-EMAIL-AUTOPILOT` — **“Correo → tareas”** se siembra con
`WORKFLOW_SEED_VERSION=3` y es visible en:

- `GET /api/workflows` → item con `runtime` (estado, scope, contadores,
  `lastRunAt`, `lastError`, próximo intento);
- `GET /api/workflows/WF-EMAIL-AUTOPILOT` → mismo item con `runtime`;
- `GET /api/workflows/status` → bloque `emailAutopilot`;
- `GET /api/workflows/runs?workflowId=WF-EMAIL-AUTOPILOT` → último run y
  auditoría.

El trigger es `manual` para que el motor normal no lo duplique; el dueño del
tick es `lib/workflows/scheduler.mjs`
(`registerEmailAutopilotTickHandler()` se engancha al importar
`lib/routes/workflows.mjs`). `POST /api/workflows/WF-EMAIL-AUTOPILOT/run`
ejecuta el tick de correo, no el runner genérico.

### Botón de pausa

- **Pausar autopilot**: `PATCH /api/email/autopilot {enabled:false}` o
  `POST /api/email/autopilot/enable {enabled:false}`.
- **Pausar el workflow**: `PATCH /api/workflows/WF-EMAIL-AUTOPILOT
  {active:false}` (el tick responde `workflow-disabled`).
- Pausar no borra `processedIds`, tareas creadas ni contadores.

### Pruebas del scheduler

`tests/integration/email-autopilot-scheduler.test.mjs` (5/5):

1. workflow visible; off → `autopilot-disabled` y cero llamadas a Gmail;
2. on ejecuta una pasada, crea una tarea, registra el run y persiste
   contadores/`lastRunAt`;
3. ventana de 10 min sin releer y segunda pasada idempotente (`messageId`, sin
   duplicar tareas/eventos);
4. error de Gmail → `lastError` + `nextAttemptAt` (backoff), el tick sigue
   devolviendo `ok`;
5. kill switch global → `skipped:kill-switch`, sin Gmail.

```powershell
node --test tests/integration/email-autopilot-scheduler.test.mjs
node lib/nudges/selfcheck.mjs   # el hook de t16 conserva paridad sin handlers
npm test
```

> La autorización OAuth es única; la instrucción y el estado quedan guardados.
> El botón de pausa es `enabled:false` (o `active:false` en el workflow).
