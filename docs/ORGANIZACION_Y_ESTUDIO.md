# Organización y Estudio

## Qué se integró

- **24 perfiles** del ADN de OrgDNA, organizados en 4 equipos:
  Dirección (4), Ingeniería (10), Calidad y evidencia (7) y Operaciones (3).
- **Jerarquía declarativa** con `reportsTo`, misión, capacidades y herramientas.
- **Edición completa** desde la app: crear/editar/eliminar equipos y agentes.
- **Importación OrgDNA**: acepta el JSON con `agents` y `squads` sin modificar
  la app de 8765.
- **Estudio**: encargos de presentación (PPTX), documento (DOCX) y proyecto de
  código (ZIP), con vista previa del guion y descarga real.
- **Jarvis** recibe el resumen real de la organización y puede explicar los
  equipos y roles desde cualquier canal.

## Cómo se usa

### Organización

Menú **☰ → Organización**. Allí puede:

1. Crear un equipo con “＋ Equipo”.
2. Crear un agente con “＋ Agente”.
3. Editar capacidades, misión y jefe directo.
4. Importar el JSON de OrgDNA con “Importar OrgDNA”.

Los permisos reales no se conceden por declarar capacidades: toda salida
externa sigue pasando por el gate N0–N3 y la aprobación del Owner.

### Estudio

Menú **☰ → Estudio**.

1. Escriba el brief: objetivo, audiencia, restricciones y entregable.
2. Elija Presentación, Documento o Código.
3. Elija equipo y estilo.
4. Pulse **Generar encargo**.
5. El encargo queda en cola; la UI consulta `GET /api/studio/jobs` hasta que
   esté `done` y entonces muestra/descarga el artefacto.
6. Revise la vista previa y descargue el archivo.

- Presentación: PPTX 16:9 con portada, secciones, contenido, tablas y notas del
  orador. Conserva `preset`/`visual`/`preview` (4 presets: ejecutivo, creativo,
  datos, académico) y adjunta una imagen generada localmente cuando el preset lo
  pide.
- Documento: DOCX con secciones ejecutivas.
- Código: ZIP con archivos fuente, README y pruebas. Tras generarlo, el sandbox
  ejecuta **solo** `node --test` en una copia aislada; si las pruebas fallan o el
  código es riesgoso, el job queda **no publicable** (ver más abajo).

## Cola de encargos (t49)

`POST /api/studio/jobs` **no bloquea la petición ni genera el artefacto**:
valida, persiste el encargo en `store.organization.jobs` y responde **202** con
el job en estado `queued`. El worker del proceso lo ejecuta en segundo plano.

Estados:

| estado | significado |
|---|---|
| `queued` | persistido, pendiente de worker |
| `running` | reclamado por el worker y en generación |
| `retrying` | falló un intento; espera `nextAttemptAt` |
| `done` | artefacto generado y guardado |
| `failed` | agotó los 3 intentos (o el worker lo recuperó sin intentos) |

Campos del job: `attempts`, `nextAttemptAt`, `lastError`, `startedAt`,
`finishedAt`, `artifact`, `provider`, `model`, `fallback`, `sandbox`, `qa`,
`publishable`.

- **Máximo 3 intentos.** El intento se incrementa al reclamar el job, antes de
  generar.
- **Backoff exponencial acotado** (1 s, 2 s, 4 s… máx. 30 s) en
  `nextAttemptAt`; el worker solo toma jobs cuyo `nextAttemptAt` ya venció.
- **No duplica artefactos:** el job solo pasa a `done` con un artefacto; el
  código escribe una carpeta/ZIP fijo por `job.id`, y las transiciones
  `queued→running→done` están serializadas en el store. Un job no se ejecuta
  dos veces a la vez.
- **Persistencia:** cada transición se espera con `store.mutate` (flush del
  store). Un reinicio conserva `queued`, `retrying`, `running`, `done` y
  `failed`.
- **Recuperación al arrancar:** el worker relee `queued` y convierte `running`
  (proceso interrumpido) en `retrying` con `nextAttemptAt=now`; si ya tenía 3
  intentos, lo marca `failed`. Los `retrying` sin fecha se reprograman.
- **Worker en el proceso:** vive mientras el servidor está encendido (timer
  `unref`, no impide el cierre limpio). No hay daemon externo. Si la app está
  apagada, los jobs `queued` esperan al siguiente arranque. `STUDIO_WORKER=off`
  desactiva el worker (pruebas/scripts que lo controlan a mano).
