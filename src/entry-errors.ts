import { firstIndexAtOrAfter } from "./collections.ts";
import type { ErrorCode, TreadleError } from "./errors.ts";
import type { Lexed } from "./lexer.ts";

/** Codes that leave an entry malformed: what reads it reads ⊥, quietly (SPEC §12.2). */
export const MALFORMING_CODES: ReadonlySet<ErrorCode> = new Set(["syntax", "budget-depth", "reserved-name"]);

/** An entry or a list item being read from `start`; malformed by its first error alone (SPEC §12.2). */
class OpenEntry {
  /** Where its error was found: a refused character's place, or the token where the grammar found its error. */
  errorAt?: number;
  /** The grammar's first error stops reading it, though a refusal before that is its error. */
  stopped = false;
  /** What the lexers of the interpolations read in it refused, where no entry inside them claimed it. */
  readonly interpolatedRefusals: TreadleError[] = [];

  constructor(readonly start: number) {}
}

/** What the lexer said, in source order, each claimed by the entry it falls in; a run of claimed ones is stepped over at once. */
class LexerErrors {
  private readonly errors: TreadleError[];
  /** Where a search from each error goes next: to itself while it is unclaimed, else toward the next one that is. */
  private readonly next: Int32Array;

  constructor(errors: Iterable<TreadleError>) {
    this.errors = [...errors].sort((first, second) => first.span.start - second.span.start);
    this.next = Int32Array.from(this.errors, (_, index) => index);
  }

  /** The first one no entry has claimed from `from` through `through`. */
  firstUnclaimed(from: number, through: number): TreadleError | undefined {
    const error = this.errors[this.unclaimedFrom(this.indexAt(from))];
    return error && error.span.start <= through ? error : undefined;
  }

  /** Claims those unclaimed from `from` up to `end`, and answers them in order. */
  claim(from: number, end: number): TreadleError[] {
    const claimed: TreadleError[] = [];
    let index = this.unclaimedFrom(this.indexAt(from));
    while (index < this.errors.length && this.errors[index]!.span.start < end) {
      claimed.push(this.errors[index]!);
      this.next[index] = index + 1;
      index = this.unclaimedFrom(index + 1);
    }
    return claimed;
  }

  /** Unclaims every one from `from` on, for an entry read again. */
  release(from: number): void {
    const first = this.indexAt(from);
    for (let index = first; index < this.errors.length; index++) this.next[index] = index;
    for (let index = 0; index < first; index++) if (this.next[index]! > first) this.next[index] = first;
  }

  /** Those no entry claimed, in order. */
  unclaimed(): TreadleError[] {
    return this.errors.filter((_, index) => this.next[index] === index);
  }

  /** The first error at or after `position`. */
  private indexAt(position: number): number {
    return firstIndexAtOrAfter(this.errors.length, (index) => this.errors[index]!.span.start < position);
  }

  /** The first unclaimed error at or after `index`, the way there shortened for the next search. */
  private unclaimedFrom(index: number): number {
    let found = index;
    while (found < this.errors.length && this.next[found] !== found) found = this.next[found]!;
    for (let step = index; step < found; ) {
      const after = this.next[step]!;
      this.next[step] = found;
      step = after;
    }
    return found;
  }
}

/** What one lexer said: what it refused, which malforms the entry it falls in. */
class LexerSaid {
  readonly refusals: LexerErrors;

  constructor({ refusals }: Pick<Lexed, "refusals">) {
    this.refusals = new LexerErrors(refusals);
  }
}

/** The entries being read and the one error each reports: its first, a character a lexer refused or the grammar's, and nothing after it (SPEC §12.2). */
export class EntryErrors {
  private readonly reported: TreadleError[] = [];
  private readonly fragment: LexerSaid;
  /** What the fragment's lexer said, then what the lexer of each interpolation being read said, innermost last. */
  private readonly lexers: LexerSaid[];
  /** What the fragment's lexer refused in a comment, which is no entry's text. */
  private readonly inComments: readonly TreadleError[];
  private reading = new OpenEntry(0);
  /** The root entry being read, whose error nesting past `depth` is (SPEC §11). */
  private rootEntry?: OpenEntry;
  /** Whether text is being read on trial, all it says taken back. */
  private trying = false;

  constructor(lexed: Omit<Lexed, "tokens">) {
    this.fragment = new LexerSaid(lexed);
    this.lexers = [this.fragment];
    this.inComments = lexed.inComments;
  }

  /** How many errors have been reported. */
  get count(): number {
    return this.reported.length;
  }

  /** The entry being read, to `resume` once the entries inside it are read. */
  get current(): OpenEntry {
    return this.reading;
  }

  /** Where the entry being read begins. */
  get entryStart(): number {
    return this.reading.start;
  }

  /** Whether the entry being read has stopped at an error. */
  get stopped(): boolean {
    return this.reading.stopped;
  }

  /** Whether text is being read on trial. */
  get onTrial(): boolean {
    return this.trying;
  }

  /** Every error reported, and what the fragment's lexer said outside every entry, in the order of their places. */
  said(): TreadleError[] {
    const outside = [...this.fragment.refusals.unclaimed(), ...this.inComments];
    const errors = [...this.reported, ...outside];
    return errors.sort((first, second) => first.span.start - second.span.start);
  }

