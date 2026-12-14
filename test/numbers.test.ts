/** Numbers (SPEC §5): exact ratios in lowest terms, canonical float text, and the nearest double. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Arithmetic } from "../src/arithmetic.ts";
import { Budget } from "../src/budgets.ts";
import { type ExactNumber, fromExact, multiplyExact, toExact } from "../src/exact-number.ts";
import {
  addNumbers,
  compareNumbers,
  divideNumbers,
  floatValue,
  integerValue,
  numbersEqual,
  powerOf,
  rationalValue,
  remainderOf,
} from "../src/numbers.ts";
import { bitLength, exactRatioOf, nearestDouble } from "../src/ratio.ts";
import { sourceStart } from "../src/source.ts";
import type { NumberValue, Value } from "../src/value.ts";
import { readerNumberText, valueText } from "../src/value-text.ts";
import { assertClean, field, loadMany, ofKind } from "./support.ts";

test("a ratio is in lowest terms, its sign on the numerator", () => {
  const evaluation = assertClean(loadMany("big: 9007199254740993 + 10\nprod: 999999999 * 999999999\nhalf: -6/4"));
  const exact = (name: string) => ofKind(field(evaluation, name), "number").exact;
  assert.deepEqual(exact("big"), { numerator: 9007199254741003n, denominator: 1n });
  assert.deepEqual(exact("prod"), { numerator: 999999998000000001n, denominator: 1n });
  assert.deepEqual(exact("half"), { numerator: -3n, denominator: 2n });
  assert.deepEqual(rationalValue(6n, -4n).exact, { numerator: -3n, denominator: 2n });
  assert.deepEqual(rationalValue(0n, -7n).exact, { numerator: 0n, denominator: 1n });
});

test("an exact number becomes the nearest double, however large its parts", () => {
  const big = 10n ** 30n;
  assert.equal(nearestDouble(big + 1n, big), 1);
  assert.equal(nearestDouble(1n, 3n), 1 / 3);
  assert.equal(nearestDouble(13n, 10_000n), 0.0013);
  const tenth = exactRatioOf(0.1);
  assert.equal(
    `${tenth.numerator}/${tenth.denominator}`,
    "3602879701896397/36028797018963968",
    "and a double is exactly the ratio it holds",
  );
});

/** The arithmetic a load does, each refusal it says pushed onto `refused`. */
const refusingInto = (refused: string[]): Arithmetic =>
  new Arithmetic({}, new Budget(), (code, message) => {
    refused.push(`${code}: ${message}`);
    return { kind: "bottom" };
  });

/** Two numbers through the arithmetic a load does, with what it refuses. */
function operated(operator: "*" | "/", left: NumberValue, right: NumberValue): { value: Value; refused: string[] } {
  const refused: string[] = [];
  return { value: refusingInto(refused).operate(operator, left, right, sourceStart()), refused };
}

test("ties go to even, the subnormals and the edges of the range round, and past it is infinity", () => {
  const twoTo53 = 2n ** 53n;
  assert.equal(nearestDouble(twoTo53 + 1n, 1n), 2 ** 53);
  assert.equal(nearestDouble(twoTo53 + 3n, 1n), 2 ** 53 + 4);
  assert.equal(nearestDouble(1n, 2n ** 1074n), Number.MIN_VALUE);
  assert.equal(nearestDouble(1n, 2n ** 1075n), 0, "a tie with zero goes to the even zero");
  assert.equal(nearestDouble(3n, 2n ** 1076n), Number.MIN_VALUE);
  assert.equal(nearestDouble(10n ** 309n, 1n), Number.POSITIVE_INFINITY);
  assert.equal(nearestDouble(BigInt(Number.MAX_VALUE), 1n), Number.MAX_VALUE);
});

test("a float has no negative zero", () => {
  for (const [operator, left, right] of [
    ["*", floatValue(0), floatValue(-1)],
    ["/", floatValue(0), floatValue(-1)],
  ] as const) {
    const { value } = operated(operator, left, right);
    assert.ok(Object.is(ofKind(value, "number").value, 0), `0.0 ${operator} -1.0 is 0.0`);
  }
});

test("a float result past a double is refused rather than made an infinity", () => {
  const past = "out-of-range: this float is past what a double holds, and treadle has no infinity or NaN";
  assert.deepEqual(operated("*", floatValue(1e308), floatValue(10)).refused, [past]);
  assert.deepEqual(operated("/", floatValue(1), floatValue(Number.MIN_VALUE)).refused, [past]);
});

