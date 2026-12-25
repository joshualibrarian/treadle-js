import { type IntegerLiteral, TAGS } from "./ast.ts";
import {
  BYTE_ORDER_MARK,
  continuesName,
  foldName,
  hasNoVisibleForm,
  isDigit,
  isNameStart,
  isSpaceOrLineEnd,
  UNIT_DOT,
  WHITESPACE,
} from "./characters.ts";
import { firstIndexAtOrAfter, getOrCreate } from "./collections.ts";
import type { ErrorCode, TreadleError } from "./errors.ts";
import { characterText, codePointName, listed, quoted, writtenText } from "./message-text.ts";
import type { Span } from "./source.ts";
import { codePointEscape } from "./unicode-escape.ts";
import { SUPERSCRIPT_DIGITS, SUPERSCRIPT_MINUS } from "./unit-text.ts";

const WRITTEN_PUNCTUATION = [
  "...",
  "&&",
  "||",
  "==",
  "!=",
  "<=",
  ">=",
  "..",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  ":",
  ",",
  ".",
  "?",
  "@",
  "=",
  "#",
  "~",
  "$",
  "+",
  "-",
  "*",
  "/",
  "%",
  "^",
  "<",
  ">",
  "&",
  "|",
  "!",
] as const;

type Punctuation = (typeof WRITTEN_PUNCTUATION)[number];

/** Treadle's punctuation by its first character, longest first, so the first that matches where a token begins is the longest. */
const PUNCTUATION = new Map<string, Punctuation[]>();
for (const written of [...WRITTEN_PUNCTUATION].sort((first, second) => second.length - first.length)) {
  getOrCreate(PUNCTUATION, written[0]!, () => []).push(written);
}

/** Where a `${…}`'s text is written, from past its `${` to its `}`: the parser reads it in place. */
type Interpolation = Pick<Span, "start" | "end" | "line" | "column">;

/** A string's or a payload's text between its interpolations, or one of them. */
export type Segment = string | Interpolation;

/** The text a string or a payload writes outside its interpolations. */
const literalText = (segments: readonly Segment[], text: string): string =>
  segments.filter((segment) => typeof segment === "string").join("") + text;

/** A number's value, and its digits where it is an integer. */
interface Digits {
  value: number;
  integer?: IntegerLiteral;
}

/** A token's kind and what it holds, `text` its text as read; a string's or a payload's `segments` split it around its interpolations. */
type TokenBody =
  | { kind: Punctuation | "name" | "multilineString" | "docComment" | "newline" | "eof"; text: string }
  | ({ kind: "number"; text: string } & Digits)
  | ({ kind: "superscript"; text: string } & Required<Digits>)
  | { kind: "string"; text: string; segments?: Segment[] }
  | {
      kind: "tagged";
      text: string;
      tag: string;
      segments?: Segment[];
      /** Where its payload is written, backticks included. */
      payloadSpan: Span;
    }
  /** Text the lexer refused whole, a payload with no tag, which reads as nothing. */
  | { kind: "refused"; text: string };

export type Token = TokenBody & { start: number; end: number; line: number; column: number };

export type TokenKind = Token["kind"];

/** A place in the source: an offset, a line and a column. */
type Mark = Pick<Span, "start" | "line" | "column">;

const NEWLINE = 10;
const STRING_STOPS: ReadonlySet<string> = new Set(['"', "\n", "\\", "$"]);
const RADIX_NAMES: Readonly<Record<string, string>> = { x: "hexadecimal", b: "binary", o: "octal" };
const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  '"': '"',
  "\\": "\\",
  $: "$",
  "/": "/",
};

const BIDI_CLASS = "[\\u061C\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F]";
const BIDI = new RegExp(BIDI_CLASS);
const BIDI_ANYWHERE = new RegExp(BIDI_CLASS, "g");
const bidiMessage = (character: string): string =>
  `${codePointName(character)} is allowed only in a string or a payload — delete it`;

const significantDigits = (integerText: string): number =>
  integerText.replace(/^-/, "").replace(/^0+(?=\d)/, "").length;

/** Where in a number as written its first misplaced `_` is, after no digit or before neither a digit nor a `_`; -1 where none is. */
function misplacedSeparatorAt(written: string): number {
  for (let index = 0; index < written.length; index++) {
    if (written[index] !== "_") continue;
    const after = written[index + 1] ?? "";
    if (!isDigit(written[index - 1] ?? "") || !(isDigit(after) || after === "_")) return index;
  }
  return -1;
}

