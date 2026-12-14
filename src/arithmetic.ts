import type { Budget } from "./budgets.ts";
import { ownEntry } from "./collections.ts";
import { judgedOrder, unordered } from "./conversion.ts";
import type { Declarations } from "./declarations.ts";
import type { ErrorCode } from "./errors.ts";
import { holdsInstant, INSTANT_RANGE_TEXT, instantValue } from "./instants.ts";
import { quoted } from "./message-text.ts";
import {
  addNumbers,
  compare,
  compareNumbers,
  divideNumbers,
  floatValue,
  integerValue,
  multiplyNumbers,
  PAST_A_DOUBLE,
  powerOf,
  remainderOf,
  subtractNumbers,
  wholeValueOf,
} from "./numbers.ts";
import { Quantities } from "./quantities.ts";
import type { Span } from "./source.ts";
import { unitTerms } from "./unit-text.ts";
import { dimensionOf, measureDimension, quantityValue, sameDimension, type UnitDeclaration } from "./units.ts";
import {
  BOTTOM,
  isConstraint,
  type NumberValue,
  type QuantityValue,
  sameScalar,
  type Value,
  type ValueOf,
} from "./value.ts";
import { valueText } from "./value-text.ts";

/** Every binary operator but the meet, the disjunction and the short-circuits. */
export type ArithmeticOperator = "==" | "!=" | "<" | ">" | "<=" | ">=" | "+" | "-" | "*" | "/" | "%" | "^";

type OrderOperator = "<" | ">" | "<=" | ">=";

const ORDERINGS: Record<OrderOperator, (sign: number) => boolean> = {
  "<": (sign) => sign < 0,
  ">": (sign) => sign > 0,
  "<=": (sign) => sign <= 0,
  ">=": (sign) => sign >= 0,
};

const isOrderOperator = (operator: string): operator is OrderOperator => Object.hasOwn(ORDERINGS, operator);

const orderAnswer = (operator: OrderOperator, sign: number): Value => ({
  kind: "boolean",
  value: ORDERINGS[operator](sign),
});

const COMPARISONS: ReadonlySet<string> = new Set(["==", "!=", "<", ">", "<=", ">="]);

/** `` `+` does not combine 1 and "x" ``, `` `==` does not compare true and 1 ``. */
const refusedOperands = (operator: string, left: Value, right: Value): string =>
  `${quoted(operator)} does not ${COMPARISONS.has(operator) ? "compare" : "combine"} ${valueText(left)} and ${valueText(right)}`;

/** A number or a quantity: what arithmetic takes. */
const isNumeric = (value: Value): value is NumberValue | QuantityValue =>
  value.kind === "number" || value.kind === "quantity";

export class Arithmetic {
  /** What quantities' operators make (SPEC §6.2). */
  readonly quantities: Quantities;

  constructor(
    private readonly declarations: Partial<Declarations>,
    private readonly budget: Budget,
    private readonly fail: (code: ErrorCode, message: string, span: Span, values?: readonly Value[]) => Value,
  ) {
    this.quantities = new Quantities(declarations, budget, fail, this);
  }

  private get units(): Partial<Declarations>["units"] {
    return this.declarations.units;
  }

  operate(operator: ArithmeticOperator, left: Value, right: Value, span: Span): Value {
    if (operator === "==" || operator === "!=") return this.equality(operator, left, right, span);
    if (operator === "^") return this.power(left, right, span);
    if (left.kind === "number" && right.kind === "number") return this.numberOperation(operator, left, right, span);
    if (left.kind === "quantity" && right.kind === "quantity") {
      if (!isOrderOperator(operator)) return this.quantities.operate(operator, left, right, span);
      const sign = this.order(left, right, span);
      return sign === undefined ? BOTTOM : orderAnswer(operator, sign);
    }
    if (left.kind === "quantity" && right.kind === "number") {
      return this.quantities.withNumber(operator, left, right, { numberOnLeft: false }, span);
    }
    if (left.kind === "number" && right.kind === "quantity") {
      return this.quantities.withNumber(operator, right, left, { numberOnLeft: true }, span);
    }
    const instant = left.kind === "instant" ? left : right.kind === "instant" ? right : undefined;
    if (instant) return this.instantOperation(operator, left, right, instant, span);
    if (left.kind === "string" && right.kind === "string") {
      if (operator === "+") {
        return this.budget.allowsString(left.value.length + right.value.length)
          ? { kind: "string", value: left.value + right.value }
          : BOTTOM;
      }
      if (isOrderOperator(operator)) return orderAnswer(operator, compare(left.value, right.value));
    }
    return this.fail("type-mismatch", refusedOperands(operator, left, right), span, [left, right]);
  }

