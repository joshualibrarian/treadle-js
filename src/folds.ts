import { awaiting } from "./awaiting.ts";
import type { Applying, Evaluator } from "./evaluator.ts";
import { HOST_EXPRESSION } from "./fields.ts";
import type { Iterating } from "./math-built-in.ts";
import { quoted } from "./message-text.ts";
import { integerValue } from "./numbers.ts";
import { isInsideShape } from "./scope.ts";
import { BOTTOM, isConstraint, isOpen, type Value, type ValueOf } from "./value.ts";
import { valueText } from "./value-text.ts";

/** `math.sum` and `math.fold`, which apply a function of their own (SPEC §7.5). */
export class Folds {
  constructor(private readonly evaluator: Evaluator) {}

  /** `math.sum` or `math.fold`, by the name it is called by, of `args`, applied where `at` says. */
  applied(iterating: { name: string; iterates: Iterating }, args: readonly Value[], at: Applying): Value {
    const evaluator = this.evaluator;
    const iterator = quoted(iterating.name);
    const [source = BOTTOM, start = BOTTOM, step = BOTTOM] = args;
    const folding = iterating.iterates === "fold" ? step : undefined;
    if (folding && folding.kind !== "function") {
      return evaluator.fail("type-mismatch", `${iterator} applies a function, not ${valueText(folding)}`, at.span);
    }
    const inShape = isInsideShape(at.call?.scope);
    // In a shape, what a field the shape leaves open bounds is open too, as an operator's operand is.
    if (isOpen(source) && inShape) return awaiting([at.written[0], source]);
    const written = at.written[0];
    const rounds = evaluator.comprehensions.elementsOf(
      written ? evaluator.readPast(written, source) : source,
      evaluator.placed(written?.span ?? at.span),
      iterator,
      written,
    );
    if (!rounds) return BOTTOM;
    // What reading the elements finds is named where the call lands (SPEC §3.5).
    return evaluator.within({ landing: evaluator.reading.path }, () => {
      if (!folding) return this.sum(rounds, at, { inShape });
      const call = at.call?.expr ?? HOST_EXPRESSION;
      return this.fold(rounds, start, folding, { ...at, by: iterator, written: [call, call] });
    });
  }

  /** The elements added left to right; a sum of nothing is 0. */
  private sum(rounds: Iterable<[Value, Value]>, at: Applying, { inShape }: { inShape: boolean }): Value {
    const evaluator = this.evaluator;
    let total: Value | undefined;
    for (const [, element] of rounds) {
      if (!evaluator.budget.spendStep()) return BOTTOM;
      const term = evaluator.defaultOf(element);
      const settled = this.settled(term, at);
      if (settled) return settled;
      if (isConstraint(term)) {
        return inShape ? awaiting([at.written[0], term]) : evaluator.operators.unsettled("+", term, at.span);
      }
      total = total === undefined ? term : evaluator.arithmetic.operate("+", total, term, at.span);
      if (total.kind === "bottom") return BOTTOM;
    }
    return total ?? integerValue(0n);
  }

  /** Each element carried through `step` with what the step before gave, `start` before the first. */
  private fold(rounds: Iterable<[Value, Value]>, start: Value, step: ValueOf<"function">, stepAt: Applying): Value {
    const evaluator = this.evaluator;
    let carried = start;
    for (const [, element] of rounds) {
      if (!evaluator.budget.spendStep()) return BOTTOM;
      const term = evaluator.defaultOf(evaluator.invoke(step, [carried, element], stepAt));
      const settled = this.settled(term, stepAt);
      if (settled) return settled;
      carried = term;
    }
    return carried;
  }

  /** What a term settles the fold to: ⊥, or, where it waits for the run, the call as a formula. */
  private settled(term: Value, at: Applying): Value | undefined {
    if (term.kind === "bottom") return BOTTOM;
    const { formulas } = this.evaluator;
    return at.call && formulas.waits(term) ? formulas.of(at.call.expr, at.call.scope) : undefined;
  }
}
