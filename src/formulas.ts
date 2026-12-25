import { type Expr, ungrouped } from "./ast.ts";
import type { ContractCheck } from "./declarations.ts";
import type { Evaluator } from "./evaluator.ts";
import { type Binding, type Path, writtenBefore } from "./fields.ts";
import { quoted } from "./message-text.ts";
import type { Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import { settleUndecidedDisjunctions } from "./sweep.ts";
import { BOTTOM, isKeyed, itemReadSoFar, statesData, type Value, type ValueOf } from "./value.ts";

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

  /** Whether `value` holds a formula as its data, at load, so a run decides a choice among values like it (SPEC §3.4, §10.4). */
  heldIn(value: Value): boolean {
    return !this.evaluator.atRun && formulaIn(value) !== undefined;
  }

  /** A claim's `choice` a run decides, as a formula: the choice is its value, read at each run (SPEC §3.4, §10.4). */
  deciding(choice: Value, path: Path): Value {
    const { body, scope, syntax } = formulaIn(choice)!;
    return { kind: "formula", body, scope, ...(syntax ? { syntax } : {}), path, knownValue: choice };
  }

  /** The first formula `arm` holds as its data that is ⊥ at this run, which drops the arm (SPEC §3.4, §10.4). */
  failingAtRun(arm: Value): ValueOf<"formula"> | undefined {
    if (!this.evaluator.atRun) return undefined;
    return formulaIn(arm, (formula) => this.valueAtRun(formula).kind === "bottom");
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
      const computed = formula.knownValue
        ? this.knownAtRun(formula)
        : evaluator.within({ ...evaluator.textOf(formula.syntax ?? {}), path: formula.path ?? [] }, () =>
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

  /** What `formula` is known to be, read at this run: a choice among it decided, each formula it holds its value here (SPEC §3.4, §10.4). */
  private knownAtRun({ knownValue, path = [], body }: ValueOf<"formula">): Value {
    const decided = settleUndecidedDisjunctions(this.evaluator, knownValue!, { path, span: body.span });
    return this.readAtRun(decided, new Map());
  }

  /** `value` with each formula it holds as its data its value at this run, the containers that hold one copied. */
  private readAtRun(value: Value, read: Map<Value, Value>): Value {
    const known = read.get(value);
    if (known) return known;
    read.set(value, value);
    let out = value;
    if (value.kind === "formula") {
      out = this.readAtRun(this.valueAtRun(value), read);
    } else if (isKeyed(value)) {
      let fields: Map<string, Binding> | undefined;
      for (const [key, binding] of value.fields) {
        if (binding.state !== "done" || !binding.value) continue;
        const field = this.readAtRun(binding.value, read);
        if (field === binding.value) continue;
        fields ??= new Map(value.fields);
        fields.set(key, { ...binding, value: field });
      }
      if (fields) out = { ...value, fields };
    } else if (value.kind === "list") {
      const items = value.items.map((item) => {
        const held = itemReadSoFar(item);
        return held ? this.readAtRun(held, read) : item;
      });
      if (items.some((item, index) => item !== value.items[index])) out = { ...value, items };
    }
    read.set(value, out);
    return out;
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

/** The first formula `value` holds as its data, in field order, for which `test` holds; each value read once. */
function formulaIn(
  value: Value,
  test: (formula: ValueOf<"formula">) => boolean = () => true,
): ValueOf<"formula"> | undefined {
  const seen = new Set<Value>();
  const toRead = [value];
  for (let index = 0; index < toRead.length; index++) {
    const next = toRead[index]!;
    if (seen.has(next)) continue;
    seen.add(next);
    if (next.kind === "formula") {
      if (test(next)) return next;
    } else if (isKeyed(next)) {
      for (const binding of next.fields.values())
        if (binding.state === "done" && binding.value) toRead.push(binding.value);
    } else if (next.kind === "list") {
      for (const item of next.items) {
        const read = itemReadSoFar(item);
        if (read) toRead.push(read);
      }
      if (next.tail) toRead.push(next.tail);
    } else if (next.kind === "disjunction") {
      for (const arm of next.arms) toRead.push(arm.value);
    }
  }
  return undefined;
}
