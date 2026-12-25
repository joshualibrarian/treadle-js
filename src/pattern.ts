import { Budget, type Budgets, budgetsOf } from "./budgets.ts";
import { getOrCreate, pushAll } from "./collections.ts";
import type { ErrorCode } from "./errors.ts";
import { isStackOverflow, nestedTooDeep } from "./host-stack.ts";
import { counted, patternText, quoted, writtenText } from "./message-text.ts";
import { codePointEscape } from "./unicode-escape.ts";

interface CodePointRange {
  low: number;
  high: number;
}

interface CharacterClass {
  negated: boolean;
  ranges: CodePointRange[];
}

type Node =
  | { kind: "empty" }
  | { kind: "literal"; codePoint: number }
  | { kind: "any" }
  | { kind: "class"; characters: CharacterClass }
  | { kind: "sequence"; parts: Node[] }
  | { kind: "alternation"; parts: Node[] }
  | { kind: "repeat"; body: Node; min: number; max: number };

type Instruction =
  | { kind: "char"; codePoint: number }
  | { kind: "class"; characters: CharacterClass }
  | { kind: "any" }
  | { kind: "split"; first: number; second: number }
  | { kind: "jump"; to: number }
  | { kind: "match" };

type Split = Extract<Instruction, { kind: "split" }>;
type Jump = Extract<Instruction, { kind: "jump" }>;

/** Steps are charged to the evaluation budget in batches of this many. */
const STEPS_PER_CHARGE = 1024;

/** What the portable subset refuses in a pattern, and where. */
export class PatternError extends Error {
  override readonly name = "PatternError";
  /** `pattern-syntax`, `pattern-refused`, or a budget's exhaustion. */
  readonly code: ErrorCode;
  /** Where in the source the construct refused begins, in UTF-16 units; undefined where the whole pattern is at fault. */
  readonly offset?: number;

  private constructor(code: ErrorCode, message: string, offset?: number) {
    super(message);
    this.code = code;
    if (offset !== undefined) this.offset = offset;
  }

  /** @internal The refusal `code` says, `message` saying why, of what begins at `offset`. */
  static of(code: ErrorCode, message: string, offset?: number): PatternError {
    return new PatternError(code, message, offset);
  }
}

/** How `compilePattern` reads a pattern. */
export interface PatternOptions {
  /** The budgets of SPEC §11: a pattern reads `depth`, `patternProgram`, and `patternSteps` for each match. */
  readonly budgets?: Partial<Budgets>;
}

/** A compiled treadle pattern (SPEC §8.2): anchored, strictly regular, matched in linear time. */
export class Pattern {
  private constructor(
    /** The pattern as written, between its backticks. */
    readonly source: string,
    private readonly program: readonly Instruction[],
    private readonly budgets: Budgets,
  ) {}

  /** @internal The pattern `source` writes, compiled to `program` within `budgets`, which a host's match runs within too. */
  static compiled(source: string, program: readonly Instruction[], budgets: Budgets): Pattern {
    return new Pattern(source, program, budgets);
  }

  /** Whether the whole of `subject` matches; undefined where matching it takes more than the `patternSteps` it was compiled within (SPEC §11). */
  matches(subject: string): boolean | undefined {
    const budget = new Budget({ ...this.budgets, steps: Number.MAX_SAFE_INTEGER });
    const matched = this.test(subject, budget);
    return budget.exhausted ? undefined : matched;
  }

  /** @internal Whether the whole of `subject` matches, each step charged to `budget`, once for each subject where
   *  `budget` keeps answers; undefined where it ran out first. */
  test(subject: string, budget: Budget): boolean | undefined {
    const answered = budget.answers && getOrCreate(budget.answers, this, () => new Map<string, boolean>());
    const known = answered?.get(subject);
    if (known !== undefined) return known;
    const hit = new ThompsonMatcher(this.program, this.source, subject, budget).matches();
    if (hit !== undefined) answered?.set(subject, hit);
    return hit;
  }
}

/** A Thompson simulation: each instruction scheduled once per position, so the work is at most the subject's length times the program's (SPEC §8.2). */
class ThompsonMatcher {
  /** By code point, since matching is by code point and astral characters are real text. */
  private readonly codePoints: number[];
  /** Each instruction's last scheduled position: a thread reaching one already reached there is that thread. */
  private readonly scheduledAt: Int32Array;
  /** The closure walk's own stack, since a document controls split chains. */
  private readonly pending: number[] = [];
  private steps = 0;

