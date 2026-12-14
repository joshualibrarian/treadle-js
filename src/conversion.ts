import type { NumberBudget } from "./budgets.ts";
import { ownEntry } from "./collections.ts";
import type { ErrorCode } from "./errors.ts";
import {
  addExact,
  divideExact,
  EXACT_ONE,
  type ExactNumber,
  exactLog10,
  exactPowerOfTen,
  fromExact,
  multiplyExact,
  nearestDoubleOf,
  powerExact,
  subtractExact,
  toExact,
} from "./exact-number.ts";
import * as fdlibm from "./fdlibm.ts";
import { compare, compareNumbers, multiplyNumbers, numberValueOf, sameExactness, subtractNumbers } from "./numbers.ts";
import { type UnitTerm, unitTerms } from "./unit-text.ts";
import {
  commonDimension,
  type DeclaredUnits,
  type Dimension,
  declared,
  exactUnitSize,
  logarithmicUnitIn,
  logarithmicUnitOf,
  offsetUnitIn,
  type UnitDeclaration,
} from "./units.ts";
import type { NumberValue, QuantityValue, Value } from "./value.ts";
import { valueText } from "./value-text.ts";

/** Why a conversion has no answer: a level of nothing positive, past a double, over budget, or an undeclared unit. */
export type ConversionFailure = "not-positive" | "past-a-double" | "over-budget" | "unknown-unit";

export function isConversionFailure<T extends object | boolean>(
  outcome: T | ConversionFailure,
): outcome is ConversionFailure {
  return typeof outcome === "string";
}

/** How many of the bases one of a unit is, its parts' sizes to their powers, exactly. */
export function exactSizeOf(
  parts: readonly UnitTerm[],
  units: DeclaredUnits,
  budget: NumberBudget,
): ExactNumber | ConversionFailure {
  let size = EXACT_ONE;
  for (const part of parts) {
    const unit = ownEntry(units, part.name);
    if (!unit) return "unknown-unit";
    const factor = powerExact(exactUnitSize(unit), part.power, budget);
    if (!factor) return "over-budget";
    size = multiplyExact(size, factor);
    if (!budget.allowsExactNumber(size.numerator, size.denominator)) return "over-budget";
  }
  return size;
}

/** Exact when the exponent is whole; otherwise fdlibm's `pow`, as SPEC §6.2 pins it. */
function powerOfTen(exponent: ExactNumber, budget: NumberBudget): ExactNumber | ConversionFailure {
  if (exponent.denominator === 1n) {
    return exactPowerOfTen(exponent.numerator, budget, { fromFloat: exponent.fromFloat }) ?? "over-budget";
  }
  const power = fdlibm.pow(10.0, nearestDoubleOf(exponent));
  return Number.isFinite(power) ? declared({ kind: "number", value: power }) : "past-a-double";
}

/** Exact when the number is a whole power of ten; otherwise fdlibm's `log10`. */
function log10Of(exact: ExactNumber): ExactNumber | ConversionFailure {
  if (exact.numerator <= 0n) return "not-positive";
  const exponent = exactLog10(exact);
  if (exponent !== undefined) return { numerator: exponent, denominator: 1n, fromFloat: exact.fromFloat };
  const logarithm = fdlibm.log10(nearestDoubleOf(exact));
  return Number.isFinite(logarithm) ? declared({ kind: "number", value: logarithm }) : "past-a-double";
}

/** A number in a unit as its value in the bases: an amount by its size, a point from its zero, a level from its ref. */
function toBase(
  exact: ExactNumber,
  parts: readonly UnitTerm[],
  units: DeclaredUnits,
  budget: NumberBudget,
): ExactNumber | ConversionFailure {
  const point = offsetUnitIn(parts, units);
  if (point) return addExact(declared(point.zero), multiplyExact(exact, exactUnitSize(point)));
  const level = logarithmicUnitIn(parts, units);
  if (level) {
    const tenfolds = powerOfTen(divideExact(exact, declared(level.decade.number)), budget);
    return isConversionFailure(tenfolds) ? tenfolds : multiplyExact(exactUnitSize(level), tenfolds);
  }
  const size = exactSizeOf(parts, units, budget);
  return isConversionFailure(size) ? size : multiplyExact(exact, size);
}

