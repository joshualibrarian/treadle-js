import {
  type AxisEntry,
  type BinaryOperator,
  type ComputedField,
  type ContractEntry,
  type Document,
  type Entry,
  type Expr,
  type ExprOf,
  type Field,
  type ForEntry,
  type IfEntry,
  type IntegerLiteral,
  isPrimitiveType,
  type KeyRuleEntry,
  RESERVED_NAMES,
  type RequirementEntry,
  type UseEntry,
  ungrouped,
} from "./ast.ts";
import { type Budgets, budgetsOf } from "./budgets.ts";
import { foldName, isIdentifier, UNIT_DOT } from "./characters.ts";
import { exactly } from "./collections.ts";
import { EntryErrors, MALFORMING_CODES } from "./entry-errors.ts";
import type { ErrorCode } from "./errors.ts";
import { isStackOverflow, nestedTooDeep } from "./host-stack.ts";
import { LexedSource, lex, lexIn, lexInterpolation, type Segment, type Token, type TokenKind } from "./lexer.ts";
import { clipped, counted, keyText, quoted, resemblance, stringText, writtenText } from "./message-text.ts";
import { type Span, through } from "./source.ts";
import { patternRefusals, sigilOf } from "./syntax.ts";
import { isCloser, TokenCursor } from "./token-cursor.ts";
import { singleUnitName, type UnitTerm, unitText } from "./unit-text.ts";
import { PARSE_TREE_FORMAT } from "./version.ts";

type ChainOperator = "&" | "|";

const BRACES_AROUND_FRAGMENT = " — drop the braces around the whole fragment";
const CONTINUE_EXPRESSION = " — to continue the expression above, wrap it in `( )`";
const BINDING_POWER: Readonly<Record<BinaryOperator | ChainOperator | "..", number>> = {
  "|": 1,
  "&": 2,
  "||": 3,
  "&&": 4,
  "==": 5,
  "!=": 5,
  "<": 6,
  ">": 6,
  "<=": 6,
  ">=": 6,
  "..": 7,
  "+": 8,
  "-": 8,
  "*": 9,
  "/": 9,
  "%": 9,
  "^": 11,
};
/** What may follow a dot: a name, or one quoted, as a key may be (SPEC §2.3). */
const NAMES_AFTER_A_DOT: ReadonlySet<TokenKind> = new Set(["name", "string", "multilineString"]);
const PREFIX_BINDING_POWER = 10;

const isChainOperator = (kind: TokenKind): kind is ChainOperator => kind === "&" || kind === "|";

const isBinaryOperator = (kind: TokenKind): kind is BinaryOperator | ".." =>
  !isChainOperator(kind) && Object.hasOwn(BINDING_POWER, kind);

/** Whether `kind` joins an operand to the one before it, the ternary's `?` and `:` included. */
const isInfixOperator = (kind: TokenKind): boolean =>
  Object.hasOwn(BINDING_POWER, kind) || kind === "?" || kind === ":";

const isDefaultMark = (expression: Expr): boolean => expression.kind === "defaultMark";

/** Whether `operator` binds as tightly as `..` or more: an operand of it begins with neither a sign nor a `..` (SPEC §2.6). */
const bindsAsRangeOrTighter = (operator: TokenKind): boolean =>
  Object.hasOwn(BINDING_POWER, operator) && BINDING_POWER[operator as BinaryOperator] >= BINDING_POWER[".."];

const ROOT_DECLARATIONS = {
  axis: { sigil: "~", what: "an axis", owner: "an axis", names: "axis" },
  contract: { sigil: "$", what: "a contract", owner: "an oracle", names: "contract" },
} as const;

/** What holds the entries being read: a template written in `[ ]` holds what a sequence and a template both hold (SPEC §2.4, §7.2). */
type Container = "root" | "struct" | "sequence" | "template" | "sequenceTemplate";

const inSequence = (container: Container): boolean => container === "sequence" || container === "sequenceTemplate";

/** The forms of entry whose place in a container is judged, as SPEC Appendix A.2 names them. */
type Form = "conditional requirement" | "key rule" | "definition" | "annotation" | "function";

/** Why `container` cannot hold an entry of `form`; none where it may (SPEC Appendix A.2). */
function misplacement(form: Form, container: Container): string | undefined {
  switch (container) {
    case "root":
    case "struct":
      return undefined;
    case "sequence":
      return form === "key rule" || form === "annotation"
        ? undefined
        : `a sequence holds no ${form} — write it in a struct`;
    case "template":
      return form === "function"
        ? undefined
        : `a template holds no ${form} — only fields, functions, comprehensions and conditional entries`;
    case "sequenceTemplate":
      return `a sequence's template holds no ${form} — only fields, comprehensions and conditional entries`;
  }
}

/** A container's entries, and whether every entry it holds is malformed, which makes it ⊥ (SPEC §12.2). */
interface EntryList {
  readonly entries: Entry[];
  readonly everyEntryMalformed: boolean;
}

/** A field's name and its sigils, before its value. */
type NamedHead = Pick<Field, "kind" | "name" | "definition" | "annotation" | "keySpan">;

/** A field's key and its sigils, before its value. */
/** A path's last key, the rest of its entry to read, and the whole path as written. */
interface PathEnd {
  readonly key: NamedHead;
  readonly start: Span;
  readonly written: string;
}

/** Why a key after a dot names no field. */
interface KeyFault {
  readonly code: ErrorCode;
  readonly message: string;
  readonly at: Span;
}

type FieldHead = NamedHead | Pick<ComputedField, "kind" | "key" | "keySpan">;

/** How `parse` reads a fragment. */
export interface ParseOptions {
  /** The budgets of SPEC §11: a parse reads `depth`, and `patternProgram` for each pattern written whole. */
  readonly budgets?: Partial<Budgets>;
}

/** A fragment's tree, with its syntax errors and its whole patterns' refusals in the order of their places; a parse never throws. */
export function parse(source: string, { budgets = {} }: ParseOptions = {}): Document {
  const within = budgetsOf(budgets);
  const document = readDocument(source, within);
  const errors = [...document.errors, ...patternRefusals(document, source, within)];
  return { ...document, errors: errors.sort((first, second) => first.span.start - second.span.start) };
}

/** A fragment's tree and its syntax errors, as a load reads it: a pattern's refusal is the load's, where it reads the pattern. */
export function readDocument(source: string, budgets: Budgets): Document {
  const lexed = new LexedSource(source);
  const { depth } = budgets;
  const { tokens, ...said } = lexIn(lexed);
  return new Parser(lexed, tokens, new EntryErrors(said), { depth, reach: depth, deepest: 0 }).document();
}

/** How deep a parse may nest: the budget's `depth`, or less where the host's stack ran out first (`reach`); `deepest` is how deep the root entry has gone. */
interface DepthBudget {
  readonly depth: number;
  reach: number;
  deepest: number;
}

class Parser {
  private readonly cursor: TokenCursor;
  /** Why reading unwinds: an entry failed, and the rest of it is not read, or the text nests past the depth budget (SPEC §11, §12.2). */
  private unwindingFor?: "failure" | "depth";
  /** The fields a path's keys before its last write, its nesting (SPEC §2.3). */
  private readonly pathNestings = new WeakSet<Entry>();

  private readonly source: string;

  constructor(
    private readonly lexed: LexedSource,
    tokens: Token[],
    /** The entries being read, shared with the parser of each interpolation read inside them. */
    private readonly entryErrors: EntryErrors,
    private readonly depthBudget: DepthBudget,
    private depth = 0,
    /** Where the text ends, as a message names it: an interpolation's ends at its `}`. */
    private readonly end = "the end of the fragment",
  ) {
    this.source = lexed.text;
    this.cursor = new TokenCursor(tokens);
  }

  /** Whether reading unwinds past a fault too deep to read. */
  private get tooDeep(): boolean {
    return this.unwindingFor === "depth";
  }

  /** Whether the token at `index` closes a bracket opened before the current entry, which therefore ends there. */
  private closesEnclosingBracket(index: number): boolean {
    return (
      this.cursor.closesAt(index) &&
      this.cursor.tokenAt(this.cursor.partnerOf(index)).start < this.entryErrors.entryStart
    );
  }

  document(): Document {
    const { entries } = this.entries(["eof"], "root");
    return { entries, errors: this.entryErrors.said(), treeFormat: PARSE_TREE_FORMAT };
  }

  /** An interpolation's expression, its errors reported in the entry it is written in. */
  interpolatedExpression(): Expr {
    return this.nested(() => {
      const read = this.expression(0);
      if (!this.cursor.at("eof")) {
        this.error("syntax", `an interpolation holds one expression, and ${this.found()} follows it`);
      }
      return read;
    });
  }

  /** Whether the bracket at raw `index` closes a group that keys an entry: `(k): v`, `(k)?: v`, `(k) = v`, and a key rule's `[…]:` (SPEC §2.4). */
  private groupKeysAnEntry(index: number): boolean {
    const closer = this.cursor.partnerOf(index);
    if (closer < 0) return false;
    const after = this.cursor.visibleIndex(closer + 1);
    return startsKeyedEntry(this.cursor.kindAt(after), this.cursor.kindAt(this.cursor.visibleIndex(after + 1)));
  }

  private spanOf(token: Token): Span {
    return { start: token.start, end: token.end, line: token.line, column: token.column };
  }

  /** The text from `start` through the last token read, as a message shows it. */
  private writtenFrom(start: Span): string {
    const { end } = this.spanFrom(start);
    return writtenText(this.source.slice(start.start, end));
  }

  private spanFrom(start: Span): Span {
    const previous = this.cursor.tokenBefore() ?? this.cursor.current;
    return { start: start.start, end: previous.end, line: start.line, column: start.column };
  }

  /** Reports an error of the entry, placed at `span` and found at `foundAt`; one that malforms the entry stops reading it (SPEC §12.2). */
  private error(
    code: ErrorCode,
    message: string,
    span: Span = this.spanOf(this.cursor.peek()),
    { foundAt = span.start, malforming = MALFORMING_CODES.has(code) } = {},
  ): void {
    if (this.tooDeep) return;
    if (!malforming) {
      this.entryErrors.reportBeside({ code, message, span });
      return;
    }
    this.unwindingFor = "failure";
    this.entryErrors.report({ code, message: message + this.lookalikeAt(span), span }, foundAt);
  }

