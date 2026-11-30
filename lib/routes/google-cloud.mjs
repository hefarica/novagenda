/**
 * Gemini y Cloud Translation: APIs de Google Cloud con API key propia.
 * No son permisos OAuth de Gmail y no se simulan.
 *
 *   POST /api/google/translate {text,target,source?}
 *   POST /api/google/gemini    {prompt,model?,temperature?}
 */
import { bodyOf, respond, route } from '../agenda/http.mjs';
import { geminiGenerate, translateText } from '../google/cloud.mjs';

export const name = 'google-cloud';
export const priority = 110;

function failure(ctx, error) {
  return respond(ctx, Number(error?.status) || 502, {
    ok: false,
    error: String(error?.message || 'Error de Google Cloud').slice(0, 300),
    code: error?.code || 'GOOGLE_CLOUD_ERROR'
  });
}

async function translate(ctx) {
  const body = await bodyOf(ctx);
  try {
    return respond(ctx, 200, { ok: true, ...(await translateText({
      text: body?.text,
      target: body?.target,
      source: body?.source || null
    })) });
  } catch (error) {
    return failure(ctx, error);
  }
}

async function gemini(ctx) {
  const body = await bodyOf(ctx);
  try {
    return respond(ctx, 200, { ok: true, ...(await geminiGenerate({
      prompt: body?.prompt || body?.text,
      model: body?.model,
      temperature: body?.temperature
    })) });
  } catch (error) {
    return failure(ctx, error);
  }
}

export const routes = [
  { method: 'POST', path: '/api/google/translate', name: 'google.translate', handler: route(translate) },
  { method: 'POST', path: '/api/google/gemini', name: 'google.gemini', handler: route(gemini) }
];

export default { name, priority, routes };