test("a remainder takes the sign of the left operand", () => {
  const remainder = (left: NumberValue, right: NumberValue) => valueText(ofKind(remainderOf(left, right), "number"));
  assert.equal(remainder(integerValue(-7n), integerValue(2n)), "-1");
  assert.equal(remainder(integerValue(7n), integerValue(-2n)), "1");
  assert.equal(remainder(rationalValue(-1n, 2n), rationalValue(1n, 3n)), "-1/6");
  assert.equal(remainder(floatValue(-7.5), floatValue(2)), "-1.5");
});

test("a whole power of an exact base is exact, and any other power is fdlibm's float", () => {
  const power = (base: NumberValue, exponent: NumberValue) => ofKind(powerOf(base, exponent, new Budget()), "number");
  assert.deepEqual(power(integerValue(2n), integerValue(-2n)).exact, { numerator: 1n, denominator: 4n });
  const root = power(integerValue(2n), rationalValue(1n, 2n));
  assert.deepEqual([root.exact, root.value], [undefined, Math.SQRT2]);
});

test("a float's canonical spelling is its shortest digits laid out plainly, always with its point", () => {
  const spelled = (value: number) => valueText(floatValue(value));
  assert.equal(spelled(1e22), "10000000000000000000000.0");
  assert.equal(spelled(1e23), "100000000000000000000000.0");
  assert.equal(spelled(2.82879384806159e17), "282879384806159000.0");
  assert.equal(spelled(0.1 + 0.2), "0.30000000000000004");
  assert.equal(spelled(1e-6), "0.000001");
  const unclipped = (value: number) => readerNumberText(floatValue(value));
  assert.equal(unclipped(Number.MIN_VALUE), `0.${"0".repeat(323)}5`, "one digit where one reads back");
  assert.equal(unclipped(2 * Number.MIN_VALUE), `0.${"0".repeat(322)}1`);
});

test("an exact number's canonical spelling is its integer or its lowest terms", () => {
  assert.equal(valueText(integerValue(2n ** 63n)), "9223372036854775808");
  assert.equal(valueText(rationalValue(10n, 4n)), "5/2");
  assert.equal(valueText(rationalValue(1n, -3n)), "-1/3");
});

test("interpolation writes a whole float without its point", () => {
  assert.equal(readerNumberText(floatValue(1405)), "1405");
  assert.equal(readerNumberText(floatValue(0.5)), "0.5");
  assert.equal(readerNumberText(rationalValue(7n, 2n)), "7/2");
});

test("an exact number too small for a double is zero beside a float, never below it", () => {
  const tiny = rationalValue(-1n, 2n ** 1080n);
  assert.ok(Object.is(tiny.value, 0), "its double is 0.0, not -0.0");
  assert.equal(compareNumbers(tiny, floatValue(0)), 0);
  assert.equal(compareNumbers(floatValue(0), tiny), 0);
});

/** A seeded stream of 32-bit integers, so a failing case reads back the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return (mixed ^ (mixed >>> 14)) >>> 0;
  };
}

/** A random integer of 1 to `maxBits` − 1 bits, either sign where `signed`. */
function randomInteger(random: () => number, maxBits: number, { signed }: { signed: boolean }): bigint {
  const bits = 1 + (random() % (maxBits - 1));
  let integer = 0n;
  for (let filled = 0; filled < bits; filled += 32) integer = (integer << 32n) | BigInt(random());
  integer &= (1n << BigInt(bits)) - 1n;
  return signed && random() % 2 ? -integer : integer;
}

/** The nearest double by a longer road: 1,100 decimal places and a sticky digit, then one correctly rounded parse. */
function referenceDouble(numerator: bigint, denominator: bigint): number {
  const magnitude = numerator < 0n ? -numerator : numerator;
  const scaled = magnitude * 10n ** 1100n;
  const sticky = scaled % denominator === 0n ? "0" : "1";
  return Number(`${numerator < 0n ? "-" : ""}${scaled / denominator}${sticky}e-1101`);
}

test("a ratio becomes the nearest double, rounded once", () => {
  const random = seeded(1729);
  for (let index = 0; index < 5_000; index++) {
    const numerator = randomInteger(random, 200, { signed: true });
    const denominator = randomInteger(random, 200, { signed: false }) + 1n;
    assert.equal(
      nearestDouble(numerator, denominator),
      referenceDouble(numerator, denominator),
      `${numerator}/${denominator}`,
    );
  }
});

