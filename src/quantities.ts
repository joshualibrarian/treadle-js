import type { ArithmeticOperator } from "./arithmetic.ts";
import type { Budget } from "./budgets.ts";
import { ownEntry } from "./collections.ts";
import {
  convert,
  countInSteps,
  exactSizeOf,
  isConversionFailure,
  type OrderRefusals,
  oneDimension,
  pointDifference,
  rescale,
} from "./conversion.ts";
import type { Declarations } from "./declarations.ts";
import type { ErrorCode } from "./errors.ts";
import { divideExact, EXACT_ONE, type ExactNumber, multiplyExact, powerExact } from "./exact-number.ts";
import { quoted } from "./message-text.ts";
import {
  addNumbers,
  DIVISION_BY_ZERO,
  divideNumbers,
  multiplyNumbers,
  numberValueOf,
  PAST_A_DOUBLE,
  remainderOf,
  subtractNumbers,
  wholeValueOf,
} from "./numbers.ts";
import type { Span } from "./source.ts";
import { type UnitTerm, unitTerms, unitText } from "./unit-text.ts";
import {
  baseUnitOf,
  type Dimension,
  dimensionOf,
  dimensionsMessage,
  exactUnitSize,
  type LogarithmicUnit,
  logarithmicUnitOf,
  type OffsetUnit,
  offsetUnitOf,
  pointOrLevel,
  quantityValue,
  sameDimension,
  unitlessMessage,
  unknownUnitMessage,
} from "./units.ts";
import { BOTTOM, type NumberValue, type QuantityValue, type Value } from "./value.ts";
import { valueText } from "./value-text.ts";

/** The operators two amounts take: a quantity's own arithmetic (SPEC §6.2). */
export type AmountOperator = "+" | "-" | "*" | "/" | "%";

const negated = (parts: readonly UnitTerm[]): UnitTerm[] =>
  parts.map((term) => ({ name: term.name, power: -term.power }));

/** `20°C is a point, and `*` takes amounts`. */
const takesAmounts = (quantity: QuantityValue, place: "point" | "level", operator: string): string =>
  `${valueText(quantity)} is a ${place}, and ${quoted(operator)} takes amounts`;

/** What a quantity's arithmetic asks of a number's: its limits and its powers. */
export interface NumberArithmetic {
  withinLimits(value: Value, span: Span): Value;
  numberPower(base: NumberValue, exponent: NumberValue, span: Span): Value;
}

/** Quantities' arithmetic (SPEC §6.2): units multiplied, amounts added in one dimension, points and levels moved. */
export class Quantities {
  constructor(
    private readonly declarations: Partial<Declarations>,
    private readonly budget: Budget,
    private readonly fail: (code: ErrorCode, message: string, span: Span) => Value,
    private readonly numbers: NumberArithmetic,
  ) {}

  private get units(): Partial<Declarations>["units"] {
    return this.declarations.units;
  }

  /** A number's value as a quantity's in `unit`, the multiplication done exactly, rounded once. */
  product(value: NumberValue, leftParts: readonly UnitTerm[], rightParts: readonly UnitTerm[], span: Span): Value {
    if (!rightParts.every((term) => this.budget.allowsUnitPower(term.power))) return BOTTOM;
    const parts = leftParts.map((term) => ({ ...term }));
    let factor: ExactNumber = EXACT_ONE;
    for (const part of rightParts) {
      const unit = ownEntry(this.units, part.name);
      const into =
        unit &&
        parts.find((term) => term.name === part.name || ownEntry(this.units, term.name)?.measure === unit.measure);
      if (!unit || !into) {
        parts.push({ ...part });
        continue;
      }
      const intoUnit = ownEntry(this.units, into.name);
      if (into.name !== part.name && intoUnit) {
        const ratio = divideExact(exactUnitSize(unit), exactUnitSize(intoUnit));
        const converted = powerExact(ratio, part.power, this.budget);
        if (!converted) return BOTTOM;
        factor = multiplyExact(factor, converted);
      }
      into.power += part.power;
      if (into.power === 0) parts.splice(parts.indexOf(into), 1);
    }
    const dimension = dimensionOf(parts, this.units);
    if (typeof dimension === "string") return this.refuseUnknownUnit(dimension, span);
    const powers = [...parts.map((term) => term.power), ...Object.values(dimension)];
    if (!powers.every((power) => this.budget.allowsUnitPower(power))) return BOTTOM;
    if (Object.keys(dimension).length === 0) {
      const size = exactSizeOf(parts, this.units, this.budget);
      const plain = isConversionFailure(size) ? size : rescale(value, multiplyExact(factor, size), this.budget);
      return isConversionFailure(plain) ? BOTTOM : this.numbers.withinLimits(plain, span);
    }
    const scaled = factor === EXACT_ONE ? value : rescale(value, factor, this.budget);
    return isConversionFailure(scaled) ? BOTTOM : this.withinLimits(scaled, parts, span);
  }

