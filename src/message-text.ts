import { hasNoVisibleForm, isIdentifier, RESEMBLANCES } from "./characters.ts";

/** Code in a message, clipped, in backticks: `` `serves` ``, and text that holds a backtick in a longer fence, as Markdown fences it. */
export function quoted(code: string): string {
  const text = clipped(code);
  let longestRun = 0;
  for (const run of text.matchAll(/`+/g)) longestRun = Math.max(longestRun, run[0].length);
  if (!longestRun) return `\`${text}\``;
  const fence = "`".repeat(longestRun + 1);
  return `${fence} ${text} ${fence}`;
}

/** A count the author did not write: `20,000`. */
export const grouped = (count: number | bigint): string => String(count).replace(/\B(?=(\d{3})+$)/g, ",");

/** `1 argument`, `2 arguments`. */
export const counted = (count: number, one: string, many = `${one}s`): string =>
  `${grouped(count)} ${count === 1 ? one : many}`;

/** How many keys a message names before it writes `…`. */
export const MOST_KEYS = 6;

/** How many arms of a disjunction, or parts of a meet, a message writes before it writes `…`. */
export const MOST_ARMS = 4;

/** `items` as a message lists them, `a, b, …`: at most `most`, then `…`, which also stands for `more` it does not list. */
export function listed(
  items: readonly string[],
  {
    most = MOST_KEYS,
    separator = ", ",
    last = separator,
    more = false,
  }: { most?: number; separator?: string; last?: string; more?: boolean } = {},
): string {
  const shown = items.length > most ? [...items.slice(0, most), "…"] : [...items];
  if (more && shown.at(-1) !== "…") shown.push("…");
  if (shown.at(-1) === "…" || shown.length < 2) return shown.join(separator);
  return `${shown.slice(0, -1).join(separator)}${last}${shown.at(-1)}`;
}

/** `an #int`, `a #string`, `an Error`, `a Uint8Array`. */
export const withArticle = (text: string): string => `${/^#?[aeio]/i.test(text) ? "an" : "a"} ${text}`;

/** The hint a conflict of two entries offers, where writing `=` would replace the other value (SPEC §9). */
export const REPLACE_WITH_EDIT = " — to replace the other value, write `=` instead of `:`";

/** What a conflict says where its later value was handed over from an `=` entry, which is no edit there (SPEC §9). */
export const ONLY_WRITTEN_EDITS = " — only an `=` the field's own chain writes is an edit";

const hex = (codePoint: number): string => codePoint.toString(16).toUpperCase().padStart(4, "0");

/** `U+FEFF`, how a message names a character it cannot show. */
export const codePointName = (character: string): string => `U+${hex(character.codePointAt(0)!)}`;

/** What a message says of the first character of `text` that resembles treadle's punctuation: `` — U+2212 `−` resembles `-`, and is not it ``; "" where none does. */
export function resemblance(text: string): string {
  for (const character of text) {
    const resembled = RESEMBLANCES[character];
    if (resembled === undefined) continue;
    const shown = resembled === "`" ? "a backtick" : quoted(resembled);
    return ` — ${codePointName(character)} ${quoted(character)} resembles ${shown}, and is not it`;
  }
  return "";
}

/** A character as a message names it: by its code point where it shows nothing, else in backticks. */
export const characterText = (character: string): string =>
  hasNoVisibleForm(character) ? codePointName(character) : quoted(character);

/** A string as treadle writes one, clipped unless `whole`: `\`, `"` and line ends escaped, a `$` before `{`, and what cannot be seen as `\u{…}`. */
export const stringText = (text: string, { whole = false } = {}): string =>
  `"${escapedEach(whole ? text : clipped(text), (character, next) => STRING_ESCAPES[character] ?? (character === "$" && next === "{" ? "\\$" : undefined))}"`;

const STRING_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  '"': '\\"',
  "\n": "\\n",
  "\t": "\\t",
  "\r": "\\r",
};

/** Text a document wrote, as a message quotes it: clipped, and a character with no visible form written as its escape. */
export const writtenText = (text: string): string => shownText(text, () => undefined);

/** A tagged literal as treadle writes one, clipped: `` pattern`a\`b` ``, a backtick and a `$` before `{` escaped, what cannot be seen as `\u{…}`. */
export const taggedText = (tag: string, payload: string): string =>
  `${tag}\`${shownText(payload, (character, next) => (character === "`" ? "\\`" : character === "$" && next === "{" ? "\\$" : undefined))}\``;

/** A pattern as treadle writes one: `` pattern`[a-z]+` ``. */
export const patternText = (source: string): string => taggedText("pattern", source);

/** `text`, clipped, each character as `escaped` writes it given the one after it, else itself, or `\u{…}` where it cannot be seen. */
const shownText = (text: string, escaped: Escaping): string => escapedEach(clipped(text), escaped);

/** `text` whole, each character with no visible form written as `\u{…}`: what a host's source shows as it is read (SPEC §2.1). */
export const visibleText = (text: string): string => escapedEach(text, () => undefined);

type Escaping = (character: string, next: string | undefined) => string | undefined;

function escapedEach(text: string, escaped: Escaping): string {
  let out = "";
  for (let index = 0; index < text.length; ) {
    const character = String.fromCodePoint(text.codePointAt(index)!);
    index += character.length;
    out +=
      escaped(character, text[index]) ??
      (hasNoVisibleForm(character) ? `\\u{${hex(character.codePointAt(0)!)}}` : character);
  }
  return out;
}

/** A name as treadle writes it for a key: an identifier as it is, any other name quoted, each clipped to its first code points unless `whole`. */
export const keyText = (name: string, { whole = false } = {}): string =>
  isIdentifier(name) ? (whole ? name : clipped(name)) : stringText(name, { whole });

const QUOTED_CHARACTERS = 200;

/** What a document wrote, as an error quotes it: its first code points, and `…`. */
export function clipped(text: string): string {
  if (text.length <= QUOTED_CHARACTERS) return text;
  let end = 0;
  for (let taken = 0; taken < QUOTED_CHARACTERS; taken++) end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  return end < text.length ? `${text.slice(0, end)}…` : text;
}

/** The most links of a cycle a message names: the first five, and the last, which closes it. */
const MOST_LINKS = 6;

/** A cycle's links as a message names them: `a` → `b` → … → `z`. */
export const linksText = (links: readonly string[]): string =>
  (links.length > MOST_LINKS ? [...links.slice(0, MOST_LINKS - 1), "…", ...links.slice(-1)] : links).join(" → ");