test("a double is exactly a ratio, and comes back from it", () => {
  const random = seeded(42);
  const bits = new DataView(new ArrayBuffer(8));
  const doubles = [0.1, 1.3, -2.5, Number.MIN_VALUE, Number.MAX_VALUE, 1e-310];
  for (let index = 0; index < 5_000; index++) {
    bits.setUint32(0, random());
    bits.setUint32(4, random());
    const double = bits.getFloat64(0);
    if (Number.isFinite(double)) doubles.push(double);
  }
  for (const double of doubles) {
    const { numerator, denominator } = exactRatioOf(double);
    // A power of two times an odd integer of 53 bits or fewer is a double exactly, so its nearest is itself.
    const oddPart = numerator === 0n ? 0n : numerator / (numerator & -numerator);
    assert.equal(denominator & (denominator - 1n), 0n, `${double}`);
    assert.ok(bitLength(oddPart) <= 53, `${double}`);
    assert.equal(nearestDouble(numerator, denominator), double, `${double}`);
  }
});

test("an integer's double is its nearest, however many bits it has", () => {
  const random = seeded(7);
  for (let index = 0; index < 2_000; index++) {
    const integer = randomInteger(random, 1_100, { signed: true });
    assert.equal(integerValue(integer).value, nearestDouble(integer, 1n), `${integer}`);
  }
});

test("an exact number past a double keeps its ratio, its double an infinity", () => {
  const huge = integerValue(2n ** 2_000n);
  assert.deepEqual(huge.exact, { numerator: 2n ** 2_000n, denominator: 1n });
  assert.equal(huge.value, Number.POSITIVE_INFINITY);
});

test("two exact operands stay exact, and a float makes a float", () => {
  assert.deepEqual(addNumbers(integerValue(1n), rationalValue(1n, 2n)).exact, { numerator: 3n, denominator: 2n });
  const mixed = addNumbers(integerValue(1n), floatValue(0.5));
  assert.deepEqual([mixed.exact, mixed.value], [undefined, 1.5]);
});

test("division by zero is refused, exact or float", () => {
  assert.equal(divideNumbers(integerValue(1n), integerValue(0n)), "division-by-zero");
  assert.equal(divideNumbers(floatValue(1), floatValue(0)), "division-by-zero");
  assert.equal(remainderOf(integerValue(1n), rationalValue(0n, 3n)), "division-by-zero");
});

test("a power past the number budget is refused before it is built", () => {
  const budget = new Budget({ numberBits: 64 });
  assert.equal(powerOf(integerValue(3n), integerValue(1_000_000_000n), budget), "over-budget");
  assert.equal(budget.exhaustion?.code, "budget-number-bits");
});

test("numbers compare across the tower, exact ones without rounding", () => {
  assert.ok(compareNumbers(integerValue(2n ** 53n + 1n), integerValue(2n ** 53n)) > 0);
  assert.ok(numbersEqual(integerValue(1n), floatValue(1)));
  assert.ok(numbersEqual(rationalValue(1n, 2n), floatValue(0.5)));
});

test("a float that goes into an exact computation makes its answer a float", () => {
  const third: ExactNumber = { numerator: 1n, denominator: 3n, fromFloat: false };
  const product = multiplyExact(third, toExact(floatValue(3))!);
  assert.equal(product.fromFloat, true);
  const rounded = fromExact(product);
  assert.deepEqual([rounded.exact, rounded.value], [undefined, 1]);
  assert.deepEqual(fromExact(multiplyExact(third, toExact(integerValue(3n))!)).exact, {
    numerator: 1n,
    denominator: 1n,
  });
});

test("only a float's answer past a double is refused when it is rounded", () => {
  const past = { numerator: 10n ** 400n, denominator: 1n };
  const refused: string[] = [];
  const arithmetic = refusingInto(refused);
  assert.equal(arithmetic.withinLimits(fromExact({ ...past, fromFloat: true }), sourceStart()).kind, "bottom");
  assert.deepEqual(refused, [
    "out-of-range: this float is past what a double holds, and treadle has no infinity or NaN",
  ]);
  const exact = ofKind(arithmetic.withinLimits(fromExact({ ...past, fromFloat: false }), sourceStart()), "number");
  assert.deepEqual([exact.exact, exact.value], [past, Number.POSITIVE_INFINITY]);
});
