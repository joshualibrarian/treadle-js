import { type Expr, ungrouped } from "./ast.ts";
import type { ContractCheck } from "./declarations.ts";
import type { Evaluator } from "./evaluator.ts";
import { writtenBefore } from "./fields.ts";
import { quoted } from "./message-text.ts";
import type { Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import { BOTTOM, statesData, type Value, type ValueOf } from "./value.ts";

/** What reads a formula, as a cycle at a run names it: a name as written, a taken default, or a constraint (SPEC §10.4). */
export type FormulaRead = { via: string } | "default" | "constraint";

/** What waits for a run, and what it comes to there (SPEC §10.4). */
export class Formulas {
  private readonly running = new Set<Value>();
  private readonly cycled = new WeakSet<Value>();
  /** How many formulas this reading made: a load that made one read an oracle, and is no base for another. */
  made = 0;

  constructor(private readonly evaluator: Evaluator) {}

  /** `expression` in `scope` as a formula: what a run decides, answering to the part of a contract `answersTo` holds. */
  of(expression: Expr, scope: Scope, answersTo?: ContractCheck): Value {
    const { shape, path } = this.evaluator.reading;
    this.made++;
    return {
      kind: "formula",
      body: ungrouped(expression),
      scope,
      syntax: this.evaluator.syntax(shape),
      path,
      ...(shape !== undefined ? { shaped: true as const } : {}),
      ...(answersTo ? { answersTo } : {}),
    };
  }

  /** Whether `value` waits for a run: a formula, at load. */
  waits(value: Value): boolean {
    return value.kind === "formula" && !this.evaluator.atRun;
  }

  /** `value` as `what` reads it — a name, `.name`, `["name"]`, a default or a constraint: at a run, its value. */
  read(value: Value, what: FormulaRead, span: Span): Value {
    if (value.kind !== "formula" || !this.evaluator.atRun) return value;
    if (this.cycled.has(value)) return BOTTOM;
    if (this.running.has(value)) {
      let on = false;
      for (const running of this.running) {
        if (running === value) on = true;
        if (on) this.cycled.add(running);
      }
      const read = typeof what === "string" ? `this ${what}` : `this read of ${quoted(what.via)}`;
      return this.evaluator.fail("reference-cycle", `${read} depends on itself at this run`, span);
    }
    return this.valueAtRun(value);
  }

  /** What `formula` comes to at this run, computed once while kept; one the host `asked` for reads no cycle. */
  valueAtRun(formula: ValueOf<"formula">, { asked = false } = {}): Value {
    const evaluator = this.evaluator;
    if (this.cycled.has(formula)) return BOTTOM;
    const kept = evaluator.memory?.begin(formula);
    if (kept) return kept;
    if (!asked) this.running.add(formula);
    let value: Value | undefined;
    try {
      const { answeredAtRun } = formula;
      const computed =
        formula.knownValue ??
        evaluator.within({ ...evaluator.textOf(formula.syntax ?? {}), path: formula.path ?? [] }, () =>
          answeredAtRun
            ? evaluator.contracts.answerAtRun(answeredAtRun)
            : evaluator.evaluate(formula.body, formula.scope),
        );
      value = this.heldToConstraints(formula, computed);
      return value;
    } finally {
      if (!asked) this.running.delete(formula);
      evaluator.memory?.end(value);
    }
  }

  /** `value`, what `formula` comes to, met with each constraint a shape put on it, read at this run (SPEC §10.4). */
  private heldToConstraints(formula: ValueOf<"formula">, value: Value): Value {
    if (!formula.constraints?.length || value.kind === "bottom") return value;
    // A shape judges the value at the value, wherever it is written; two claims' values disagree at the later (SPEC §12.2).
    const valueAt = value.at;
    let out: Value = value;
    for (const constraint of formula.constraints) {
      const shape = this.constraintAtRun(constraint.shape, constraint.span);
      if (shape.kind === "bottom") return BOTTOM;
      const byClaim =
        statesData(constraint.shape) &&
        !(constraint.shape.kind === "formula" && constraint.shape.body.kind === "range") &&
        valueAt !== undefined &&
        writtenBefore(valueAt, constraint.span);
      const at = byClaim ? constraint.span : (valueAt ?? constraint.span);
      out = this.evaluator.meets.meet(shape, out, at, { path: constraint.path });
      if (out.kind === "bottom") break;
    }
    return out;
  }

  private constraintAtRun(constraint: Value, span: Span): Value {
    if (constraint.kind === "formula") return this.read(constraint, "constraint", span);
    if (constraint.kind === "conjunction") {
      const parts = this.eachAtRun(constraint.parts, span);
      return parts === constraint.parts ? constraint : parts ? { ...constraint, parts: [...parts] } : BOTTOM;
    }
    if (constraint.kind === "disjunction") {
      const values = constraint.arms.map((arm) => arm.value);
      const read = this.eachAtRun(values, span);
      if (!read) return BOTTOM;
      return read === values
        ? constraint
        : { ...constraint, arms: constraint.arms.map((arm, index) => ({ ...arm, value: read[index] ?? arm.value })) };
    }
    return constraint;
  }

  /** Each of `constraints` read at this run: the same array where none changed, none where one is ⊥. */
  private eachAtRun(constraints: readonly Value[], span: Span): readonly Value[] | undefined {
    const read = constraints.map((part) => this.constraintAtRun(part, span));
    if (read.some((part) => part.kind === "bottom")) return undefined;
    return read.every((part, i) => part === constraints[i]) ? constraints : read;
  }
}