  constructor(
    private readonly program: readonly Instruction[],
    private readonly source: string,
    subject: string,
    private readonly budget: Budget,
  ) {
    this.codePoints = Array.from(subject, (character) => character.codePointAt(0)!);
    this.scheduledAt = new Int32Array(program.length).fill(-1);
  }

  matches(): boolean | undefined {
    let threads: number[] = [];
    this.schedule(threads, 0, 0);
    for (let position = 0; ; position++) {
      // Anchored: a match counts only once the whole subject is read.
      if (position === this.codePoints.length) {
        return this.finished(threads.some((instruction) => this.program[instruction]!.kind === "match"));
      }
      if (threads.length === 0) return this.finished(false);
      const codePoint = this.codePoints[position]!;
      const next: number[] = [];
      for (const instruction of threads) {
        if (!this.spendStep()) return undefined;
        if (consumes(this.program[instruction]!, codePoint)) this.schedule(next, instruction + 1, position + 1);
      }
      threads = next;
    }
  }

  /** Schedules `from` and what it splits or jumps to, at `position`, into `threads`. */
  private schedule(threads: number[], from: number, position: number): void {
    const { pending } = this;
    pending.push(from);
    while (pending.length) {
      const next = pending.pop()!;
      if (this.scheduledAt[next] === position) continue;
      this.scheduledAt[next] = position;
      const instruction = this.program[next]!;
      if (instruction.kind === "split") pending.push(instruction.second, instruction.first);
      else if (instruction.kind === "jump") pending.push(instruction.to);
      else threads.push(next);
    }
  }

  private spendStep(): boolean {
    this.steps++;
    if (this.steps % STEPS_PER_CHARGE === 0 && !this.budget.spendSteps(STEPS_PER_CHARGE)) return false;
    const limit = this.budget.budgets.patternSteps;
    if (this.steps > limit) {
      this.budget.exhaust(
        "budget-pattern-steps",
        `matching ${patternText(this.source)} took more than ${counted(limit, "step")}`,
      );
      return false;
    }
    return !this.budget.exhausted;
  }

  /** `matched`, once the steps not yet charged in whole runs are charged, so a test costs every step it took. */
  private finished(matched: boolean): boolean | undefined {
    const uncharged = this.steps % STEPS_PER_CHARGE;
    return uncharged === 0 || this.budget.spendSteps(uncharged) ? matched : undefined;
  }
}

function consumes(instruction: Instruction, codePoint: number): boolean {
  switch (instruction.kind) {
    case "char":
      return codePoint === instruction.codePoint;
    case "class":
      return inClass(instruction.characters, codePoint);
    case "any":
      return codePoint !== 0x0a;
    default:
      return false;
  }
}

function inClass(characters: CharacterClass, codePoint: number): boolean {
  return characters.negated !== characters.ranges.some((range) => codePoint >= range.low && codePoint <= range.high);
}

const DIGIT: CodePointRange[] = [{ low: 0x30, high: 0x39 }];
const WORD: CodePointRange[] = [
  { low: 0x30, high: 0x39 },
  { low: 0x41, high: 0x5a },
  { low: 0x5f, high: 0x5f },
  { low: 0x61, high: 0x7a },
];
const SPACE: CodePointRange[] = [
  { low: 0x09, high: 0x0d },
  { low: 0x20, high: 0x20 },
];
const SHORTHANDS: Readonly<Record<string, CharacterClass>> = {
  d: { negated: false, ranges: DIGIT },
  D: { negated: true, ranges: DIGIT },
  w: { negated: false, ranges: WORD },
  W: { negated: true, ranges: WORD },
  s: { negated: false, ranges: SPACE },
  S: { negated: true, ranges: SPACE },
};

const ESCAPED_PUNCTUATION: ReadonlySet<string> = new Set([..."\\/.*+?()[]{}|^$-"]);
const CONTROL_ESCAPES: Readonly<Record<string, number>> = { n: 0x0a, t: 0x09, r: 0x0d, f: 0x0c, v: 0x0b, "0": 0x00 };

/** What ends a sequence: the pattern's end, an alternative's `|`, or a group's `)`. */
const SEQUENCE_ENDS: ReadonlySet<string> = new Set(["", "|", ")"]);
const COUNT = /\{(\d+)(,(\d*))?\}/y;
/** A bounded quantifier compiles to copies, so a count past this is past any `patternProgram`, which the compiler refuses (SPEC §11). */
const MAX_COUNT = 2 ** 31 - 1;

