import { type Expr, type ExprOf, ungrouped } from "./ast.ts";
import { awaiting } from "./awaiting.ts";
import type { Evaluator } from "./evaluator.ts";
import { unfilledDeclaration } from "./fields.ts";
import { quoted } from "./message-text.ts";
import { negate, numberValueOf } from "./numbers.ts";
import { rangeKind } from "./scalar-meet.ts";
import { isInsideShape, lookup, type Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import { unitTerms } from "./unit-text.ts";
import { unitlessMessage } from "./units.ts";
import { BOTTOM, isConstraint, isTop, type KnownRange, type Value, type ValueOf } from "./value.ts";
import { nothingFills, valueText } from "./value-text.ts";

/** What settles an expression before it applies: ⊥, a formula a run decides, or what a shape leaves open (SPEC §3.5, §10.4). */
export class ShortCircuit {
  constructor(readonly result: Value) {}
}

export const notABool = (condition: Value): string => `a condition must be a #bool, ${instead(condition)}`;

/** What a read gives instead of what it must: a constraint but `_`, or what reads one, is no value to name (SPEC §3.5). */
export const instead = (value: Value): string =>
  isConstraint(value) && !isTop(value) ? "and this one reads a constraint" : `not ${valueText(value)}`;

/** The operators as an expression writes them, each operand with its default taken (SPEC §3.4, §5, §7.2). */
export class Operators {
  constructor(private readonly evaluator: Evaluator) {}

  /** `c ? a : b`: the branch its condition picks. */
  conditional(conditional: ExprOf<"conditional">, scope: Scope): Value {
    const condition = this.readOperand(conditional.condition, conditional, scope);
    if (condition instanceof ShortCircuit) return condition.result;
    if (condition.kind !== "boolean") {
      return this.evaluator.fail("type-mismatch", notABool(condition), conditional.condition.span);
    }
    return this.evaluator.evaluate(condition.value ? conditional.ifTrue : conditional.ifFalse, scope);
  }

  /** `low..high`, `low..` or `..high`; `iterating`, a comprehension's source, which admits nothing where it runs downward (SPEC §5.3, §7.2). */
  range(range: ExprOf<"range">, scope: Scope, { iterating }: { iterating: boolean }): Value {
    const evaluator = this.evaluator;
    if (!range.low || !range.high) return this.openRange(range, scope);
    const bounds = this.readOperands(range.low, range.high, range, scope);
    if (bounds instanceof ShortCircuit) return bounds.result;
    const [low, high] = bounds;
    const value: ValueOf<"range"> = { kind: "range", low, high };
    if (rangeKind(value) === undefined) {
      const [withUnit, without] = low.kind === "quantity" ? [low, high] : [high, low];
      if (withUnit.kind === "quantity" && without.kind === "number") {
        return evaluator.fail("unit-mismatch", unitlessMessage(valueText(withUnit), valueText(without)), range.span);
      }
      return evaluator.fail(
        "type-mismatch",
        `a range runs between two numbers, two quantities or two instants, not ${valueText(low)} and ${valueText(high)}`,
        range.span,
      );
    }
    const order = evaluator.arithmetic.order(low, high, range.span);
    if (order === undefined) return BOTTOM;
    if (order > 0 && !iterating) {
      const admitted = `${valueText(low)}..${valueText(high)} admits nothing — write the low bound first`;
      return evaluator.fail("out-of-range", admitted, range.span);
    }
    return value;
  }

  /** A range open at an end: its one bound says what it runs between (SPEC §5.3). */
  private openRange(range: ExprOf<"range">, scope: Scope): Value {
    const bound = this.readOperand((range.low ?? range.high)!, range, scope);
    if (bound instanceof ShortCircuit) return bound.result;
    const value: ValueOf<"range"> = range.low ? { kind: "range", low: bound } : { kind: "range", high: bound };
    if (rangeKind(value) !== undefined) return value;
    const message = `a range runs between numbers, quantities or instants, not ${valueText(bound)}`;
    return this.evaluator.fail("type-mismatch", message, range.span);
  }

  unary(unary: ExprOf<"unary">, scope: Scope): Value {
    const evaluator = this.evaluator;
    const operand = this.readOperand(unary.operand, unary, scope);
    if (operand instanceof ShortCircuit) return operand.result;
    if (isConstraint(operand))
      return this.unsettled(unary.operator, operand, unary.span, { written: unary.operand, scope });
    if (unary.operator === "!") {
      if (operand.kind === "boolean") return { kind: "boolean", value: !operand.value };
      return evaluator.fail("type-mismatch", `\`!\` needs a #bool, not ${valueText(operand)}`, unary.span);
    }
    if (operand.kind === "number") return evaluator.arithmetic.withinLimits(negate(operand), unary.span);
    if (operand.kind === "quantity") {
      return evaluator.arithmetic.quantities.withinLimits(
        negate(numberValueOf(operand)),
        unitTerms(operand),
        unary.span,
      );
    }
    return evaluator.fail("type-mismatch", `\`-\` needs a number, not ${valueText(operand)}`, unary.span);
  }

  binary(binary: ExprOf<"binary">, scope: Scope): Value {
    if (binary.operator === "&&" || binary.operator === "||") return this.logic(binary, scope);
    const operands = this.readOperands(binary.left, binary.right, binary, scope);
    if (operands instanceof ShortCircuit) return operands.result;
    const [left, right] = operands;
    if (isConstraint(left))
      return this.unsettled(binary.operator, left, binary.left.span, { written: binary.left, scope });
    if (isConstraint(right))
      return this.unsettled(binary.operator, right, binary.right.span, { written: binary.right, scope });
    return this.evaluator.arithmetic.operate(binary.operator, left, right, binary.span);
  }

  /** `&&` and `||`: the right operand read only where the left does not decide. */
  private logic(binary: ExprOf<"binary">, scope: Scope): Value {
    const left = this.boolOperand(binary.left, binary, scope);
    if (left.kind !== "boolean" || (binary.operator === "&&" ? !left.value : left.value)) return left;
    return this.boolOperand(binary.right, binary, scope);
  }

  /** An operand of `&&` or `||`: a #bool, or what the expression comes to instead. */
  private boolOperand(written: Expr, binary: ExprOf<"binary">, scope: Scope): Value {
    const operand = this.readOperand(written, binary, scope);
    if (operand instanceof ShortCircuit) return operand.result;
    if (isConstraint(operand)) return this.unsettled(binary.operator, operand, written.span, { written, scope });
    if (operand.kind === "boolean") return operand;
    return this.evaluator.fail(
      "type-mismatch",
      `${quoted(binary.operator)} needs a #bool, not ${valueText(operand)}`,
      written.span,
    );
  }

  /** An operator's operand that is no value yet: a disjunction with no default, or a constraint, the declaration a name `written` there found where nothing fills it. */
  unsettled(
    operator: string,
    value: Value,
    span: Span,
    { written, scope }: { written?: Expr; scope?: Scope } = {},
  ): Value {
    const read = written && ungrouped(written);
    const name = read?.kind === "reference" && !read.definition ? read.name : undefined;
    const declaration = name === undefined ? undefined : unfilledDeclaration(lookup(scope, name));
    const why = value.kind === "disjunction" ? "has no default" : "is a constraint";
    const what = declaration ? nothingFills(name!, declaration) : `${valueText(value)} ${why}`;
    const notes = declaration ? [{ message: "the declaration", span: declaration.span }] : undefined;
    return this.evaluator.fail("type-mismatch", `${quoted(operator)} needs values, and ${what}`, span, notes);
  }

  /** What `expression` iterates, its default taken: a range there is iterated, never read as a constraint (SPEC §7.2). */
  readSource(source: Expr, expression: Expr, scope: Scope): Value | ShortCircuit {
    const value = this.evaluator.operand(source, scope, { iterating: true });
    return this.settled(expression, scope, [[source, value]], { readsWhole: true }) ?? value;
  }

  /** A built-in's argument, its default taken: read whole, a container included. */
  readArgument(argument: Expr, expression: Expr, scope: Scope): Value | ShortCircuit {
    const value = this.evaluator.operand(argument, scope);
    const operands = [[argument, value]] as const;
    return (
      this.settled(expression, scope, operands, { readsWhole: true }) ?? this.leftOpen(scope, ...operands) ?? value
    );
  }

  /** An operand of `expression`, its default taken. */
  readOperand(operand: Expr, expression: Expr, scope: Scope): Value | ShortCircuit {
    const value = this.operandOf(operand, scope);
    const operands = [[operand, value]] as const;
    return (
      this.settled(expression, scope, operands, { readsWhole: false }) ?? this.leftOpen(scope, ...operands) ?? value
    );
  }

  /** Both operands of `expression`, read in order, each with its default taken. */
  private readOperands(left: Expr, right: Expr, expression: Expr, scope: Scope): [Value, Value] | ShortCircuit {
    const leftValue = this.operandOf(left, scope);
    if (leftValue.kind === "bottom") return new ShortCircuit(BOTTOM);
    const rightValue = this.operandOf(right, scope);
    const operands = [
      [left, leftValue],
      [right, rightValue],
    ] as const;
    return (
      this.settled(expression, scope, operands, { readsWhole: false }) ??
      this.leftOpen(scope, ...operands) ?? [leftValue, rightValue]
    );
  }

  /** An operator's operand, or a condition: a container written here is refused by its kind, none of its fields decided, nor those of one a chain written here meets (SPEC §7.4). */
  operandOf(written: Expr, scope: Scope): Value {
    const operand = ungrouped(written);
    if (operand.kind === "meet") return this.evaluator.operand(operand, scope, { undecided: true });
    if (operand.kind !== "struct" && operand.kind !== "sequence") return this.evaluator.operand(operand, scope);
    return { kind: operand.kind, fields: new Map(), role: "claim", at: this.evaluator.placed(operand.span) };
  }

  /** What `operands`, each as written, settle `expression` to before any operator applies: ⊥, a cycle, or a formula. */
  private settled(
    expression: Expr,
    scope: Scope,
    operands: readonly (readonly [Expr, Value])[],
    { readsWhole }: { readsWhole: boolean },
  ): ShortCircuit | undefined {
    const { comprehensions, formulas } = this.evaluator;
    if (operands.some(([, value]) => value.kind === "bottom")) return new ShortCircuit(BOTTOM);
    // An operator refuses a container by its kind, and reads none of its fields (SPEC §7.4).
    const deciding = readsWhole ? operands.find(([, value]) => comprehensions.isDeciding(value)) : undefined;
    if (deciding) return new ShortCircuit(comprehensions.refuseWholeRead(deciding[0].span));
    if (!operands.some(([, value]) => formulas.waits(value))) return undefined;
    const formula = formulas.of(expression, scope);
    return new ShortCircuit(expression.kind === "range" ? knownOfRange(formula, expression, operands) : formula);
  }

  /** In a shape, operands that hold no value yet: what the shape leaves open (SPEC §3.5). */
  private leftOpen(scope: Scope, ...operands: (readonly [Expr, Value])[]): ShortCircuit | undefined {
    if (!operands.some(([, value]) => isConstraint(value)) || !isInsideShape(scope)) return undefined;
    return new ShortCircuit(awaiting(...operands));
  }
}

/** The kinds of value a range of each type runs between. */
const RANGE_KIND_OF_TYPE: ReadonlyMap<string, KnownRange["kind"]> = new Map([
  ["int", "number"],
  ["rational", "number"],
  ["float", "number"],
  ["instant", "instant"],
]);

/** `formula`, a range a run bounds, with what the load knows of it: its written bounds, and the kind the contract gives a bound that waits (SPEC §10.4). */
function knownOfRange(formula: Value, range: ExprOf<"range">, operands: readonly (readonly [Expr, Value])[]): Value {
  if (formula.kind !== "formula") return formula;
  const bounds: { low?: Value; high?: Value } = {};
  let kind: KnownRange["kind"];
  for (const [written, value] of operands) {
    const shape = value.kind === "formula" ? value.answersTo?.shape : undefined;
    if (value.kind !== "formula") bounds[written === range.low ? "low" : "high"] = value;
    else if (shape?.kind === "type") kind ??= RANGE_KIND_OF_TYPE.get(shape.name);
    else if (shape?.kind === "measure") kind ??= "quantity";
  }
  const written = bounds.low || bounds.high ? { range: { kind: "range" as const, ...bounds } } : {};
  return { ...formula, bounded: { ...written, ...(kind ? { kind } : {}) } };
}
