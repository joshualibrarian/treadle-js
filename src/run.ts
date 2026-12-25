import { Budget, type BudgetSpent, type Budgets, budgetsOf, spentOf } from "./budgets.ts";
import { ownEntry } from "./collections.ts";
import { DEVICE, deviceAtRun } from "./device.ts";
import { Errors, type TreadleError } from "./errors.ts";
import type { Evaluation } from "./evaluation.ts";
import { Evaluator } from "./evaluator.ts";
import { exportSize } from "./export.ts";
import type { Binding } from "./fields.ts";
import { contractCheckFor } from "./host-check.ts";
import { nestedTooDeep, withinHostStack } from "./host-stack.ts";
import { handedOver, hostAnswerBinding, oracleStep } from "./import.ts";
import { noPlace } from "./source.ts";
import { checkClosedness, type FieldAt, settleUndecidedDisjunctions } from "./sweep.ts";
import { keptBy } from "./treadle.ts";
import { BOTTOM, isKeyed, type Value, type ValueOf } from "./value.ts";

/** A value that waits for a run, which `Run.evaluate` evaluates (SPEC §10.4). */
export type Formula = ValueOf<"formula">;

/** How a `Run` evaluates: its budgets. */
export interface RunOptions {
  /** Defaults to the load's budgets (SPEC §11). */
  readonly budgets?: Partial<Budgets>;
}

/** What a run gives the host: a value, and what the run said computing it. */
export interface RunResult {
  /** What the formula or the call comes to: ⊥ where it failed. */
  readonly value: Value;
  /** What the run said computing it, each fault once. */
  readonly errors: readonly TreadleError[];
}

/** One run of a loaded bundle's formulas: its oracles' answers, read when asked, and one budget (SPEC §10.4, §11). */
export class Run {
  private readonly spending: Budget;
  private readonly answers = new Map<string, Binding>();
  /** What the run has said, each fault once, and none its load said. */
  private readonly errors: Errors;
  private readonly evaluator: Evaluator;
  private busy = false;

  /** What the run has spent of its budgets so far (SPEC §11). */
  get budget(): BudgetSpent {
    return spentOf(this.spending);
  }

  constructor(evaluation: Evaluation, answers: Record<string, unknown> = {}, options: RunOptions = {}) {
    this.spending = new Budget(budgetsOf(evaluation.budget.budgets, options.budgets), { atRun: true });
    const kept = keptBy(evaluation);
    this.spending.answers = kept.memory.patternAnswers;
    this.errors = new Errors({ errors: kept.errors });
    this.evaluator = new Evaluator({
      errors: this.errors,
      declarations: evaluation.declarations,
      budget: this.spending,
      text: kept.text,
      loadMemory: kept.memory,
      run: { answers: { fields: this.answers } },
      ...(isKeyed(evaluation.root) ? { bundle: evaluation.root } : {}),
    });
    const { contracts } = evaluation.declarations;
    const answered = new Map(handedOver(answers));
    const hostDevice = answered.get(DEVICE);
    answered.set(DEVICE, () => deviceAtRun(hostDevice?.()));
    for (const [name, read] of answered) {
      const contract = ownEntry(contracts, name);
      // What answers a constant's fields is held field by field, to the parts of the contract that wait for it (SPEC §10.2).
      const held = contract && !kept.memory.constants.has(name);
      const check = held ? { contractCheck: contractCheckFor(name, contract) } : {};
      this.answers.set(
        name,
        hostAnswerBinding(name, read, { fields: this.answers }, { ...check, path: oracleStep(name) }),
      );
    }
  }

  /** A formula's value at this run (SPEC §10.4); any other value is its own. */
  evaluate(value: Value): RunResult {
    if (value.kind !== "formula") return this.answering(() => value);
    const at = { path: value.path ?? [], span: value.body.span };
    return this.answering(() => this.evaluator.formulas.valueAtRun(value, { asked: true }), at);
  }

  /** `fn`, a function or a formula giving one, called with `args`, each read as an answer is (SPEC §10.4, §12.6). */
  call(fn: Value, args: readonly unknown[]): RunResult {
    return this.answering(() => {
      const evaluator = this.evaluator;
      const values = args.map((raw, i) =>
        evaluator.hostFunctions.hostData(raw, { said: `argument ${i + 1}`, span: noPlace() }),
      );
      return values.some((value) => value.kind === "bottom") ? BOTTOM : evaluator.callByHost(fn, values);
    });
  }

  /** What `compute` gives, read whole and judged as the field `at` names; past this host's stack, the run's budget is spent (SPEC §11). */
  private readWhole(compute: () => Value, at: FieldAt = {}): Value {
    const evaluator = this.evaluator;
    return withinHostStack(
      () => {
        const value = compute();
        evaluator.thunks.forceWhole(value);
        const judgedBefore = evaluator.setAside.judged.length;
        evaluator.setAside.judge(value);
        checkClosedness(evaluator, value, { ...at, judged: evaluator.setAside.judged.slice(judgedBefore) });
        return settleUndecidedDisjunctions(evaluator, value, at);
      },
      () => {
        this.spending.exhaust("budget-depth", nestedTooDeep("this run"));
        return BOTTOM;
      },
    );
  }

  /** What `compute` gives, whole, and what this run says of it. A host's answer cannot ask the run it answers. */
  private answering(compute: () => Value, at?: FieldAt): RunResult {
    if (this.busy) throw new Error("a host's answer cannot ask the run it answers");
    if (this.spending.exhausted) return { value: BOTTOM, errors: [] };
    this.busy = true;
    try {
      const mark = this.errors.length;
      const value = this.readWhole(compute, at);
      if (!this.spending.exhausted) this.spending.spendExport(exportSize(value));
      // A run a budget stopped is ⊥, so a host that exports it anyway expands nothing (SPEC §11).
      if (this.spending.exhaustion) this.errors.say(this.spending.exhaustion);
      return { value: this.spending.exhausted ? BOTTOM : value, errors: this.errors.since(mark) };
    } finally {
      this.busy = false;
    }
  }
}
