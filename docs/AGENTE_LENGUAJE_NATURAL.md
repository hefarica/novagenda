# Lenguaje natural del agente

## Principio

El LLM propone la intención; el motor determinista valida, corrige y ejecuta.
El texto del usuario manda sobre una interpretación dudosa del modelo.

## Flujo

1. Se leen la conversación, el pendiente y el contexto compartido.
2. El perfil LLM `intent` devuelve `{action, args, reply, confidence}`.
3. `validateIntent` sanea y completa la intención.
4. Los guardarraíles deterministas corrigen errores de inicio/fin.
5. `executeIntent` pide confirmación si la acción es destructiva.
6. La respuesta se guarda en memoria y se audita.

## Corrección de horarios

Casos cubiertos:

| Entrada | Interpretación |
|---|---|
| `AG-0004 es hasta las 11 pm` | `mover_cita` con `endTime: "23:00"`; conserva el inicio |
| `Es de 05:30 pm hasta las 11 pm` | `time: "17:30"` + `endTime: "23:00"` |
| `mueve AG-0004 a las 10 pm` | mueve el inicio a las 22:00 y conserva la duración |
| `mejor a las 4` durante una confirmación | corrige el inicio de la misma cita pendiente |

Reglas:

- «Hasta las 11» es el **fin**, no el inicio.
- «De 5:30 a 11» es un **rango** de la misma cita.
- Una corrección durante una confirmación no cancela el pendiente ni cae al
  menú genérico: actualiza la misma acción y vuelve a pedir confirmación.
- El fin debe ser posterior al inicio; si no, se pregunta de nuevo.
- Las acciones destructivas siguen exigiendo «sí» explícito.

## Defensa contra errores del LLM

- `applyTimeRangeGuard` reescribe la intención si el LLM confunde inicio con fin.
- El parser local reconoce IDs (`AG-0004`) y referencias (`la cita del árbol`).
- El prompt incluye las reglas 14 y 15 para correcciones y rangos.
- Si el LLM no responde, el parser determinista mantiene el flujo.

## Pruebas

- `tests/unit/rea-agenda.test.mjs`: rangos, fin único y clasificación.
- `tests/integration/rea-pending.test.mjs`: corrección de rango sobre una cita
  pendiente sin ejecutar el cambio hasta confirmar.
- `npm test`, `node scripts/check-syntax.mjs` y `node scripts/smoke.mjs`.

## Límites

No se inventan fechas, horas, asistentes ni IDs. Si falta un dato, se pregunta
solo ese dato. Los cambios de horario siguen pasando por confirmación.