  /** What an error says of a lookalike in the name where it is placed, or else in the name just before it (SPEC §2.1). */
  private lookalikeAt(span: Span): string {
    const at = this.cursor.indexAt(span.start);
    for (const token of [this.cursor.tokenAt(at), this.cursor.tokenBefore(at)]) {
      const said = token?.kind === "name" ? resemblance(token.text) : "";
      if (said) return said;
    }
    return "";
  }

  private get unwinding(): boolean {
    return this.unwindingFor !== undefined;
  }

  private beginEntry(): void {
    this.entryErrors.begin(this.cursor.tokenBefore()?.end ?? 0);
  }

  /** Claims the lexer's refusals inside the entry, the first explaining it and later ones superseded, and answers whether it is malformed. */
  private endEntry(): boolean {
    return this.entryErrors.end(this.cursor.current.end);
  }

  private atEntryEnd(closers: readonly TokenKind[]): boolean {
    const kind = this.cursor.peek().kind;
    return kind === "newline" || kind === "," || kind === "eof" || closers.includes(kind);
  }

  /** Reads a root entry, and where the host's stack runs out reads it again within half the depth it reached. */
  private readWithinStack(readEntry: () => number): number {
    const budget = this.depthBudget;
    const start = this.cursor.position;
    const reported = this.entryErrors.count;
    budget.deepest = this.depth;
    this.entryErrors.beginRoot();
    try {
      for (;;) {
        try {
          return readEntry();
        } catch (thrown) {
          if (!isStackOverflow(thrown) || budget.deepest === this.depth) throw thrown;
          this.cursor.position = start;
          this.entryErrors.rewind(this.cursor.tokenBefore()?.end ?? 0, reported);
          this.unwindingFor = undefined;
          budget.reach = budget.deepest >> 1;
          budget.deepest = this.depth;
        }
      }
    } finally {
      budget.reach = budget.depth;
    }
  }

  /** The next token, where it is `kind`; else the fault, `wanted` named as missing before what is there. */
  private expect(kind: TokenKind, wanted = `a ${quoted(kind)}`): Token | null {
    return this.expectAhead(kind, wanted) ? this.cursor.next() : null;
  }

  /** The fault of an entry or an item followed by more than a separator. */
  private separatorMissing(): void {
    this.error("syntax", `a \`,\` or a line break is missing before ${this.found()}`);
  }

  /** Whether the next token is `kind`, which is left to read; else the fault, as `expect` says it. */
  private expectAhead(kind: TokenKind, wanted = `a ${quoted(kind)}`): boolean {
    if (this.cursor.at(kind)) return true;
    this.error("syntax", `${wanted} is missing before ${this.found()}`);
    return false;
  }

  /** A token as a message quotes it: a tagged literal as written, any other in backticks, a multiline string by its first line, where a line or the text ends. */
  private found(token: Token = this.cursor.peek()): string {
    switch (token.kind) {
      case "eof":
        return this.end;
      case "newline":
        return "the end of the line";
      case "tagged":
      case "refused":
        return writtenText(this.written(token));
      case "multilineString": {
        const [firstLine, ...rest] = this.written(token).split(/\r?\n/);
        const shown = writtenText(firstLine!);
        return quoted(rest.length && clipped(firstLine!) === firstLine ? `${shown}…` : shown);
      }
      default:
        return quoted(writtenText(this.written(token)));
    }
  }

  /** A token's text as the source writes it. */
  private written(token: Token): string {
    return this.source.slice(token.start, token.end);
  }

  /** A token that cannot start an entry, and how to put that right where it is known. */
  private cannotStartEntry(token: Token = this.cursor.peek()): string {
    const tail =
      token.kind === "{" && this.atFragmentStart()
        ? BRACES_AROUND_FRAGMENT
        : this.continuesAbove(token)
          ? CONTINUE_EXPRESSION
          : "";
    return `${this.found(token)} cannot start an entry${tail}`;
  }

  /** Whether `token`, an infix operator that begins a line, would continue the expression above. */
  private continuesAbove(token: Token): boolean {
    const lineStart = this.cursor.tokenBefore(this.cursor.nextIndex)?.kind === "newline";
    return lineStart && isInfixOperator(token.kind);
  }

  /** Skips to the entry's end: a separator outside the brackets it opens, or the closer of one around it. */
  private skipToEntryEnd(closers: readonly TokenKind[]): void {
    this.skipUntil((kind) => kind === "newline" || kind === "," || closers.includes(kind), {
      root: closers.includes("eof"),
    });
  }

  /** Skips the line after a dangling operator, the operand it meant, to its end or a closer (SPEC §12.2). */
  private skipNextLine(): void {
    if (this.cursor.current.kind !== "newline") return;
    this.cursor.position++;
    this.skipUntil((kind) => kind === "newline" || isCloser(kind), { root: false });
  }

  /** Skips to a token that `ends` outside the brackets it opens, or to a closer around it; a bracket left open takes the rest of the container (SPEC §12.2). */
  private skipUntil(ends: (kind: TokenKind) => boolean, { root }: { root: boolean }): void {
    let unclosed = false;
    for (;;) {
      const kind = this.cursor.kindAt(this.cursor.position);
      if (kind === "eof") return;
      if (isCloser(kind)) {
        if (!root && this.closesEnclosingBracket(this.cursor.position)) return;
        if (!unclosed && ends(kind)) return;
        this.cursor.position++;
      } else if (kind === "(" || kind === "[" || kind === "{") {
        const closer = this.cursor.partnerOf(this.cursor.position);
        if (closer < 0) unclosed = true;
        this.cursor.position = closer < 0 ? this.cursor.position + 1 : closer + 1;
      } else {
        if (!unclosed && ends(kind)) return;
        this.cursor.position++;
      }
    }
  }

  private entries(closers: TokenKind[], container: Container): EntryList {
    const entries: Entry[] = [];
    let malformed = 0;
    const markMalformed = (at: number): void => {
      malformed++;
      const entry = entries[at];
      // A malformed entry writes only its field's name, as ⊥, and its text binds nothing; a computed key names none (SPEC §12.2).
      if (entry?.kind === "field") {
        entries[at] = { ...entry, value: { kind: "error", span: entry.value.span }, malformed: true };
      } else if (entry) {
        entries.splice(at, 1);
      }
    };
    const readEntry = (): number => this.readEntry(closers, container, entries);
    const root = container === "root";
    this.separated(closers, root ? () => this.readWithinStack(readEntry) : readEntry, markMalformed, { root });
    const everyEntryMalformed = malformed > 0 && entries.every((entry) => entry.kind === "field" && entry.malformed);
    return { entries: exactly(entries), everyEntryMalformed };
  }

  /** A container literal, ⊥ itself where every entry it holds is malformed. */
  private literalOf(literal: ExprOf<"struct" | "sequence">, { everyEntryMalformed }: EntryList): Expr {
    return everyEntryMalformed ? { kind: "error", span: literal.span, entries: literal.entries } : literal;
  }

  /** Reads a container's entries or items, each malformed one's `read` given to `markMalformed`, and leaves the enclosing entry as it found it. */
  private separated<Read>(
    closers: readonly TokenKind[],
    readEntry: () => Read,
    markMalformed: (read: Read) => void,
    { root = false } = {},
  ): void {
    const outer = { entry: this.entryErrors.current, newlinesIgnored: this.cursor.newlinesIgnored };
    this.cursor.newlinesIgnored = 0;
    let last: { read: Read } | undefined;
    let begun = this.cursor.position;
    try {
      for (;;) {
        if (last !== undefined) {
          const tooDeepHere = this.tooDeep && root;
          if (this.tooDeep ? root : this.unwinding) this.skipFailedEntry(begun, closers);
          const stuck = this.cursor.position === begun && !this.tooDeep;
          const containerEnds = stuck && !root && this.closesEnclosingBracket(this.cursor.position);
          if (stuck && !containerEnds) this.cursor.next();
          if (this.endEntry() || tooDeepHere) markMalformed(last.read);
          if (containerEnds) return;
        }
        while (this.cursor.at("newline") || this.cursor.at(",")) this.cursor.next();
        if (closers.includes(this.cursor.peek().kind) || this.cursor.at("eof") || this.tooDeep) return;
        if (!root && this.cursor.closesAt(this.cursor.nextIndex)) return;
        this.beginEntry();
        begun = this.cursor.position;
        last = { read: readEntry() };
      }
    } finally {
      this.entryErrors.resume(outer.entry);
      this.cursor.newlinesIgnored = outer.newlinesIgnored;
    }
  }

  /** Skips a failed entry from where it began, its brackets counted, and on from where reading reached if further (SPEC §12.2). */
  private skipFailedEntry(begun: number, closers: readonly TokenKind[]): void {
    const reached = this.cursor.position;
    this.unwindingFor = undefined;
    this.cursor.position = begun;
    while (this.cursor.at("docComment") || this.cursor.at("newline")) this.cursor.next();
    this.skipToEntryEnd(closers);
    if (reached <= this.cursor.position) return;
    this.cursor.position = reached;
    this.skipToEntryEnd(closers);
  }

  /** Reads one entry into `entries`, and answers its index there, or -1. */
  private readEntry(closers: TokenKind[], container: Container, entries: Entry[]): number {
    const docSpan = this.spanOf(this.cursor.peek());
    const docs = this.docComment();
    if (docs !== undefined && (this.cursor.at("eof") || closers.includes(this.cursor.peek().kind))) {
      this.error("syntax", "a doc comment with no entry after it — write `//` for a note", docSpan, {
        foundAt: this.cursor.peek().start,
      });
      return -1;
    }
    if (this.cursor.at("...")) {
      this.refuseEllipsis(container);
      return -1;
    }
    const read = this.generatorAhead("for")
      ? this.forEntry(container)
      : this.ifAhead()
        ? this.ifEntry(container)
        : this.entry(closers, container);
    const entry = read && docs !== undefined ? this.documented(read, docs) : read;
    if (!entry) {
      // An entry that binds nothing, a comprehension's variable named twice, still owns the text after it.
      if (!this.atEntryEnd(closers) && !this.unwinding && !this.entryErrors.stopped) {
        this.separatorMissing();
      }
      this.skipToEntryEnd(closers);
      return -1;
    }
    const pushed = entries.push(entry) - 1;
    if (!this.atEntryEnd(closers) && !this.unwinding) {
      this.separatorMissing();
      this.skipToEntryEnd(closers);
    }
    return pushed;
  }

