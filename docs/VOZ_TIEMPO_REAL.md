# Voz bidireccional en tiempo real

## Alcance

Carril nativo A, sin dependencias npm nuevas:

- WebSocket sobre el servidor HTTP.
- PCM16 16 kHz mono, chunks de 20 ms.
- VAD en cliente con AudioWorklet.
- Parciales con Web Speech API; commit final con el worker Whisper existente.
- LLM por `handleAgentChat`.
- TTS interrumpible con `speechSynthesis`.
- Barge-in con cancelación de TTS y aborto del turno.

El carril LiveKit (B) queda documentado como opcional y no se activa sin
aprobación explícita de dependencias.

## Feature flag

`voice_realtime`, por defecto `off`. Con `off` la app no abre sockets ni cambia
la voz actual. `shadow` permite medir sin sustituir la voz existente; `on`
habilita el carril nativo.

## Máquina de estados

```text
IDLE
  └─ session.start/audio.start → LISTENING
       ├─ speech.start → PARTIAL
       ├─ audio.end/vad_end → COMMITTED → THINKING
       ├─ silence 8 s → IDLE
       └─ turn timeout 15 s → COMMITTED
THINKING
  ├─ tts.start → SPEAKING
  ├─ barge_in → INTERRUPTED → LISTENING
  └─ tts.end → IDLE
SPEAKING
  ├─ barge_in → INTERRUPTED → LISTENING
  └─ tts.end → IDLE
```

Reglas:

- Un solo turno activo por sesión.
- Las herramientas solo se ejecutan después de `COMMITTED`.
- Barge-in cancela TTS y aborta el LLM.
- El pre-roll de 250 ms se conserva al interrumpir.
- Toda transición se audita con sessionId, turnId, from, to y reason.

## Contrato de eventos

### Cliente → servidor

| Evento | Campos |
| --- | --- |
| `session.start` | `sessionId`, `channel`, `userId`, `sampleRate` opcional |
| `audio.start` | `turnId` |
| `audio.chunk` | `turnId`, `seq`, `pcm16Base64` (20 ms) |
| `audio.end` | `turnId` |
| `barge_in` | `atMs?`, `confidence?` |
| `tts.cancel` | `utteranceId?` |
| `session.stop` | — |

### Servidor → cliente

| Evento | Campos |
| --- | --- |
| `session.ready` | `sessionId`, `capabilities` |
| `asr.partial` | `turnId`, `text` |
| `asr.final` | `turnId`, `text` |
| `agent.thinking` | `turnId` |
| `agent.token` | `turnId`, `delta` |
| `tts.start` | `utteranceId`, `turnId` |
| `tts.end` | `utteranceId`, `interrupted?` |
| `turn.end` | `turnId`, `reason` |
| `agent.pending` | `pending` |
| `error` | `code`, `message`, `recoverable?` |

Validación en `lib/voice/protocol.mjs`. Un evento inválido se rechaza sin
ejecutar herramientas.

## Presupuestos

| Métrica | Objetivo |
| --- | --- |
| Primer parcial ASR | ≤ 400 ms |
| TTFT del agente | ≤ 700 ms |
| Primer audio TTS | ≤ 900 ms |
| Turno completo p50 | ≤ 800 ms (worker caliente) |
| Turno completo p95 | ≤ 1.500 ms |
| Corte de barge-in p95 | ≤ 300 ms |

El carril A con Whisper batch y `speechSynthesis` no promete el sub-500 ms de
LiveKit/WebRTC. Se considera conversacional si el turno queda en 400–900 ms.

## Eco y degradación

- VAD con umbral 0.018, calibración de 800 ms, pre-roll 250 ms, hangover 300 ms.
- Durante SPEAKING, umbral ×1.8 y 200 ms sostenidos para barge-in.
- Tras 3 falsos positivos de eco, half-duplex: micrófono ignorado mientras habla
  el agente.
- Sin AudioWorklet: ScriptProcessorNode.
- Sin SpeechRecognition: solo Whisper sobre `audio.end`.
- Sin TTS: la sesión continúa en texto.
- Sin red: `error` recuperable, el turno no se ejecuta.

## Paridad voz/texto

Toda frase debe pasar por `handleAgentChat`; no se duplica el parser ni la lógica
de intención. El resultado debe tener el mismo `action` y `args` por voz y texto.
Las confirmaciones destructivas siguen pidiendo «sí».

## Fases

0. Contrato, protocolo y este documento.
1. Turn manager y tests.
2. VAD AudioWorklet.
3. ASR de dos motores.
4. LLM en streaming.
5. TTS interrumpible.
6. Barge-in.
7. WebSocket, sesión y ruta de capacidades.
8. UI.
9. Métricas.
10. LiveKit opcional, solo con aprobación.

## Medición real

Prueba con Chrome visible, micrófono simulado y WAV español:

- Whisper transcribió correctamente.
- Turno completado: ASR → Jarvis → TTS.
- **TTFA:** 4.712 ms.
- **TTFT:** 7.224 ms.
- **Total:** 7.226 ms.

No cumple los presupuestos de 800 ms/1.500 ms. El cuello de botella es Whisper batch + worker; se requiere ASR en streaming o el carril LiveKit para acercarse al objetivo.

También se detectó y corrigió que ffmpeg usaba el mismo archivo de entrada y salida (`entrada.wav`); ahora normaliza a `normalizada.wav`.

## Estado actual

Implementado:

- Fase 0: `lib/voice/protocol.mjs`, este documento.
- Fase 1: `lib/voice/turnManager.mjs`, 6/6 tests.
- Fase 2: `lib/voice/vad.mjs`, `public/voice/vad-worklet.js`, tests.
- Fase 3: `lib/voice/asr.mjs`, tests de commit/limits.
- Fase 4: `lib/voice/llmStream.mjs`, tests de chunks/abort.
- Fase 5: `lib/voice/tts.mjs` y cola TTS en `public/voice/realtime.js`.
- Fase 6: barge-in en turn manager/cliente + half-duplex tras 3 falsos positivos.
- Fase 7: WebSocket nativo en `lib/voice/socket.mjs`, sesión en `lib/voice/session.mjs`, `GET /api/voice/capabilities`, una sesión por usuario.
- Fase 8: botón «Tiempo real» oculto salvo que `voice_realtime` esté en shadow/on; cliente `public/voice/realtime.js`.
- Fase 9: `lib/voice/metrics.mjs`, `GET /api/voice/metrics`; latencias TTFA/TTFT/TTS/total, barge-ins y falsos positivos.

Estado de la feature: **off**. La UI actual no cambia hasta activarla.

Pruebas actuales: 171/171 tests (38 archivos, incluidos tests/voice), 433/433 check, smoke 19/19, integridad PASS.

Pendiente antes de considerar el objetivo completo:

- Prueba de audio real con micrófono (no automatizable en este entorno).
- Medición real TTFA/TTFT/TTS y barge-in auditivo.
- Verificación del half-duplex en altavoz real.
- Prueba visual del botón en navegador con la feature on.
- LiveKit opcional (fase 10), solo con aprobación.