  /** What `read` reads of an interpolation `lexed` lexed, each thing that lexer said claimed in its place in its entry (SPEC §12.2). */
  interpolated<T>(lexed: Omit<Lexed, "tokens">, read: () => T): T {
    const said = new LexerSaid(lexed);
    this.lexers.push(said);
    let value: T;
    try {
      value = read();
    } finally {
      this.lexers.pop();
    }
    for (const error of lexed.inComments) this.reported.push(error);
    for (const error of said.refusals.unclaimed()) this.reading.interpolatedRefusals.push(error);
    return value;
  }

  /** Reports the entry's error, found at `foundAt`, unless it has one or a character refused before is it, and stops reading it. */
  report(error: TreadleError, foundAt: number): void {
    const entry = this.reading;
    entry.stopped = true;
    if (entry.errorAt !== undefined || this.refusedBefore(foundAt, entry)) return;
    entry.errorAt = foundAt;
    this.reported.push(error);
  }

  /** Reports what leaves its entry well formed, unless the entry has its error or a character refused before explains it. */
  reportBeside(error: TreadleError): void {
    const entry = this.reading;
    if (entry.errorAt !== undefined || this.refusedBefore(error.span.start, entry)) return;
    this.reported.push(error);
  }

  /** Reports nesting past `depth` found at `foundAt` as the root entry's error, unless a character refused before is it (SPEC §11). */
  reportTooDeep(error: TreadleError, foundAt: number): void {
    const entry = this.rootEntry ?? this.reading;
    if (entry.errorAt !== undefined || this.refusedBefore(foundAt, entry)) return;
    entry.errorAt = foundAt;
    this.reported.push(error);
  }

  /** Whether `read`, which answers where the text it read ends, says nothing from `from` there, a lexer included; all it says is taken back. */
  saysNothing(from: number, read: () => number): boolean {
    const entry = this.reading;
    const root = this.rootEntry;
    const before = {
      reported: this.reported.length,
      errorAt: entry.errorAt,
      stopped: entry.stopped,
      rootErrorAt: root?.errorAt,
      refusals: entry.interpolatedRefusals.length,
    };
    this.trying = true;
    try {
      const end = read();
      const lexerSaid = this.lexers.some((said) => said.refusals.firstUnclaimed(from, end - 1) !== undefined);
      return (
        !lexerSaid &&
        this.reported.length === before.reported &&
        entry.stopped === before.stopped &&
        entry.interpolatedRefusals.length === before.refusals
      );
    } finally {
      this.trying = false;
      this.reported.length = before.reported;
      entry.errorAt = before.errorAt;
      entry.stopped = before.stopped;
      if (root) root.errorAt = before.rootErrorAt;
      entry.interpolatedRefusals.length = before.refusals;
      for (const said of this.lexers) said.refusals.release(from);
    }
  }

  begin(start: number): void {
    this.reading = new OpenEntry(start);
  }

  /** The entry the entries just read are inside, read on. */
  resume(entry: OpenEntry): void {
    this.reading = entry;
  }

  /** The entry being read, as a root entry. */
  beginRoot(): void {
    this.rootEntry = this.reading;
  }

  /** Ends the entry at `end`, claiming what the lexers said in it before its error, and answers whether it is malformed. */
  end(end: number): boolean {
    const entry = this.reading;
    // Text past the error of an entry it is in, a refusal before it or the root entry's error, is not read (SPEC §12.2).
    const before = this.refusedAround(entry) ?? entry.errorAt ?? this.rootEntry?.errorAt;
    const refusals = [
      ...this.lexers.flatMap((said) => said.refusals.claim(entry.start, end)),
      ...entry.interpolatedRefusals,
    ];
    const refused = firstPlaced(refusals);
    const refusedFirst = refused !== undefined && (before === undefined || refused.span.start <= before);
    if (refusedFirst) this.reported.push(refused);
    return refused !== undefined || entry.errorAt !== undefined;
  }

  /** The root entry, to be read again from `start`: what was reported since `count` was `reported` is dropped, and what it claimed unclaimed. */
  rewind(start: number, reported: number): void {
    this.begin(start);
    this.rootEntry = this.reading;
    this.reported.length = reported;
    this.fragment.refusals.release(start);
  }

  /** Whether a refusal no entry has claimed holds through `at` in `entry` or an entry it is in, before whose error nothing is read (SPEC §12.2). */
  private refusedBefore(at: number, entry: OpenEntry): boolean {
    const from = (this.rootEntry ?? entry).start;
    return (
      this.lexers.some((said) => said.refusals.firstUnclaimed(from, at) !== undefined) ||
      entry.interpolatedRefusals.some((refused) => refused.span.start <= at)
    );
  }

  /** Where a refusal no entry has claimed holds in an entry `entry` is in, before `entry` begins. */
  private refusedAround(entry: OpenEntry): number | undefined {
    const root = this.rootEntry;
    if (!root || root === entry) return undefined;
    const refusals = this.lexers.map((said) => said.refusals.firstUnclaimed(root.start, entry.start - 1));
    return firstPlaced(refusals.filter((refused) => refused !== undefined))?.span.start;
  }
}

const firstPlaced = (errors: readonly TreadleError[]): TreadleError | undefined =>
  errors.reduce<TreadleError | undefined>(
    (first, error) => (first && first.span.start <= error.span.start ? first : error),
    undefined,
  );