  /** `...` or `...T` as an entry, which opens nothing: a key rule, `_: T`, does that (SPEC §4.2). */
  private refuseEllipsis(container: Container): void {
    const ellipsis = this.spanOf(this.cursor.next());
    // The `...` is the entry's error, and the text after it is not read: a type is named only where it reads with nothing to say (SPEC §12.2).
    const type = this.entryErrors.onTrial ? undefined : this.quietlyWritten();
    const opened = inSequence(container) ? "sequence" : "struct";
    const message = `${quoted(`...${type?.text ?? ""}`)} opens no ${opened} — write ${quoted(`_: ${type?.text ?? "_"}`)}`;
    this.error("syntax", message, type ? through(ellipsis, type.span) : ellipsis);
  }

  /** The expression ahead as written, where reading it says nothing; read on trial, so all it says is taken back and the cursor stays. */
  private quietlyWritten(): { text: string; span: Span } | undefined {
    if (!STARTS_EXPRESSION.has(this.cursor.peek().kind)) return undefined;
    const position = this.cursor.position;
    const start = this.spanOf(this.cursor.peek());
    let written = { text: "", span: start };
    try {
      const quiet = this.entryErrors.saysNothing(start.start, () => {
        this.expression(0);
        written = { text: this.writtenFrom(start), span: this.spanFrom(start) };
        return written.span.end;
      });
      return quiet && !this.unwinding ? written : undefined;
    } finally {
      this.cursor.position = position;
      this.unwindingFor = undefined;
    }
  }

  /** Whether `container` cannot hold an entry of `form`, refused at its first token before it is read (SPEC §12.2). */
  private misplaced(form: Form | undefined, container: Container): boolean {
    const why = form && misplacement(form, container);
    if (why) this.error("syntax", why);
    return why !== undefined;
  }

  /** The form of the field ahead, by its sigil or a `(` after its name; `@name(` is an annotation. */
  private fieldFormAhead(): Form | undefined {
    switch (this.cursor.peek().kind) {
      case "@":
        return "annotation";
      case "#":
        return "definition";
      case "name":
      case "string":
        return this.cursor.peek(1).kind === "(" ? "function" : undefined;
      default:
        return undefined;
    }
  }

  /** A function its container cannot hold: a malformed entry writing its name's field, unless its name names none (SPEC §2.2). */
  private misplacedFunction(start: Span): Field | null {
    const nameToken = this.cursor.next();
    if (nameToken.kind === "name" ? RESERVED_NAMES.has(nameToken.text) : interpolates(nameToken)) return null;
    const name = nameToken.kind === "name" ? nameToken.text : foldName(nameToken.text);
    return this.malformed(
      { kind: "field", definition: false, annotation: false, name, keySpan: this.spanOf(nameToken) },
      start,
    );
  }

  /** The `///` lines before an entry, a line each. */
  private docComment(): readonly string[] | undefined {
    const lines: string[] = [];
    for (;;) {
      if (this.cursor.at("docComment")) lines.push(this.cursor.next().text);
      else if (this.cursor.at("newline") && lines.length) this.cursor.next();
      else break;
    }
    return lines.length ? exactly(lines) : undefined;
  }

  /** Whether `word x in` or `word k, v in` is ahead: a generator that `word` begins. */
  private generatorAhead(word: "for" | "each"): boolean {
    if (!this.cursor.atName(word) || this.cursor.peek(1).kind !== "name") return false;
    if (this.cursor.peek(2).kind === ",") {
      return this.cursor.peek(3).kind === "name" && isWord(this.cursor.peek(4), "in");
    }
    return isWord(this.cursor.peek(2), "in");
  }

  private ifAhead(): boolean {
    return this.cursor.atName("if") && canStartGuard(this.cursor.peek(1).kind);
  }

  private ifEntry(container: Container): IfEntry | null {
    const start = this.spanOf(this.cursor.peek());
    this.cursor.next();
    const condition = this.expression(0);
    if (!this.expectAhead("{", "a `{ … }` body")) return null;
    const body = this.template(container);
    return { kind: "if", condition, body, span: this.spanFrom(start) };
  }

  private checkBindingName(name: Token, what: string): void {
    if (RESERVED_NAMES.has(name.text) && name.text !== "_") {
      this.error("reserved-name", `${quoted(name.text)} is a value, and names no ${what}`, this.spanOf(name));
    }
  }

  /** A generator's variables, its source and its guard, from its keyword to its body (SPEC §7.2). */
  private iterationHead(generator: string): { variables: string[]; namedTwice: boolean; source: Expr; guard?: Expr } {
    this.cursor.next();
    const first = this.cursor.next();
    this.checkBindingName(first, "variable");
    const variables = [first.text];
    let namedTwice = false;
    if (this.cursor.at(",")) {
      this.cursor.next();
      const second = this.cursor.next();
      this.checkBindingName(second, "variable");
      namedTwice = second.text !== "_" && second.text === first.text;
      if (namedTwice) {
        this.error("duplicate-name", `the variable ${quoted(second.text)} is named twice`, this.spanOf(second));
      }
      variables.push(second.text);
    }
    this.cursor.next();
    const source = this.expression(0);
    if (!this.cursor.atName("if") && !this.cursor.atName("where")) return { variables, namedTwice, source };
    const word = this.cursor.next();
    if (word.text === "where") {
      this.error("syntax", `${generator}'s guard is written \`if\`, not \`where\``, this.spanOf(word));
    }
    return { variables, namedTwice, source, guard: this.expression(0) };
  }

  private forEntry(container: Container): ForEntry | null {
    const start = this.spanOf(this.cursor.peek());
    const { variables, namedTwice, source, guard } = this.iterationHead("a comprehension");
    if (!this.expectAhead("{", "a `{ … }` body")) return null;
    const body = this.template(container);
    if (namedTwice) return null;
    return { kind: "for", variables, source, ...(guard ? { guard } : {}), body, span: this.spanFrom(start) };
  }

  /** A generator's body, which holds what a generator can write in `container` and nothing else; one whose every entry is malformed writes nothing (SPEC §12.2). */
  private template(container: Container): ExprOf<"struct"> {
    const { literal, read } = this.blockStruct(inSequence(container) ? "sequenceTemplate" : "template");
    return read.everyEntryMalformed ? { ...literal, entries: [] } : literal;
  }

  private entry(
    closers: TokenKind[],
    container: Container,
  ): Field | ComputedField | AxisEntry | ContractEntry | UseEntry | RequirementEntry | KeyRuleEntry | null {
    const root = container === "root";
    if (this.cursor.atName("use") && (this.cursor.peek(1).kind === "name" || this.cursor.peek(1).kind === "string")) {
      return this.useEntry(root);
    }
    if (this.cursor.at("~")) return this.axisEntry(closers, root);
    if (this.cursor.at("$")) return this.contractEntry(closers, root);
    if (this.cursor.atName("_") && this.cursor.peek(1).kind === ":") {
      return this.misplaced("key rule", container) ? null : this.anyKeyRule(closers);
    }
    if (this.keyRuleTestAhead()) return this.misplaced("key rule", container) ? null : this.patternKeyRule(closers);
    if (this.cursor.at("[") && this.groupKeysAnEntry(this.cursor.nextIndex)) {
      return this.refuseBracketKeyRule();
    }
    if (this.cursor.at("?")) {
      const named = this.cursor.peek(1).kind === "name" || this.cursor.peek(1).kind === ":";
      return named && this.misplaced("conditional requirement", container) ? null : this.requirementEntry(closers);
    }
    if (this.cursor.at("!")) {
      this.error("syntax", "`!` negates only a pattern key rule — write ``!pattern`…`:``");
      return null;
    }
    return this.field(closers, container);
  }

  private useEntry(root: boolean): UseEntry | null {
    if (!root) {
      this.error("syntax", "`use` is written only at a fragment's root");
      return null;
    }
    const start = this.spanOf(this.cursor.peek());
    this.cursor.next();
    const isQuoted = this.cursor.at("string");
    const nameToken = this.cursor.next();
    const bundleSpan = this.spanOf(nameToken);
    if (isQuoted && interpolates(nameToken)) {
      this.error("syntax", "a bundle's name does not interpolate — write it as it is spelt", this.spanOf(nameToken));
      return null;
    }
    const bundle = isQuoted ? foldName(nameToken.text) : nameToken.text;
    if (this.cursor.at("(")) {
      const named = this.spanOf(this.cursor.peek());
      this.cursor.next();
      this.cursor.ignoringNewlines(() => {
        while (this.cursor.at("name") || this.cursor.at(",")) this.cursor.next();
        this.expect(")");
      });
      const written = `use ${keyText(bundle)}`;
      this.error(
        "syntax",
        `${quoted(`${written} (…)`)} is reserved — write ${quoted(written)} for the whole bundle`,
        this.spanFrom(named),
      );
      return null;
    }
    return { kind: "use", bundle, bundleSpan, span: this.spanFrom(start) };
  }

  /** `~name` or `$name`, read up to its `:`; null where the entry binds nothing. */
  private rootDeclarationName(
    root: boolean,
    declaration: keyof typeof ROOT_DECLARATIONS,
  ): { start: Span; name: string; nameSpan: Span } | null {
    const words = ROOT_DECLARATIONS[declaration];
    const start = this.spanOf(this.cursor.peek());
    this.cursor.next();
    if (!root) {
      this.error("syntax", `${words.what} is written only at a fragment's root`, start);
      return null;
    }
    if (this.cursor.at("string") || this.cursor.at("(")) {
      const written = `${words.sigil}${identified(this.quotedName())}:`;
      this.refuseUnidentified(words.owner, written, this.spanOf(this.cursor.peek()));
      return null;
    }
    if (!this.cursor.at("name")) {
      this.error("syntax", `${words.owner}'s name is missing before ${this.found()}`);
      return null;
    }
    const name = this.cursor.next();
    if (RESERVED_NAMES.has(name.text)) {
      this.error("reserved-name", reservedName(name.text, words.names), this.spanOf(name));
    }
    if (this.cursor.at("=") || this.cursor.at("?")) {
      this.error("syntax", this.neverMarked(words.what, `${words.sigil}${name.text}`));
      return null;
    }
    return { start, name: name.text, nameSpan: this.spanOf(name) };
  }

