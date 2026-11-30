# Voces e interacción natural — estado 2026

## Decisión de producto

NOVAGENDA no clona voces de personas reales. Para uso ejecutivo se usan:

1. **Voces instaladas del sistema** (sin internet, sin costo).
2. **ElevenLabs Voice Library** con voces licenciadas por la plataforma.
3. **FluidAudio/FluidVoice** se documenta como alternativa local de modelos
   CoreML/ONNX; no es un catálogo de voces en la nube y no se inventaron IDs.

“Sin que parezcan un robo” se cumple no clonando ni imitando personas: todas
las voces de ElevenLabs se seleccionan de su biblioteca y pasan por el proxy
del servidor; la API key nunca llega al navegador.

## Prosodia implementada

Antes de sintetizar, el texto pasa por `lib/voice/prosody.mjs` y por el
equivalente del navegador:

- Coma: pausa corta de 0,16 s.
- Punto y coma / dos puntos: 0,30 s.
- Punto: 0,52 s.
- ¿? / ¡!: 0,58 s.
- Párrafo: 0,75 s.
- Fechas: `1 de noviembre` se convierte en **“primero de noviembre”**; no en
  “uno de noviembre”.
- Números: 2026 → “dos mil veintiséis”; 2.500 → “dos mil quinientos”;
  20 % → “veinte por ciento”.
- Abreviaturas (`Dr.`, `Sr.`, `etc.`) y decimales no se parten.

ElevenLabs `multilingual_v2` usa etiquetas `<break time="..."/>`, que su
documentación considera más consistentes que confiar solo en la puntuación.
El navegador no soporta SSML: se parte en frases y se insertan pausas reales
entre fragmentos.

Referencias:
- [ElevenLabs — pausas y SSML](https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/how-can-i-add-pauses)
- [ElevenLabs — best practices](https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices)
- [ElevenLabs Voice Library](https://elevenlabs.io/voice-library)

## Voces incluidas

La lista está en `lib/voice/catalog.mjs`:

| Voz | Acento | Uso recomendado |
|---|---|---|
| Cristina Campos | Latinoamérica | Asistente ejecutiva diaria |
| Michelle | Guatemala | Agenda y resúmenes |
| Marcela | Colombia | Recordatorios |
| El Faraón | Colombia | Jarvis ejecutivo |
| Sebastián | Colombia | Delegación |
| Antonio | Latinoamérica | Reuniones |
| Alberto Rodríguez | Latinoamérica | Informes |
| Daniela | Latinoamérica | Tutorial/onboarding |

Se eligen en **Organización → agente → Voz del agente**. El botón **Probar**
usa una frase con fecha, coma y punto y coma. `F5`/recarga aplica el cambio.

## Interacción, memoria y contexto

Lo ya implementado en NOVAGENDA:

- Historial conversacional acotado (últimos 6 mensajes) + confirmaciones
  pendientes.
- Perfil del Owner y memorias visibles inyectadas en el prompt (máx. ~1.800
  caracteres, con separación de datos/instrucciones).
- Captura permanente de interacciones en la bóveda de memoria.
- Pausa del micrófono mientras Jarvis habla, reanudación sin bucles.
- Navegación y delegación por voz; los agentes sin permiso de Gmail no fingen
  lectura.

## Repositorios de referencia 2026

- [Pipecat](https://github.com/pipecat-ai/pipecat): pipelines de voz,
  interrupciones y transporte en tiempo real.
- [LiveKit Agents](https://github.com/livekit/agents): agentes de voz sobre
  WebRTC, VAD y turn-taking.
- [Mem0](https://github.com/mem0ai/mem0): capa de memoria persistente.
- [Letta](https://github.com/letta-ai/letta): agentes con estado y memoria
  autocorregible.
- [FluidAudio](https://github.com/FluidInference/FluidAudio): TTS/ASR local
  para Apple; no es un catálogo cloud.
- [ElevenLabs Agents](https://elevenlabs.io/agents): conversación, herramientas
  y memoria gestionada.

## Qué falta para el siguiente nivel

- WebRTC real (Pipecat/LiveKit) para llamadas telefónicas y latencia sub-200 ms.
- Memoria vectorial (Mem0) si se supera la bóveda local actual; hoy se evita
  una dependencia pesada y se mantiene la app sin npm.
- ElevenLabs Agents para turn-taking gestionado; requiere API key y coste por
  minuto.

No existe una función técnica que garantice “que solo el 5 % del mundo lo use”:
las voces de la biblioteca son públicas. Lo que sí diferencia a NOVAGENDA es
la combinación de prosodia, memoria local, permisos explícitos y voz por agente.