  /** `number` in `unit`, where it is within the number budget and a double. */
  withinLimits(number: Value, unit: string | readonly UnitTerm[], span: Span): Value {
    const value = this.numbers.withinLimits(number, span);
    return value.kind === "number" ? quantityValue(value, unit) : value;
  }

  /** A quantity to a whole power: `(3m)²` is `9m²`. */
  power(base: QuantityValue, exponent: NumberValue, span: Span): Value {
    const place = pointOrLevel(base, this.units);
    if (place) return this.fail("unit-mismatch", takesAmounts(base, place, "^"), span);
    const whole = wholeValueOf(exponent);
    if (whole === undefined) {
      return this.fail(
        "type-mismatch",
        `${valueText(base)} is raised only to whole powers, not ${valueText(exponent)}`,
        span,
      );
    }
    const parts = unitTerms(base)
      .map((term) => ({ name: term.name, power: term.power * Number(whole) }))
      .filter((term) => term.power !== 0);
    if (!parts.every((term) => this.budget.allowsUnitPower(Number.isSafeInteger(term.power) ? term.power : Infinity))) {
      return BOTTOM;
    }
    const number = this.numbers.numberPower(numberValueOf(base), exponent, span);
    if (number.kind !== "number" || parts.length === 0) return number;
    return this.withinLimits(number, parts, span);
  }

  /** A quantity and a number: `*` and `/` scale an amount; `+`, `-` and `%` take none. */
  withNumber(
    operator: ArithmeticOperator,
    quantity: QuantityValue,
    number: NumberValue,
    { numberOnLeft }: { numberOnLeft: boolean },
    span: Span,
  ): Value {
    const place = pointOrLevel(quantity, this.units);
    if (operator === "*" || operator === "/") {
      if (place) return this.fail("unit-mismatch", takesAmounts(quantity, place, operator), span);
      const value = numberOnLeft
        ? this.divideOrMultiply(operator, number, numberValueOf(quantity))
        : this.divideOrMultiply(operator, numberValueOf(quantity), number);
      if (value === "division-by-zero") return this.byZero(span);
      const parts = unitTerms(quantity);
      return numberOnLeft && operator === "/"
        ? this.product(value, [], negated(parts), span)
        : this.product(value, parts, [], span);
    }
    if (operator === "%" && place) return this.fail("unit-mismatch", takesAmounts(quantity, place, "%"), span);
    return this.bareBeside(quantity, number, span);
  }

  private divideOrMultiply(
    operator: "*" | "/",
    left: NumberValue,
    right: NumberValue,
  ): NumberValue | "division-by-zero" {
    return operator === "*" ? multiplyNumbers(left, right) : divideNumbers(left, right);
  }