/** A number's digits with each `_` between two of them: `1__2_` as `1_2`. */
const separated = (written: string): string =>
  written
    .split(".")
    .map((run) => run.replace(/_+/g, "_").replace(/^_|_$/g, ""))
    .join(".");

/** A text's tokens, ending in `eof`, and what it could not read: a refusal malforms its entry, and one in a comment none (SPEC §12.2). */
export interface Lexed {
  readonly tokens: Token[];
  readonly refusals: readonly TreadleError[];
  readonly inComments: readonly TreadleError[];
}

/** What the lexers of one source share: where each `${` closes, found once, and where its surrogate pairs are. */
export class LexedSource {
  /** The `}` that closes the `${` at each offset. */
  readonly interpolationEnds = new Map<number, number>();
  private secondHalves?: Int32Array;

  constructor(readonly text: string) {}

  /** How many second halves of surrogate pairs are in `[from, to)`, each no column of its own. */
  pairsBetween(from: number, to: number): number {
    this.secondHalves ??= secondHalvesOfPairs(this.text);
    const halves = this.secondHalves;
    if (!halves.length || from > halves[halves.length - 1]! || to <= halves[0]!) return 0;
    return firstAtOrAfter(halves, to) - firstAtOrAfter(halves, from);
  }
}

function secondHalvesOfPairs(text: string): Int32Array {
  const found: number[] = [];
  for (const { index } of text.matchAll(SURROGATE_PAIR)) found.push(index + 1);
  return Int32Array.from(found);
}

const SURROGATE_PAIR = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;

const firstAtOrAfter = (sorted: Int32Array, position: number): number =>
  firstIndexAtOrAfter(sorted.length, (index) => sorted[index]! < position);

/** A source's tokens, ending in `eof`, and the characters it could not read, in the order of their places: lexing never throws. */
export function lex(source: string): { tokens: Token[]; errors: TreadleError[] } {
  const { tokens, refusals, inComments } = lexIn(new LexedSource(source));
  const errors = [...refusals, ...inComments].sort((first, second) => first.span.start - second.span.start);
  return { tokens, errors };
}

/** The tokens of a source whose interpolations its parse reads in place. */
export function lexIn(source: LexedSource): Lexed {
  return new Lexer(source).lex();
}

/** An interpolation's tokens, read in place in the source another lexer began. */
export function lexInterpolation(source: LexedSource, interpolation: Interpolation): Lexed {
  return new Lexer(source, interpolation).lex();
}

class Lexer {
  private readonly source: string;
  private readonly tokens: Token[] = [];
  private readonly refusals: TreadleError[] = [];
  private readonly inComments: TreadleError[] = [];
  private index: number;
  private readonly until: number;
  private line: number;
  /** Where the line being read begins, or the interpolation where it begins on it, and that place's column. */
  private lineStart: number;
  private lineStartColumn: number;

  constructor(
    private readonly lexed: LexedSource,
    range?: Interpolation,
  ) {
    this.source = lexed.text;
    this.index = this.lineStart = range?.start ?? 0;
    this.until = range?.end ?? this.source.length;
    this.line = range?.line ?? 1;
    this.lineStartColumn = range?.column ?? 1;
  }

  lex(): Lexed {
    // A byte-order mark is ignored at the very start of a text, and is no column (SPEC §2.1).
    if (this.index === 0 && this.source.startsWith(BYTE_ORDER_MARK)) this.index = this.lineStart = 1;
    while (!this.atEnd()) this.token();
    if (this.tokens.at(-1)?.kind === "newline") this.tokens.pop();
    this.emit({ kind: "eof", text: "" }, this.mark());
    return { tokens: this.tokens, refusals: this.refusals, inComments: this.inComments };
  }

  private token(): void {
    const character = this.char();
    if (WHITESPACE.has(character)) {
      this.advance();
      return;
    }
    const from = this.mark();
    if (character === "\n") this.lineBreak(from);
    else if (character === "/" && this.startsWith("//")) this.comment(from);
    else if (character === '"' && this.startsWith('"""')) this.multilineString(from);
    else if (character === '"') this.string(from);
    else if (isDigit(character)) this.number(from);
    else if (SUPERSCRIPT_DIGITS.has(character) || character === SUPERSCRIPT_MINUS) this.superscript(from);
    else if (isNameStart(this.codePoint())) this.nameOrTagged(from);
    else if (character === "`") this.untaggedLiteral(from);
    else this.punctuation(from);
  }

