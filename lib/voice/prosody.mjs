/**
 * Prosodia para lectura en voz alta.
 *
 * ElevenLabs multilingual_v2 acepta <break time="..."/>; es la forma más
 * consistente de pausar. Para el navegador no hay SSML: se parte en frases y
 * se inserta una pausa real entre fragmentos.
 *
 * Reglas:
 *  - coma: pausa corta (0.16 s)
 *  - punto y coma / dos puntos: pausa media (0.30 s)
 *  - punto: pausa de frase (0.52 s)
 *  - ¿? / ¡!: pausa expresiva (0.58 s)
 *  - párrafo: 0.75 s
 *  - abreviaturas y decimales no se cortan
 */
const ABBREVIATIONS = new Set([
  'dr', 'dra', 'sr', 'sra', 'lic', 'ing', 'etc', 'ej', 'p.ej', 'vs', 'no', 'num',
  'art', 'av', 'tel', 'dpto', 'uds', 'ud', 'ee.uu', 'a.m', 'p.m', 's.a', 's.l'
]);

const BREAKS = Object.freeze({
  comma: '<break time="0.16s" />',
  semicolon: '<break time="0.30s" />',
  period: '<break time="0.52s" />',
  question: '<break time="0.58s" />',
  paragraph: '<break time="0.75s" />'
});

function normalize(text) {
  return String(text || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function protectAbbreviations(text) {
  let result = text;
  for (const abbreviation of ABBREVIATIONS) {
    const escaped = abbreviation.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(^|[\\s(])(${escaped})\\.`, 'gi'), '$1$2\u0000');
  }
  return result;
}

function restoreAbbreviations(text) {
  return text.replace(/\u0000/g, '.');
}

const MONTHS = /^(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)$/i;
const UNITS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince'];
const TENS = ['', '', 'veinte', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const HUNDREDS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];

function cardinal(n) {
  const value = Math.trunc(Number(n));
  if (!Number.isFinite(value) || value < 0 || value > 9999) return String(n);
  if (value < 16) return UNITS[value];
  if (value < 20) return `dieci${UNITS[value - 10]}`;
  if (value < 30) return ({ 22: 'veintidós', 23: 'veintitrés', 26: 'veintiséis' })[value] || (value === 20 ? 'veinte' : `veinti${UNITS[value - 20]}`);
  if (value < 100) {
    const tens = Math.floor(value / 10);
    const rest = value % 10;
    return rest ? `${TENS[tens]} y ${UNITS[rest]}` : TENS[tens];
  }
  if (value === 100) return 'cien';
  if (value < 1000) {
    const hundreds = Math.floor(value / 100);
    const rest = value % 100;
    return `${HUNDREDS[hundreds]}${rest ? ` ${cardinal(rest)}` : ''}`;
  }
  const thousands = Math.floor(value / 1000);
  const rest = value % 1000;
  const prefix = thousands === 1 ? 'mil' : `${cardinal(thousands)} mil`;
  return rest ? `${prefix} ${cardinal(rest)}` : prefix;
}

function dayWord(day) {
  return Number(day) === 1 ? 'primero' : cardinal(day);
}

function normalizeNumbers(text) {
  let value = String(text || '');
  // Fechas: "1 de noviembre", "21 de noviembre de 2026".
  value = value.replace(/\b(\d{1,2})\s+de\s+([a-záéíóúñ]+)(?=\s+de\s+\d{4}|\b)/gi, (match, day, month) => {
    return MONTHS.test(month) ? `${dayWord(day)} de ${month}` : match;
  });
  // Años.
  value = value.replace(/\b(?:19|20)\d{2}\b/g, (year) => cardinal(year));
  // Monedas y miles con separador: 1.000 / 2,5.
  value = value.replace(/\b\d{1,3}(?:[.,]\d{3})+\b/g, (number) => cardinal(number.replace(/[.,]/g, '')));
  value = value.replace(/\b(\d+),(\d+)\b/g, '$1 coma $2');
  // Porcentajes.
  value = value.replace(/\b(\d{1,3})\s*%/g, (match, number) => `${cardinal(number)} por ciento`);
  // Cifras sueltas; evita IDs alfanuméricos como AG-0001.
  value = value.replace(/(^|[^\w-])(\d{1,4})(?=$|[^\w-])/g, (match, before, number) => `${before}${cardinal(number)}`);
  return value;
}

export function normalizeSpeechText(text) {
  return normalizeNumbers(normalize(text));
}

export function toSpeechSsml(text) {
  let value = normalizeSpeechText(text);
  if (!value) return '';
  value = protectAbbreviations(value);
  // Punto y coma y dos puntos: pausa de pensamiento.
  value = value.replace(/([;:])\s+/g, `$1 ${BREAKS.semicolon} `);
  // Coma: solo cuando separa cláusulas, no en miles (1,000) ni listas sin espacio.
  value = value.replace(/,\s+/g, `, ${BREAKS.comma} `);
  // Signos de pregunta/exclamación antes de la pausa de frase.
  value = value.replace(/([¿?¡!])\s+/g, `$1 ${BREAKS.question} `);
  // Punto de frase: no después de una abreviatura protegida.
  value = value.replace(/([.!])\s+(?=[A-ZÁÉÍÓÚÑÜ¿¡0-9"“'(])/g, `$1 ${BREAKS.period} `);
  // Saltos de párrafo.
  value = value.replace(/\n+/g, ` ${BREAKS.paragraph} `);
  value = restoreAbbreviations(value);
  // Evita cientos de breaks que ElevenLabs degrada.
  const maxBreaks = 70;
  let seen = 0;
  value = value.replace(/<break time="[^"]+" \/>/g, (match) => {
    seen += 1;
    return seen <= maxBreaks ? match : '';
  });
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Fragmentos para SpeechSynthesis del navegador. Cada fragmento conserva su
 * pausa final en ms; el llamador decide cómo esperar.
 */
export function toSpeechChunks(text) {
  const value = normalizeSpeechText(text);
  if (!value) return [];
  const chunks = [];
  let cursor = 0;
  const push = (end, pauseMs) => {
    const raw = value.slice(cursor, end).trim();
    cursor = end;
    if (!raw) return;
    chunks.push({ text: raw, pauseMs });
  };
  // Corta en signos fuertes; las comas se mantienen dentro de la frase para
  // que el motor las pronuncie con su propia entonación.
  const sentence = /[.!?…]+(?=\s|$)/g;
  let match;
  while ((match = sentence.exec(value))) {
    const end = match.index + match[0].length;
    const next = value.slice(end).trimStart()[0];
    if (match[0] === '.' && /\d/.test(value[match.index - 1] || '') && /\d/.test(next || '')) continue;
    push(end, /[?]/.test(match[0]) ? 580 : /[!]/.test(match[0]) ? 580 : 520);
  }
  if (cursor < value.length) push(value.length, 350);
  return chunks;
}

export function prosodyPauseMs(chunkText) {
  const tail = String(chunkText || '').trimEnd().slice(-1);
  if (tail === '?') return 580;
  if (tail === '!') return 580;
  if (tail === '.') return 520;
  if (tail === ';' || tail === ':') return 300;
  if (tail === ',') return 160;
  return 0;
}

export { BREAKS };