  /** `+`, `-` and `%` in one dimension, in the left's unit; `*` and `/` multiply units; points and levels move by amounts, and differ by one. */
  operate(operator: AmountOperator, left: QuantityValue, right: QuantityValue, span: Span): Value {
    if (operator === "*" || operator === "/") {
      const point = [left, right].find((quantity) => pointOrLevel(quantity, this.units));
      const place = point && pointOrLevel(point, this.units);
      if (point && place) return this.fail("unit-mismatch", takesAmounts(point, place, operator), span);
      const value = this.divideOrMultiply(operator, numberValueOf(left), numberValueOf(right));
      if (value === "division-by-zero") return this.byZero(span);
      const rightParts = operator === "/" ? negated(unitTerms(right)) : unitTerms(right);
      return this.product(value, unitTerms(left), rightParts, span);
    }
    const leftLevel = logarithmicUnitOf(left, this.units);
    const rightLevel = logarithmicUnitOf(right, this.units);
    const level = leftLevel ?? rightLevel;
    if (level) return this.levelOperation(operator, left, right, { leftLevel, rightLevel, level }, span);
    const leftPoint = offsetUnitOf(left, this.units);
    const rightPoint = offsetUnitOf(right, this.units);
    const step = leftPoint ?? rightPoint;
    if (step) return this.pointOperation(operator, left, right, { leftPoint, rightPoint, step }, span);
    const numbers = this.inLeftUnit(left, right, span);
    if (!numbers) return BOTTOM;
    const [leftNumber, rightNumber] = numbers;
    const unit = unitTerms(left);
    switch (operator) {
      case "+":
        return this.withinLimits(addNumbers(leftNumber, rightNumber), unit, span);
      case "-":
        return this.withinLimits(subtractNumbers(leftNumber, rightNumber), unit, span);
      case "%": {
        const remainder = remainderOf(leftNumber, rightNumber);
        return remainder === "division-by-zero" ? this.byZero(span) : this.withinLimits(remainder, unit, span);
      }
    }
  }

  /** `70°F - 5K` is `61°F`, `25°C - 20°C` is `5K`; nothing else is defined on a point. */
  private pointOperation(
    operator: AmountOperator,
    left: QuantityValue,
    right: QuantityValue,
    { leftPoint, rightPoint, step }: { leftPoint?: OffsetUnit; rightPoint?: OffsetUnit; step: OffsetUnit },
    span: Span,
  ): Value {
    if (!this.oneDimension(left, right, span)) return BOTTOM;
    if (operator === "-" && leftPoint && rightPoint) {
      const base = baseUnitOf(this.units, leftPoint.measure);
      // An offset unit's measure has a base, or its declaration was refused (SPEC §6.2).
      if (base === undefined) return BOTTOM;
      const difference = pointDifference(left, right, this.units, this.budget);
      return isConversionFailure(difference) ? BOTTOM : this.withinLimits(difference, base, span);
    }
    const [point, amount] = leftPoint ? [left, right] : [right, left];
    if ((operator === "+" && !(leftPoint && rightPoint)) || (operator === "-" && leftPoint && !rightPoint)) {
      const steps = countInSteps(amount, step, this.units, this.budget);
      if (isConversionFailure(steps)) return BOTTOM;
      const moved =
        operator === "+" ? addNumbers(numberValueOf(point), steps) : subtractNumbers(numberValueOf(point), steps);
      return this.withinLimits(moved, point.unit, span);
    }
    const message =
      operator === "+"
        ? `${valueText(left)} and ${valueText(right)} are points, and two points do not add — subtract them for the amount between`
        : operator === "-"
          ? `${valueText(right)} is a point, and is not taken from an amount — write the point first`
          : takesAmounts(leftPoint ? left : right, "point", operator);
    return this.fail("unit-mismatch", message, span);
  }

