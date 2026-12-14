import type { NumberBudget } from "./budgets.ts";
import { floatValue, rationalValue } from "./numbers.ts";
import {
  addRatios,
  divideRatios,
  exactRatioOf,
  multiplyRatios,
  nearestDouble,
  type Ratio,
  subtractRatios,
} from "./ratio.ts";
import type { NumberValue } from "./value.ts";

/** A number held exactly through a conversion, and whether a float went in: rounded once, at the end (SPEC §6.2). */
export interface ExactNumber extends Readonly<Ratio> {
  readonly fromFloat: boolean;
}

/** `operation` of two exact numbers, from a float where either is. */
const both =
  (operation: (a: Ratio, b: Ratio) => Ratio) =>
  (a: ExactNumber, b: ExactNumber): ExactNumber => ({ ...operation(a, b), fromFloat: a.fromFloat || b.fromFloat });

export const EXACT_ONE: ExactNumber = { numerator: 1n, denominator: 1n, fromFloat: false };

export function toExact(value: NumberValue): ExactNumber | undefined {
  if (value.exact) return { ...value.exact, fromFloat: false };
  if (!Number.isFinite(value.value)) return undefined;
  return { ...exactRatioOf(value.value), fromFloat: true };
}

export function fromExact(exact: ExactNumber): NumberValue {
  return exact.fromFloat
    ? floatValue(nearestDouble(exact.numerator, exact.denominator))
    : rationalValue(exact.numerator, exact.denominator);
}

export const nearestDoubleOf = (x: ExactNumber): number => nearestDouble(x.numerator, x.denominator);

export const multiplyExact = both(multiplyRatios);
export const divideExact = both(divideRatios);
export const addExact = both(addRatios);
export const subtractExact = both(subtractRatios);

/** By repeated squaring, each step sized against the budget. */
export function powerExact(a: ExactNumber, power: number, budget: NumberBudget): ExactNumber | undefined {
  let base = power < 0 ? divideExact({ ...EXACT_ONE, fromFloat: a.fromFloat }, a) : a;
  let remaining = BigInt(Math.abs(Math.trunc(power)));
  let result: ExactNumber = { ...EXACT_ONE, fromFloat: a.fromFloat };
  while (remaining > 0n) {
    if (remaining & 1n) {
      result = multiplyExact(result, base);
      if (!budget.allowsExactNumber(result.numerator, result.denominator)) return undefined;
    }
    remaining >>= 1n;
    if (remaining > 0n) {
      base = multiplyExact(base, base);
      if (!budget.allowsExactNumber(base.numerator, base.denominator)) return undefined;
    }
  }
  return result;
}

/** log₂ 10 to twenty digits: `10^m` has ⌊m · log₂ 10⌋ + 1 bits. */
const LOG2_OF_TEN = { numerator: 332_192_809_488_736_234_787n, denominator: 10n ** 20n };

export function exactPowerOfTen(
  exponent: bigint,
  budget: NumberBudget,
  { fromFloat }: { fromFloat: boolean },
): ExactNumber | undefined {
  const magnitude = exponent < 0n ? -exponent : exponent;
  if (!budget.allowsBits((magnitude * LOG2_OF_TEN.numerator) / LOG2_OF_TEN.denominator + 1n)) return undefined;
  const power = 10n ** magnitude;
  if (!budget.allowsExactNumber(power, 1n)) return undefined;
  return exponent < 0n
    ? { numerator: 1n, denominator: power, fromFloat }
    : { numerator: power, denominator: 1n, fromFloat };
}

/** `power` when the number is exactly `10^power`. */
export function exactLog10(exact: ExactNumber): bigint | undefined {
  const zerosAfterOne = (whole: bigint): bigint | undefined => {
    const digits = whole.toString();
    return /^10*$/.test(digits) ? BigInt(digits.length - 1) : undefined;
  };
  if (exact.numerator <= 0n) return undefined;
  if (exact.denominator === 1n) return zerosAfterOne(exact.numerator);
  if (exact.numerator !== 1n) return undefined;
  const power = zerosAfterOne(exact.denominator);
  return power === undefined ? undefined : -power;
}
