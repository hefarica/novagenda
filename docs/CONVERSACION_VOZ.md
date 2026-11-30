# Conversación fluida por voz con Jarvis (t64)

La conversación es **explícita y visible**: no hay micrófono permanente ni escucha
en segundo plano. El Owner pulsa **Conversar** y ve el estado en todo momento.

## Estados

| Estado | Qué ocurre | Micrófono |
|---|---|---|
| **En pausa** | Modo apagado; no se inicia ningún reconocimiento. | Apagado |
| **Escuchando** | SpeechRecognition está activo y espera una frase final. | Activo |
| **Pensando** | Se envió la frase al agente/router y se espera la respuesta. | Pausado |
| **Hablando** | Jarvis lee la respuesta; el reconocimiento está detenido para no escucharse a sí misma. | Pausado |
| **Sin conversación continua** | El navegador no expone SpeechRecognition; se usa el micrófono de una frase por pulsación. | Apagado |

Al **detener**, **contraer el panel**, **cambiar de vista**, **ocultar la pestaña**,
**Escape** o cerrar la página, el reconocimiento se aborta y no se reinicia solo.
Un comando de navegación deja terminar la confirmación hablada y luego apaga el
modo, porque el Owner ya salió de Inicio.

## Flujo

1. El botón `#homeAgentConverse` inicia el modo (solo por clic/teclado).
2. `SpeechRecognition` con `lang="es-CO"`, resultados finales y sin escucha oculta.
3. Al cerrar una frase final, se detiene el reconocimiento y se envía:
   - navegación local inequívoca (ver tabla) o `/api/agent/command`;
   - delegación a `/api/agents/delegate` cuando la frase pide un agente/encargo.
4. La respuesta se muestra en el chat y se lee con `speakAsync(..., { force:true })`;
   mientras habla, el micrófono permanece abortado.
5. Al terminar la locución, si el modo sigue activo y no se cambió de vista, se
   vuelve a escuchar. **Detener** o **Silenciar** cancelan la locución.

## Comandos de navegación

| Frase (variantes) | Vista real |
|---|---|
| «vamos al menú principal», «vuelve al inicio» | Inicio |
| «dime qué citas tengo», «mi agenda de hoy» | Agenda + consulta al agente |
| «abre tareas» | Tareas |
| «abre organización» | Organización |
| «abre estudio» | Estudio |
| «abre configuración / integraciones / ajustes» | Integraciones y ajustes |

Cada comando navega usando el router de vistas existente y confirma en el chat y
en voz alta.

## Delegación

Frases como «cualquier agente libre que me haga una presentación…», «que el agente
Backend revise…» o «delega esto al equipo» usan el router t63:

- muestra el **agente elegido**, el estado y un enlace al job de Studio o a la tarea;
- una respuesta de correo sin permiso se muestra como **Gmail sin permiso de lectura**
  y no promete leer ni enviar nada;
- las fechas límite y el margen vienen del router; la interfaz no crea tareas por
  su cuenta ni coloca vencimientos después del deadline.

«Genérame una cita» no se confunde con una delegación: sigue el flujo normal del
agente de agenda, que puede pedir confirmación antes de crear el evento.

## Fallback sin SpeechRecognition

Si el navegador no expone `SpeechRecognition`/`webkitSpeechRecognition`, el botón
no activa una escucha falsa: explica que no hay conversación continua y deja el
micrófono 🎙 actual (MediaRecorder → `/api/voice/transcribe`) para **una frase por
pulsación**.

## Accesibilidad y privacidad

- Botón con `aria-pressed`, etiqueta dinámica y foco visible; barra de estado
  `role="status"` con `aria-live`.
- **Silenciar** solo afecta la voz de la conversación; no cambia el toggle global
  de Voz ni inicia micrófonos.
- **Terminar**, **Escape**, cambio de vista y `visibilitychange` apagan el modo.
- `prefers-reduced-motion` desactiva pulsos y transiciones.
- No se guardan audios de conversación ni se activa el micrófono al cargar la app.

## Prueba

```bash
node scripts/verify-agent-conversation.mjs http://127.0.0.1:PUERTO_TEMPORAL
```

El test inyecta un `SpeechRecognition` mock y una `speechSynthesis` controlada
para verificar conversación, navegación, consulta de citas, delegación, silencio,
cancelación, panel contraído, fallback y que no haya reinicios tras detener.
Siempre con `DATA_DIR` temporal; nunca contra el puerto 3000 real.