  private atEnd(): boolean {
    return this.index >= this.until;
  }

  private char(offset = 0): string {
    const at = this.index + offset;
    return at < this.until ? this.source[at]! : "";
  }

  /** The character at `at`, a whole code point, or "" at the end. */
  private codePoint(at = this.index): string {
    if (at >= this.until) return "";
    const code = this.source.codePointAt(at)!;
    return code < 0x10000 ? this.source[at]! : String.fromCodePoint(code);
  }

  private startsWith(text: string): boolean {
    return this.index + text.length <= this.until && this.source.startsWith(text, this.index);
  }

  /** Past `count` UTF-16 units. */
  private advance(count = 1): void {
    for (let step = 0; step < count; step++) {
      if (this.source.charCodeAt(this.index) === NEWLINE) {
        this.line++;
        this.lineStart = this.index + 1;
        this.lineStartColumn = 1;
      }
      this.index++;
    }
  }

  private mark(): Mark {
    return this.markAt(this.index);
  }

  /** The place `at`, on the line being read: its column counts code points, so the second half of a pair is no column of its own. */
  private markAt(at: number): Mark {
    const column = this.lineStartColumn + at - this.lineStart - this.lexed.pairsBetween(this.lineStart, at);
    return { start: at, line: this.line, column };
  }

  /** Reports an error from `at` to `end`, by default the character `at` marks, into `said`: a refusal unless it says otherwise (SPEC §12.2). */
  private report(
    code: ErrorCode,
    message: string,
    at: Mark = this.mark(),
    { end = at.start + Math.max(this.codePoint(at.start).length, 1), said = this.refusals } = {},
  ): void {
    said.push({
      code,
      message,
      span: { start: at.start, end: Math.min(end, this.until), line: at.line, column: at.column },
    });
  }

  /** The token from `from` to where reading has reached. */
  private emit(body: TokenBody, from: Mark): void {
    const token = body as Token;
    token.start = from.start;
    token.end = this.index;
    token.line = from.line;
    token.column = from.column;
    this.tokens.push(token);
  }

  /** A string's text from here to the next character it reads apart: a quote, a line end, a `\` or a `$`. */
  private plainText(): string {
    const start = this.index;
    do this.index++;
    while (this.index < this.until && !STRING_STOPS.has(this.source[this.index]!));
    return this.source.slice(start, this.index);
  }

  /** A string's or a tagged literal's token: its text, or where it interpolates, the segments it splits into. */
  private emitText(
    body: { kind: "string" } | { kind: "tagged"; tag: string; payloadSpan: Span },
    text: string,
    segments: Segment[],
    from: Mark,
  ): void {
    if (segments.length && text) segments.push(text);
    this.emit(segments.length ? { ...body, text: "", segments } : { ...body, text }, from);
  }

  private lineBreak(from: Mark): void {
    const previous = this.tokens.at(-1);
    this.advance();
    if (previous && previous.kind !== "newline") this.emit({ kind: "newline", text: "\n" }, from);
  }

  /** A `///` doc comment is a token, its entry's text; a `//` comment belongs to no entry, so what it refuses malforms none (SPEC §12.2). */
  private comment(from: Mark): void {
    const isDocComment = this.startsWith("///");
    const textStart = this.index + (isDocComment ? 3 : 2);
    const lineEnd = this.source.indexOf("\n", this.index);
    this.index = lineEnd < 0 ? this.until : Math.min(lineEnd, this.until);
    const text = this.source.slice(textStart, this.index);
    for (const match of text.matchAll(BIDI_ANYWHERE)) {
      this.report("bidi-control", bidiMessage(match[0]), this.markAt(textStart + match.index), {
        said: isDocComment ? this.refusals : this.inComments,
      });
    }
    // However many slashes follow, `///` begins a doc comment (SPEC §2.1).
    if (isDocComment) this.emit({ kind: "docComment", text: text.trim() }, from);
  }

