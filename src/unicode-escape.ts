import { codePointName } from "./message-text.ts";

type Escaped = { codePoint: number; length: number };

/** A `\u` escape's code point and length, or what is wrong with it and the length read before that was clear. */
type CodePointEscape = Escaped | { problem: string; length: number };

/** The code point a `\u` escape at `at` (just past the `u`) spells: `\u00E9`, `\u{1F600}`, or a surrogate pair. */
export function codePointEscape(source: string, at: number): CodePointEscape {
  const braced = source[at] === "{";
  const first = unicodeEscape(source, at);
  if ("problem" in first || !isSurrogate(first.codePoint)) return first;
  if (!braced && isHighSurrogate(first.codePoint)) {
    const after = at + first.length;
    if (source.startsWith("\\u", after) && source[after + 2] !== "{") {
      const low = unicodeEscape(source, after + 2);
      if (!("problem" in low) && isLowSurrogate(low.codePoint)) {
        const codePoint = 0x10000 + ((first.codePoint - 0xd800) << 10) + (low.codePoint - 0xdc00);
        return { codePoint, length: first.length + 2 + low.length };
      }
    }
  }
  return {
    problem: `${codePointName(String.fromCharCode(first.codePoint))} is half of a surrogate pair — write the character, or \`\\u{…}\` with its whole code point`,
    length: first.length,
  };
}

const MOST_BRACED_DIGITS = 6;

/** `\uXXXX`, or `\u{X…}` with one to six digits; a bad one is read through its hex digits, an unclosed one never to a later `}`. */
function unicodeEscape(source: string, at: number): CodePointEscape {
  const hexDigitsFrom = (from: number, most: number): number => {
    let end = from;
    while (end - from < most && isHexDigit(source[end])) end++;
    return end;
  };
  if (source[at] === "{") {
    const end = hexDigitsFrom(at + 1, MOST_BRACED_DIGITS + 1);
    const digits = source.slice(at + 1, end);
    if (digits.length === 0 || digits.length > MOST_BRACED_DIGITS || source[end] !== "}") {
      return { problem: "`\\u{…}` takes 1 to 6 hex digits and a closing `}`", length: end - at };
    }
    const codePoint = parseInt(digits, 16);
    return codePoint > 0x10ffff
      ? { problem: `\`\\u{${digits}}\` is past U+10FFFF, the last code point`, length: end + 1 - at }
      : { codePoint, length: end + 1 - at };
  }
  const end = hexDigitsFrom(at, 4);
  return end - at === 4
    ? { codePoint: parseInt(source.slice(at, end), 16), length: 4 }
    : { problem: "`\\u` takes four hex digits — or write `\\u{…}`", length: end - at };
}

/** ASCII hex only: other scripts' digits, and a sign, spell no code point. */
const isHexDigit = (character: string | undefined): boolean => character !== undefined && /[0-9A-Fa-f]/.test(character);

const isSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdfff;

export const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
export const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;