/** A count as written, of any length, compared by its digits (SPEC §8.2). */
function countsPast(count: string, other: string): boolean {
  const [digits, otherDigits] = [count.replace(/^0+/, ""), other.replace(/^0+/, "")];
  return digits.length === otherDigits.length ? digits > otherDigits : digits.length > otherDigits.length;
}

class PatternParser {
  private position = 0;
  private depth = 0;

  constructor(
    private readonly source: string,
    private readonly maxDepth: number,
  ) {}

  parse(): Node {
    const node = this.alternation();
    if (this.position < this.source.length) {
      this.fail("pattern-syntax", "this `)` closes no group — write `\\)` for the character");
    }
    return node;
  }

  private char(offset = 0): string {
    return this.source[this.position + offset] ?? "";
  }

  /** Refuses the pattern at `at`, where the construct refused begins. */
  private fail(code: ErrorCode, message: string, at = this.position): never {
    throw PatternError.of(code, message, at);
  }

  private alternation(): Node {
    const parts: Node[] = [this.sequence()];
    while (this.char() === "|") {
      this.position++;
      parts.push(this.sequence());
    }
    return parts.length === 1 ? parts[0]! : { kind: "alternation", parts };
  }

  private sequence(): Node {
    const parts: Node[] = [];
    while (!SEQUENCE_ENDS.has(this.char())) parts.push(this.quantified());
    if (parts.length === 0) return { kind: "empty" };
    return parts.length === 1 ? parts[0]! : { kind: "sequence", parts };
  }

  private quantified(): Node {
    const atomStart = this.position;
    const atom = this.atom();
    const quantifierStart = this.position;
    const bounds = this.quantifier();
    if (!bounds) return atom;
    const marker = this.char();
    const written = this.source.slice(quantifierStart, this.position);
    if (marker === "?" || marker === "+") {
      this.fail(
        "pattern-refused",
        `${quoted(written + marker)} is a ${marker === "?" ? "lazy" : "possessive"} quantifier — write ${quoted(written)}`,
      );
    }
    if (nullable(atom)) {
      this.fail(
        "pattern-refused",
        "this quantifier repeats what can match nothing — make each repetition match at least one character",
        atomStart,
      );
    }
    if (bounds.countsDown) {
      const [low, high] = written.slice(1, -1).split(",");
      this.fail(
        "pattern-refused",
        `${quoted(`{${low},${high}}`)} counts down — write ${quoted(`{${high},${low}}`)}`,
        quantifierStart,
      );
    }
    return { kind: "repeat", body: atom, min: bounds.min, max: bounds.max };
  }

  private quantifier(): { min: number; max: number; countsDown: boolean } | undefined {
    const character = this.char();
    if (character === "*" || character === "+" || character === "?") {
      this.position++;
      return { min: character === "+" ? 1 : 0, max: character === "?" ? 1 : Infinity, countsDown: false };
    }
    if (character !== "{") return undefined;
    COUNT.lastIndex = this.position;
    const count = COUNT.exec(this.source);
    if (!count) return undefined;
    this.position += count[0].length;
    const low = count[1]!;
    const high = count[2] === undefined ? low : count[3]!;
    const min = Math.min(Number(low), MAX_COUNT);
    if (high === "") return { min, max: Infinity, countsDown: false };
    return { min, max: Math.min(Number(high), MAX_COUNT), countsDown: countsPast(low, high) };
  }

  private codePoint(): number {
    const codePoint = this.source.codePointAt(this.position)!;
    this.position += codePoint > 0xffff ? 2 : 1;
    return codePoint;
  }

  private atom(): Node {
    const character = this.char();
    if (character === "(") return this.group();
    if (character === "[") return this.characterClass();
    if (character === ".") {
      this.position++;
      return { kind: "any" };
    }
    if (character === "^" || character === "$") {
      this.fail("pattern-refused", `${quoted(character)} anchors nothing — a pattern always matches the whole string`);
    }
    if (character === "*" || character === "+" || character === "?") {
      this.fail(
        "pattern-syntax",
        `${quoted(character)} has nothing to repeat — write ${quoted(`\\${character}`)} for the character`,
      );
    }
    if (character === "\\") return this.escape();
    return { kind: "literal", codePoint: this.codePoint() };
  }