  private multilineString(from: Mark): void {
    this.advance(3);
    const textStart = this.index;
    while (!this.atEnd() && !this.startsWith('"""')) this.advance();
    const raw = this.source.slice(textStart, this.index);
    if (this.atEnd()) this.report("unterminated-string", 'this `"""` is never closed', from, { end: this.index });
    else this.advance(3);
    this.emit({ kind: "multilineString", text: stripMargin(raw) }, from);
  }

  private string(from: Mark): void {
    this.advance();
    const segments: Segment[] = [];
    let text = "";
    let closed = false;
    let endsInBackslash = false;
    while (!this.atEnd()) {
      const character = this.char();
      if (character === '"') {
        this.advance();
        closed = true;
        break;
      }
      if (character === "\n") break;
      if (character === "\\" && this.endsLine(1)) {
        endsInBackslash = true;
        this.advance();
      } else if (character === "\\") {
        text += this.escapeSequence();
      } else if (character === "$" && this.startsWith("${")) {
        const interpolation = this.interpolation();
        // An unclosed `${` leaves the string an unterminated one, interpolating nothing, so its refusal is the first.
        if (interpolation === "unclosed") {
          this.emit({ kind: "string", text: literalText(segments, text) }, from);
          return;
        }
        if (text) segments.push(text);
        text = "";
        segments.push(interpolation);
      } else {
        text += this.plainText();
      }
    }
    if (!closed) {
      const why = endsInBackslash ? " — the `\\` at its end escapes nothing" : "";
      this.report("unterminated-string", `this string is not closed on its line${why}`, from, { end: this.index });
    }
    this.emitText({ kind: "string" }, text, segments, from);
  }

  /** Whether the text `offset` units on ends the line, or the fragment. */
  private endsLine(offset: number): boolean {
    const character = this.char(offset);
    return character === "\n" || character === "" || (character === "\r" && this.char(offset + 1) === "\n");
  }

  private escapeSequence(): string {
    const backslash = this.mark();
    this.advance();
    const escaped = this.codePoint();
    if (escaped === "u") {
      this.advance();
      const decoded = codePointEscape(this.source, this.index);
      this.advance(decoded.length);
      if ("problem" in decoded) {
        this.report("bad-escape", decoded.problem, backslash, { end: this.index });
        return "";
      }
      return String.fromCodePoint(decoded.codePoint);
    }
    if (!Object.hasOwn(ESCAPES, escaped)) {
      this.advance(escaped.length);
      // A character no one can see is named by its code point, beside the `\` before it (SPEC §2.1).
      const written = hasNoVisibleForm(escaped)
        ? `${quoted("\\")} before ${codePointName(escaped)}`
        : quoted(writtenText(`\\${escaped}`));
      this.report("bad-escape", `${written} is not an escape — write \`\\\\\` for a backslash`, backslash, {
        end: this.index,
      });
      return escaped;
    }
    this.advance();
    return ESCAPES[escaped]!;
  }

  /** The `${…}` at the index, whose `}` is found once for every lexer of the source, a blank one refused; "unclosed" where it is not closed on its line, said at its `$`. */
  private interpolation(): Interpolation | "unclosed" {
    const dollar = this.mark();
    this.advance(2);
    const from = this.mark();
    const known = this.lexed.interpolationEnds.get(dollar.start);
    // An interpolation ends on its line, so its `}` is reached with no line counted.
    if (known !== undefined) {
      this.index = known;
    } else if (!this.skipToInterpolationEnd(dollar.start)) {
      const end = this.char(-1) === "\r" ? this.index - 1 : this.index;
      this.report(
        "unterminated-string",
        "this `${` is not closed on its line — an interpolation ends on the line it begins",
        dollar,
        { end },
      );
      return "unclosed";
    }
    const end = this.index;
    this.advance();
    if (this.blank(from.start, end)) this.report("syntax", "`${}` holds no expression", dollar, { end: this.index });
    return { start: from.start, end, line: from.line, column: from.column };
  }

  private blank(from: number, to: number): boolean {
    for (let at = from; at < to; at++) if (!WHITESPACE.has(this.source[at]!)) return false;
    return true;
  }

