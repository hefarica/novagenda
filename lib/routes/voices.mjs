/**
 * Voces de los agentes.
 *
 *   GET  /api/voices       catálogo de voces y estado de proveedores
 *   POST /api/voices/tts   audio de una voz ElevenLabs (proxy, sin exponer la API key)
 *
 * Las voces FluidAudio/FluidVoice son modelos locales, no un catálogo cloud;
 * no se inventan IDs ni se clonan voces de personas.
 */
import { bodyOf, respond, route } from '../agenda/http.mjs';
import { getSecret } from '../security/vault.mjs';
import { HttpError } from '../http/errors.mjs';
import { catalogForClient, voiceById } from '../voice/catalog.mjs';
import { toSpeechSsml } from '../voice/prosody.mjs';

export const name = 'voices';
export const priority = 110;

function elevenKey() {
  return String(getSecret('voice.elevenlabs.apiKey') || process.env.ELEVENLABS_API_KEY || '').trim();
}

async function voiceCatalog(ctx) {
  return respond(ctx, 200, catalogForClient({ elevenConfigured: Boolean(elevenKey()) }));
}

async function textToSpeech(ctx) {
  const body = await bodyOf(ctx);
  const text = String(body?.text || '').replace(/\s+/g, ' ').trim().slice(0, 1_500);
  const voiceId = String(body?.voiceId || '').trim();
  if (!text) throw new HttpError(400, 'VOICE_TEXT_REQUIRED', 'Falta el texto para la voz.');
  const voice = voiceById(voiceId);
  if (!voice) throw new HttpError(400, 'VOICE_UNKNOWN', 'La voz no está en el catálogo permitido.');
  const speechText = toSpeechSsml(text);
  const key = elevenKey();
  if (!key) throw new HttpError(503, 'VOICE_NOT_CONFIGURED', 'Configura ELEVENLABS_API_KEY en la bóveda para usar voces de ElevenLabs.');
  let response;
  try {
    response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId.slice(3))}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: {
        'xi-api-key': key,
        'content-type': 'application/json',
        accept: 'audio/mpeg'
      },
      body: JSON.stringify({
        text: speechText,
        model_id: 'eleven_multilingual_v2',
        voice_settings: {
          stability: 0.46,
          similarity_boost: 0.76,
          style: 0.18,
          use_speaker_boost: true
        }
      }),
      signal: AbortSignal.timeout(35_000)
    });
  } catch (error) {
    throw new HttpError(502, 'VOICE_PROVIDER_ERROR', `No pude contactar ElevenLabs: ${String(error?.message || error).slice(0, 180)}`);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new HttpError(502, 'VOICE_PROVIDER_ERROR', `ElevenLabs devolvió ${response.status}. ${detail.slice(0, 180)}`);
  }
  const audio = Buffer.from(await response.arrayBuffer());
  if (!audio.length) throw new HttpError(502, 'VOICE_PROVIDER_EMPTY', 'ElevenLabs devolvió audio vacío.');
  return respond(ctx, 200, {
    ok: true,
    voiceId,
    mime: 'audio/mpeg',
    audio: audio.toString('base64')
  });
}

export const routes = [
  { method: 'GET', path: '/api/voices', name: 'voices.catalog', handler: route(voiceCatalog) },
  { method: 'POST', path: '/api/voices/tts', name: 'voices.tts', handler: route(textToSpeech) }
];

export default { name, priority, routes };