  private group(): Node {
    const opener = this.position;
    this.position++;
    if (this.char() === "?") {
      this.fail("pattern-refused", "`(?` begins a group modifier — write a plain `( … )` group", opener);
    }
    if (++this.depth > this.maxDepth) {
      this.fail("budget-depth", `this pattern nests groups deeper than ${counted(this.maxDepth, "level")}`, opener);
    }
    const inner = this.alternation();
    if (this.char() !== ")") this.fail("pattern-syntax", "this `(` is never closed", opener);
    this.position++;
    this.depth--;
    return inner;
  }

  private escape(): Extract<Node, { kind: "literal" | "class" }> {
    const backslash = this.position;
    this.position++;
    const character = this.char();
    if (character === "") {
      this.fail("pattern-syntax", "the pattern ends in a lone `\\` — write `\\\\` for the character", backslash);
    }
    const shorthand = SHORTHANDS[character];
    if (shorthand) {
      this.position++;
      return { kind: "class", characters: shorthand };
    }
    if (character === "u") {
      this.position++;
      const decoded = codePointEscape(this.source, this.position);
      if ("problem" in decoded) this.fail("pattern-syntax", decoded.problem, backslash);
      this.position += decoded.length;
      return { kind: "literal", codePoint: decoded.codePoint };
    }
    if (Object.hasOwn(CONTROL_ESCAPES, character)) {
      this.position++;
      return { kind: "literal", codePoint: CONTROL_ESCAPES[character]! };
    }
    if (ESCAPED_PUNCTUATION.has(character)) {
      this.position++;
      return { kind: "literal", codePoint: character.codePointAt(0)! };
    }
    if (character >= "1" && character <= "9") {
      this.fail(
        "pattern-refused",
        `${quoted(`\\${character}`)} is a backreference — a group captures nothing to refer to`,
        backslash,
      );
    }
    this.fail(
      "pattern-refused",
      `${quoted(writtenText(`\\${String.fromCodePoint(this.source.codePointAt(this.position)!)}`))} is no pattern escape — the escapes are \`\\d \\w \\s\`, their capitals, \`\\n \\t \\r \\f \\v \\0\`, \`\\u\` and the pattern's punctuation`,
      backslash,
    );
  }

  private characterClass(): Node {
    const opener = this.position;
    this.position++;
    const negated = this.char() === "^";
    if (negated) this.position++;
    const ranges: CodePointRange[] = [];
    if (this.char() === "]") {
      this.fail("pattern-syntax", "an empty character class — write `\\]` for the character `]`", opener);
    }
    while (this.char() !== "]") {
      if (this.char() === "") this.fail("pattern-syntax", "this `[` is never closed", opener);
      const low = this.classAtom();
      if (low.single && this.char() === "-" && this.char(1) !== "]" && this.char(1) !== "") {
        this.position++;
        const high = this.classAtom();
        if (!high.single) {
          const written = this.source.slice(high.start, this.position);
          this.fail(
            "pattern-syntax",
            `${quoted(writtenText(written))} cannot end a range — a range's ends are single characters`,
            high.start,
          );
        }
        if (low.ranges[0]!.low > high.ranges[0]!.low) {
          const [from, to] = [
            this.source.slice(low.start, high.start - 1),
            this.source.slice(high.start, this.position),
          ];
          this.fail(
            "pattern-syntax",
            `${quoted(writtenText(`${from}-${to}`))} runs backwards — write ${quoted(writtenText(`${to}-${from}`))}`,
            low.start,
          );
        }
        ranges.push({ low: low.ranges[0]!.low, high: high.ranges[0]!.low });
        continue;
      }
      pushAll(ranges, low.ranges);
    }
    this.position++;
    return { kind: "class", characters: { negated, ranges } };
  }

  /** One item of a character class: a single character, or a shorthand's ranges; `start` is where it is written. */
  private classAtom(): { ranges: CodePointRange[]; single: boolean; start: number } {
    const start = this.position;
    if (this.char() !== "\\") {
      const codePoint = this.codePoint();
      return { ranges: [{ low: codePoint, high: codePoint }], single: true, start };
    }
    const node = this.escape();
    if (node.kind === "literal") {
      return { ranges: [{ low: node.codePoint, high: node.codePoint }], single: true, start };
    }
    const { characters } = node;
    if (characters.negated) {
      const letter = this.source[this.position - 1]!;
      this.fail(
        "pattern-refused",
        `${quoted(`\\${letter}`)} cannot be used in a character class — negate the class instead, as ${quoted(`[^\\${letter.toLowerCase()}]`)}`,
        start,
      );
    }
    return { ranges: characters.ranges, single: false, start };
  }
}