  /** Advances to the `}` that closes the interpolation at `open`, keeping where each one inside it closes, and answers whether that is on its line. */
  private skipToInterpolationEnd(open: number): boolean {
    const awaiting: { closer: string; opensAt: number; braces: number }[] = [{ closer: "}", opensAt: open, braces: 0 }];
    while (!this.atEnd() && this.char() !== "\n") {
      const level = awaiting.at(-1)!;
      const character = this.char();
      if (level.closer === "}") {
        if (character === "}" && level.braces === 0) {
          awaiting.pop();
          this.lexed.interpolationEnds.set(level.opensAt, this.index);
          if (!awaiting.length) return true;
        } else if (character === '"' || character === "`") {
          awaiting.push({ closer: character, opensAt: this.index, braces: 0 });
        } else if (character === "{") {
          level.braces++;
        } else if (character === "}") {
          level.braces--;
        }
        this.advance();
      } else if (character === level.closer) {
        awaiting.pop();
        this.advance();
      } else if (this.startsWith("${")) {
        awaiting.push({ closer: "}", opensAt: this.index, braces: 0 });
        this.advance(2);
      } else {
        const next = this.char(1);
        const escapes = character === "\\" && (level.closer === '"' || next === level.closer || next === "$");
        this.advance(escapes && next !== "\n" ? 2 : 1);
      }
    }
    return false;
  }

  private number(from: Mark): void {
    let written = this.digitRun();
    if (this.char() === "." && isDigit(this.char(1))) {
      this.advance();
      written += `.${this.digitRun()}`;
    }
    const digitsEnd = this.index;
    this.literal(from, written);
    const misplaced = misplacedSeparatorAt(written);
    if (misplaced >= 0) {
      const fixed = separated(written) + this.source.slice(digitsEnd, this.index);
      const message = `a \`_\` may appear only between two digits — write ${quoted(fixed)}`;
      this.report("syntax", message, this.markAt(from.start + misplaced));
    }
  }

  /** A number's token, its digits as `written`; what follows it is the parser's to read, a unit among it (SPEC §2.5). */
  private literal(from: Mark, written: string): void {
    const text = written.replaceAll("_", "");
    const value = Number(text);
    const integer = written.includes(".") ? undefined : { text, significantDigits: significantDigits(text) };
    const refused = this.refusedNotation(written, from);
    this.emit(
      { kind: "number", text: refused ? this.source.slice(from.start, this.index) : written, value, integer },
      from,
    );
  }

  private digitRun(): string {
    let run = "";
    while (isDigit(this.char()) || this.char() === "_") {
      run += this.char();
      this.advance();
    }
    return run;
  }

  /** `1e5` and `0x1F` are refused, and read to their end. */
  private refusedNotation(written: string, from: Mark): boolean {
    const [first, second, third] = [this.char(), this.char(1), this.char(2)];
    const exponent =
      (first === "e" || first === "E") && (isDigit(second) || ((second === "+" || second === "-") && isDigit(third)));
    const radix =
      written === "0" &&
      (first === "x" ||
        first === "X" ||
        ((first === "b" || first === "B") && /[01]/.test(second)) ||
        ((first === "o" || first === "O") && /[0-7]/.test(second)));
    if (!exponent && !radix) return false;
    this.advance(exponent && !isDigit(second) ? 2 : 1);
    if (exponent) while (isDigit(this.char())) this.advance();
    const notation = this.source.slice(from.start, this.index);
    while (!this.atEnd() && continuesName(this.codePoint()) && this.codePoint() !== UNIT_DOT) {
      this.advance(this.codePoint().length);
    }
    const shown = exponent ? notation : this.source.slice(from.start, this.index);
    const message = exponent
      ? `${quoted(shown)} is exponent notation — write the number out in full`
      : `${quoted(shown)} is ${RADIX_NAMES[first.toLowerCase()]} notation — write the number in decimal`;
    this.report("syntax", message, from, { end: from.start + shown.length });
    return true;
  }

  private superscript(from: Mark): void {
    const { negative, digits } = this.superscriptDigits();
    if (!digits) {
      this.report("syntax", "`⁻` has no superscript digit after it — write a power as `10⁻³`", from, {
        end: this.index,
      });
      return;
    }
    const text = (negative ? "-" : "") + digits.replace(/^0+(?=\d)/, "");
    this.emit(
      {
        kind: "superscript",
        text: this.source.slice(from.start, this.index),
        value: Number(text),
        integer: { text, significantDigits: significantDigits(text) },
      },
      from,
    );
  }