  /** The order of two numbers, instants, or quantities of one dimension; undefined, and reported, where there is none. */
  order(left: Value, right: Value, span: Span): number | undefined {
    return judgedOrder(
      left,
      right,
      { units: this.units, budget: this.budget },
      {
        ...this.quantities.dimensionRefusals(left, right, span),
        unordered: (failure) => {
          const refusal = unordered(failure, left, right);
          if (refusal) this.fail(refusal.code, refusal.message, span);
        },
      },
    );
  }

  /** An exact number past the number budget, or a float past a double, is no value; `-0.0` is `0.0`. */
  withinLimits(value: Value, span: Span): Value {
    if (value.kind !== "number") return value;
    if (value.exact) {
      return this.budget.allowsExactNumber(value.exact.numerator, value.exact.denominator) ? value : BOTTOM;
    }
    if (!Number.isFinite(value.value)) return this.fail("out-of-range", PAST_A_DOUBLE, span);
    return Object.is(value.value, -0) ? floatValue(0) : value;
  }

  private numberOperation(operator: ArithmeticOperator, left: NumberValue, right: NumberValue, span: Span): Value {
    if (isOrderOperator(operator)) return orderAnswer(operator, compareNumbers(left, right));
    switch (operator) {
      case "+":
        return this.withinLimits(addNumbers(left, right), span);
      case "-":
        return this.withinLimits(subtractNumbers(left, right), span);
      case "*":
        return this.withinLimits(multiplyNumbers(left, right), span);
      case "/":
      case "%": {
        const result = operator === "/" ? divideNumbers(left, right) : remainderOf(left, right);
        return result === "division-by-zero" ? this.byZero(span) : this.withinLimits(result, span);
      }
      default:
        return this.fail("type-mismatch", refusedOperands(operator, left, right), span, [left, right]);
    }
  }

  private equality(operator: "==" | "!=", left: Value, right: Value, span: Span): Value {
    const unsettled = isConstraint(left) ? left : isConstraint(right) ? right : undefined;
    if (unsettled) {
      const why = unsettled.kind === "disjunction" ? "has no default" : "is a constraint";
      return this.fail("type-mismatch", `${quoted(operator)} needs values, and ${valueText(unsettled)} ${why}`, span);
    }
    let equal: boolean | undefined;
    if (left.kind === "null" || right.kind === "null") {
      equal = left.kind === right.kind;
    } else if (left.kind === "quantity" && right.kind === "quantity") {
      const sign = this.order(left, right, span);
      if (sign === undefined) return BOTTOM;
      equal = sign === 0;
    } else if (left.kind === "quantity" && right.kind === "number") {
      return this.quantities.bareBeside(left, right, span);
    } else if (left.kind === "number" && right.kind === "quantity") {
      return this.quantities.bareBeside(right, left, span);
    } else {
      equal = sameScalar(left, right);
    }
    if (equal === undefined)
      return this.fail("type-mismatch", refusedOperands(operator, left, right), span, [left, right]);
    return { kind: "boolean", value: operator === "==" ? equal : !equal };
  }

  /** `base ^ exponent`: the operands' kinds judged first, then a point or a level (SPEC §6.2, §7.4). */
  private power(base: Value, exponent: Value, span: Span): Value {
    if (!isNumeric(base) || !isNumeric(exponent)) {
      return this.fail("type-mismatch", refusedOperands("^", base, exponent), span, [base, exponent]);
    }
    if (exponent.kind === "quantity") {
      const shown = valueText(exponent);
      return this.fail(
        "type-mismatch",
        `an exponent is a number, and ${shown} is a quantity — take its ratio to a unit, as in ${quoted(`${shown} / 1${exponent.unit}`)}`,
        span,
      );
    }
    return base.kind === "quantity"
      ? this.quantities.power(base, exponent, span)
      : this.numberPower(base, exponent, span);
  }