  /** A gain moves a level, `30dBm + 3dB` is `33dBm`; two levels differ by a gain; nothing else is defined. */
  private levelOperation(
    operator: AmountOperator,
    left: QuantityValue,
    right: QuantityValue,
    {
      leftLevel,
      rightLevel,
      level: levelUnit,
    }: { leftLevel?: LogarithmicUnit; rightLevel?: LogarithmicUnit; level: LogarithmicUnit },
    span: Span,
  ): Value {
    const refuse = (message: string): Value => this.fail("unit-mismatch", message, span);
    if (operator !== "+" && operator !== "-") return refuse(takesAmounts(leftLevel ? left : right, "level", operator));
    if (leftLevel && rightLevel) {
      if (!this.oneDimension(left, right, span)) return BOTTOM;
      if (operator === "+") {
        return refuse(
          `${valueText(left)} and ${valueText(right)} are levels, and two levels do not add — subtract them for the gain between`,
        );
      }
      const numbers = this.inLeftUnit(left, right, span);
      if (!numbers) return BOTTOM;
      return this.withinLimits(subtractNumbers(...numbers), leftLevel.decade.unit, span);
    }
    const [level, gain] = leftLevel ? [left, right] : [right, left];
    const decadeUnit = levelUnit.decade.unit;
    const gainDimension = dimensionOf(decadeUnit, this.units);
    const levelDimension = this.dimension(level, span);
    const otherDimension = this.dimension(gain, span);
    if (!levelDimension || !otherDimension || typeof gainDimension === "string") return BOTTOM;
    if (!sameDimension(otherDimension, gainDimension)) {
      return refuse(`${valueText(level)} is a level, and moves by a gain, not by ${valueText(gain)}`);
    }
    if (operator === "-" && !leftLevel) {
      return refuse(`${valueText(right)} is a level, and is not taken from a gain — write the level first`);
    }
    const gainInDecades =
      gain.unit === unitText(decadeUnit) ? numberValueOf(gain) : this.converted(gain, decadeUnit, span);
    if (!gainInDecades) return BOTTOM;
    const moved =
      operator === "+"
        ? addNumbers(numberValueOf(level), gainInDecades)
        : subtractNumbers(numberValueOf(level), gainInDecades);
    return this.withinLimits(moved, level.unit, span);
  }

  /** Whether two quantities measure one dimension; where they do not, said why. */
  oneDimension(left: QuantityValue, right: QuantityValue, span: Span): boolean {
    return oneDimension(left, right, this.units, this.dimensionRefusals(left, right, span));
  }

  /** How an operator at `span` says `left` and `right` measure no one dimension. */
  dimensionRefusals(left: Value, right: Value, span: Span): Omit<OrderRefusals, "unordered"> {
    return {
      unknownUnit: (unit) => this.refuseUnknownUnit(unit, span),
      dimensions: (dimensions) =>
        this.fail("unit-mismatch", dimensionsMessage(valueText(left), dimensions, valueText(right)), span),
    };
  }

  /** Both numbers, the right converted into the left's unit. */
  private inLeftUnit(left: QuantityValue, right: QuantityValue, span: Span): [NumberValue, NumberValue] | undefined {
    if (!this.oneDimension(left, right, span)) return undefined;
    const converted = left.unit === right.unit ? numberValueOf(right) : this.converted(right, unitTerms(left), span);
    return converted && [numberValueOf(left), converted];
  }

  /** `quantity` in the unit `to`; none, and said why, where it has no value there. */
  converted(quantity: QuantityValue, to: readonly UnitTerm[], span: Span): NumberValue | undefined {
    const result = convert(quantity, to, this.units, this.budget);
    if (result === "not-positive") {
      this.fail(
        "out-of-range",
        `${valueText(quantity)} has no level in ${quoted(unitText(to))}, which counts tenfolds of a positive quantity`,
        span,
      );
    } else if (result === "past-a-double") {
      this.fail("out-of-range", PAST_A_DOUBLE, span);
    }
    return isConversionFailure(result) ? undefined : result;
  }

  private dimension(quantity: QuantityValue, span: Span): Dimension | undefined {
    const dimension = dimensionOf(unitTerms(quantity), this.units);
    if (typeof dimension !== "string") return dimension;
    this.refuseUnknownUnit(dimension, span);
    return undefined;
  }

  private refuseUnknownUnit(name: string, span: Span): Value {
    return this.fail("unknown-unit", unknownUnitMessage(name), span);
  }

  /** A quantity beside a number, where an operator takes two of one kind. */
  bareBeside(quantity: QuantityValue, number: NumberValue, span: Span): Value {
    return this.fail("unit-mismatch", unitlessMessage(valueText(quantity), valueText(number)), span);
  }

  byZero(span: Span): Value {
    return this.fail("out-of-range", DIVISION_BY_ZERO, span);
  }
}
