# Tutorial guiado por voz (t57)

NOVAGENDA incluye un tutorial **opcional** de siete paradas para conocer la app
sin interrumpir el trabajo real. Es una capa de guía: no modifica datos, APIs,
agenda, tareas ni la voz normal de Jarvis.

## Primera visita

Al cargar la app por primera vez (sin una elección guardada) aparece un diálogo:

> **¿Quieres que te guíe paso a paso en voz alta?**
> Sí, guíame · Explorar por mi cuenta

La elección se guarda en `localStorage` con la clave `agenda-p95.tutorial.v1`.
Si ya se completó, se saltó o se descartó, **no vuelve a abrirse automáticamente**.

## Recorrido

| Paso | Área | Qué muestra |
| --- | --- | --- |
| 1 | Inicio | Índice P95 y desglose de 7 componentes |
| 2 | Agenda | Búsqueda, filtros y vistas lista/semana/viajes |
| 3 | Tareas | Compromisos pendientes, filtros y cierre |
| 4 | Jarvis | Panel de voz de la jefe de gabinete y botón «Voz» |
| 5 | Memoria | Recuerdos, perfil del Owner y quién puede leerlos |
| 6 | Estudio | Vista previa de encargos, presets y entregables |
| 7 | Ajustes | Integraciones, copia de seguridad y puesta en marcha |

Cada paso navega a la vista real, resalta el elemento con un spotlight y muestra
una tarjeta con **Atrás / Siguiente / Saltar**, barra de progreso y contador.

## Voz

- Al elegir «Sí, guíame», cada paso se lee con `speechSynthesis` en `es-CO`.
- Es independiente del toggle de respuestas de Jarvis (`#voiceSpeakToggle`).
- El botón **Silenciar voz / Activar voz** de la tarjeta controla solo el tutorial.
- `speechSynthesis.cancel()` se llama antes de cada paso y al cerrar, para no
  solapar audio.
- Si el navegador no tiene síntesis de voz, el botón queda deshabilitado con
  explicación y el tutorial sigue funcionando en pantalla.

## Teclado y accesibilidad

- **Esc**: cierra el tutorial (se guarda como saltado).
- **→ / ←**: siguiente / anterior.
- **Tab**: foco atrapado dentro de la tarjeta mientras el tour está abierto.
- La tarjeta usa `role="dialog"`, `aria-modal="true"`, `aria-labelledby`,
  `aria-describedby` y `aria-live` para anunciar cada paso.
- Se respeta `prefers-reduced-motion` (sin desplazamientos suaves ni transiciones
  del spotlight).

## Repetir el tutorial

En el menú lateral, **▶ Tutorial guiado** vuelve a abrir el diálogo inicial para
elegir voz o explorar por cuenta propia, aunque ya estuviera completado.

## Persistencia

```json
{
  "status": "started | completed | skipped | dismissed",
  "voice": true,
  "step": 0,
  "at": "2026-10-30T…"
}
```

Para reiniciarlo desde la consola:

```js
localStorage.removeItem('agenda-p95.tutorial.v1');
location.reload();
```

## Verificación

```bash
node --check public/js/tour.js
node scripts/verify-tour.mjs http://127.0.0.1:3122   # instancia temporal
```

El verificador cubre: diálogo de primera visita, «Explorar» persistente,
activación con voz, avance/retroceso, silencio, saltar, recarga sin repetición,
«Repetir tutorial», Escape, trampa de foco, recorrido completo, móvil 390 px y
0 excepciones. Las capturas quedan en `docs/capturas/tour-*.png`.

## Archivos

- `public/js/tour.js` — lógica del tour.
- `public/tour.css` — spotlight, tarjeta y diálogo.
- `public/index.html` — diálogo inicial, capa del tour y botón del menú.
- `public/js/main.js` — arranque (`initTour`).
- `public/sw.js` — precache y versión.
- `scripts/verify-tour.mjs` — verificación CDP.
