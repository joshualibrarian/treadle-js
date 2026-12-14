import type { Document, Entry, Expr } from "./ast.ts";
import { BYTE_ORDER_MARK, WHITESPACE } from "./characters.ts";
import { firstIndexAtOrAfter, pushAll } from "./collections.ts";
import { displayWidth } from "./display-width.ts";
import type { TreadleError } from "./errors.ts";
import { LexedSource, lexIn, lexInterpolation, type Token, type TokenKind } from "./lexer.ts";
import { parse } from "./parser.ts";
import type { Span } from "./source.ts";
import { children, expressionsOf } from "./syntax.ts";
import { matchBrackets } from "./token-cursor.ts";
import { codePointEscape } from "./unicode-escape.ts";

/** A fragment formatted: its text, present only where it parsed cleanly, and its syntax errors and its patterns' refusals. */
export interface Formatted {
  readonly text?: string;
  readonly errors: readonly TreadleError[];
}

/** The fragment in treadle's one layout; one with a syntax error, or a pattern written whole that is refused, is left alone, and only its errors come back. */
export function format(source: string): Formatted {
  const document = parse(source);
  if (document.errors.length) return { errors: document.errors };
  return { text: new Printer(source, document).print(), errors: [] };
}

const INDENT = 2;

function withoutTrailingWhitespace(text: string): string {
  let end = text.length;
  while (end > 0 && WHITESPACE.has(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** What a token does where the tree puts it, when its kind alone does not say how it is spaced. */
type Role = "prefix" | "suffix" | "ternary" | "call" | "index" | "variables" | "sequence" | "unit" | "spacedUnit";

const WRITTEN_AGAINST_WHAT_FOLLOWS: ReadonlySet<TokenKind> = new Set(["#", "@", "~", "$", "...", ".", ".."]);
const WRITTEN_AGAINST_WHAT_PRECEDES: ReadonlySet<TokenKind> = new Set([".", "..", "superscript"]);
/** The operators an author may write tight, as in `1/3` and `2^100`: tight on both sides, they stay so. */
const TIGHT_BY_CHOICE: ReadonlySet<TokenKind> = new Set(["/", "^"]);

interface Line {
  indent: number;
  text: string;
  /** Its trailing comment, whose further lines, if any, continue it in its column. */
  comment?: string;
}

type TriviaLine = { kind: "comment"; text: string } | { kind: "blank" };

const BLANK: TriviaLine = { kind: "blank" };

/** What comes between two tokens besides whitespace: comments, and the author's line breaks. */
interface Trivia {
  /** A comment on the line the gap begins on, after code, and the comment lines directly below it, in its column. */
  trailing?: string;
  lines: TriviaLine[];
  breaks: boolean;
}

interface PrintedEntry {
  key?: Line[];
  value: Line[];
  /** Whether it is a function, whose value aligns after the run's other function heads, not its keys. */
  isFunction: boolean;
}

interface Row {
  kind: "row";
  entries: PrintedEntry[];
  comment?: string;
}

type Item = Row | TriviaLine;

interface Layout {
  items: Item[];
  openerComment?: string;
  breaks: boolean;
}

interface TokenRange {
  first: number;
  last: number;
}

interface OneLineRow {
  key?: string;
  value: string;
  isFunction: boolean;
  comment?: string;
}

/** Prints a parsed fragment's tokens as written, deciding only the space, line breaks and separators between them. */
class Printer {
  private readonly lexed: LexedSource;
  private readonly tokens: Token[];
  private readonly closerAt: Int32Array;
  private readonly roles = new Map<number, Role>();
  private readonly entries = new Map<number, Entry>();
  private readonly writtenTight: ReadonlySet<number>;

  constructor(
    private readonly source: string,
    document: Document,
  ) {
    this.lexed = new LexedSource(source);
    this.tokens = lexIn(this.lexed).tokens.filter((token) => token.kind !== "newline" && token.kind !== "eof");
    this.closerAt = matchBrackets(this.tokens).closerAt;
    this.writtenTight = tightOperators(this.tokens);
    this.noteRoles(document);
  }

  print(): string {
    const text = render(layoutRows(this.layout(-1, this.tokens.length).items));
    const mark = this.source.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : "";
    return text ? `${mark}${text}\n` : mark;
  }

  /** Reads off the tree what each token of ambiguous spacing does, and which entry begins at which token. */
  private noteRoles(document: Document): void {
    const entries: Entry[] = [...document.entries];
    const expressions: Expr[] = [];
    for (;;) {
      const entry = entries.pop();
      if (entry) {
        this.noteEntry(entry);
        pushAll(expressions, expressionsOf(entry));
        continue;
      }
      const expression = expressions.pop();
      if (!expression) return;
      this.noteExpression(expression);
      if (expression.kind === "struct" || expression.kind === "sequence") {
        pushAll(entries, expression.entries);
      } else if (expression.kind !== "interpolation" && expression.kind !== "tagged") {
        pushAll(expressions, children(expression));
      }
    }
  }

  private noteEntry(entry: Entry): void {
    this.entries.set(entry.span.start, entry);
    if (entry.kind === "keyRule" && entry.predicate.kind === "excluding") this.roles.set(entry.span.start, "prefix");
    if (entry.kind === "for" && entry.variables.length === 2) this.noteAfter(entry.span.start, 2, ",", "variables");
  }

  private noteExpression(expression: Expr): void {
    switch (expression.kind) {
      case "each":
        if (expression.variables.length === 2) this.noteAfter(expression.span.start, 2, ",", "variables");
        return;
      case "unary":
      case "defaultMark":
        this.roles.set(expression.span.start, "prefix");
        return;
      case "sequence":
        this.roles.set(expression.span.start, "sequence");
        return;
      case "range":
        // A range open at an end writes its `..` against its one bound alone: `0.. & ..5`.
        if (!expression.low) this.roles.set(expression.span.start, "prefix");
        else if (!expression.high) this.noteAfter(expression.low.span.end, 0, "..", "suffix");
        return;
      case "conditional":
        this.noteAfter(expression.condition.span.end, 0, "?", "ternary");
        this.noteAfter(expression.ifTrue.span.end, 0, ":", "ternary");
        return;
      case "call":
        this.noteAfter(expression.base.span.end, 0, "(", "call");
        return;
      case "index":
        this.noteAfter(expression.base.span.end, 0, "[", "index");
        return;
      case "function":
        this.noteAfter(expression.span.start, 1, "(", "call");
        return;
      case "quantity":
        this.noteUnit(expression.unitSpan, expression.numberSpan.end === expression.unitSpan.start);
        return;
    }
  }

  /** A unit's tokens are written as one word, against its number where the author wrote it so (SPEC §2.5). */
  private noteUnit(unit: Span, glued: boolean): void {
    const first = this.indexFrom(unit.start);
    for (let index = first; index < this.indexFrom(unit.end); index++) {
      this.roles.set(this.tokens[index]!.start, index === first && !glued ? "spacedUnit" : "unit");
    }
  }

  /** Gives `role` to the token `count` after the first at or after `start`, where it is a `kind`. */
  private noteAfter(start: number, count: number, kind: TokenKind, role: Role): void {
    const token = this.tokens[this.indexFrom(start) + count];
    if (token?.kind === kind) this.roles.set(token.start, role);
  }

  private indexFrom(offset: number): number {
    return firstIndexAtOrAfter(this.tokens.length, (index) => this.tokens[index]!.start < offset);
  }

  /** A container's entries in the author's rows, with its comments and blank lines; the root is between -1 and the token count. */
  private layout(opener: number, closer: number): Layout {
    const from = opener < 0 ? 0 : this.tokens[opener]!.end;
    const to = closer < this.tokens.length ? this.tokens[closer]!.start : this.source.length;
    const items: Item[] = [];
    let openerComment: string | undefined;
    let breaks = false;
    let row: Row | undefined;
    const takeGap = (gap: Trivia): void => {
      if (gap.trailing !== undefined && row) row.comment = gap.trailing;
      else if (gap.trailing !== undefined) openerComment = gap.trailing;
      pushAll(items, gap.lines);
      breaks ||= gap.breaks;
    };
    let previousEnd = from;
    for (const { first, last } of this.entriesIn(opener + 1, closer)) {
      const gap = this.trivia(previousEnd, this.tokens[first]!.start);
      takeGap(gap);
      const body = this.docsInto(items, first);
      const entry = this.entry(body, last);
      const documented = body > first;
      if (row && !gap.breaks && !documented) {
        row.entries.push(entry);
      } else {
        row = { kind: "row", entries: [entry] };
        items.push(row);
      }
      breaks ||= documented;
      previousEnd = this.tokens[last]!.end;
    }
    takeGap(this.trivia(previousEnd, to));
    const empty = openerComment === undefined && items.every((item) => item.kind === "blank");
    return { items, openerComment, breaks: breaks && !empty };
  }

  /** Each entry's first and last token: entries part at commas, and at line breaks but those after a doc comment. */
  private entriesIn(first: number, end: number): TokenRange[] {
    const entries: TokenRange[] = [];
    let afterSeparator = true;
    let previous = -1;
    for (let child = first; child < end; child = this.after(child)) {
      const token = this.tokens[child]!;
      const separates = token.kind === "," && this.roles.get(token.start) !== "variables";
      if (!separates) {
        const lineBreak =
          previous >= 0 && this.tokens[previous]!.kind !== "docComment" && this.breaksBetween(previous, child);
        if (afterSeparator || lineBreak) entries.push({ first: child, last: child });
        entries.at(-1)!.last = this.lastOf(child);
      }
      afterSeparator = separates;
      previous = this.lastOf(child);
    }
    return entries;
  }

  /** Moves an entry's doc comments into `items`, the last directly above it, and answers where the entry itself begins. */
  private docsInto(items: Item[], first: number): number {
    let index = first;
    while (this.tokens[index]!.kind === "docComment") {
      items.push({ kind: "comment", text: this.text(index) });
      const next = this.tokens[index + 1]!;
      const between = this.trivia(this.tokens[index]!.end, next.start).lines;
      pushAll(items, next.kind === "docComment" ? between : between.filter((line) => line.kind === "comment"));
      index++;
    }
    return index;
  }

  private entry(first: number, last: number): PrintedEntry {
    const entry = this.entries.get(this.tokens[first]!.start);
    const separator = entry && hasKey(entry) ? this.keySeparator(first, last) : undefined;
    if (separator === undefined) return { value: this.printed(first, last + 1), isFunction: false };
    return {
      key: this.printed(first, separator + 1),
      value: this.printed(separator + 1, last + 1),
      isFunction: entry?.kind === "field" && entry.value.kind === "function",
    };
  }

  private keySeparator(first: number, last: number): number | undefined {
    for (let child = first; child <= last; child = this.after(child)) {
      const kind = this.tokens[child]!.kind;
      if (kind === ":" || kind === "=") return child;
    }
    return undefined;
  }

  private printed(first: number, end: number): Line[] {
    const lines: Line[] = [{ indent: 0, text: "" }];
    this.printChildren(lines, first, end);
    return lines;
  }

  /** Prints the children from `first` up to `end` onto `lines`, after the token `previous` where there is one. */
  private printChildren(lines: Line[], first: number, end: number, previous?: number): void {
    for (let child = first; child < end; child = this.after(child)) {
      if (previous !== undefined) this.separate(lines, previous, child);
      this.append(lines, child);
      previous = this.lastOf(child);
    }
  }

  /** A space where the two tokens take one; where the author broke the line, the break, and any comment, kept. */
  private separate(lines: Line[], previous: number, next: number): void {
    const gap = this.trivia(this.tokens[previous]!.end, this.tokens[next]!.start);
    if (gap.breaks) this.breakLine(lines, gap, INDENT);
    else if (this.spaced(this.tokens[previous]!, this.tokens[next]!)) lines.at(-1)!.text += " ";
  }

  private breakLine(lines: Line[], gap: Trivia, indent: number): void {
    if (gap.trailing !== undefined) lines.at(-1)!.comment = gap.trailing;
    for (const line of gap.lines) if (line.kind === "comment") lines.push({ indent, text: line.text });
    lines.push({ indent, text: "" });
  }

  private append(lines: Line[], child: number): void {
    const token = this.tokens[child]!;
    if (this.closerAt[child]! < 0) lines.at(-1)!.text += this.text(child);
    else appendBlock(lines, this.opensContainer(token) ? this.container(child) : this.inlineGroup(child));
  }

  private opensContainer(token: Token): boolean {
    return token.kind === "{" || (token.kind === "[" && this.roles.get(token.start) !== "index");
  }

  /** A struct, list or sequence: on one line as written, or else its rows, each a level in. */
  private container(opener: number): Line[] {
    const closer = this.closerAt[opener]!;
    const { items, openerComment, breaks } = this.layout(opener, closer);
    const open = this.text(opener);
    const close = this.text(closer);
    if (breaks) {
      return [
        { indent: 0, text: open, comment: openerComment },
        ...shifted(layoutRows(items), INDENT),
        { indent: 0, text: close },
      ];
    }
    const row = items.find((item) => item.kind === "row");
    const inside = row && this.holdsEntries(this.tokens[opener]!) ? " " : "";
    const lines: Line[] = [{ indent: 0, text: open + inside }];
    appendBlock(lines, joinedEntries(row?.entries ?? []));
    lines.at(-1)!.text += inside + close;
    return lines;
  }

  /** Parentheses, or an index's brackets, where a line break is whitespace: the author's breaks kept, a level in. */
  private inlineGroup(opener: number): Line[] {
    const closer = this.closerAt[opener]!;
    const lines: Line[] = [{ indent: 0, text: this.text(opener) }];
    this.printChildren(lines, opener + 1, closer, opener);
    const gap = this.trivia(this.tokens[closer - 1]!.end, this.tokens[closer]!.start);
    const holdsSomething = closer > opener + 1 || gap.trailing !== undefined || gap.lines.length > 0;
    if (gap.breaks && holdsSomething) this.breakLine(lines, gap, 0);
    lines.at(-1)!.text += this.text(closer);
    return lines;
  }

  /** Whether the bracket opens a struct or a sequence, whose entries are spaced from their brackets. */
  private holdsEntries(opener: Token): boolean {
    return opener.kind === "{" || this.roles.get(opener.start) === "sequence";
  }

  private spaced(left: Token, right: Token): boolean {
    if (right.kind === ",") return false;
    if (left.kind === ",") return true;
    if (left.kind === "(" || left.kind === "[") return false;
    if (this.writtenTight.has(left.start) || this.writtenTight.has(right.start)) return false;
    return !this.writtenAgainstWhatFollows(left) && !this.writtenAgainstWhatPrecedes(right);
  }

  private writtenAgainstWhatFollows(token: Token): boolean {
    const role = this.roles.get(token.start);
    if (role === "suffix" || role === "unit" || role === "spacedUnit") return false;
    return (
      WRITTEN_AGAINST_WHAT_FOLLOWS.has(token.kind) || role === "prefix" || (token.kind === "?" && role !== "ternary")
    );
  }

  private writtenAgainstWhatPrecedes(token: Token): boolean {
    const role = this.roles.get(token.start);
    if (role === "unit" || role === "spacedUnit") return role === "unit";
    if (token.kind === ":" || token.kind === "?") return role !== "ternary";
    if (role === "prefix") return false;
    return WRITTEN_AGAINST_WHAT_PRECEDES.has(token.kind) || role === "call" || role === "index" || role === "suffix";
  }

  /** The comments and line breaks between `from` and `to`, where only whitespace, comments and commas are. */
  private trivia(from: number, to: number): Trivia {
    // Only the root's first gap begins at 0, and it follows no code.
    const followsCode = from > 0;
    const lines: TriviaLine[] = [];
    let trailing: string | undefined;
    let continuedAt: number | undefined;
    let breaks = false;
    let newlines = 0;
    for (let at = from; at < to; at++) {
      if (this.source[at] === "\n") {
        breaks = true;
        newlines++;
      } else if (this.source.startsWith("//", at)) {
        let end = at;
        while (end < to && this.source[end] !== "\n") end++;
        const text = withoutTrailingWhitespace(this.source.slice(at, end));
        if (followsCode && !breaks) {
          trailing = text;
          continuedAt = this.columnOf(at);
        } else if (newlines === 1 && continuedAt === this.columnOf(at)) {
          trailing += `\n${text}`;
        } else {
          continuedAt = undefined;
          if (newlines > 1) lines.push(BLANK);
          lines.push({ kind: "comment", text });
        }
        newlines = 0;
        at = end - 1;
      }
    }
    if (newlines > 1) lines.push(BLANK);
    return { trailing, lines, breaks };
  }

  /** The column `offset` is in, as the author sees it. */
  private columnOf(offset: number): number {
    const lineStart = this.source.lastIndexOf("\n", offset - 1) + 1;
    return displayWidth(this.source.slice(lineStart, offset));
  }

  private breaksBetween(previous: number, next: number): boolean {
    for (let at = this.tokens[previous]!.end; at < this.tokens[next]!.start; at++) {
      if (this.source[at] === "\n") return true;
    }
    return false;
  }

  /** A token as written: a line end inside it as `\n`, and a string's escapes in treadle's form. */
  private text(index: number): string {
    const token = this.tokens[index]!;
    if (token.kind === "docComment") return withoutTrailingWhitespace(this.source.slice(token.start, token.end));
    return respelled(this.lexed, token).replaceAll("\r\n", "\n");
  }

  private lastOf(child: number): number {
    const closer = this.closerAt[child]!;
    return closer < 0 ? child : closer;
  }

  private after(child: number): number {
    return this.lastOf(child) + 1;
  }
}

/** Where each `/` or `^` written tight on both sides starts. */
function tightOperators(tokens: readonly Token[]): Set<number> {
  const starts = new Set<number>();
  tokens.forEach((token, index) => {
    const touching = tokens[index - 1]?.end === token.start && tokens[index + 1]?.start === token.end;
    if (TIGHT_BY_CHOICE.has(token.kind) && touching) starts.add(token.start);
  });
  return starts;
}

/** Whether an entry is written with a key and its value: a field, a declaration, a rule. */
const hasKey = (entry: Entry): boolean => entry.kind !== "use" && entry.kind !== "for" && entry.kind !== "if";

/** A container's rows at its own indentation, each run of one-line rows aligned. */
function layoutRows(items: readonly Item[]): Line[] {
  const lines: Line[] = [];
  let run: OneLineRow[] = [];
  const endRun = (): void => {
    pushAll(lines, alignedRun(run));
    run = [];
  };
  for (const item of withoutStrayBlanks(items)) {
    const oneLine = item.kind === "row" ? asOneLine(item) : undefined;
    if (oneLine) {
      run.push(oneLine);
      continue;
    }
    endRun();
    if (item.kind === "row") pushAll(lines, rowLines(item));
    else lines.push({ indent: 0, text: item.kind === "comment" ? item.text : "" });
  }
  endRun();
  return lines;
}

/** At most one blank line in a row, and none just inside the container. */
function withoutStrayBlanks(items: readonly Item[]): Item[] {
  const kept: Item[] = [];
  for (const item of items) {
    if (item.kind !== "blank" || (kept.length > 0 && kept.at(-1)!.kind !== "blank")) kept.push(item);
  }
  if (kept.at(-1)?.kind === "blank") kept.pop();
  return kept;
}

function asOneLine({ entries, comment }: Row): OneLineRow | undefined {
  const [entry, ...others] = entries;
  if (!entry || others.length || !isOneLine(entry.value) || (entry.key && !isOneLine(entry.key))) return undefined;
  const key = entry.key?.[0]?.text;
  return { key, value: entry.value[0]!.text, isFunction: entry.isFunction, comment };
}

const isOneLine = (lines: readonly Line[]): boolean => lines.length === 1 && !lines[0]!.text.includes("\n");

/** A run's values one space after its longest key, or its longest function head for a function; its comments two spaces after the longest line that has one. */
function alignedRun(run: readonly OneLineRow[]): Line[] {
  const widestKey = ({ functions }: { functions: boolean }): number =>
    run.reduce(
      (widest, { key, isFunction }) =>
        key !== undefined && isFunction === functions ? Math.max(widest, displayWidth(key)) : widest,
      0,
    );
  const keyWidth = widestKey({ functions: false });
  const headWidth = widestKey({ functions: true });
  const texts = run.map(({ key, value, isFunction }) =>
    key === undefined
      ? value
      : `${key}${" ".repeat((isFunction ? headWidth : keyWidth) - displayWidth(key) + 1)}${value}`,
  );
  const commentColumn = texts.reduce(
    (widest, text, place) => (run[place]!.comment === undefined ? widest : Math.max(widest, displayWidth(text))),
    0,
  );
  return run.map(({ comment }, place) => {
    const text = texts[place]!;
    return comment === undefined
      ? { indent: 0, text }
      : { indent: 0, text: `${text}${" ".repeat(commentColumn - displayWidth(text))}`, comment };
  });
}

function rowLines(row: Row): Line[] {
  const lines = joinedEntries(row.entries);
  if (row.comment !== undefined) lines.at(-1)!.comment = row.comment;
  return lines;
}

/** Entries on one line, joined by `, `. */
function joinedEntries(entries: readonly PrintedEntry[]): Line[] {
  const lines: Line[] = [{ indent: 0, text: "" }];
  entries.forEach(({ key, value }, place) => {
    if (place > 0) lines.at(-1)!.text += ", ";
    if (key) {
      appendBlock(lines, key);
      lines.at(-1)!.text += " ";
    }
    appendBlock(lines, value);
  });
  return lines;
}

/** Continues the last of `lines` with the first of `block`, and the rest of `block` follows, indented from there. */
function appendBlock(lines: Line[], block: readonly Line[]): void {
  const last = lines.at(-1)!;
  const [first, ...rest] = block;
  if (!first) return;
  last.text += first.text;
  if (first.comment !== undefined) last.comment = first.comment;
  for (const line of rest) lines.push({ ...line, indent: line.indent + last.indent });
}

const shifted = (lines: readonly Line[], by: number): Line[] =>
  lines.map((line) => ({ ...line, indent: line.indent + by }));

function render(lines: readonly Line[]): string {
  return lines
    .map(({ indent, text, comment }) => {
      const margin = " ".repeat(indent);
      if (comment === undefined) return text && margin + text;
      const code = text ? `${margin}${text}  ` : margin;
      return code + comment.replaceAll("\n", `\n${" ".repeat(displayWidth(code))}`);
    })
    .join("\n");
}

/** A token as written, each string in it, an interpolation's included, with JSON's `\uXXXX` escapes as treadle's `\u{X…}` (SPEC §2.5). */
function respelled(lexed: LexedSource, token: Token): string {
  if (token.kind !== "string" && token.kind !== "tagged") return lexed.text.slice(token.start, token.end);
  const written = (from: number, to: number): string =>
    token.kind === "string" ? withBracedEscapes(lexed.text.slice(from, to)) : lexed.text.slice(from, to);
  let text = "";
  let from = token.start;
  for (const segment of token.segments ?? []) {
    if (typeof segment === "string") continue;
    text += written(from, segment.start);
    let inside = segment.start;
    for (const inner of lexInterpolation(lexed, segment).tokens) {
      text += lexed.text.slice(inside, inner.start) + respelled(lexed, inner);
      inside = inner.end;
    }
    from = segment.end;
  }
  return text + written(from, token.end);
}

/** `text`, a string's as written, each `\uXXXX` escape, or pair of them, written `\u{X…}`: upper-case, with no leading zeros. */
function withBracedEscapes(text: string): string {
  let written = "";
  let from = 0;
  for (let at = text.indexOf("\\"); at >= 0; at = text.indexOf("\\", at)) {
    const jsonEscape = text[at + 1] === "u" && text[at + 2] !== "{" ? codePointEscape(text, at + 2) : undefined;
    if (jsonEscape === undefined || "problem" in jsonEscape) {
      at += 2;
      continue;
    }
    written += `${text.slice(from, at)}\\u{${jsonEscape.codePoint.toString(16).toUpperCase()}}`;
    at += 2 + jsonEscape.length;
    from = at;
  }
  return written + text.slice(from);
}