  /** What a declaration marked `=` or `?` is told, which it never is. */
  private neverMarked(what: string, written: string): string {
    const how = this.cursor.at("=") ? "replaced" : "optional";
    return `${what} is never ${how} — write ${quoted(`${written}:`)}`;
  }

  private axisEntry(closers: TokenKind[], root: boolean): AxisEntry | null {
    const head = this.rootDeclarationName(root, "axis");
    if (!head) return null;
    const { start, name, nameSpan } = head;
    if (!this.cursor.at(":")) {
      this.error(
        "syntax",
        this.cursor.at("{")
          ? `a \`:\` is missing between ${quoted(`~${name}`)} and \`{\``
          : `a \`:\` is missing before ${this.found()}`,
      );
      return null;
    }
    this.cursor.next();
    const literal = this.cursor.peek();
    const value = this.expression(0);
    if (value.kind === "error") this.skipToEntryEnd(closers);
    const span = this.spanFrom(start);
    const selection = value.kind === "string" && literal.kind === "string" && value.span.start === literal.start;
    return selection
      ? { kind: "axis", selection, name, nameSpan, key: value.value, span }
      : { kind: "axis", selection: false, name, nameSpan, value, span };
  }

  private contractEntry(closers: TokenKind[], root: boolean): ContractEntry | null {
    const head = this.rootDeclarationName(root, "contract");
    if (!head) return null;
    const { start, name, nameSpan } = head;
    if (!this.expect(":")) return null;
    const shape = this.expression(0);
    if (shape.kind === "error") this.skipToEntryEnd(closers);
    return { kind: "contract", name, nameSpan, shape, span: this.spanFrom(start) };
  }

  private anyKeyRule(closers: TokenKind[]): KeyRuleEntry {
    const start = this.spanOf(this.cursor.peek());
    this.cursor.next();
    this.cursor.next();
    const value = this.expression(0);
    if (value.kind === "error") this.skipToEntryEnd(closers);
    const written = ungrouped(value);
    const admitsAnything = written.kind === "reference" && !written.definition && written.name === "_";
    return {
      kind: "keyRule",
      predicate: { kind: "any" },
      ...(admitsAnything ? {} : { shape: value }),
      span: this.spanFrom(start),
    };
  }

  /** Whether a key rule's test is ahead: a tagged literal, after a `!` or not, that keys an entry. */
  private keyRuleTestAhead(): boolean {
    const at = this.cursor.at("!") ? 1 : 0;
    const keys = startsKeyedEntry(this.cursor.peek(at + 1).kind, this.cursor.peek(at + 2).kind);
    return this.cursor.peek(at).kind === "tagged" && keys;
  }

  private patternKeyRule(closers: TokenKind[]): KeyRuleEntry | null {
    const literal = this.cursor.at("!") ? this.cursor.peek(1) : this.cursor.peek();
    const tag = literal.kind === "tagged" ? literal.tag : undefined;
    if (tag !== "pattern") {
      const tested = tag === "instant" ? "an instant" : tag === "color" ? "a colour" : `a ${quoted(tag ?? "")} literal`;
      this.error("syntax", `${tested} cannot test a key — write ${quoted("pattern`…`: T")} or ${quoted("_: T")}`);
      return null;
    }
    const start = this.spanOf(this.cursor.peek());
    const excluding = this.cursor.accept("!") !== undefined;
    const pattern = this.primary();
    if (this.cursor.at("?") || this.cursor.at("=")) {
      // A key rule is never optional or an edit, as a computed one is not (SPEC §4.2).
      const written = this.writtenFrom(start);
      const mark = this.cursor.peek();
      this.error(
        "syntax",
        `${quoted(written)} makes a key rule — write it ${quoted(`${written}: T`)}, without ${quoted(mark.text)}`,
        this.spanOf(mark),
      );
      return null;
    }
    this.cursor.next();
    const shape = this.expression(0);
    if (shape.kind === "error") this.skipToEntryEnd(closers);
    return {
      kind: "keyRule",
      predicate: { kind: excluding ? "excluding" : "matching", pattern },
      shape,
      span: this.spanFrom(start),
    };
  }

  private refuseBracketKeyRule(): null {
    const start = this.spanOf(this.cursor.peek());
    this.cursor.next();
    const negated = this.cursor.accept("!") !== undefined;
    this.closedBy("]", () => this.expression(0));
    if (this.cursor.at(":")) {
      this.cursor.next();
      this.expression(0);
    }
    const written = quoted(`${negated ? "!" : ""}pattern\`…\`: T`);
    this.error(
      "syntax",
      `a key rule takes no brackets — write ${written}, or ${quoted("(k): T")} for a computed key`,
      this.spanFrom(start),
    );
    return null;
  }

  private requirementEntry(closers: TokenKind[]): RequirementEntry | null {
    const start = this.spanOf(this.cursor.peek());
    if (this.cursor.peek(1).kind !== "name" && this.cursor.peek(1).kind !== ":") {
      const refused = this.continuesAbove(this.cursor.peek())
        ? this.cannotStartEntry()
        : "a conditional requirement's field is an identifier — write `?name:`";
      this.error("syntax", refused);
      return null;
    }
    this.cursor.next();
    if (!this.cursor.at("name")) {
      this.error("syntax", "a field's name is missing between `?` and `:`");
      return null;
    }
    const whenPresentToken = this.cursor.next();
    const whenPresent = whenPresentToken.text;
    if (!this.expect(":")) return null;
    if (!this.cursor.at("{")) {
      const body = this.expression(0);
      this.error(
        "syntax",
        `a conditional requirement's body is a struct — write ${quoted(`?${whenPresent}: { … }`)}`,
        body.span,
      );
      this.skipToEntryEnd(closers);
      return null;
    }
    return {
      kind: "requirement",
      whenPresent,
      whenPresentSpan: this.spanOf(whenPresentToken),
      shape: this.blockStruct().literal,
      span: this.spanFrom(start),
    };
  }

  /** A field; or, where `end` is a path's last key, the field it names. */
  private field(closers: TokenKind[], container: Container, end?: PathEnd): Field | ComputedField | null {
    const start = end?.start ?? this.spanOf(this.cursor.peek());
    let head: FieldHead;
    if (end) head = end.key;
    else {
      const read = this.fieldKey(closers, container, start);
      if (!read || "value" in read) return read;
      if (read.kind === "field" && this.cursor.at(".")) return this.pathField(read, start, closers, container);
      head = read;
    }
    const named = head.kind === "field" ? head : undefined;
    if (named?.definition && (this.cursor.at("?") || this.cursor.at("="))) {
      return this.malformedField(head, start, this.neverMarked("a definition", `#${named.name}`));
    }
    let optional: boolean | undefined;
    if (this.cursor.at("?")) {
      const mark = this.spanOf(this.cursor.next());
      optional = true;
      if (this.cursor.at("=")) {
        const key = end?.written ?? keyWritten(head);
        return this.malformedField(
          head,
          start,
          `\`?\` and \`=\` together — write ${quoted(`${key}?:`)} for an optional field, or ${quoted(`${key} =`)} for an edit`,
        );
      }
      if (!this.cursor.at(":")) return this.misspelt(head, start, closers, end?.written, mark);
    }
    if (this.cursor.at("=")) {
      this.cursor.next();
      const value = this.expression(0);
      if (value.kind === "error") this.skipToEntryEnd(closers);
      return { ...head, edit: true, value, span: this.spanFrom(start) };
    }
    if (this.cursor.at("(") && named?.annotation) {
      return this.malformedField(
        head,
        start,
        `an annotation is never a function — write ${quoted(`@${named.name}: …`)}`,
      );
    }
    if (this.cursor.at("(") && named && !named.definition) {
      const { value, edit } = this.functionField(closers, named.name, named.keySpan);
      return { ...named, ...(edit ? { edit } : {}), value, span: this.spanFrom(start) };
    }
    if (!this.cursor.at(":")) return this.misspelt(head, start, closers, end?.written);
    this.cursor.next();
    const value = this.expression(0);
    if (value.kind === "error") this.skipToEntryEnd(closers);
    return { ...head, ...(optional ? { optional } : {}), value, span: this.spanFrom(start) };
  }

  /** A field's key, where its container holds its form. */
  private fieldKey(closers: TokenKind[], container: Container, start: Span): FieldHead | Field | ComputedField | null {
    const form = this.fieldFormAhead();
    if (this.misplaced(form, container)) return form === "function" ? this.misplacedFunction(start) : null;
    return this.fieldHead(closers, start);
  }

  /** `a.b.c: v`, its nesting written out, `a: { b: { c: v } }`, the rest of the entry its last key's; where a key after a dot is no field's name, the keys before it write their field ⊥ (SPEC §2.3). */
  private pathField(head: NamedHead, start: Span, closers: TokenKind[], container: Container): Field | null {
    const keys = [head];
    let fault: KeyFault | undefined;
    while (!fault && this.cursor.at(".")) {
      const key = this.keyAfterDot(keys);
      if ("name" in key) keys.push(key);
      else fault = key;
    }
    const last = keys.pop()!;
    const written = [...keys, last].map(keyWritten).join(".");
    return this.deeperBy(
      keys.length,
      () => {
        const inner = fault
          ? this.faulted(fault, last, start, closers)
          : (this.field(closers, container, { key: last, start, written }) as Field | null);
        return inner && this.writtenOut(keys, inner, start);
      },
      () => null,
    );
  }

  /** The field `last` names, malformed by `fault` in its path (SPEC §2.3, §12.2). */
  private faulted(fault: KeyFault, last: NamedHead, start: Span, closers: TokenKind[]): Field {
    this.error(fault.code, fault.message, fault.at);
    this.skipToEntryEnd(closers);
    return this.malformed(last, start);
  }

