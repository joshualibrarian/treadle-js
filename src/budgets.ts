import type { ErrorCode, TreadleError } from "./errors.ts";
import { counted, grouped } from "./message-text.ts";
import { noPlace } from "./source.ts";

/** What a load or a run may spend, resource by resource (SPEC §11). */
export interface Budgets {
  /** Evaluations, meets, calls, generated entries and items, and the size of what is exported. */
  steps: number;
  /** The UTF-16 code units of one string. */
  stringLength: number;
  /** How deep the source and evaluation nest. */
  depth: number;
  /** The fields a load or a run makes. */
  fields: number;
  /** The steps of one pattern's match. */
  patternSteps: number;
  /** The size of one pattern's compiled program. */
  patternProgram: number;
  /** The bits of an exact number's parts. */
  numberBits: number;
}

/** The defaults SPEC §11 states: generous for authored content, fatal to blowups. */
export const DEFAULT_BUDGETS: Readonly<Budgets> = Object.freeze({
  steps: 2_000_000,
  stringLength: 1 << 20,
  depth: 400,
  fields: 200_000,
  patternSteps: 100_000,
  patternProgram: 10_000,
  numberBits: 4096,
});

/** The defaults with each budget `layers` set laid over them in turn; a host may set a budget, never remove one (SPEC §11). */
export function budgetsOf(...layers: (Partial<Budgets> | undefined)[]): Budgets {
  const budgets: Budgets = { ...DEFAULT_BUDGETS };
  for (const layer of layers) {
    for (const name of Object.keys(DEFAULT_BUDGETS) as (keyof Budgets)[]) {
      const amount = layer?.[name];
      if (amount === undefined) continue;
      if (!Number.isSafeInteger(amount) || amount < 0) {
        throw new RangeError(`the ${name} budget is ${amount} — a budget is a whole number, 0 or more`);
      }
      budgets[name] = amount;
    }
  }
  return Object.freeze(budgets);
}

/** What a built-in asks of the budget it spends: whether an exact number of that size fits (SPEC §11). */
export interface NumberBudget {
  allowsExactNumber(numerator: bigint, denominator: bigint): boolean;
  allowsBits(count: bigint): boolean;
}

/** What a load or a run spent of its budgets, as a host reads it (SPEC §11). */
export interface BudgetSpent {
  /** The budgets it spends from. */
  readonly budgets: Budgets;
  /** The error that says which budget ran out, with no place; none where none did. */
  readonly exhaustion: TreadleError | undefined;
  /** The steps it has taken (SPEC §11). */
  readonly stepsTaken: number;
  /** The steps it has left before `steps` runs out. */
  readonly stepsLeft: number;
}

/** What `budget` has spent so far, as a host reads it: its figures, frozen, and no way to spend. */
export function spentOf(budget: Budget): BudgetSpent {
  const { budgets, exhaustion, stepsTaken, stepsLeft } = budget;
  return Object.freeze({ budgets, exhaustion, stepsTaken, stepsLeft });
}

/** Frames the evaluator spends around a value nested exactly `depth` deep. */
const EVALUATION_DEPTH_MARGIN = 16;

/** The budgets a load or a run is judged by, and what it has spent of them. */
interface Tally {
  readonly budgets: Budgets;
  steps: number;
  fieldsMade: number;
}

const tallyOf = (budgets: Budgets): Tally => ({ budgets, steps: 0, fieldsMade: 0 });

/** One load's or run's spending against its `Budgets`: the first check that fails exhausts it for good, so evaluation unwinds and the reason is reported once. */
export class Budget implements BudgetSpent, NumberBudget {
  /** @internal Where a pattern keeps what it answered of each subject, for what spends this budget: a load's and its
   *  runs' memory (`LoadMemory.patternAnswers`), so a load spends the same whatever was loaded before it. */
  answers?: WeakMap<object, Map<string, boolean>>;
  private reason?: TreadleError;
  private tally: Tally;
  /** What reading the standard library spends, under the defaults (SPEC §11). */
  private library?: Tally;

  /** What spends it, as its error names it: the load, or a run. */
  private readonly spender: string;

  constructor(budgets: Partial<Budgets> = {}, { atRun = false }: { atRun?: boolean } = {}) {
    this.spender = atRun ? "this run" : "the load";
    this.tally = tallyOf(budgetsOf(budgets));
  }

  get budgets(): Budgets {
    return this.tally.budgets;
  }