  /** `base ^ exponent` of two numbers, exact where it can be (SPEC §5.3). */
  numberPower(base: NumberValue, exponent: NumberValue, span: Span): Value {
    const result = powerOf(base, exponent, this.budget);
    const written = `${valueText(base)} ^ ${valueText(exponent)}`;
    switch (result) {
      case "zero-to-a-negative-power":
        return this.fail("out-of-range", `${written} divides by zero`, span);
      case "no-real-value":
        return this.fail("out-of-range", `${written} has no real value`, span);
      case "past-a-double":
        return this.fail("out-of-range", `${written} is past what a double holds`, span);
      case "over-budget":
        return BOTTOM;
      default:
        return this.withinLimits(result, span);
    }
  }

  /** An instant is a point and a duration a vector: point ± vector, point − point, and order; `point`, the first instant of the two (SPEC §8.3). */
  private instantOperation(
    operator: ArithmeticOperator,
    left: Value,
    right: Value,
    point: ValueOf<"instant">,
    span: Span,
  ): Value {
    if (left.kind === "instant" && right.kind === "instant") {
      if (operator === "-") {
        const between = BigInt(left.ms) - BigInt(right.ms);
        return this.millisecondUnit(span) ? quantityValue(integerValue(between), "ms") : BOTTOM;
      }
      if (isOrderOperator(operator)) return orderAnswer(operator, compare(left.ms, right.ms));
      if (operator === "+") {
        return this.fail("type-mismatch", "two instants do not add — subtract them for the `~duration` between", span);
      }
    }
    if (operator !== "+" && operator !== "-") {
      return this.fail("type-mismatch", refusedOperands(operator, left, right), span, [left, right]);
    }
    if (right.kind === "instant" && operator === "-" && this.isDuration(left)) {
      return this.fail("type-mismatch", "an #instant is not taken from a `~duration` — write the instant first", span);
    }
    const by = point === left ? right : left;
    if (!this.isDuration(by) || (operator === "-" && left.kind !== "instant")) {
      return this.fail("type-mismatch", `only a \`~duration\` moves an #instant, not ${valueText(by)}`, span);
    }
    if (!this.millisecondUnit(span)) return BOTTOM;
    const milliseconds = this.quantities.converted(by, [{ name: "ms", power: 1 }], span);
    if (!milliseconds) return BOTTOM;
    const whole = wholeValueOf(milliseconds);
    if (whole === undefined) {
      return this.fail(
        "type-mismatch",
        `${quoted(operator)} would move an #instant by ${valueText(by)}, which is not a whole number of milliseconds`,
        span,
      );
    }
    const moved = operator === "+" ? BigInt(point.ms) + whole : BigInt(point.ms) - whole;
    if (!holdsInstant(moved)) {
      return this.fail(
        "out-of-range",
        `${quoted(operator)} would move an #instant past the instants treadle holds, ${INSTANT_RANGE_TEXT}`,
        span,
      );
    }
    return instantValue(Number(moved));
  }

  private isDuration(value: Value): value is QuantityValue {
    if (value.kind !== "quantity") return false;
    const dimension = dimensionOf(unitTerms(value), this.units);
    return typeof dimension !== "string" && sameDimension(dimension, measureDimension(this.units, "duration"));
  }

  private millisecondUnit(span: Span): UnitDeclaration | undefined {
    const ms = ownEntry(this.units, "ms");
    if (ms?.measure === "duration") return ms;
    // Only a load without the standard library, whose `~duration` declares `ms`, comes here (SPEC §8.3, §12.5).
    this.fail("type-mismatch", "an #instant counts milliseconds, and the `~duration` axis declares no `ms`", span);
    return undefined;
  }

  private byZero(span: Span): Value {
    return this.quantities.byZero(span);
  }
}
