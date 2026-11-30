# REA de agenda en NOVAGENDA

## Ciclo

La app usa un REA nativo en Node, sin Python/CrewAI/LangChain/Chroma:

1. **Reason**: parser determinista + validación + contexto compartido.
2. **Execute**: herramientas de agenda (`runTool`).
3. **Assess**: `lib/agent/rea.mjs` verifica que la tarea/cita tenga id, título,
   fechas y no haya duplicados.
4. **Repair**: si falta un dato, se guarda un pendiente con la acción original;
   el siguiente mensaje lo completa.

## Ejemplo

Entrada:

> “Programar como tarea llamar a Doña Benigna para Proyecto Terranova con
> plazo máximo del martes 3”

Resultado esperado:

- acción `crear_tarea`;
- título “Llamar a Doña Benigna para Proyecto Terranova”;
- vencimiento `2026-11-03`;
- prioridad P1;
- respuesta con el ID de la tarea.

Si el usuario no da fecha:

- Jarvis pregunta solo la fecha;
- “con plazo máximo del martes 3” completa la misma tarea pendiente;
- no se crea una segunda tarea.

## Reglas

- “Programar/agendar/dejar como tarea” nunca es `crear_cita`.
- “Martes 3” se resuelve al próximo martes día 3; si ya pasó, al mes siguiente.
- “Plazo máximo” es `due` y prioridad P1.
- No se inventan fechas, horas, asistentes ni enlaces.
- Las acciones externas siguen pasando por la Oficina.

## Correcciones de horario

- «Hasta las 11 pm» sobre una cita existente cambia el **fin**, no el inicio.
- «De 5:30 pm hasta las 11 pm» se interpreta como rango `17:30–23:00`.
- Si el usuario corrige durante una confirmación, el pendiente se conserva y se
  actualiza la misma cita; nunca se responde con el menú genérico.
- El LLM propone, pero un guardarraíl determinista corrige inicio/fin si se
  equivoca. Ver `docs/AGENTE_LENGUAJE_NATURAL.md`.

## Pruebas

- `tests/unit/rea-agenda.test.mjs` — parser, fecha, título, P1, rangos y REA.
- `tests/unit/agent-email-actions.test.mjs` — acciones de correo registradas.
- Suite completa: `npm test`, `npm run check`, `node scripts/smoke.mjs`.

## Límites

- No se instaló CrewAI real; si se quiere, debe ser un servicio Python separado.
- La reconexión de Google para Gmail modify/Drive/Meet sigue siendo una acción
  del Owner.
