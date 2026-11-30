# Equipo multiagente REA

## Resumen

NOVAGENDA incorpora un orquestador nativo en Node 24, sin Python/CrewAI ni
dependencias nuevas. Coordina cinco subagentes deterministas:

1. **Parser** — interpreta la orden con `parseLocalIntent`.
2. **Validator** — aplica `validateIntent`, detecta faltantes y conserva
   `partialArgs`.
3. **Scheduler** — consulta `findSlotsDetailed` antes de crear/mover citas.
4. **Executor** — única fase que llama a `runTool`.
5. **Communicator** — redacta la respuesta con el resultado real.

Cada fase registra una traza REA (`reason`, `validate`, `schedule`, `execute`,
`communicate`) y una evaluación. La traza se sanea: no incluye tokens, secretos
ni el store completo.

## Feature flag

`multi_agent` nace en **off**.

- `off`: el chat actual no cambia.
- `shadow`: el chat actual manda; se adjunta `meta.teamTrace` como auditoría.
- `on`: el chat usa el orquestador para el flujo de agenda.
- `FEATURES_KILLSWITCH=all` apaga la feature como todas las demás.

Cambiar de modo se hace por la API existente de features y queda auditado.

## API

### `POST /api/agents/team/preview`

Simulación sin escritura. Acepta:

```json
{"text":"Programar como tarea llamar a Doña Benigna para Proyecto Terranova con plazo máximo del martes 3","channel":"web","userId":"local","includeGoogle":false}
```

Devuelve `{ok, mode, dryRun, result}` con `result.trace`, `result.pending` y
`result.intent`. Siempre fuerza `dryRun:true`.

### `POST /api/agents/team/orchestrate`

Igual, pero exige `multi_agent` en modo `on` y responde 403
`FEATURE_OFF` si no lo está. Por defecto `dryRun:true`; para ejecutar de verdad
hay que enviar `dryRun:false` y la feature debe estar en `on`.

## Slot-filling

Si el Validator devuelve una pregunta, el orquestador crea:

```json
{
  "type": "slot_filling",
  "action": "crear_cita",
  "args": {"title": "Reunión con Ana"},
  "originalText": "agenda reunión con Ana",
  "missingField": "date",
  "question": "¿Para qué fecha agendo «Reunión con Ana»?"
}
```

El siguiente mensaje se combina con `originalText` y conserva el título y los
argumentos ya extraídos. No se crea una segunda acción.

## Ejemplo verificado

Entrada:

> Programar como tarea llamar a Doña Benigna para Proyecto Terranova con plazo máximo del martes 3

Resultado en preview:

- `crear_tarea`
- título `Llamar a Doña Benigna para Proyecto Terranova`
- `due: 2026-11-03`
- `priority: P1`
- traza con Parser, Validator, Executor y Communicator.

## Pruebas

- `tests/unit/rea-orchestrator.test.mjs` — cinco fases, slot-filling y
  reconstrucción.
- `tests/integration/multi-agent.test.mjs` — preview, 403 sin `on`,
  dry-run y shadow.

Gates completos:

```bash
npm test
node scripts/check-syntax.mjs
node scripts/smoke.mjs
```

## Límites

- El Scheduler solo consulta disponibilidad; no crea eventos.
- El Executor sigue usando la Oficina y las confirmaciones existentes.
- La traza no sustituye la auditoría del ledger.
- No hay LLM obligatorio en los subagentes; si se añade, debe conservar la
  prioridad determinista y los límites.
- Google/Drive/Meet siguen dependiendo de sus permisos y aprobaciones.