function nullable(node: Node): boolean {
  switch (node.kind) {
    case "empty":
      return true;
    case "literal":
    case "any":
    case "class":
      return false;
    case "sequence":
      return node.parts.every(nullable);
    case "alternation":
      return node.parts.some(nullable);
    case "repeat":
      // A repeated body is never nullable: the parser refuses one.
      return node.min === 0;
  }
}

/** A pattern's tree compiled to the program a `ThompsonMatcher` runs, within `limit` instructions. */
class PatternCompiler {
  private readonly program: Instruction[] = [];

  constructor(private readonly limit: number) {}

  compile(root: Node): Instruction[] {
    this.emit(root);
    this.push({ kind: "match" });
    return this.program;
  }

  // One frame for each node, since a group nests the compile as deep as it nests the pattern (SPEC §11).
  private emit(node: Node): void {
    switch (node.kind) {
      case "empty":
        return;
      case "literal":
        this.push({ kind: "char", codePoint: node.codePoint });
        return;
      case "any":
        this.push({ kind: "any" });
        return;
      case "class":
        this.push({ kind: "class", characters: node.characters });
        return;
      case "sequence":
        for (const part of node.parts) this.emit(part);
        return;
      case "alternation": {
        // Each part but the last splits to itself or on to the next, and jumps to the common end.
        const jumps: Jump[] = [];
        for (const [index, part] of node.parts.entries()) {
          if (index === node.parts.length - 1) {
            this.emit(part);
            continue;
          }
          const split = this.push({ kind: "split", first: 0, second: 0 });
          split.first = this.program.length;
          this.emit(part);
          jumps.push(this.push({ kind: "jump", to: 0 }));
          split.second = this.program.length;
        }
        for (const jump of jumps) jump.to = this.program.length;
        return;
      }
      case "repeat": {
        for (let copy = 0; copy < node.min; copy++) this.emit(node.body);
        if (node.max === Infinity) {
          const loop = this.program.length;
          const split = this.push({ kind: "split", first: loop + 1, second: 0 });
          this.emit(node.body);
          this.push({ kind: "jump", to: loop });
          split.second = this.program.length;
          return;
        }
        // A bounded quantifier expands, `a{1,500}` to 500 copies: the growth `patternProgram` bounds.
        const splits: Split[] = [];
        for (let copy = node.min; copy < node.max; copy++) {
          splits.push(this.push({ kind: "split", first: this.program.length + 1, second: 0 }));
          this.emit(node.body);
        }
        for (const split of splits) split.second = this.program.length;
        return;
      }
    }
  }

  /** `instruction`, appended; past `limit` instructions the pattern is refused (SPEC §11). */
  private push<T extends Instruction>(instruction: T): T {
    this.program.push(instruction);
    if (this.program.length > this.limit) {
      throw PatternError.of(
        "budget-pattern-program",
        `this pattern compiles to more than ${counted(this.limit, "instruction")} — a bounded quantifier is compiled once per repetition`,
      );
    }
    return instruction;
  }
}

/** Compiles a treadle pattern, throwing a `PatternError` where it is outside the portable subset or past its budgets. */
export function compilePattern(source: string, { budgets = {} }: PatternOptions = {}): Pattern {
  const within = budgetsOf(budgets);
  try {
    const node = new PatternParser(source, within.depth).parse();
    return Pattern.compiled(source, new PatternCompiler(within.patternProgram).compile(node), within);
  } catch (thrown) {
    // Its parse, `nullable` and its compiling recurse by group, which `depth` bounds, though a host may raise it past its stack.
    if (isStackOverflow(thrown)) throw PatternError.of("budget-depth", nestedTooDeep("this pattern"));
    throw thrown;
  }
}

/** The pattern `source` writes, or what refuses it. */
export function tryCompilePattern(source: string, budgets: Partial<Budgets>): Pattern | PatternError {
  try {
    return compilePattern(source, { budgets });
  } catch (thrown) {
    if (thrown instanceof PatternError) return thrown;
    throw thrown;
  }
}