  /** `read`, of the standard library's own text: under the default budgets, spending none of these (SPEC §11). */
  asLibrary<T>(read: () => T): T {
    const outer = this.tally;
    this.tally = this.library ??= tallyOf(DEFAULT_BUDGETS);
    try {
      return read();
    } finally {
      this.tally = outer;
    }
  }

  /** `read` on fresh counters of these budgets, which ran out for it alone: a load's verification, or a host's meet in a load's context, which leaves the load's spending as it was (SPEC §11, §12.2, §12.6). */
  afresh<T>(read: () => T): { value: T; exhaustion: TreadleError | undefined } {
    const { tally, library, reason } = this;
    this.tally = tallyOf(tally.budgets);
    this.library = undefined;
    this.reason = undefined;
    try {
      const value = read();
      return { value, exhaustion: this.reason };
    } finally {
      this.tally = tally;
      this.library = library;
      this.reason = reason;
    }
  }

  get exhausted(): boolean {
    return this.reason !== undefined;
  }

  get exhaustion(): TreadleError | undefined {
    return this.reason;
  }

  exhaust(code: ErrorCode, message: string): false {
    this.reason ??= { code, message, span: noPlace() };
    return false;
  }

  get stepsTaken(): number {
    return this.tally.steps;
  }

  get stepsLeft(): number {
    return Math.max(0, this.budgets.steps - this.tally.steps);
  }

  spendStep(): boolean {
    return this.spendSteps(1);
  }

  /** What exporting `size` values costs, charged where a load's or a run's value is whole (SPEC §11). */
  spendExport(size: number): boolean {
    return this.spendSteps(Math.min(size, this.stepsLeft + 1));
  }

  spendSteps(count: number): boolean {
    if (this.reason) return false;
    this.tally.steps += count;
    if (this.tally.steps <= this.tally.budgets.steps) return true;
    return this.exhaust("budget-steps", `evaluation took more than ${counted(this.budgets.steps, "step")}`);
  }

  spendField(): boolean {
    if (this.reason) return false;
    if (++this.tally.fieldsMade <= this.tally.budgets.fields) return true;
    return this.exhaust("budget-fields", `${this.spender} made more than ${counted(this.budgets.fields, "field")}`);
  }

  allowsString(length: number): boolean {
    if (this.reason) return false;
    if (length <= this.tally.budgets.stringLength) return true;
    return this.exhaust(
      "budget-string-length",
      `a string would be longer than ${counted(this.budgets.stringLength, "UTF-16 code unit")}`,
    );
  }

  allowsUnitPower(power: number): boolean {
    if (this.reason) return false;
    if (Math.abs(power) <= this.tally.budgets.numberBits) return true;
    return this.exhaust("budget-number-bits", `a unit's power is past ${grouped(this.budgets.numberBits)}`);
  }

  allowsBits(count: bigint): boolean {
    if (this.reason) return false;
    if (count <= BigInt(this.tally.budgets.numberBits)) return true;
    return this.exhaustNumberBits();
  }

  allowsExactNumber(numerator: bigint, denominator: bigint): boolean {
    if (this.reason) return false;
    const magnitude = numerator < 0n ? -numerator : numerator;
    const bits = BigInt(this.tally.budgets.numberBits);
    if (magnitude >> bits === 0n && denominator >> bits === 0n) return true;
    return this.exhaustNumberBits();
  }

  /** An exact number past `numberBits`: said by the budget, since what a number reaches is each implementation's count (SPEC §11). */
  private exhaustNumberBits(): false {
    return this.exhaust("budget-number-bits", `an exact number grew past ${counted(this.budgets.numberBits, "bit")}`);
  }

  /** Decided from the digit count alone, before the literal's value is built. */
  allowsLiteralDigits(digits: number): boolean {
    if (this.reason) return false;
    if (digits <= Math.floor(this.tally.budgets.numberBits * Math.log10(2)) + 1) return true;
    return this.exhaust(
      "budget-number-bits",
      `a number literal of ${counted(digits, "digit")} is past the number budget of ${counted(this.budgets.numberBits, "bit")}`,
    );
  }

  allowsDepth(depth: number): boolean {
    if (this.reason) return false;
    if (depth <= this.tally.budgets.depth + EVALUATION_DEPTH_MARGIN) return true;
    return this.exhaust("budget-depth", `evaluation nests deeper than ${counted(this.budgets.depth, "level")}`);
  }
}