  private superscriptDigits(): { negative: boolean; digits: string } {
    const negative = this.char() === SUPERSCRIPT_MINUS;
    if (negative) this.advance();
    let digits = "";
    while (SUPERSCRIPT_DIGITS.has(this.char())) {
      digits += String(SUPERSCRIPT_DIGITS.get(this.char()));
      this.advance();
    }
    return { negative, digits };
  }

  private name(): string {
    const start = this.index;
    for (;;) {
      const character = this.codePoint();
      if (!character || !(this.index > start ? continuesName(character) : isNameStart(character))) break;
      this.advance(character.length);
    }
    return foldName(this.source.slice(start, this.index));
  }

  private nameOrTagged(from: Mark): void {
    const name = this.name();
    if (this.char() !== "`") {
      this.emit({ kind: "name", text: name }, from);
      return;
    }
    const opening = this.mark();
    this.advance();
    const { text, segments } = this.taggedPayload(from);
    const payloadSpan = { start: opening.start, end: this.index, line: opening.line, column: opening.column };
    this.emitText({ kind: "tagged", tag: name, payloadSpan }, text, segments, from);
  }

  private untaggedLiteral(from: Mark): void {
    this.report(
      "unexpected-character",
      `this payload has no tag — write ${listed(
        TAGS.map((tag) => quoted(`${tag}\`…\``)),
        { last: " or " },
      )}`,
      from,
    );
    this.advance();
    this.taggedPayload(from);
    this.emit({ kind: "refused", text: this.source.slice(from.start, this.index) }, from);
  }

  private taggedPayload(from: Mark): { text: string; segments: Segment[] } {
    const segments: Segment[] = [];
    let text = "";
    let closed = false;
    while (!this.atEnd()) {
      const character = this.char();
      if (character === "`") {
        this.advance();
        closed = true;
        break;
      }
      if (character === "\r" && this.char(1) === "\n") {
        this.advance();
      } else if (character === "\\") {
        text += this.taggedEscape();
      } else if (this.startsWith("${")) {
        const interpolation = this.interpolation();
        if (interpolation === "unclosed") return { text: literalText(segments, text), segments: [] };
        if (text) segments.push(text);
        text = "";
        segments.push(interpolation);
      } else {
        text += character;
        this.advance();
      }
    }
    if (!closed) this.report("unterminated-string", "this tagged literal is never closed", from, { end: this.index });
    return { text, segments };
  }

  /** In a tagged literal only `` \` `` and `\${` escape; any other backslash is the payload's. */
  private taggedEscape(): string {
    if (this.char(1) === "`") {
      this.advance(2);
      return "`";
    }
    if (this.char(1) === "$" && this.char(2) === "{") {
      this.advance(3);
      return "${";
    }
    this.advance();
    return "\\";
  }

  private punctuation(from: Mark): void {
    const punctuation = PUNCTUATION.get(this.char())?.find((written) => this.startsWith(written));
    if (punctuation) {
      this.advance(punctuation.length);
      this.emit({ kind: punctuation, text: punctuation }, from);
      return;
    }
    const character = this.codePoint();
    if (BIDI.test(character)) this.report("bidi-control", bidiMessage(character), from);
    else this.report("unexpected-character", meaninglessCharacter(character), from);
    this.advance(character.length);
  }
}

/** What a character no name holds says: how to put it right where that is known. */
function meaninglessCharacter(character: string): string {
  if (character === BYTE_ORDER_MARK) return "U+FEFF has a meaning only at the start of a text — delete it";
  if (isSpaceOrLineEnd(character)) {
    return `${codePointName(character)} is a space treadle does not read — write a plain space`;
  }
  if (hasNoVisibleForm(character)) return `${codePointName(character)} has no meaning here — delete it`;
  return `${characterText(character)} has no meaning here`;
}

/** A multiline string's text: its first line break dropped, and a closer's own line, break and indentation, taken from every line (SPEC §2.5). */
function stripMargin(raw: string): string {
  const text = raw.replaceAll("\r\n", "\n");
  const body = text.startsWith("\n") ? text.slice(1) : text;
  const lastBreak = text.lastIndexOf("\n");
  const indentation = text.slice(lastBreak + 1);
  if (lastBreak < 0 || !/^[ \t]*$/.test(indentation)) return body;
  if (lastBreak === 0) return "";
  return body
    .slice(0, body.length - indentation.length - 1)
    .split("\n")
    .map((line) => (indentation && line.startsWith(indentation) ? line.slice(indentation.length) : line))
    .join("\n");
}