- **Sin shell ni instalación:** el sandbox (t52) solo ejecuta `node --test` con
  `execFile` (sin shell) en `data/studio/jobs/<id>/sandbox`, con timeout de 30 s,
  entorno mínimo y sin `DATA_DIR`/credenciales. El escaneo estático bloquea
  `child_process`, red, `eval`, escritura de archivos y rutas fuera del job; si
  bloquea, el job queda `blocked` y **no se ejecuta nada**.
- **QA independiente:** el veredicto determinista manda (checks estructurales +
  sandbox). El LLM revisor solo puede empeorar el resultado; nunca convierte un
  fallo objetivo en `pass`. `publishable` exige QA `pass` y sandbox distinto de
  `failed`/`blocked`. Evidencia en `job.sandbox`, `job.qa` y `job.publishable`.
- El worker no toca la app de 8765 ni usa credenciales de Genspark.

`GET /api/studio/jobs` devuelve `{items,organization,worker}`; `worker` incluye
`running`, `intervalMs`, `startedAt`, `lastTickAt`, `lastError`, `tickInFlight`.

## Límites actuales

- Genspark Slides bloquea el acceso público sin sesión con HTTP 403. No se
  usaron credenciales de Google ni se accedió a contenido privado. El Estudio es
  una implementación propia basada en el patrón brief → guion → PPTX.
- El código generado **no se compila ni instala**; el sandbox solo ejecuta sus
  pruebas `node:test` con built-ins. Un proyecto con dependencias npm externas
  no podrá ejecutarse en el sandbox.
- Las cifras que no estén en el brief se marcan como “[dato por confirmar]”.
- La generación usa el LLM configurado; si no está disponible, hay respuesta
  determinista (una presentación de fallback puede no llegar a 6 diapositivas y
  por eso el QA la marca `needs_revision`).
- La cola tiene un máximo de 200 jobs retenidos en `organization.jobs`; los más
  antiguos se descartan al superar ese límite (no se borran artefactos de disco
  desde la cola).
- **Datos históricos (t54):** los 5 encargos reales de 3000 se crearon antes de
  los presets (t50) y del sandbox/QA (t52); están `done` y descargan PPTX/DOCX/ZIP
  válidos, pero no tienen `preset/visual/preview` ni `sandbox/qa/publishable`.
  Los encargos nuevos sí pasan por el pipeline completo.

## API

```
GET    /api/studio/org
PUT    /api/studio/org
POST   /api/studio/members
DELETE /api/studio/members/:id
POST   /api/studio/teams
DELETE /api/studio/teams/:id
POST   /api/studio/import
GET    /api/studio/jobs              → {items,organization,worker}
POST   /api/studio/jobs              → 202 {ok:true,job,queued:true,worker}
GET    /api/studio/jobs/:id/download
```

Errores de cola/validación: `400 STUDIO_BAD_TYPE`, `400
STUDIO_BRIEF_REQUIRED`, `404 STUDIO_JOB_NOT_FOUND`, `400
STUDIO_NOT_FILE_JOB`, `404 STUDIO_ARTIFACT_MISSING`. Errores de sandbox/QA se
guardan en el job (`sandbox.status: blocked|failed|skipped|passed`), no rompen
la respuesta 202 de la cola.

## Verificación (release t54, 2026-10-31)

```powershell
node --check lib/studio/sandbox.mjs lib/studio/qa.mjs lib/studio/jobs.mjs lib/routes/studio.mjs
node scripts/verify-studio-queue.mjs     # 10/10 cola/reintentos/recuperación
node scripts/verify-studio-sandbox.mjs   # 28/28 fixtures + QA + cola
node scripts/verify-studio-ui.mjs http://127.0.0.1:<puerto-temporal>  # 33/33 presets/QA/sandbox/UI
npm run verify:studio                    # 10/10 UI Organización/Estudio contra 3000
npm test                                 # 111/111 + 60 golden + autocheques + integridad
```

**Estado real verificado:** 3000 (PID 29968, arrancado 2026-10-31 01:12:09,
387 rutas/47 módulos, service worker **2026-10-30.145**, worker activo) con
**24 perfiles, 4 equipos y 5 encargos** `done`; `verify:studio` 10/10 y
`npm run check` 393/393. El pipeline nuevo se verificó en una instancia temporal:
presentación con preset `creativo`, `visual`/`preview`, QA `pass` y
`publishable=true`; código con `sandbox=passed`, QA `pass` y `publishable=true`.
Los 5 encargos reales son históricos (previos a presets/sandbox), por lo que no
traen esos campos; sus PPTX/DOCX/ZIP descargan y validan correctamente.

Los scripts de sandbox/cola/UI usan `DATA_DIR` temporal y puertos ≥3310; nunca
usan el `data/` real. `verify-studio-ui.mjs` rechaza explícitamente la URL de 3000
porque crea y borra conector/encargos de prueba.

