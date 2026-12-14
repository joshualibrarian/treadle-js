import type { NumberBudget } from "./budgets.ts";
import { pow } from "./fdlibm.ts";
import {
  addRatios,
  bitLength,
  divideRatios,
  multiplyRatios,
  nearestDouble,
  type Ratio,
  reduceRatio,
  subtractRatios,
} from "./ratio.ts";
import type { Span } from "./source.ts";
import type { NumberValue } from "./value.ts";

export type DivisionByZero = "division-by-zero";

/** Why a float is no value: treadle has no infinity or NaN (SPEC §5.1). */
export const PAST_A_DOUBLE = "this float is past what a double holds, and treadle has no infinity or NaN";

/** Why a quotient or a remainder by zero is no value (SPEC §5.2). */
export const DIVISION_BY_ZERO = "division by zero";
export type PowerFailure = "zero-to-a-negative-power" | "no-real-value" | "past-a-double" | "over-budget";

/** An exact integer, placed at `at` where a literal writes it. */
export function integerValue(integer: bigint, at?: Span): NumberValue {
  return at
    ? { kind: "number", value: Number(integer), exact: { numerator: integer, denominator: 1n }, at }
    : { kind: "number", value: Number(integer), exact: { numerator: integer, denominator: 1n } };
}

export function rationalValue(numerator: bigint, denominator: bigint): NumberValue {
  return exactValue(reduceRatio(numerator, denominator));
}

function exactValue(exact: Ratio): NumberValue {
  return { kind: "number", value: nearestDouble(exact.numerator, exact.denominator), exact };
}

/** A float, placed at `at` where a literal writes it. */
export function floatValue(value: number, at?: Span): NumberValue {
  return at ? { kind: "number", value, at } : { kind: "number", value };
}

export function numberValueOf(number: { value: number; exact?: Ratio | undefined }): NumberValue {
  return number.exact
    ? { kind: "number", value: number.value, exact: number.exact }
    : { kind: "number", value: number.value };
}

export function isExact(number: NumberValue): boolean {
  return number.exact !== undefined;
}

/** Above zero, judged by the exact value where there is one: `1/10^400` is positive though its double is 0. */
export function isPositive(number: { value: number; exact?: Ratio }): boolean {
  return number.exact ? number.exact.numerator > 0n : number.value > 0;
}

export function isInteger(number: NumberValue): boolean {
  return number.exact?.denominator === 1n;
}

export function isFloat(number: NumberValue): boolean {
  return number.exact === undefined;
}

export function sameExactness(a: { exact?: Ratio }, b: { exact?: Ratio }): boolean {
  return (a.exact === undefined) === (b.exact === undefined);
}

/** An exact integer, or a float that is whole. */
export function wholeValueOf(value: NumberValue): bigint | undefined {
  if (value.exact) return value.exact.denominator === 1n ? value.exact.numerator : undefined;
  return Number.isInteger(value.value) ? BigInt(value.value) : undefined;
}

export function addNumbers(a: NumberValue, b: NumberValue): NumberValue {
  return a.exact && b.exact ? exactValue(addRatios(a.exact, b.exact)) : floatValue(a.value + b.value);
}

export function subtractNumbers(a: NumberValue, b: NumberValue): NumberValue {
  return a.exact && b.exact ? exactValue(subtractRatios(a.exact, b.exact)) : floatValue(a.value - b.value);
}

export function multiplyNumbers(a: NumberValue, b: NumberValue): NumberValue {
  return a.exact && b.exact ? exactValue(multiplyRatios(a.exact, b.exact)) : floatValue(a.value * b.value);
}

export function divideNumbers(a: NumberValue, b: NumberValue): NumberValue | DivisionByZero {
  if (a.exact && b.exact) {
    return b.exact.numerator === 0n ? "division-by-zero" : exactValue(divideRatios(a.exact, b.exact));
  }
  return b.value === 0 ? "division-by-zero" : floatValue(a.value / b.value);
}

/** Truncated: `a - b·trunc(a/b)`, the sign of `a`. */
export function remainderOf(a: NumberValue, b: NumberValue): NumberValue | DivisionByZero {
  if (a.exact && b.exact) {
    if (b.exact.numerator === 0n) return "division-by-zero";
    const quotient = (a.exact.numerator * b.exact.denominator) / (a.exact.denominator * b.exact.numerator);
    return rationalValue(
      a.exact.numerator * b.exact.denominator - b.exact.numerator * quotient * a.exact.denominator,
      a.exact.denominator * b.exact.denominator,
    );
  }
  return b.value === 0 ? "division-by-zero" : floatValue(a.value % b.value);
}

/** Exact for an exact base and a whole exact exponent, sized against the budget before it is built. */
export function powerOf(base: NumberValue, exponent: NumberValue, budget: NumberBudget): NumberValue | PowerFailure {
  const exact = base.exact;
  const whole = exponent.exact?.denominator === 1n ? exponent.exact.numerator : undefined;
  if (exact && whole !== undefined) {
    if (exact.numerator === 0n) {
      return whole === 0n ? integerValue(1n) : whole > 0n ? integerValue(0n) : "zero-to-a-negative-power";
    }
    if (exact.denominator === 1n && (exact.numerator === 1n || exact.numerator === -1n)) {
      return integerValue(exact.numerator < 0n && (whole & 1n) === 1n ? -1n : 1n);
    }
    const magnitude = whole < 0n ? -whole : whole;
    const widestPart = BigInt(Math.max(bitLength(exact.numerator), bitLength(exact.denominator)));
    if (!budget.allowsBits(magnitude * (widestPart - 1n) + 1n)) return "over-budget";
    const [numerator, denominator] =
      whole < 0n
        ? [exact.denominator ** magnitude, exact.numerator ** magnitude]
        : [exact.numerator ** magnitude, exact.denominator ** magnitude];
    const ratio = reduceRatio(numerator, denominator);
    return budget.allowsExactNumber(ratio.numerator, ratio.denominator) ? exactValue(ratio) : "over-budget";
  }
  const raised = pow(base.value, exponent.value);
  if (Number.isNaN(raised)) return "no-real-value";
  if (!Number.isFinite(raised)) return "past-a-double";
  return floatValue(raised);
}

export function negate(a: NumberValue): NumberValue {
  return a.exact
    ? { kind: "number", value: -a.value, exact: { numerator: -a.exact.numerator, denominator: a.exact.denominator } }
    : floatValue(-a.value);
}

export function compare<T extends number | string | bigint>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareNumbers(a: NumberValue, b: NumberValue): number {
  if (a.exact && b.exact) {
    return compare(a.exact.numerator * b.exact.denominator, b.exact.numerator * a.exact.denominator);
  }
  return compare(a.value, b.value);
}

export function numbersEqual(a: NumberValue, b: NumberValue): boolean {
  return a.exact && b.exact
    ? a.exact.numerator * b.exact.denominator === b.exact.numerator * a.exact.denominator
    : a.value === b.value;
}
