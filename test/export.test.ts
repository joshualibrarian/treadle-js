/** Export (SPEC §12.1): a value as host data, and the functions through which a host takes numbers, quantities and formulas. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { describeAxes, inspect, isUnfilled, type QuantityValue, toHost } from "../src/index.ts";
import { assertClean, exportedQuantity, field, loadedClean, loadMany, loadOf, loadOne, ofKind } from "./support.ts";

test("a quantity function receives the quantity, its magnitude on the base unit exact", () => {
  const evaluation = loadedClean("span: 90s\nlong: 1h + 30min\nplain: 3");
  assert.deepEqual(toHost(evaluation.root), {
    span: exportedQuantity(90, "s"),
    long: exportedQuantity("3/2", "h"),
    plain: 3,
  });
  // A host converts with the sizes describeAxes gives, each exact in its measure's base unit (SPEC §6.2).
  const sizes = new Map(
    describeAxes(evaluation).flatMap((axis) =>
      axis.kind === "measure" && axis.name === "duration"
        ? axis.units.map(({ name, size }) => {
            const [numerator, denominator = "1"] = String(size).split("/");
            return [name, { numerator: BigInt(numerator!), denominator: BigInt(denominator) }] as const;
          })
        : [],
    ),
  );
  const inBaseUnits = ({ unit, exact }: QuantityValue): bigint => {
    const size = sizes.get(unit)!;
    const [numerator, denominator] = [exact!.numerator * size.numerator, exact!.denominator * size.denominator];
    assert.equal(numerator % denominator, 0n, "a whole number of the base unit");
    return numerator / denominator;
  };
  assert.deepEqual(
    toHost(evaluation.root, { quantity: inBaseUnits }),
    { span: 90_000n, long: 5_400_000n, plain: 3 },
    "a host with a duration type of its own maps it here",
  );
});

test("a host's quantity function gets the powers, and a sequence may cross through its own", () => {
  const quantities = loadedClean("a: 90km/h\nb: 20°C\nc: 3m * 4m\nd: 30dBm");
  assert.deepEqual(toHost(quantities.root), {
    a: exportedQuantity(90, "km/h"),
    b: exportedQuantity(20, "°C"),
    c: exportedQuantity(12, "m²"),
    d: exportedQuantity(30, "dBm"),
  });
  const seen: unknown[] = [];
  toHost(quantities.root, {
    quantity: (quantity, powers) => {
      seen.push([quantity.value, quantity.unit, powers]);
      return null;
    },
  });
  assert.deepEqual(seen, [
    [90, "km/h", { km: 1, h: -1 }],
    [20, "°C", { "°C": 1 }],
    [12, "m²", { m: 2 }],
    [30, "dBm", { dBm: 1 }],
  ]);
  const sequences = loadedClean('steps: [ "10": "fold", "2": "rest", b: "bake" ]\nplain: { "10": 1, "2": 2 }');
  const exported = toHost(sequences.root, { sequence: (entries) => entries }) as Record<string, unknown>;
  assert.deepEqual(exported.steps, [
    ["10", "fold"],
    ["2", "rest"],
    ["b", "bake"],
  ]);
  assert.deepEqual(
    Object.keys(exported.plain as object),
    ["2", "10"],
    "a struct is a JavaScript object, its keys in JavaScript's order",
  );
});

test("an exact function receives every exact number, and an instant function every instant", () => {
  const evaluation = loadMany("small: 42\nthird: 1/3\nhalf: 0.5\nat: instant`2000-01-01T00:00:00Z`");
  assert.deepEqual(toHost(evaluation.root), { small: 42, third: "1/3", half: 0.5, at: Date.UTC(2000, 0, 1) });
  const exported = toHost(evaluation.root, {
    exact: (numerator, denominator) => (denominator === 1n ? numerator : { numerator, denominator }),
    instant: (ms) => new Date(ms).toISOString(),
  });
  assert.deepEqual(exported, {
    small: 42n,
    third: { numerator: 1n, denominator: 3n },
    half: 0.5,
    at: "2000-01-01T00:00:00.000Z",
  });
});

test("a formula function values each formula, and a struct holding one keeps its place", () => {
  const evaluation = loadOf(["$y: #int\nlater: $y + 1\nnow: 2"]);
  assert.deepEqual(toHost(evaluation.root), { now: 2 });
  assert.deepEqual(toHost(evaluation.root, { formula: (formula) => `<${formula.body.kind}>` }), {
    later: "<binary>",
    now: 2,
  });
  const nested = loadMany("$device: { now: #instant }\nlater: { at: $device.now }");
  assert.deepEqual(toHost(nested.root), {}, "a struct the export empties is left out where the host takes no formula");
  assert.deepEqual(
    toHost(nested.root, { formula: () => "at a run" }),
    { later: { at: "at a run" } },
    "and kept where the host takes its formula",
  );
});

test("`__proto__` is a key like any other, all the way out", () => {
  const evaluation = loadMany('x: { "__proto__": "boom", ok: 1 }');
  const exported = toHost(evaluation.root) as { x: Record<string, unknown> };
  assert.equal(Object.getOwnPropertyDescriptor(exported.x, "__proto__")?.value, "boom");
  assert.equal(Object.getOwnPropertyDescriptor(JSON.parse(JSON.stringify(exported)).x, "__proto__")?.value, "boom");
  assert.equal(Object.getOwnPropertyDescriptor(inspect(field(evaluation, "x")), "__proto__")?.value, "boom");
});

test("authored data stays data when a later fragment writes beside it", () => {
  const evaluation = assertClean(
    loadOf([
      ["schema", "#step: { start?: #string, makes?: #string, name?: #string, _: _ }"],
      ["structure", 'batter: #step & { start: "now", makes: "2 cups" }'],
      ["en", 'batter: { name: "Batter" }'],
    ]),
  );
  assert.deepEqual(toHost(evaluation.root), { batter: { start: "now", makes: "2 cups", name: "Batter" } });
  const batter = ofKind(field(evaluation, "batter"), "struct");
  for (const name of ["start", "makes", "name"]) {
    assert.equal(isUnfilled(batter.fields.get(name)!), false, `${name} is data, and stays data`);
  }
});

test("an exact number a JavaScript number holds crosses as one, any other as its spelling, and all of it is JSON", () => {
  const evaluation = assertClean(
    loadMany(
      [
        "small: 42",
        "neg: -7",
        "safe: 9_007_199_254_740_991", // 2^53 − 1, the largest integer a JS number holds exactly
        "past: 9_007_199_254_740_992", // 2^53, which a number prints, as it would not 2^53 + 1
        "huge: 100_000_000 * 100_000_000 * 100_000_000 * 100_000_000",
        "third: 1/3",
        "negFrac: -5/8",
        "whole: 6/3",
        "half: 0.5",
      ].join("\n"),
    ),
  );
  const exported = toHost(evaluation.root);
  assert.deepEqual(exported, {
    small: 42,
    neg: -7,
    safe: 9_007_199_254_740_991,
    past: "9007199254740992",
    huge: "100000000000000000000000000000000",
    third: "1/3",
    negFrac: "-5/8",
    whole: 2,
    half: 0.5,
  });
  // A bigint by default would make JSON.stringify throw.
  assert.doesNotThrow(() => JSON.stringify(exported));
});

test("an exact quantity crosses through the host's exact function", () => {
  const evaluation = loadedClean("span: 1h + 30min");
  assert.deepEqual(toHost(evaluation.root, { exact: (numerator, denominator) => `${numerator} over ${denominator}` }), {
    span: { value: "3 over 2", unit: "h" },
  });
});

test("an export can carry each container's annotations under a key of the host's", () => {
  const evaluation = assertClean(loadOne('dish: { @name: "Pancakes", serves: 4 }'));
  assert.deepEqual(toHost(evaluation.root, { annotationsUnder: "@" }), {
    dish: { serves: 4, "@": { name: "Pancakes" } },
  });
});

test("annotations crossing under a key take the place of a field of that key, which a function receives once", () => {
  const evaluation = assertClean(loadOne('dish: { @name: "Pancakes", "@": 5, serves: 4 }'));
  const dish = { "@": { name: "Pancakes" }, serves: 4 };
  assert.deepEqual(toHost(evaluation.root, { annotationsUnder: "@" }), { dish });
  assert.deepEqual(toHost(evaluation.root, { annotationsUnder: "@", struct: (entries) => entries }), [
    ["dish", Object.entries(dish)],
  ]);
});