function fromBase(
  base: ExactNumber,
  parts: readonly UnitTerm[],
  units: DeclaredUnits,
  budget: NumberBudget,
): ExactNumber | ConversionFailure {
  const point = offsetUnitIn(parts, units);
  if (point) return divideExact(subtractExact(base, declared(point.zero)), exactUnitSize(point));
  const level = logarithmicUnitIn(parts, units);
  if (level) {
    const tenfolds = log10Of(divideExact(base, exactUnitSize(level)));
    return isConversionFailure(tenfolds) ? tenfolds : multiplyExact(declared(level.decade.number), tenfolds);
  }
  const size = exactSizeOf(parts, units, budget);
  return isConversionFailure(size) ? size : divideExact(base, size);
}

function roundedOnce(exact: ExactNumber | ConversionFailure, budget: NumberBudget): NumberValue | ConversionFailure {
  if (isConversionFailure(exact)) return exact;
  return budget.allowsExactNumber(exact.numerator, exact.denominator) ? fromExact(exact) : "over-budget";
}

/** Computed exactly and rounded once; a level to a level never passes through its linear value. */
export function convert(
  quantity: QuantityValue,
  to: readonly UnitTerm[],
  units: DeclaredUnits,
  budget: NumberBudget,
): NumberValue | ConversionFailure {
  const number = numberValueOf(quantity);
  const exact = toExact(number);
  if (!exact) return number;
  const from = logarithmicUnitOf(quantity, units);
  const into = logarithmicUnitIn(to, units);
  if (from && into) {
    const offset = log10Of(divideExact(exactUnitSize(from), exactUnitSize(into)));
    if (isConversionFailure(offset)) return offset;
    const decades = addExact(divideExact(exact, declared(from.decade.number)), offset);
    return roundedOnce(multiplyExact(declared(into.decade.number), decades), budget);
  }
  const base = toBase(exact, unitTerms(quantity), units, budget);
  return roundedOnce(isConversionFailure(base) ? base : fromBase(base, to, units, budget), budget);
}

/** Two levels by their decades; anything else by its value in the bases. */
function positionsInBase(
  first: QuantityValue,
  second: QuantityValue,
  units: DeclaredUnits,
  budget: NumberBudget,
): { first: ExactNumber; second: ExactNumber } | ConversionFailure {
  const exactFirst = toExact(numberValueOf(first));
  const exactSecond = toExact(numberValueOf(second));
  if (!exactFirst || !exactSecond) return "past-a-double";
  const firstLevel = logarithmicUnitOf(first, units);
  const secondLevel = logarithmicUnitOf(second, units);
  if (firstLevel && secondLevel) {
    const offset = log10Of(divideExact(exactUnitSize(firstLevel), exactUnitSize(secondLevel)));
    if (isConversionFailure(offset)) return offset;
    return {
      first: addExact(divideExact(exactFirst, declared(firstLevel.decade.number)), offset),
      second: divideExact(exactSecond, declared(secondLevel.decade.number)),
    };
  }
  const firstBase = toBase(exactFirst, unitTerms(first), units, budget);
  if (isConversionFailure(firstBase)) return firstBase;
  const secondBase = toBase(exactSecond, unitTerms(second), units, budget);
  return isConversionFailure(secondBase) ? secondBase : { first: firstBase, second: secondBase };
}

/** Exactly when both are exact, as doubles when either is a float, on either side. */
export function compareQuantities(
  first: QuantityValue,
  second: QuantityValue,
  units: DeclaredUnits,
  budget: NumberBudget,
): number | ConversionFailure {
  const positions = positionsInBase(first, second, units, budget);
  if (isConversionFailure(positions)) return positions;
  const { first: one, second: other } = positions;
  if (!one.fromFloat && !other.fromFloat) {
    return compare(one.numerator * other.denominator, other.numerator * one.denominator);
  }
  return compare(nearestDoubleOf(one), nearestDoubleOf(other));
}

/** One exactness, and exactly the same position in the bases. */
export function sameQuantity(
  first: QuantityValue,
  second: QuantityValue,
  units: DeclaredUnits,
  budget: NumberBudget,
): boolean | ConversionFailure {
  if (!sameExactness(first, second)) return false;
  const positions = positionsInBase(first, second, units, budget);
  if (isConversionFailure(positions)) return positions;
  const { first: one, second: other } = positions;
  return one.numerator * other.denominator === other.numerator * one.denominator;
}

