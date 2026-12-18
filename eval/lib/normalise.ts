/**
 * WER normalisation (M7), applied to reference and hypothesis alike: diacritics dropped ("Tzŭ" = "Tzu"); lowercase; punctuation removed,
 * keeping apostrophes inside words; dashes split words; integers 0–9999 and ordinals 1st–99th written
 * as words, so "21st" and "twenty-first" both become ["twenty", "first"]. Larger numbers stay digits.
 */
const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ORDINAL: Record<string, string> = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };

function numberWords(n: number): string[] {
  if (n < 20) return [ONES[n]!];
  if (n < 100) return n % 10 === 0 ? [TENS[n / 10]!] : [TENS[Math.floor(n / 10)]!, ONES[n % 10]!];
  if (n < 1000) return [ONES[Math.floor(n / 100)]!, "hundred", ...(n % 100 ? numberWords(n % 100) : [])];
  return [...numberWords(Math.floor(n / 1000)), "thousand", ...(n % 1000 ? numberWords(n % 1000) : [])];
}

function ordinalWords(n: number): string[] {
  const w = numberWords(n);
  const last = w[w.length - 1]!;
  w[w.length - 1] = ORDINAL[last] ?? (last.endsWith("y") ? `${last.slice(0, -1)}ieth` : `${last}th`);
  return w;
}

export function normaliseWords(text: string): string[] {
  const cleaned = text
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'\s]/gu, " ");
  const out: string[] = [];
  for (const raw of cleaned.split(/\s+/)) {
    const t = raw.replace(/^'+|'+$/g, "");
    if (t === "") continue;
    const ord = /^(\d+)(st|nd|rd|th)$/.exec(t);
    if (/^\d+$/.test(t) && Number(t) <= 9999) out.push(...numberWords(Number(t)));
    else if (ord && Number(ord[1]) >= 1 && Number(ord[1]) <= 99) out.push(...ordinalWords(Number(ord[1])));
    else out.push(t);
  }
  return out;
}
