/**
 * Utilidades de TTS: limpian markdown/IDs antes de hablar y parten por frases
 * para que el barge-in pueda cancelar con granularidad.
 */
export function sanitizeForSpeech(text) {
  let out = String(text || '');
  out = out.replace(/```[\s\S]*?```/g, ' ');
  out = out.replace(/`([^`]+)`/g, '$1');
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  out = out.replace(/[*_~#>]+/g, ' ');
  out = out.replace(/\b(?:AG|IN|R|MT|TK|DOC|OF|CTX)-[A-Z0-9-]{2,}\b/gi, ' ');
  out = out.replace(/https?:\/\/\S+/gi, ' ');
  out = out.replace(/[•·]/g, ' ');
  out = out.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

export function splitForSpeech(text, { maxChars = 180 } = {}) {
  const clean = sanitizeForSpeech(text);
  if (!clean) return [];
  const sentences = clean.split(/(?<=[.!?;:])\s+/).map((item) => item.trim()).filter(Boolean);
  const chunks = [];
  for (const sentence of sentences) {
    if (sentence.length <= maxChars) {
      chunks.push(sentence);
      continue;
    }
    const words = sentence.split(/\s+/);
    let current = '';
    for (const word of words) {
      if (!current) current = word;
      else if (`${current} ${word}`.length <= maxChars) current += ` ${word}`;
      else { chunks.push(current); current = word; }
    }
    if (current) chunks.push(current);
  }
  return chunks;
}

export default { sanitizeForSpeech, splitForSpeech };