  /** The key after the `.` ahead, a field's name, after `keys`; or why there is none (SPEC §2.3). */
  private keyAfterDot(keys: readonly NamedHead[]): NamedHead | KeyFault {
    const dot = this.spanOf(this.cursor.next());
    const token = this.cursor.peek();
    const keySpan = this.spanOf(token);
    const field = { kind: "field" as const, definition: false, annotation: false, keySpan };
    if (token.kind === "name") {
      this.cursor.next();
      const reserved = this.reservedKey(token.text, field);
      return reserved === undefined
        ? { ...field, name: token.text }
        : { code: "reserved-name", message: reserved, at: keySpan };
    }
    if (token.kind === "string" && !token.segments) {
      this.cursor.next();
      return { ...field, name: foldName(token.text) };
    }
    if (token.kind === "string") {
      const nested = `${keys.map(keyWritten).join(".")}: { (${writtenText(this.written(token))}): … }`;
      return {
        code: "syntax",
        message: `a quoted key does not interpolate — write it nested and computed: ${quoted(nested)}`,
        at: keySpan,
      };
    }
    if (token.kind === "multilineString") {
      return { code: "syntax", message: 'a multiline string is no key — write the key in `"…"`', at: keySpan };
    }
    return { code: "syntax", message: "a `.` in a key is followed by a field's name", at: dot };
  }

  /** `inner`, written after `keys`: the nesting they name, `a: { b: { … } }` (SPEC §2.3). */
  private writtenOut(keys: readonly NamedHead[], inner: Field, start: Span): Field {
    const span = this.spanFrom(start);
    return keys.reduceRight<Field>((field, key) => {
      const outer: Field = { ...key, value: { kind: "struct", entries: [field], span }, span };
      this.pathNestings.add(outer);
      return outer;
    }, inner);
  }

  /** `entry` with its doc comment, which a path gives its last key's field (SPEC §2.3). */
  private documented(entry: Entry, docs: readonly string[]): Entry {
    if (!this.pathNestings.has(entry)) return { ...entry, docs };
    const field = entry as Field;
    const struct = field.value as ExprOf<"struct">;
    return { ...field, value: { ...struct, entries: [this.documented(struct.entries[0]!, docs)] } };
  }

  /** A field's sigils and key — or, where they are wrong, the field malformed, or null. */
  private fieldHead(closers: TokenKind[], start: Span): FieldHead | Field | ComputedField | null {
    let annotation = false;
    let definition = false;
    if (this.cursor.at("@")) {
      this.cursor.next();
      annotation = true;
      if (!this.cursor.at("name")) {
        const named =
          this.cursor.at("#") && this.cursor.peek(1).kind === "name" ? this.cursor.peek(1).text : this.quotedName();
        this.refuseUnidentified("an annotation", `@${identified(named)}:`, this.spanOf(this.cursor.peek()));
        return null;
      }
    }
    if (this.cursor.at("#")) {
      definition = true;
      this.cursor.next();
      if (this.cursor.at("string") || this.cursor.at("(")) {
        const spelled = this.quotedName();
        const at = this.spanOf(this.cursor.peek());
        this.refuseUnidentified("a definition", `#${identified(spelled)}:`, at);
        if (spelled === undefined || isPrimitiveType(spelled)) return null;
        this.cursor.next();
        return this.malformed({ kind: "field", definition, annotation, name: foldName(spelled), keySpan: at }, start);
      }
      if (!this.expectAhead("name", "a definition's name")) return null;
    }
    const sigils = { kind: "field" as const, definition, annotation };
    if (this.cursor.at("name")) {
      const nameToken = this.cursor.next();
      const name = nameToken.text;
      const reserved = this.reservedKey(name, sigils);
      if (reserved !== undefined) {
        this.error("reserved-name", reserved, this.spanOf(nameToken));
        this.skipToEntryEnd(closers);
        return null;
      }
      return { ...sigils, name, keySpan: this.spanOf(nameToken) };
    }
    if (this.cursor.at("string") || this.cursor.at("multilineString")) return this.quotedKey(sigils, start);
    if (this.cursor.at("(")) return this.computedKey();
    this.error("syntax", this.cannotStartEntry());
    return null;
  }

  /** `"name"`, a key quoted: a function's name is no quoted one, and one that interpolates or a multiline string names none. */
  private quotedKey(sigils: Pick<Field, "kind" | "definition" | "annotation">, start: Span): NamedHead | Field | null {
    const token = this.cursor.peek();
    if (token.kind === "string" && this.cursor.peek(1).kind === "(") {
      const spelled = this.quotedName();
      const at = this.spanOf(this.cursor.next());
      this.refuseUnidentified("a function", `${identified(spelled)}(…)`, at);
      return spelled === undefined ? null : this.malformed({ ...sigils, name: foldName(spelled), keySpan: at }, start);
    }
    if (token.kind === "multilineString") {
      this.error("syntax", 'a multiline string is no key — write the key in `"…"`');
      return null;
    }
    if (interpolates(token)) {
      const shown = writtenText(this.written(token));
      this.error("syntax", `a quoted key does not interpolate — write it computed: ${quoted(`(${shown})`)}`);
      return null;
    }
    this.cursor.next();
    return { ...sigils, name: foldName(token.text), keySpan: this.spanOf(token) };
  }

  /** `(k)`, a key computed. */
  private computedKey(): FieldHead | null {
    const open = this.spanOf(this.cursor.peek());
    const key = this.nested(() => {
      this.cursor.next();
      return this.closedBy(")", () => this.expression(0));
    });
    if (this.unwinding) return null;
    return { kind: "computedField", key, keySpan: this.spanFrom(open) };
  }

  /** Why a key names nothing, whatever follows it: `true`, `false`, `null`, `_` or `#int` and its kin (SPEC §2.3). */
  private reservedKey(
    name: string,
    { definition, annotation }: Pick<Field, "definition" | "annotation">,
  ): string | undefined {
    if (definition && isPrimitiveType(name)) return `${quoted(`#${name}`)} is predeclared — choose another name`;
    if (!RESERVED_NAMES.has(name)) return undefined;
    if (definition || annotation) return reservedName(name, definition ? "definition" : "annotation");
    const quoteIt = name === "_" ? '`"_"`' : quoted(`"${name}":`);
    return `${reservedName(name, this.cursor.at("(") ? "function" : "field")} — quote it, ${quoteIt}, for a field of that name`;
  }

  /** The name the next token quotes, where it is a string that does not interpolate. */
  private quotedName(): string | undefined {
    const token = this.cursor.peek();
    return token.kind === "string" && !token.segments ? token.text : undefined;
  }

  /** The name after `sigil` in a reference: an identifier, a quoted one refused as a declaration's is (SPEC A.2). */
  private sigilName(what: string, sigil: string): Token | null {
    if (this.cursor.at("string")) {
      this.refuseUnidentified(what, `${sigil}${identified(this.quotedName())}`, this.spanOf(this.cursor.peek()));
      return null;
    }
    return this.expect("name", `${what}'s name`);
  }

  /** A name only an identifier may write, quoted or computed: refused, with `written` as what to write (SPEC A.2). */
  private refuseUnidentified(what: string, written: string, at: Span): void {
    this.error("syntax", `${what}'s name is an identifier — write ${quoted(written)}`, at);
  }

  /** Whether the next token is the fragment's first, past blank lines and doc comments. */
  private atFragmentStart(): boolean {
    for (let index = this.cursor.nextIndex - 1; index >= 0; index--) {
      const kind = this.cursor.kindAt(index);
      if (kind !== "newline" && kind !== "docComment") return false;
    }
    return true;
  }

  /** A key not followed by its `:`; `optionalMark` is the `?` written after it, if any. */
  private misspelt(
    head: FieldHead,
    start: Span,
    closers: TokenKind[],
    written = keyWritten(head),
    optionalMark?: Span,
  ): Field | null {
    const key = `${written}${optionalMark ? "?" : ""}`;
    if (this.atEntryEnd(closers)) {
      const value = optionalMark ? "<shape>" : "<value>";
      const message = `${quoted(key)} needs ${optionalMark ? "a shape" : "a value"} — write ${quoted(`${key}: ${value}`)}`;
      // The grammar finds it written alone where the entry ends (SPEC §12.2).
      const at = optionalMark ?? this.spanFrom(start);
      return this.malformedField(head, start, message, { at, foundAt: this.cursor.peek().start });
    }
    return this.malformedField(head, start, `a \`:\` is missing between ${quoted(key)} and ${this.found()}`);
  }

  /** The fault of the field `head` begins: its field malformed, or nothing, since a computed key names none (SPEC §12.2). */
  private malformedField(
    head: FieldHead,
    start: Span,
    message: string,
    { at, foundAt }: { at?: Span; foundAt?: number } = {},
  ): Field | null {
    this.error("syntax", message, at, foundAt === undefined ? {} : { foundAt });
    return head.kind === "field" ? this.malformed(head, start) : null;
  }

  /** The field `head` names, its value ⊥ for a fault already reported, so that what reads it reads ⊥ quietly (SPEC §12.2). */
  private malformed(head: NamedHead, start: Span): Field {
    const span = this.spanFrom(start);
    return { ...head, value: { kind: "error", span }, span };
  }

  /** `f(a, b): body`, or `f(a, b) = body`, which edits (SPEC §9). */
  private functionField(closers: TokenKind[], name: string, start: Span): { value: Expr; edit: boolean } {
    this.cursor.next();
    const parameters = this.cursor.ignoringNewlines(() => {
      const names: string[] = [];
      const named = new Set<string>();
      // A name is asked for after a `,`; before the first, `f()` is a whole parameter list.
      while (this.cursor.at("name")) {
        const parameter = this.cursor.next();
        this.checkBindingName(parameter, "parameter");
        if (parameter.text !== "_" && named.has(parameter.text)) {
          this.error(
            "duplicate-name",
            `the parameter ${quoted(parameter.text)} is named twice`,
            this.spanOf(parameter),
          );
        }
        names.push(parameter.text);
        named.add(parameter.text);
        if (!this.cursor.at(",")) break;
        this.cursor.next();
        if (this.cursor.at(")")) this.error("syntax", "a `,` with no parameter after it — delete it");
        else this.expectAhead("name", "a parameter's name");
      }
      this.expect(")");
      return exactly(names);
    });
    const edit = this.cursor.accept("=") !== undefined;
    if (!edit) this.expect(":");
    const body = this.expression(0);
    if (body.kind === "error") this.skipToEntryEnd(closers);
    return { value: { kind: "function", name, parameters, body, span: this.spanFrom(start) }, edit };
  }

