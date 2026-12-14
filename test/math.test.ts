/** `ln`, `log10` and `exp` (SPEC §5.4): fdlibm's doubles, whatever the platform's `Math` would give. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget } from "../src/budgets.ts";
import { type BuiltInOutcome, mathBuiltIn } from "../src/math-built-in.ts";
import { floatValue, integerValue, rationalValue } from "../src/numbers.ts";
import { quantityValue } from "../src/units.ts";
import type { Value } from "../src/value.ts";
import { codes, field, loadedClean, loadOf, ofKind } from "./support.ts";

const integer = (value: number) => integerValue(BigInt(value));

/** What `math.<name>`, a built-in of one argument, gives for `argument`. */
function called(name: "ln" | "log10" | "exp", argument: Value): BuiltInOutcome {
  const applies = mathBuiltIn(name)?.applies;
  assert.ok(applies && "builtIn" in applies, `math.${name} is a built-in of one argument`);
  return applies.builtIn(argument, new Budget());
}

test("each answers fdlibm's double, to the last bit", () => {
  const answers = [
    called("exp", integer(1)),
    called("ln", integer(2)),
    called("exp", floatValue(-7.25)),
    called("ln", integer(123456789)),
    called("log10", rationalValue(1n, 3n)),
    called("exp", integer(-1000)),
    called("log10", integer(1000)),
  ];
  assert.deepEqual(
    answers,
    [2.7182818284590455, 0.6931471805599453, 0.0007101743888425491, 18.63140176616802, -0.4771212547196625, 0, 3].map(
      (value) => ({ value: floatValue(value) }),
    ),
  );
});

test("what has no double is refused, as is a logarithm of what is not positive", () => {
  assert.deepEqual(called("exp", integer(1000)), {
    code: "out-of-range",
    message: "`math.exp(1000)` is past what a double holds",
  });
  assert.deepEqual(called("ln", integer(0)), {
    code: "out-of-range",
    message: "`math.ln` takes a positive number, not 0",
  });
  assert.deepEqual(called("log10", floatValue(-1)), {
    code: "out-of-range",
    message: "`math.log10` takes a positive number, not -1.0",
  });
  assert.deepEqual(called("ln", quantityValue(floatValue(1), "W")), {
    code: "type-mismatch",
    message: "`math.ln` takes a number, and 1.0W is a quantity — take its ratio to a unit, as in `math.ln(1.0W / 1W)`",
  });
});

test("the built-ins of one argument are ln, log10, exp and exact, in that order", () => {
  const math = ofKind(field(loadedClean("x: 1"), "math"), "struct");
  const named = [...math.fields.keys()].filter((name) => {
    const applies = mathBuiltIn(name)?.applies;
    return applies !== undefined && "builtIn" in applies;
  });
  assert.deepEqual(named, ["ln", "log10", "exp", "exact"], "as the standard library's math struct names them");
});

test("the library's functions answer as their text does, by native form or by text, for every kind of number", () => {
  const xs = [
    "0",
    "7",
    "-7",
    "1",
    "7/2",
    "-7/2",
    "1/3",
    "-1/3",
    "2 ^ 200",
    "-(2 ^ 200) - 1/3",
    "0.0",
    "3.5",
    "-3.5",
    "-0.5",
    "0.25",
    "2.0",
    "-2.0",
    "123456789.75",
    "9007199254740993.0",
    "-1.5",
  ];
  const asked = (lib: string) =>
    `[each x in [${xs.join(", ")}]: [${[
      "floor(x)",
      "ceil(x)",
      "abs(x)",
      "min(x, 1)",
      "max(x, 1)",
      "min(1.0, x)",
      "max(x, -1/2)",
      "clamp(x, -2, 5/2)",
      "floorDiv(x, 3)",
      "floorDiv(x, -2/3)",
      "floorDiv(x, 0.5)",
      "floorDiv(7, x + 100)",
    ]
      .map((call) => lib + call)
      .join(", ")}]]`;
  const evaluation = loadedClean(
    [
      `library: ${asked("math.")}`,
      `written: ${asked("")}`,
      "abs(x): x < -x ? -x : x",
      "min(a, b): a < b ? a : b",
      "max(a, b): a < b ? b : a",
      "clamp(x, low, high): min(max(x, low), high)",
      "floor(x): x % 1 == 0 ? x : (x < 0 ? x - (x % 1) - 1 : x - (x % 1))",
      "ceil(x): -floor(-x)",
      "floorDiv(a, b): floor(a / b)",
    ].join("\n"),
  );
  const numbers = (path: string) =>
    ofKind(field(evaluation, path), "list").items.map((row) =>
      ofKind(row, "list").items.map((item) => {
        const number = ofKind(item, "number");
        return number.exact ? `${number.exact.numerator}/${number.exact.denominator}` : `${number.value}f`;
      }),
    );
  assert.deepEqual(numbers("library"), numbers("written"));
  assert.deepEqual(numbers("library")[4], [
    "3/1",
    "4/1",
    "7/2",
    "1/1",
    "7/2",
    "1f",
    "7/2",
    "5/2",
    "1/1",
    "-6/1",
    "7f",
    "0/1",
  ]);
});

test("a native form leaves to the text what only the text can say: a division by zero, a replaced floor", () => {
  const evaluation = loadOf(
    [["main", "zero: math.floorDiv(1, 0)\nmath: { floor = abs }\nhalf: math.floorDiv(-7, 2)"]],
    {
      standardLibrary: true,
    },
  );
  assert.deepEqual(codes(evaluation), ["out-of-range"]);
  assert.equal(ofKind(field(evaluation, "half"), "number").value, 3.5, "floorDiv reads the floor the edit gives");
});

test("each function the library's math writes has its native form", async () => {
  const { STANDARD_LIBRARY } = await import("../src/standard-library.ts");
  const { nativeOf } = await import("../src/library-natives.ts");
  const math = STANDARD_LIBRARY.find(({ name }) => name === "math")!.document;
  const struct = math.entries.find((entry) => entry.kind === "field" && entry.name === "math");
  assert.ok(struct?.kind === "field" && struct.value.kind === "struct");
  const written = struct.value.entries.flatMap((entry) =>
    entry.kind === "field" && entry.value.kind === "function"
      ? [[entry.name, nativeOf(entry.value) !== undefined]]
      : [],
  );
  assert.deepEqual(
    written,
    ["abs", "min", "max", "clamp", "floor", "ceil", "floorDiv"].map((name) => [name, true]),
    "a change to their text leaves them to it",
  );
});
