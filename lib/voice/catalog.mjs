/**
 * Catálogo de voces de NOVAGENDA.
 *
 * Solo se listan voces de la Voice Library de ElevenLabs (licencia de uso de
 * la plataforma). No se clonan voces de personas reales ni se descargan
 * muestras de audio de terceros.
 *
 * La app puede usar:
 *  - system:<voiceURI>  voces instaladas en el navegador/SO, sin API.
 *  - el:<voiceId>       ElevenLabs, requiere ELEVENLABS_API_KEY en la bóveda.
 */
export const ELEVENLABS_VOICES = Object.freeze([
  {
    id: 'el:CaJslL1xziwefCeTNzHv',
    provider: 'elevenlabs',
    name: 'Cristina Campos',
    gender: 'femenina',
    locale: 'es-419',
    tone: 'cálida, cercana y clara',
    bestFor: 'Asistente ejecutiva y conversación diaria',
    description: 'Voz latinoamericana natural, suave y profesional; sin exageración teatral.'
  },
  {
    id: 'el:MbMvLOFbicjtQwgx0j2r',
    provider: 'elevenlabs',
    name: 'Michelle',
    gender: 'femenina',
    locale: 'es-419',
    tone: 'profesional, cálida y precisa',
    bestFor: 'Agenda, resúmenes y atención al Owner',
    description: 'Acento guatemalteco, timbre limpio y ritmo pausado; muy buena para instrucciones.'
  },
  {
    id: 'el:86V9x9hrQds83qf7zaGn',
    provider: 'elevenlabs',
    name: 'Marcela',
    gender: 'femenina',
    locale: 'es-CO',
    tone: 'juvenil, suave y natural',
    bestFor: 'Recordatorios y conversación informal',
    description: 'Voz colombiana natural, sin sonar a locutora de radio ni a robot.'
  },
  {
    id: 'el:W1hAcdh0RNsPYUA7fkJh',
    provider: 'elevenlabs',
    name: 'El Faraón',
    gender: 'masculina',
    locale: 'es-CO',
    tone: 'profunda, cálida y cercana',
    bestFor: 'Jarvis en modo ejecutivo',
    description: 'Voz colombiana de timbre grave pero amable; transmite autoridad sin intimidar.'
  },
  {
    id: 'el:bnes5tb6xZ5GxqUjhUSq',
    provider: 'elevenlabs',
    name: 'Sebastián',
    gender: 'masculina',
    locale: 'es-CO',
    tone: 'neutral, conversacional',
    bestFor: 'Delegación y respuestas rápidas',
    description: 'Acento colombiano joven, conversacional y sin énfasis artificial.'
  },
  {
    id: 'el:htFfPSZGJwjBv1CL0aMD',
    provider: 'elevenlabs',
    name: 'Antonio',
    gender: 'masculina',
    locale: 'es-419',
    tone: 'segura, amable y clara',
    bestFor: 'Reuniones y lectura de correos',
    description: 'Voz latinoamericana equilibrada, buena dicción y poca carga dramática.'
  },
  {
    id: 'el:l1zE9xgNpUTaQCZzpNJa',
    provider: 'elevenlabs',
    name: 'Alberto Rodríguez',
    gender: 'masculina',
    locale: 'es-419',
    tone: 'seria, pausada',
    bestFor: 'Informes y decisiones',
    description: 'Voz adulta de tono serio; útil para resúmenes ejecutivos, no para charla larga.'
  },
  {
    id: 'el:ajOR9IDAaubDK5qtLUqQ',
    provider: 'elevenlabs',
    name: 'Daniela',
    gender: 'femenina',
    locale: 'es-419',
    tone: 'amable, anfitriona',
    bestFor: 'Bienvenida, tutorial y ayuda',
    description: 'Voz latinoamericana luminosa y acogedora; ideal para onboarding.'
  }
]);

export const FLUID_NOTE = 'FluidAudio/FluidVoice es una librería local de modelos (CoreML/ONNX), no un catálogo de voces en la nube. No se inventaron IDs de Fluid ni se clonaron voces.';

export function voiceById(id) {
  return ELEVENLABS_VOICES.find((voice) => voice.id === id) || null;
}

export function catalogForClient({ elevenConfigured = false } = {}) {
  return {
    ok: true,
    providers: {
      system: {
        id: 'system',
        name: 'Voces instaladas del dispositivo',
        configured: true,
        note: 'Se obtienen del navegador/SO; no requieren API ni internet.'
      },
      elevenlabs: {
        id: 'elevenlabs',
        name: 'ElevenLabs Voice Library',
        configured: Boolean(elevenConfigured),
        note: elevenConfigured
          ? 'Voces licenciadas de la biblioteca; se usan mediante el proxy del servidor.'
          : 'Configura ELEVENLABS_API_KEY en la bóveda para habilitar estas voces.'
      },
      fluid: {
        id: 'fluid',
        name: 'FluidAudio / FluidVoice',
        configured: false,
        note: FLUID_NOTE
      }
    },
    voices: ELEVENLABS_VOICES.map((voice) => ({ ...voice, available: Boolean(elevenConfigured) }))
  };
}
