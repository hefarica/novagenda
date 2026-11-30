/**
 * Servicios Google Cloud que NO forman parte del OAuth de Gmail:
 *   - Cloud Translation v2 (API key)
 *   - Gemini API (API key)
 *
 * Las claves viven en la bóveda o en variables de entorno; nunca se devuelven
 * al navegador ni se registran. Sin clave se devuelve un error explícito.
 */
import { getSecret } from '../security/vault.mjs';

const TRANSLATE_URL = 'https://translation.googleapis.com/language/translate/v2';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function keyOf(name, env) {
  return String(getSecret(name) || process.env[env] || '').trim();
}

function clean(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export async function translateText({ text, target = 'es', source = null } = {}) {
  const apiKey = keyOf('google.translate.apiKey', 'GOOGLE_TRANSLATE_API_KEY');
  if (!apiKey) {
    const error = new Error('Configura GOOGLE_TRANSLATE_API_KEY o google.translate.apiKey en la bóveda para traducir.');
    error.code = 'GOOGLE_TRANSLATE_KEY_REQUIRED';
    error.status = 503;
    throw error;
  }
  const content = clean(text, 8_000);
  if (!content) {
    const error = new Error('Falta el texto a traducir.');
    error.code = 'TRANSLATE_TEXT_REQUIRED';
    error.status = 400;
    throw error;
  }
  const body = new URLSearchParams({ q: content, target: clean(target, 12) || 'es', format: 'text' });
  if (source) body.set('source', clean(source, 12));
  const response = await fetch(`${TRANSLATE_URL}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(20_000)
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(json?.error?.message || `Translate devolvió ${response.status}.`);
    error.code = 'GOOGLE_TRANSLATE_ERROR';
    error.status = 502;
    throw error;
  }
  const translated = json?.data?.translations?.[0]?.translatedText || '';
  return { text: String(translated).slice(0, 12_000), target: clean(target, 12) || 'es', source: source || json?.data?.translations?.[0]?.detectedSourceLanguage || null };
}

export async function geminiGenerate({ prompt, model = 'gemini-2.5-flash', temperature = 0.2 } = {}) {
  const apiKey = keyOf('google.gemini.apiKey', 'GEMINI_API_KEY');
  if (!apiKey) {
    const error = new Error('Configura GEMINI_API_KEY o google.gemini.apiKey en la bóveda para usar Gemini.');
    error.code = 'GEMINI_KEY_REQUIRED';
    error.status = 503;
    throw error;
  }
  const content = clean(prompt, 8_000);
  if (!content) {
    const error = new Error('Falta el prompt para Gemini.');
    error.code = 'GEMINI_PROMPT_REQUIRED';
    error.status = 400;
    throw error;
  }
  const response = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(clean(model, 80) || 'gemini-2.5-flash')}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: content }] }],
      generationConfig: { temperature: Math.min(1, Math.max(0, Number(temperature) || 0.2)), maxOutputTokens: 1_200 }
    }),
    signal: AbortSignal.timeout(35_000)
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(json?.error?.message || `Gemini devolvió ${response.status}.`);
    error.code = 'GEMINI_ERROR';
    error.status = 502;
    throw error;
  }
  const text = (json?.candidates?.[0]?.content?.parts || [])
    .map((part) => part?.text || '').join('').slice(0, 12_000);
  if (!text) {
    const error = new Error('Gemini no devolvió texto.');
    error.code = 'GEMINI_EMPTY';
    error.status = 502;
    throw error;
  }
  return { text, model: clean(model, 80) || 'gemini-2.5-flash', finishReason: json?.candidates?.[0]?.finishReason || null };
}
