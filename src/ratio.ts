/** An exact number in lowest terms, the denominator positive. */
export type Ratio = { numerator: bigint; denominator: bigint };

export const addRatios = (a: Ratio, b: Ratio): Ratio =>
  bothWhole(a, b)
    ? whole(a.numerator + b.numerator)
    : reduceRatio(a.numerator * b.denominator + b.numerator * a.denominator, a.denominator * b.denominator);

export const subtractRatios = (a: Ratio, b: Ratio): Ratio =>
  bothWhole(a, b)
    ? whole(a.numerator - b.numerator)
    : reduceRatio(a.numerator * b.denominator - b.numerator * a.denominator, a.denominator * b.denominator);

export const multiplyRatios = (a: Ratio, b: Ratio): Ratio =>
  bothWhole(a, b)
    ? whole(a.numerator * b.numerator)
    : reduceRatio(a.numerator * b.numerator, a.denominator * b.denominator);

/** Two integers, whose sum, difference and product are in lowest terms already. */
const bothWhole = (a: Ratio, b: Ratio): boolean => a.denominator === 1n && b.denominator === 1n;
const whole = (numerator: bigint): Ratio => ({ numerator, denominator: 1n });

export const divideRatios = (a: Ratio, b: Ratio): Ratio =>
  reduceRatio(a.numerator * b.denominator, a.denominator * b.numerator);

export function reduceRatio(numerator: bigint, denominator: bigint): Ratio {
  const sign = denominator < 0n ? -1n : 1n;
  const divisor = greatestCommonDivisor(numerator, denominator);
  return { numerator: (sign * numerator) / divisor, denominator: (sign * denominator) / divisor };
}

function greatestCommonDivisor(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a || 1n;
}

export function bitLength(integer: bigint): number {
  return integer === 0n ? 0 : (integer < 0n ? -integer : integer).toString(2).length;
}

const TWO_TO_52 = 1n << 52n;
const TWO_TO_53 = 1n << 53n;
const LEAST_EXPONENT = -1074;

/** The double nearest `numerator / denominator`, the denominator positive, ties to even. */
export function nearestDouble(numerator: bigint, denominator: bigint): number {
  if (numerator === 0n) return 0;
  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  if (magnitude <= TWO_TO_53 && denominator <= TWO_TO_53) {
    return (negative ? -1 : 1) * (Number(magnitude) / Number(denominator));
  }
  let exponent = bitLength(magnitude) - bitLength(denominator) - 53;
  let mantissa: bigint;
  let remainder: bigint;
  let divisor: bigint;
  for (;;) {
    exponent = Math.max(exponent, LEAST_EXPONENT);
    const dividend = exponent >= 0 ? magnitude : magnitude << BigInt(-exponent);
    divisor = exponent >= 0 ? denominator << BigInt(exponent) : denominator;
    mantissa = dividend / divisor;
    remainder = dividend - mantissa * divisor;
    if (mantissa >= TWO_TO_53) exponent++;
    else if (mantissa < TWO_TO_52 && exponent > LEAST_EXPONENT) exponent--;
    else break;
  }
  const twiceRemainder = 2n * remainder;
  if (twiceRemainder > divisor || (twiceRemainder === divisor && (mantissa & 1n) === 1n)) mantissa++;
  if (mantissa === TWO_TO_53) {
    mantissa = TWO_TO_52;
    exponent++;
  }
  const nearest = Number(mantissa) * 2 ** exponent;
  // A float has no negative zero: a negative ratio too small for a double is 0.0 (SPEC §5.3).
  return negative && nearest !== 0 ? -nearest : nearest;
}

const DOUBLE_BITS = new DataView(new ArrayBuffer(8));

/** A finite double's exact value. */
export function exactRatioOf(x: number): Ratio {
  if (x === 0) return { numerator: 0n, denominator: 1n };
  DOUBLE_BITS.setFloat64(0, x);
  const high = DOUBLE_BITS.getUint32(0);
  const low = DOUBLE_BITS.getUint32(4);
  const biasedExponent = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  let exponent = LEAST_EXPONENT;
  if (biasedExponent !== 0) {
    mantissa |= TWO_TO_52;
    exponent = biasedExponent - 1075;
  }
  while (exponent < 0 && (mantissa & 1n) === 0n) {
    mantissa >>= 1n;
    exponent++;
  }
  const numerator = high >>> 31 ? -mantissa : mantissa;
  return exponent >= 0
    ? { numerator: numerator << BigInt(exponent), denominator: 1n }
    : { numerator, denominator: 1n << BigInt(-exponent) };
}
