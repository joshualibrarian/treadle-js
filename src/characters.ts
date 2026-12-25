import { RESERVED_NAMES } from "./ast.ts";
import { SUPERSCRIPT_DIGITS, SUPERSCRIPT_MINUS } from "./unit-text.ts";

export const isDigit = (character: string): boolean => character >= "0" && character <= "9";

export const BYTE_ORDER_MARK = "\uFEFF";
/** Whitespace (SPEC §2.1), and the `\r` a line end may begin with, which the lexer passes over alike. */
export const WHITESPACE: ReadonlySet<string> = new Set([" ", "\t", "\r", "\u00A0", "\u3000"]);
export const UNIT_DOT = "·";

/** Characters that resemble treadle's punctuation, each with the punctuation it resembles: a message names the resemblance, and nothing else reads it (SPEC §2.1). */
export const RESEMBLANCES: Readonly<Record<string, string>> = {
  "：": ":",
  "，": ",",
  "、": ",",
  "。": ".",
  "．": ".",
  "｛": "{",
  "｝": "}",
  "［": "[",
  "］": "]",
  "（": "(",
  "）": ")",
  "＃": "#",
  "＊": "*",
  "～": "~",
  "〜": "~",
  "＠": "@",
  "！": "!",
  "？": "?",
  "｜": "|",
  "＆": "&",
  "％": "%",
  "＋": "+",
  "－": "-",
  "−": "-",
  "–": "-",
  "—": "-",
  "＝": "=",
  "／": "/",
  "＾": "^",
  "＄": "$",
  "＜": "<",
  "＞": ">",
  "｀": "`",
  "…": "...",
  "“": '"',
  "”": '"',
  "‘": '"',
  "’": '"',
  "＂": '"',
  "«": '"',
  "»": '"',
  "„": '"',
  "⋅": UNIT_DOT,
  "∙": UNIT_DOT,
  º: "°",
  "˚": "°",
};

type CodePointRange = readonly [low: number, high: number];

/** Controls, surrogates, private use, noncharacters and invisible characters: no name holds them (SPEC §2.1). */
const UNNAMEABLE: readonly CodePointRange[] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xd800, 0xdfff],
  [0xe000, 0xf8ff],
  [0xfdd0, 0xfdef],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfff8],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff],
  [0xf0000, 0xffffd],
  [0x100000, 0x10fffd],
];

const VARIATION_SELECTORS: readonly CodePointRange[] = [
  [0x180b, 0x180d],
  [0x180f, 0x180f],
  [0xfe00, 0xfe0f],
  [0xe0100, 0xe01ef],
];

/** Treadle's own characters beyond the ASCII punctuation it uses: the superscripts of powers and units. */
const TREADLES_OWN: ReadonlySet<string> = new Set([...SUPERSCRIPT_DIGITS.keys(), SUPERSCRIPT_MINUS]);

/** The other space characters, each refused (SPEC §2.1). */
const OTHER_SPACES: ReadonlySet<string> = new Set([
  "\u000B",
  "\u000C",
  "\u0085",
  "\u1680",
  ..."\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A",
  "\u2028",
  "\u2029",
  "\u202F",
  "\u205F",
]);

/** Whitespace, a line end, or one of the other space characters (SPEC §2.1). */
export const isSpaceOrLineEnd = (character: string): boolean =>
  WHITESPACE.has(character) || character === "\n" || OTHER_SPACES.has(character);
/** Whether a name holds each ASCII character, by its code: letters, digits, and the punctuation the grammar does not use. */
const ASCII_NAME_CHARACTERS = new Uint8Array(0x80);
for (const character of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_'\\;") {
  ASCII_NAME_CHARACTERS[character.charCodeAt(0)] = 1;
}

const inRanges = (codePoint: number, ranges: readonly CodePointRange[]): boolean =>
  ranges.some(([low, high]) => codePoint >= low && codePoint <= high);

const isNoncharacter = (codePoint: number): boolean => (codePoint & 0xfffe) === 0xfffe;

/** Whether a character may be part of a name: any that is not treadle's own (SPEC §2.1). */
function isNameCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined) return false;
  if (codePoint < 0x80) return ASCII_NAME_CHARACTERS[codePoint] === 1;
  return !(
    TREADLES_OWN.has(character) ||
    isSpaceOrLineEnd(character) ||
    inRanges(codePoint, UNNAMEABLE) ||
    isNoncharacter(codePoint)
  );
}

export const isNameStart = (character: string): boolean => !isDigit(character) && isNameCharacter(character);

/** A variation selector after a character of a name is part of it, so `❤️` is one name. */
export const continuesName = (character: string): boolean =>
  isNameCharacter(character) || inRanges(character.codePointAt(0) ?? -1, VARIATION_SELECTORS);

/** Whitespace but the space, a space character, a control, a surrogate, private use, a noncharacter or an invisible character (SPEC §2.1). */
export function hasNoVisibleForm(character: string): boolean {
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined || codePoint === 0x20) return false;
  return isSpaceOrLineEnd(character) || inRanges(codePoint, UNNAMEABLE) || isNoncharacter(codePoint);
}

const ASCII_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A name treadle writes bare, as a key: no quotes needed, and no value's name (SPEC A.1). */
export function isIdentifier(text: string): boolean {
  if (ASCII_IDENTIFIER.test(text)) return !RESERVED_NAMES.has(text);
  const characters = [...text];
  return (
    characters.length > 0 &&
    isNameStart(characters[0]!) &&
    characters.slice(1).every(continuesName) &&
    !RESERVED_NAMES.has(text)
  );
}

/** A name as treadle compares names: NFC, with the micro sign read as μ. */
export function foldName(name: string): string {
  const normalized = name.normalize("NFC");
  return normalized.includes("µ") ? normalized.replaceAll("µ", "μ") : normalized;
}
