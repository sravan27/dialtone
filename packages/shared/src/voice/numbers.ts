/**
 * Spoken-number helpers for the voice agent.
 *
 * The agent reads totals aloud (e.g. "twenty-two dollars and eighty cents"),
 * never as digits. All conversions handle 0–999 for dollars and 0–99 for
 * cents — more than enough for any realistic restaurant order.
 */

const UNDER_TWENTY = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen',
];

const TENS = [
  '', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety',
];

export function numberToWords(n: number): string {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`numberToWords: expected non-negative integer, got ${n}`);
  }
  if (n < 20) return UNDER_TWENTY[n]!;
  if (n < 100) {
    const tensWord = TENS[Math.floor(n / 10)]!;
    const ones = n % 10;
    return ones === 0 ? tensWord : `${tensWord}-${UNDER_TWENTY[ones]}`;
  }
  if (n < 1000) {
    const hundreds = Math.floor(n / 100);
    const remainder = n % 100;
    const head = `${UNDER_TWENTY[hundreds]} hundred`;
    return remainder === 0 ? head : `${head} ${numberToWords(remainder)}`;
  }
  throw new Error(`numberToWords: only supports 0–999, got ${n}`);
}

/**
 * "twenty-two dollars and eighty cents" / "eighty cents" / "one dollar".
 * Integer cents in, spoken string out. Never quotes digits.
 */
export function centsToSpokenDollars(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new Error(`centsToSpokenDollars: expected non-negative integer cents, got ${cents}`);
  }
  const dollars = Math.floor(cents / 100);
  const remainder = cents % 100;

  if (dollars === 0 && remainder === 0) return 'zero dollars';
  if (dollars === 0) {
    return `${numberToWords(remainder)} ${remainder === 1 ? 'cent' : 'cents'}`;
  }
  const dollarLabel = dollars === 1 ? 'dollar' : 'dollars';
  if (remainder === 0) return `${numberToWords(dollars)} ${dollarLabel}`;

  const centLabel = remainder === 1 ? 'cent' : 'cents';
  return `${numberToWords(dollars)} ${dollarLabel} and ${numberToWords(remainder)} ${centLabel}`;
}

/**
 * Oxford-comma join for a spoken list: ["a"]→"a", ["a","b"]→"a and b",
 * ["a","b","c"]→"a, b, and c". Used for modifier readbacks.
 */
export function joinSpoken(parts: readonly string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0]!;
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  const head = parts.slice(0, -1).join(', ');
  return `${head}, and ${parts[parts.length - 1]}`;
}

/**
 * Format an E.164 phone for natural TTS readback.
 *
 *   "+19015551234" → "901, 555, 1234"       (US — strip the +1, comma
 *                                            groups for natural pause)
 *   "+447911123456" → "+447911123456"       (international — return raw
 *                                            E.164; TTS handles it)
 *   ""             → ""                     (no caller ID)
 *
 * Why commas, not parens/dashes: ElevenLabs (and most modern TTS)
 * interprets commas as ~250-400ms pauses consistently — that's what
 * we need to make the agent say "nine oh one … five five five … one
 * two three four" instead of running digits together or grouping
 * them in inconsistent threes. The earlier "(901) 555-1234" format
 * relied on TTS to interpret parens/hyphens as pauses, which it did
 * inconsistently across calls (Issue #119, caught live 2026-05-10).
 *
 * Why we still strip the "+1": ElevenLabs reads "+1 nine zero one..."
 * as "plus one nine zero one" which sounds robotic. We keep + for
 * non-US numbers since the country code is load-bearing for the
 * caller's mental model.
 */
export function formatPhoneForSpeech(e164: string): string {
  if (!e164) return '';
  const digits = e164.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    const a = digits.slice(1, 4);
    const b = digits.slice(4, 7);
    const c = digits.slice(7);
    return `${a}, ${b}, ${c}`;
  }
  if (digits.length === 10) {
    const a = digits.slice(0, 3);
    const b = digits.slice(3, 6);
    const c = digits.slice(6);
    return `${a}, ${b}, ${c}`;
  }
  // Best-effort international fallback: country code (1-3 digits) +
  // remainder. We can't deterministically partition without a country
  // database, so we hand the LLM a "+CC rest" form and let it group
  // sensibly when speaking.
  if (e164.startsWith('+')) return e164;
  return digits;
}

const DIGIT_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
];

/**
 * Spelled-out form for cases where the text is handed DIRECTLY to TTS
 * without an LLM in between (e.g. the end_call system-spoken goodbye,
 * #227 callback commitment). ElevenLabs reads "1143" as "eleven
 * forty-three"; reads "one one four three" verbatim. The comma between
 * area-code / exchange / line groups gives TTS a ~300ms pause so the
 * caller hears the natural three-part rhythm of a US phone number.
 *
 * Use `formatPhoneForSpeech` for LLM-mediated readbacks (prompt
 * variables the agent reads) — those benefit from the digit grouping
 * because the LLM interprets phone-number context and reads it
 * digit-by-digit anyway. Use this function only for direct-to-TTS
 * surfaces.
 */
export function formatPhoneForVerbatimSpeech(e164: string): string {
  if (!e164) return '';
  const digits = e164.replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length !== 10) {
    // International or malformed — fall back to a bare digit string;
    // marginal improvement over silence but we don't have a localized
    // grouping for non-US numbers yet.
    return ten.split('').map((d) => DIGIT_WORDS[Number(d)] ?? d).join(' ');
  }
  const groups = [ten.slice(0, 3), ten.slice(3, 6), ten.slice(6)];
  return groups
    .map((g) => g.split('').map((d) => DIGIT_WORDS[Number(d)] ?? d).join(' '))
    .join(', ');
}