  /** A `{ … }` that is part of an entry's syntax rather than a value: a template's, or a requirement's. */
  private blockStruct(container: Container = "struct"): { literal: ExprOf<"struct">; read: EntryList } {
    return this.deeper(
      () => this.struct(container),
      () => ({
        literal: { kind: "struct", entries: [], span: this.spanOf(this.cursor.peek()) },
        read: { entries: [], everyEntryMalformed: false },
      }),
    );
  }

  private nested(read: () => Expr): Expr {
    return this.deeper(read, this.errorHere);
  }

  /** What `read` reads one level deeper; `fallback` where reading unwinds, or the level is past the depth budget (SPEC §11). */
  private deeper<T>(read: () => T, fallback: () => T): T {
    if (this.unwinding || !this.enterLevel()) return fallback();
    try {
      return read();
    } finally {
      this.depth--;
    }
  }

  /** What `read` reads `levels` deeper; `fallback` where reading unwinds, or a level is past the depth budget (SPEC §11). */
  private deeperBy<T>(levels: number, read: () => T, fallback: () => T): T {
    return levels === 0 ? read() : this.deeper(() => this.deeperBy(levels - 1, read, fallback), fallback);
  }

  private enterLevel(): boolean {
    const budget = this.depthBudget;
    if (++this.depth <= budget.reach) {
      if (this.depth > budget.deepest) budget.deepest = this.depth;
      return true;
    }
    this.depth--;
    const message =
      budget.reach < budget.depth
        ? nestedTooDeep("this text")
        : `this text nests deeper than ${counted(budget.depth, "level")}`;
    const token = this.cursor.peek();
    this.entryErrors.reportTooDeep({ code: "budget-depth", message, span: this.spanOf(token) }, token.start);
    this.unwindingFor = "depth";
    return false;
  }

  private struct(container: Container = "struct"): { literal: ExprOf<"struct">; read: EntryList } {
    const start = this.spanOf(this.cursor.peek());
    this.cursor.next();
    const read = this.entries(["}"], container);
    this.cursor.heedingNewlines(() => this.expect("}"));
    return { literal: { kind: "struct", entries: read.entries, span: this.spanFrom(start) }, read };
  }

  /** `{ … }` as a value, one level deeper; ⊥ where every entry is malformed. */
  private structValue(): Expr {
    return this.deeper(() => {
      const { literal, read } = this.struct();
      return this.literalOf(literal, read);
    }, this.errorHere);
  }

  /** `[ … ]`, one level deeper: a sequence where its first entry is keyed, a list otherwise. */
  private bracketed(): Expr {
    return this.deeper(() => {
      const start = this.spanOf(this.cursor.peek());
      this.cursor.next();
      return this.cursor.ignoringNewlines(() => this.looksLikeSequence()) ? this.sequence(start) : this.list(start);
    }, this.errorHere);
  }

  private sequence(start: Span): Expr {
    const read = this.entries(["]"], "sequence");
    this.cursor.ignoringNewlines(() => this.expect("]"));
    return this.literalOf({ kind: "sequence", entries: read.entries, span: this.spanFrom(start) }, read);
  }

  private list(start: Span): Expr {
    const items: Expr[] = [];
    let tail: Expr | undefined;
    let docComment = false;
    const readItem = (): { index: number } | "tail" | undefined => {
      if (this.cursor.at("docComment")) {
        this.error("syntax", "a list item takes no doc comment — write `//`");
        while (this.cursor.at("docComment")) this.cursor.next();
        docComment = true;
        return undefined;
      }
      const isTail = this.cursor.accept("...") !== undefined;
      const item = !isTail && this.generatorAhead("each") ? this.eachItem() : this.expression(0);
      if (isTail && tail) this.error("syntax", "a second tail — a list has one `...T`", item.span);
      if (!isTail && tail) {
        this.error("syntax", "an item after the list's tail — the tail, `...T`, comes last", item.span);
      }
      if (item.kind === "error") {
        this.skipToEntryEnd(["]"]);
      } else if (!this.atEntryEnd(["]"])) {
        this.separatorMissing();
        this.skipToEntryEnd(["]"]);
      }
      if (!isTail) return { index: items.push(item) - 1 };
      tail = item;
      return "tail";
    };
    const markMalformed = (read: { index: number } | "tail" | undefined): void => {
      if (read === "tail") tail = { kind: "error", span: tail!.span };
      else if (read) items[read.index] = { kind: "error", span: items[read.index]!.span };
    };
    this.separated(["]"], readItem, markMalformed);
    this.cursor.ignoringNewlines(() => this.expect("]"));
    // A list with a malformed item, or an item whose value left the grammar, is ⊥ as that item is (SPEC §12.2).
    if (docComment || items.some((item) => item.kind === "error") || tail?.kind === "error") {
      return { kind: "error", span: this.spanFrom(start) };
    }
    return { kind: "list", items: exactly(items), ...(tail ? { tail } : {}), span: this.spanFrom(start) };
  }

  /** `each x in xs if guard: item`, which gives a list an item for each element its guard admits (SPEC §7.2). */
  private eachItem(): Expr {
    const start = this.spanOf(this.cursor.peek());
    const { variables, namedTwice, source, guard } = this.iterationHead("an `each`");
    if (!this.cursor.at(":")) {
      this.error("syntax", `a \`:\` and the item for each element are missing before ${this.found()}`);
      return this.errorHere();
    }
    this.cursor.next();
    const body = this.expression(0);
    if (namedTwice) return { kind: "error", span: this.spanFrom(start) };
    return { kind: "each", variables, source, ...(guard ? { guard } : {}), body, span: this.spanFrom(start) };
  }

  /** Whether the `[` just read opens a sequence — its first entry keyed — rather than a list. */
  private looksLikeSequence(): boolean {
    let first = this.cursor.nextIndex;
    while (this.cursor.kindAt(first) === "docComment") first = this.cursor.visibleIndex(first + 1);
    // The first entry is read as written: a line break inside it separates (SPEC §2.4).
    const ahead = (count: number): Token => this.cursor.tokenAt(first + count);
    const token = ahead(0);
    switch (token.kind) {
      case "name":
        if (token.text === "for" && ahead(1).kind === "name") return true;
        if (token.text === "if" && canStartGuard(ahead(1).kind)) return true;
        return startsKeyedEntry(ahead(1).kind, ahead(2).kind);
      case "string":
        return startsKeyedEntry(ahead(1).kind, ahead(2).kind);
      case "@":
        return (
          (ahead(1).kind === "name" || ahead(1).kind === "string") && startsKeyedEntry(ahead(2).kind, ahead(3).kind)
        );
      case "tagged":
        return startsKeyedEntry(ahead(1).kind, ahead(2).kind);
      case "!":
        return ahead(1).kind === "tagged" && startsKeyedEntry(ahead(2).kind, ahead(3).kind);
      case "[":
      case "(":
        return this.cursor.heedingNewlines(() => this.groupKeysAnEntry(first));
      default:
        return false;
    }
  }

  /** An operand and the operators and postfix forms after it that bind at `minPower`; `arm` where it may be a marked default. */
  private expression(minPower: number, { arm = false } = {}): Expr {
    if (this.unwinding) return this.errorHere();
    const depth = this.depth;
    let expression: Expr;
    try {
      const primary = this.cursor.at("..") ? undefined : this.primary();
      expression = primary ?? this.openBelow(minPower);
      while (!this.unwinding) {
        const extended = this.extended(expression, minPower);
        if (!extended) break;
        expression = extended;
      }
    } finally {
      // Each link of a chain of operators or members is a level of its own until the chain ends (SPEC §11).
      this.depth = depth;
    }
    if (!arm && isDefaultMark(expression)) {
      const message = "`*` marks nothing here — it marks a disjunction's default arm, as in `*1 | 2`";
      this.error("syntax", message, expression.span, { foundAt: this.cursor.peek().start });
    }
    return expression;
  }

  /** `left` with the operator or postfix form after it that binds at `minPower`, a link deeper; undefined where none does. */
  private extended(left: Expr, minPower: number): Expr | undefined {
    const token = this.cursor.peek();
    const operator = token.kind;
    if (isChainOperator(operator) && BINDING_POWER[operator] >= minPower) {
      return this.linked(() => this.chain(operator, left));
    }
    if (isBinaryOperator(operator) && BINDING_POWER[operator] >= minPower) {
      return this.binaryOperation(left, operator, token);
    }
    if (token.kind === "superscript") return this.superscriptPower(left, token);
    if (operator === "." && NAMES_AFTER_A_DOT.has(this.cursor.peek(1).kind)) return this.member(left);
    if (operator === "(") {
      return this.linked(() => ({
        kind: "call",
        base: left,
        arguments: this.callArguments(),
        span: this.spanFrom(left.span),
      }));
    }
    if (operator === "[") return this.linked(() => this.postfixBracket(left));
    if (operator === "?" && minPower === 0) return this.linked(() => this.ternary(left, token));
    return undefined;
  }

  /** What `read` reads as a link of a chain, a level deeper, which the chain leaves where it ends; nothing while reading unwinds. */
  private linked(read: () => Expr): Expr {
    return !this.unwinding && this.enterLevel() ? read() : this.errorHere();
  }

  /** A number, or a quantity where its position gives it a unit (SPEC §2.5). */
  private numberWithItsUnit(token: Extract<Token, { kind: "number" }>): Expr {
    const numberSpan = this.spanOf(token);
    const unit = unitAt(this.cursor, this.cursor.position);
    if (!unit) return { kind: "number", value: token.value, ...integerLiteralOf(token), span: numberSpan };
    const first = this.cursor.tokenAt(this.cursor.position);
    const last = this.cursor.tokenAt(unit.end - 1);
    this.cursor.position = unit.end;
    const unitSpan = { start: first.start, end: last.end, line: first.line, column: first.column };
    const span = through(numberSpan, unitSpan);
    const problem = unit.problems[0];
    if (problem) {
      this.error("syntax", problem.message, this.spanOf(problem.token));
      return { kind: "error", span };
    }
    const compound = singleUnitName(unit.terms) === undefined;
    return {
      kind: "quantity",
      value: token.value,
      unit: unitText(unit.terms),
      ...(compound ? { terms: unit.terms } : {}),
      ...integerLiteralOf(token),
      numberSpan,
      unitSpan,
      span,
    };
  }

