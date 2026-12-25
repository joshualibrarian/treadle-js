import { continuesName } from "./characters.ts";
import { COLOR_HINT, canonicalColor } from "./colors.ts";
import type { TreadleError } from "./errors.ts";
import { type Lexed, LexedSource, lexIn, lexInterpolation, type Token } from "./lexer.ts";
import { quoted } from "./message-text.ts";

/** Text with its colours bare, as treadle writes it, and a `color-syntax` error at each bare colour that is no colour. */
export interface TaggedColors {
  readonly text: string;
  readonly errors: readonly TreadleError[];
}

/** `source` as a colour field shows it: each colour literal whose payload is `#` and hex digits written bare, `#f28c00`, all else as written. */
export function bareColors(source: string): string {
  const edits: Edit[] = [];
  for (const token of codeTokens(source)) {
    const bare = token.kind === "tagged" && token.tag === "color" && !token.segments && token.text;
    if (bare && HEX_RUN.test(bare) && !continuesName(codePointAt(source, token.end))) {
      edits.push({ start: token.start, end: token.end, text: bare });
    }
  }
  return edited(source, edits);
}

/** Text a colour field shows, as treadle writes it: each `#` and hex digits where code is written as a colour literal, `` color`#f28c00` ``. */
export function taggedColors(text: string): TaggedColors {
  const edits: Edit[] = [];
  const errors: TreadleError[] = [];
  for (const token of codeTokens(text)) {
    if (token.kind !== "#") continue;
    const payload = nameRunFrom(text, token.start);
    if (!HEX_RUN.test(payload)) continue;
    const span = { start: token.start, end: token.start + payload.length, line: token.line, column: token.column };
    edits.push({ ...span, text: `color\`${payload}\`` });
    if (canonicalColor(payload) === undefined) {
      errors.push({ code: "color-syntax", message: `${quoted(payload)} is not a colour — ${COLOR_HINT}`, span });
    }
  }
  return { text: edited(text, edits), errors };
}

const HEX_RUN = /^#[0-9A-Fa-f]+$/;

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** `text` with each edit's span written as its text. */
function edited(text: string, edits: Edit[]): string {
  let out = "";
  let from = 0;
  for (const edit of edits.sort((first, second) => first.start - second.start)) {
    out += text.slice(from, edit.start) + edit.text;
    from = edit.end;
  }
  return out + text.slice(from);
}

/** Every token of `source`, those of its interpolations too: where it writes code. */
function codeTokens(source: string): Token[] {
  const lexed = new LexedSource(source);
  const tokens: Token[] = [];
  const add = (read: Lexed): void => {
    for (const token of read.tokens) {
      tokens.push(token);
      if ((token.kind === "string" || token.kind === "tagged") && token.segments) {
        for (const segment of token.segments) if (typeof segment !== "string") add(lexInterpolation(lexed, segment));
      }
    }
  };
  add(lexIn(lexed));
  return tokens;
}

/** The character at `index` and the characters after it that continue a name. */
function nameRunFrom(text: string, index: number): string {
  let end = index + 1;
  for (let next = codePointAt(text, end); next && continuesName(next); next = codePointAt(text, end))
    end += next.length;
  return text.slice(index, end);
}

const codePointAt = (text: string, index: number): string =>
  index < text.length ? String.fromCodePoint(text.codePointAt(index)!) : "";