/** Two points of one measure apart, in its base: `25°C - 20°C` is `5K`. */
export function pointDifference(
  first: QuantityValue,
  second: QuantityValue,
  units: DeclaredUnits,
  budget: NumberBudget,
): NumberValue | ConversionFailure {
  const exactFirst = toExact(numberValueOf(first));
  const exactSecond = toExact(numberValueOf(second));
  if (!exactFirst || !exactSecond) return subtractNumbers(numberValueOf(first), numberValueOf(second));
  const firstBase = toBase(exactFirst, unitTerms(first), units, budget);
  if (isConversionFailure(firstBase)) return firstBase;
  const secondBase = toBase(exactSecond, unitTerms(second), units, budget);
  return roundedOnce(isConversionFailure(secondBase) ? secondBase : subtractExact(firstBase, secondBase), budget);
}

/** An amount counted in a point's steps: how far it moves the point. */
export function countInSteps(
  amount: QuantityValue,
  step: UnitDeclaration,
  units: DeclaredUnits,
  budget: NumberBudget,
): NumberValue | ConversionFailure {
  const exact = toExact(numberValueOf(amount));
  if (!exact) return numberValueOf(amount);
  const base = toBase(exact, unitTerms(amount), units, budget);
  return roundedOnce(isConversionFailure(base) ? base : divideExact(base, exactUnitSize(step)), budget);
}

/** `value` times `factor`, exactly, rounded once: a float either side makes it a float (SPEC §6.2). */
export function rescale(
  value: NumberValue,
  factor: ExactNumber,
  budget: NumberBudget,
): NumberValue | ConversionFailure {
  const exact = toExact(value);
  if (!exact) return multiplyNumbers(value, fromExact(factor));
  return roundedOnce(multiplyExact(exact, factor), budget);
}

/** A refusal a comparison carries: its code and its words. */
export interface Refusal {
  readonly code: ErrorCode;
  readonly message: string;
}

/** Why `first` and `second` have no order: one is past what a double holds; none where the budget is spent, which says why itself (SPEC §6.2, §11). */
export function unordered(failure: ConversionFailure, first: Value, second: Value): Refusal | undefined {
  if (failure !== "past-a-double") return undefined;
  const message = `${valueText(first)} and ${valueText(second)} have no order, as one is past what a double holds`;
  return { code: "out-of-range", message };
}

/** How a refusal to order two values is said where it is found: a unit no measure declares, two dimensions, or no order. */
export interface OrderRefusals {
  unknownUnit: (unit: string) => void;
  dimensions: (dimensions: readonly [Dimension, Dimension]) => void;
  unordered: (failure: ConversionFailure) => void;
}

/** Whether quantities `a` and `b` measure one dimension; where they do not, said by `refuse` (SPEC §6.2). */
export function oneDimension(
  a: QuantityValue,
  b: QuantityValue,
  units: DeclaredUnits,
  refuse: Omit<OrderRefusals, "unordered">,
): boolean {
  const match = commonDimension(a, b, units);
  if (match.kind === "unknown-unit") refuse.unknownUnit(match.unit);
  else if (match.kind === "different") refuse.dimensions(match.dimensions);
  return match.kind === "same";
}

/** The order of `a` and `b`, quantities of one dimension where both are quantities; none where they have none, said by `refuse` (SPEC §6.2). */
export function judgedOrder(
  a: Value,
  b: Value,
  { units, budget }: { units: DeclaredUnits; budget: NumberBudget },
  refuse: OrderRefusals,
): number | undefined {
  if (a.kind === "quantity" && b.kind === "quantity" && !oneDimension(a, b, units, refuse)) return undefined;
  const order = orderOf(a, b, units, budget);
  if (typeof order === "string") refuse.unordered(order);
  return typeof order === "number" ? order : undefined;
}

/** The order of two numbers, two instants, or two quantities of one dimension; none for any other pair. */
function orderOf(
  a: Value,
  b: Value,
  units: DeclaredUnits,
  budget: NumberBudget,
): number | ConversionFailure | undefined {
  if (a.kind === "number" && b.kind === "number") return compareNumbers(a, b);
  if (a.kind === "instant" && b.kind === "instant") return compare(a.ms, b.ms);
  if (a.kind === "quantity" && b.kind === "quantity") return compareQuantities(a, b, units, budget);
  return undefined;
}