  /** A sign right after `operator`, which begins no operand of it: an error that says to bracket the negative (SPEC §2.6). */
  private refuseSign(operator: Token, operand: Expr): void {
    const negative = this.source.slice(operand.span.start, operand.span.end);
    const tight = operator.kind === "^" || operator.kind === "..";
    const written = tight ? `${operator.text}(${negative})` : `${operator.text} (${negative})`;
    const message = `a sign begins no operand right after ${quoted(operator.text)} — write ${quoted(clipped(written))}`;
    this.error("syntax", message, { ...operand.span, end: operand.span.start + 1 });
  }

  /** `left operator right`, or `left..` where no bound follows; a `..` straight after a range is refused, since `..` does not chain. */
  private binaryOperation(left: Expr, operator: BinaryOperator | "..", token: Token): Expr {
    this.cursor.next();
    const signed = this.cursor.at("-") && bindsAsRangeOrTighter(operator);
    const openAbove = operator === ".." && !STARTS_BOUND.has(this.cursor.peek().kind);
    if (!openAbove && this.cursor.at("newline")) return this.leftHanging(quoted(token.text), token);
    if (operator === ".." && left.kind === "range") {
      this.error("syntax", "`..` does not chain — a range is `lo..hi`", this.spanOf(token));
    }
    this.refuseMarkedOperand(left);
    if (openAbove) return { kind: "range", low: left, span: through(left.span, this.spanOf(token)) };
    return this.linked(() => {
      const power = BINDING_POWER[operator];
      const right = this.expression(operator === "^" ? power : power + 1);
      if (signed) this.refuseSign(token, right);
      const span = through(left.span, right.span);
      return operator === ".."
        ? { kind: "range", low: left, high: right, span }
        : { kind: "binary", operator, left, right, span };
    });
  }

  /** `..hi`, a range open below, which begins an operand only where a range may (SPEC §2.6, §5.3). */
  private openBelow(minPower: number): Expr {
    const dots = this.cursor.peek();
    const span = this.spanOf(dots);
    return this.nested(() => {
      this.cursor.next();
      const signed = this.cursor.at("-");
      if (!STARTS_BOUND.has(this.cursor.peek().kind)) {
        this.error("syntax", "a range needs a bound — write `lo..`, `..hi` or `lo..hi`", span);
        return { kind: "error", span };
      }
      const high = this.expression(BINDING_POWER[".."] + 1);
      if (signed) this.refuseSign(dots, high);
      const range: Expr = { kind: "range", high, span: through(span, high.span) };
      if (minPower > BINDING_POWER[".."]) {
        this.error("syntax", "`..hi` is a range, which this operator takes only in `( )`", range.span);
      }
      return range;
    });
  }

  /** `x²`: a power written directly after its base. */
  private superscriptPower(base: Expr, token: Extract<Token, { kind: "superscript" }>): Expr {
    const before = this.cursor.tokenBefore(this.cursor.nextIndex);
    this.cursor.next();
    if (!before || before.kind === "newline" || before.end !== token.start) {
      this.error(
        "syntax",
        `${quoted(this.written(token))} is separated from its base — write it directly after, or write ${quoted(`^ ${token.integer.text}`)}`,
        this.spanOf(token),
      );
    }
    const exponent: Expr = { kind: "number", value: token.value, ...integerLiteralOf(token), span: this.spanOf(token) };
    return this.linked(() => ({
      kind: "binary",
      operator: "^",
      left: base,
      right: exponent,
      span: this.spanFrom(base.span),
    }));
  }

  /** `.name`, or `."name"`, read of `base`. */
  private member(base: Expr): Expr {
    this.cursor.next();
    const nameToken = this.cursor.next();
    if (interpolates(nameToken) || nameToken.kind === "multilineString") {
      const why = interpolates(nameToken)
        ? `a quoted name does not interpolate — read the field by its key: ${quoted(`[${writtenText(this.written(nameToken))}]`)}`
        : 'a multiline string is no name — write the name in `"…"`';
      this.error("syntax", why, this.spanOf(nameToken));
      return { kind: "error", span: this.spanFrom(base.span) };
    }
    return this.linked(() => ({
      kind: "member",
      base,
      name: nameToken.kind === "name" ? nameToken.text : foldName(nameToken.text),
      nameSpan: this.spanOf(nameToken),
      span: this.spanFrom(base.span),
    }));
  }

  /** `base[index]`. */
  private postfixBracket(base: Expr): Expr {
    this.cursor.next();
    const index = this.closedBy("]", () => this.expression(0));
    return { kind: "index", base, index, span: this.spanFrom(base.span) };
  }

  /** `condition ? ifTrue : ifFalse`. */
  private ternary(condition: Expr, question: Token): Expr {
    this.cursor.next();
    if (this.cursor.at("newline")) return this.leftHanging("the ternary's `?`", question);
    const ifTrue = this.expression(0);
    if (this.unwinding) return { kind: "error", span: this.spanFrom(condition.span) };
    const colon = this.cursor.peek();
    if (!this.expect(":", "the ternary's `:`")) return { kind: "error", span: this.spanFrom(condition.span) };
    if (this.cursor.at("newline")) return this.leftHanging("the ternary's `:`", colon);
    const ifFalse = this.expression(0);
    return { kind: "conditional", condition, ifTrue, ifFalse, span: through(condition.span, ifFalse.span) };
  }

  /** What `read` reads inside brackets, where a line break is no separator, and then the `closer`. */
  private closedBy<T>(closer: TokenKind, read: () => T): T {
    return this.cursor.ignoringNewlines(() => {
      const inside = read();
      this.expect(closer);
      return inside;
    });
  }

  private readonly errorHere = (): Expr => ({ kind: "error", span: this.spanOf(this.cursor.peek()) });

  /** `a & b & c`, or `a | b | c`, read as one list: however long, a chain is one level deep (SPEC §11). */
  private chain(operator: ChainOperator, first: Expr): Expr {
    const operands = [first];
    const power = BINDING_POWER[operator];
    while (this.cursor.at(operator) && !this.unwinding) {
      const chained = this.cursor.next();
      if (this.cursor.at("newline")) return this.leftHanging(quoted(chained.text), chained);
      if (operator === "&") this.refuseMarkedOperand(operands.at(-1)!);
      operands.push(this.expression(power + 1, { arm: operator === "|" }));
    }
    const span = through(first.span, operands.at(-1)!.span);
    const chain = exactly(operands);
    return operator === "&" ? { kind: "meet", operands: chain, span } : { kind: "disjunction", arms: chain, span };
  }

  private refuseMarkedOperand(operand: Expr): void {
    if (!isDefaultMark(operand)) return;
    this.error("syntax", "`*` marks only part of an arm — mark the whole arm, wrapped in `( )`", operand.span);
  }

  /** An operator at the end of a line, whose expression a line break cuts off: it takes the next line with it, unless reading unwinds already. */
  private leftHanging(what: string, operator: Token): Expr {
    if (!this.unwinding) {
      this.error(
        "syntax",
        `${what} is left hanging at the end of the line — wrap the expression in \`( )\` to continue it`,
        this.spanOf(operator),
        { foundAt: this.cursor.current.start },
      );
      this.skipNextLine();
    }
    return { kind: "error", span: this.spanOf(operator) };
  }

  /** A call's `( … )`: what is missing first is said, a value after a `,` before the `)`. */
  private callArguments(): Expr[] {
    this.cursor.next();
    return this.cursor.ignoringNewlines(() => {
      const passed: Expr[] = [];
      while (!this.cursor.at(")")) {
        passed.push(this.expression(0));
        if (!this.cursor.at(",")) break;
        this.cursor.next();
        if (this.cursor.at(")")) this.error("syntax", "a `,` with no argument after it — delete it");
      }
      this.expect(")");
      return exactly(passed);
    });
  }

  private primary(): Expr {
    const token = this.cursor.peek();
    const span = this.spanOf(token);
    switch (token.kind) {
      case "number":
        this.cursor.next();
        return this.numberWithItsUnit(token);
      case "string":
        this.cursor.next();
        return token.segments ? this.interpolation(token.segments, span) : { kind: "string", value: token.text, span };
      case "multilineString":
        this.cursor.next();
        return { kind: "string", value: token.text, span };
      case "name":
        if (this.generatorAhead("each")) {
          const misplaced = this.eachItem();
          this.error("syntax", "`each` gives a list its items — write it inside `[ ]`", misplaced.span);
          return { kind: "error", span: misplaced.span };
        }
        this.cursor.next();
        if (token.text === "true") return { kind: "boolean", value: true, span };
        if (token.text === "false") return { kind: "boolean", value: false, span };
        if (token.text === "null") return { kind: "null", span };
        return { kind: "reference", name: token.text, definition: false, span };
      case "#": {
        this.cursor.next();
        const name = this.sigilName("a definition", "#");
        if (!name) return { kind: "error", span };
        return { kind: "reference", name: name.text, definition: true, span: this.spanFrom(span) };
      }
      case "$": {
        this.cursor.next();
        const name = this.sigilName("an oracle", "$");
        if (!name) return { kind: "error", span };
        return { kind: "oracle", name: name.text, span: this.spanFrom(span) };
      }
      case "~": {
        this.cursor.next();
        const name = this.sigilName("an axis", "~");
        if (!name) return { kind: "error", span };
        return { kind: "axisType", name: name.text, span: this.spanFrom(span) };
      }
      case ".":
        return this.leadingDot(token);
      case "!":
      case "-":
      case "*": {
        const operator = token.kind;
        return this.nested(() => {
          this.cursor.next();
          const operand = this.expression(PREFIX_BINDING_POWER);
          return operator === "*"
            ? { kind: "defaultMark", operand, span: through(span, operand.span) }
            : { kind: "unary", operator, operand, span: through(span, operand.span) };
        });
      }
      case "(":
        return this.nested(() => {
          this.cursor.next();
          const inner = this.closedBy(")", () => this.expression(0));
          const group = this.spanFrom(span);
          return inner.kind === "error" ? { ...inner, span: group } : { kind: "group", inner, span: group };
        });
      case "refused":
        this.cursor.next();
        return { kind: "error", span };
      case "tagged": {
        this.cursor.next();
        const { payloadSpan } = token;
        const payload: Expr = token.segments
          ? this.interpolation(token.segments, payloadSpan)
          : { kind: "string", value: token.text, span: payloadSpan };
        return { kind: "tagged", tag: token.tag, tagSpan: { ...span, end: payloadSpan.start }, payload, span };
      }
      case "{":
        return this.structValue();
      case "[":
        return this.bracketed();
      case "/":
        this.cursor.next();
        this.skipRegexLiteral();
        this.error("syntax", `treadle has no \`/…/\` literal — write ${quoted("pattern`…`")}`, this.spanFrom(span));
        return { kind: "error", span: this.spanFrom(span) };
      default:
        this.error("syntax", `a value is missing before ${this.found(token)}`);
        return { kind: "error", span };
    }
  }

