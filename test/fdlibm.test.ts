/** exp, ln, log10 and pow are fdlibm 5.3's to the bit (SPEC §5.4), checked against `java.lang.StrictMath`. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { exp, log, log10, pow } from "../src/fdlibm.ts";

const fixture = JSON.parse(readFileSync(new URL("./fdlibm.fixture.json", import.meta.url), "utf8")) as Record<
  "exp" | "log" | "log10",
  [string, string][]
> & { pow: [string, string, string][] };
const view = new DataView(new ArrayBuffer(8));
const fromBits = (hex: string): number => {
  view.setBigUint64(0, BigInt(`0x${hex}`));
  return view.getFloat64(0);
};
const bitsOf = (double: number): string => {
  view.setFloat64(0, double);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
};

/** That `actual`, from `call`, is the double whose bits are `expected`, or NaN where those bits are one. */
function assertBitsOf(actual: number, expected: string, call: string): void {
  if (Number.isNaN(fromBits(expected))) {
    assert.ok(Number.isNaN(actual), `${call} is NaN`);
  } else {
    assert.equal(bitsOf(actual), expected, `${call}: ${actual} is not ${fromBits(expected)}`);
  }
}

for (const [name, compute] of [
  ["exp", exp],
  ["log", log],
  ["log10", log10],
] as const) {
  test(`${name} returns StrictMath's double, bit for bit`, () => {
    for (const [argument, expected] of fixture[name]) {
      assertBitsOf(compute(fromBits(argument)), expected, `${name}(${fromBits(argument)})`);
    }
    assert.ok(fixture[name].length > 250, `the fixture holds ${fixture[name].length} cases of ${name}`);
  });
}

test("pow returns StrictMath's double, bit for bit, for negative bases, zeros, infinities and subnormals", () => {
  for (const [base, exponent, expected] of fixture.pow) {
    assertBitsOf(pow(fromBits(base), fromBits(exponent)), expected, `pow(${fromBits(base)}, ${fromBits(exponent)})`);
  }
  assert.ok(fixture.pow.length > 500, `the fixture holds ${fixture.pow.length} cases of pow`);
});