  /** A `.` with nothing before it: `.name` is reserved (SPEC §2.6), and a number begins with a digit. */
  private leadingDot(dot: Token): Expr {
    const span = this.spanOf(dot);
    this.cursor.next();
    const after = this.cursor.peek();
    if (after.kind === "number" && after.start === dot.end) {
      this.cursor.next();
      this.error("syntax", `a number begins with a digit — write ${quoted(`0.${this.written(after)}`)}`, span);
      return { kind: "error", span: this.spanFrom(span) };
    }
    const name =
      after.kind === "tagged" ? after.tag : (this.quotedName() ?? (after.kind === "name" ? after.text : undefined));
    if (name === undefined) {
      this.error("syntax", `a value is missing before ${this.found(dot)}`, span);
      return { kind: "error", span };
    }
    this.cursor.next();
    this.error("syntax", `${quoted(`.${keyText(name)}`)} is reserved — write the string ${stringText(name)}`, span);
    return { kind: "error", span: this.spanFrom(span) };
  }

  /** Steps over the rest of a `/…/` literal: to its closing `/`, but never past its line or a bracket it is inside. */
  private skipRegexLiteral(): void {
    let depth = 0;
    for (;;) {
      const kind = this.cursor.kindAt(this.cursor.position);
      if (kind === "eof" || kind === "newline" || (depth === 0 && isCloser(kind))) return;
      this.cursor.position++;
      if (kind === "/" && depth === 0) return;
      if (kind === "(" || kind === "[" || kind === "{") depth++;
      else if (isCloser(kind)) depth--;
    }
  }

  private interpolation(segments: readonly Segment[], span: Span): Expr {
    const parts: (string | Expr)[] = [];
    for (const segment of segments) {
      if (typeof segment === "string") {
        parts.push(segment);
        continue;
      }
      if (this.unwinding) return { kind: "error", span };
      const { tokens, ...said } = lexInterpolation(this.lexed, segment);
      const inner = new Parser(this.lexed, tokens, this.entryErrors, this.depthBudget, this.depth, "`}`");
      parts.push(this.entryErrors.interpolated(said, () => inner.interpolatedExpression()));
      this.unwindingFor ??= inner.unwindingFor;
    }
    return { kind: "interpolation", parts: exactly(parts), span };
  }
}

const isWord = (token: Token, word: string): boolean => token.kind === "name" && token.text === word;

/** Whether a string or a tagged literal holds a `${…}`. */
const interpolates = (token: Token): boolean =>
  (token.kind === "string" || token.kind === "tagged") && token.segments !== undefined;

/** The tokens an expression can begin with. */
const STARTS_EXPRESSION: ReadonlySet<TokenKind> = new Set<TokenKind>([
  "name",
  "number",
  "string",
  "multilineString",
  "tagged",
  "refused",
  "{",
  "[",
  "(",
  "#",
  "$",
  "~",
  ".",
  "!",
  "-",
  "*",
  "..",
]);

/** The tokens a range's bound can begin with: an operand's, which neither a default's `*` nor a range's `..` begins. */
const STARTS_BOUND: ReadonlySet<TokenKind> = new Set(
  [...STARTS_EXPRESSION].filter((kind) => kind !== "*" && kind !== ".."),
);

/** What no unit holds: brackets, separators, numbers, literals and the dots, which the grammar reads wherever they are (SPEC §2.5). */
const NEVER_IN_A_UNIT: ReadonlySet<TokenKind> = new Set<TokenKind>([
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  ",",
  ".",
  "..",
  "...",
  "number",
  "string",
  "multilineString",
  "tagged",
  "refused",
  "newline",
  "docComment",
  "eof",
]);

const MAX_UNIT_POWER = 2 ** 31 - 1;

/** Whether `kind`, after `operator`, begins an operand of it: a `*` only an arm's, and neither a sign nor a `..` an operand of `..` or a tighter operator (SPEC §2.6). */
function beginsOperandOf(operator: TokenKind, kind: TokenKind): boolean {
  if (kind === "*") return operator === "|";
  if (kind === "-" || kind === "..") return !bindsAsRangeOrTighter(operator);
  return STARTS_EXPRESSION.has(kind);
}

/** Whether the token at raw `index` is a unit's, as the grammar has no use for it there: an operator with no operand of its own after it, or what the grammar never reads after a value (SPEC §2.5). */
function inUnitAt(cursor: TokenCursor, index: number): boolean {
  const kind = cursor.kindAt(index);
  if (NEVER_IN_A_UNIT.has(kind) || kind === "name" || kind === "superscript") return false;
  return !isInfixOperator(kind) || !beginsOperandOf(kind, cursor.kindAt(cursor.visibleIndex(index + 1)));
}

/** A unit as a number's position gives it: its terms, the raw index past its last token, and what is wrong in it. */
interface PlacedUnit {
  readonly terms: UnitTerm[];
  readonly end: number;
  readonly problems: readonly { readonly message: string; readonly token: Token }[];
}

/** The unit of the number before raw `index`: what the grammar does not read there, from the next token on the number's line to a space or a line end; none where the grammar reads it (SPEC §2.5). */
function unitAt(cursor: TokenCursor, index: number): PlacedUnit | undefined {
  const first = cursor.tokenAt(index);
  if (first.kind === "name" ? first.text === "if" : !inUnitAt(cursor, index)) return undefined;
  const terms: UnitTerm[] = [];
  const problems: { message: string; token: Token }[] = [];
  let name = "";
  let power: number | undefined;
  let below = false;
  let awaiting: Token | undefined;
  const close = (): void => {
    if (name) terms.push({ name: foldName(name), power: (below ? -1 : 1) * (power ?? 1) });
    name = "";
    power = undefined;
  };
  let at = index;
  for (; ; at++) {
    const token = cursor.tokenAt(at);
    if (at > index && token.start !== cursor.tokenAt(at - 1).end) break;
    if (token.kind === "name") {
      const parts = token.text.split(UNIT_DOT);
      if (power !== undefined && parts[0]) break;
      for (const [place, part] of parts.entries()) {
        if (place > 0) {
          if (!name) problems.push({ message: "`·` joins a unit's names and begins none, as in `N·m`", token });
          close();
          awaiting = token;
        }
        if (part) {
          name += part;
          awaiting = undefined;
        }
      }
    } else if (token.kind === "superscript") {
      if (!name || power !== undefined) break;
      if (token.value === 0)
        problems.push({ message: `${quoted(name + token.text)} is no unit — leave it out`, token });
      power = token.value === 0 ? 1 : Math.sign(token.value) * Math.min(Math.abs(token.value), MAX_UNIT_POWER);
    } else if (token.kind === "/" && name && continuesUnit(cursor, at + 1)) {
      close();
      if (below) {
        const message = "a second `/` in a unit — all that follows the first is below the line, as in `kg/m·s²`";
        problems.push({ message, token });
      }
      below = true;
    } else if (inUnitAt(cursor, at)) {
      if (power !== undefined) break;
      name += token.text;
      awaiting = undefined;
    } else {
      break;
    }
  }
  if (awaiting) problems.push({ message: "`·` joins a unit's names, and none follows it", token: awaiting });
  close();
  return { terms, end: at, problems };
}

/** Whether the token at raw `index`, written straight after a unit's `/`, begins the unit's next term. */
function continuesUnit(cursor: TokenCursor, index: number): boolean {
  const token = cursor.tokenAt(index);
  if (token.start !== cursor.tokenAt(index - 1).end) return false;
  return token.kind === "name" ? !token.text.startsWith(UNIT_DOT) : inUnitAt(cursor, index);
}

/** A unit's terms as a quantity spells them, `kg·m/s²`: what `1` followed by `text` reads as alone; undefined where that is no unit (SPEC §6.2). */
export function parseUnit(text: string): readonly UnitTerm[] | undefined {
  const { tokens, errors } = lex(`1${text}`);
  if (errors.length || tokens[0]?.kind !== "number" || tokens[1]?.start !== 1) return undefined;
  const cursor = new TokenCursor(tokens);
  const unit = unitAt(cursor, 1);
  if (!unit || unit.problems.length || cursor.tokenAt(unit.end - 1).end !== tokens.at(-1)!.start) return undefined;
  return unit.terms;
}

function startsKeyedEntry(next: TokenKind, then: TokenKind): boolean {
  return next === ":" || next === "=" || (next === "?" && then === ":");
}

function canStartGuard(kind: TokenKind): boolean {
  return ![":", "?", "=", "newline", ",", "eof", "}", "]", ")"].includes(kind);
}

const integerLiteralOf = ({ integer }: { integer?: IntegerLiteral }): { integer?: IntegerLiteral } =>
  integer ? { integer } : {};

/** A name a message can tell the author to write as it is: an identifier, else `name`. */
const identified = (name: string | undefined): string => (name !== undefined && isIdentifier(name) ? name : "name");

/** A key as its entry writes it, sigils and all; a computed key `(…)`. */
const keyWritten = (head: FieldHead): string =>
  head.kind === "computedField" ? "(…)" : `${sigilOf(head)}${keyText(head.name)}`;

/** `true`, `false`, `null` and `_` as a name, which none of them is. */
const reservedName = (name: string, names: string): string =>
  name === "_" ? "`_` is a key only in a key rule, `_: T`" : `${quoted(name)} is a value, and names no ${names}`;
