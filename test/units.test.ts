/** Measures and quantities (SPEC §6.1, §6.2) as a host reads them. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fromHost, inspect, inUnit, meet, quantity, toHost, verify } from "../src/index.ts";
import {
  assertClean,
  exportedQuantity,
  field,
  loadMany,
  loadOf,
  loadOne,
  messages,
  ofKind,
  single,
} from "./support.ts";

test("a measure is sized once for every load that declares it alike, and each load is handed its own sizes", () => {
  const source = "~length: { cm: 1/100, m: 1, in: 127/5000, ft: 12in }\na: 1ft + 6in";
  const first = loadMany(source);
  const again = assertClean(loadMany(source));
  assert.deepEqual(again.declarations.units, first.declarations.units, "the second load's units are the first's");
  assert.equal(inspect(field(again, "a")), inspect(field(first, "a")));
  (again.declarations.units!.ft! as { size: number }).size = 0;
  assert.notEqual(loadMany(source).declarations.units!.ft!.size, 0, "each load is handed its own");
});

test("a size that reads a definition is read at each load, the definition being no part of the measure", () => {
  const twelve = loadMany("#inches: 12\n~length: { in: 1, ft: #inches * 1in }");
  const ten = loadMany("#inches: 10\n~length: { in: 1, ft: #inches * 1in }");
  assert.deepEqual([twelve.declarations.units!.ft!.size, ten.declarations.units!.ft!.size], [12, 10]);
});

test("a size refused at one load is refused at the next", () => {
  for (const attempt of [1, 2]) {
    assert.deepEqual(
      messages(loadMany("~stack: { box: 0, crate: 1 }")),
      ["~stack.box: a size is positive, and this is 0"],
      `load ${attempt}`,
    );
  }
});

test("a load spends the steps sizing its measures takes, whether or not another load sized them first", () => {
  const source = "~stack: { box: 1, crate: 10box, pallet: 40crate }\nn: 3pallet";
  const steps = [0, 1, 2].map(() => loadOne(source, { standardLibrary: true }).budget.stepsTaken);
  assert.equal(new Set(steps).size, 1, steps.join(", "));
});

test("a quantity in a unit whose size is refused is ⊥ holding the axis's error", () => {
  const evaluation = loadOf([["t", '~length: { m: 1, bad: "far" }\nx: 3bad\ny: 4bad']]);
  const refused = single(verify(evaluation));
  assert.equal(refused.code, "bad-axis");
  for (const name of ["x", "y"]) assert.equal(ofKind(field(evaluation, name), "bottom").error, refused, name);
});

test("a host converts a quantity into a unit of its dimension the load declares, exactly where its number and the sizes are", () => {
  const evaluation = loadOne("~rhythm: { whole: 4, quarter: 1 }", { standardLibrary: true });
  const into = (value: ReturnType<typeof quantity>, unit: string) => {
    const converted = inUnit(evaluation, value, unit);
    return converted && toHost(converted);
  };
  assert.deepEqual(into(quantity(90, "min"), "h"), exportedQuantity("3/2", "h"));
  assert.deepEqual(into(quantity(120, "mmHg"), "kPa"), exportedQuantity("79993432449/5000000000", "kPa"));
  assert.deepEqual(into(quantity(20, "°C"), "°F"), exportedQuantity(68, "°F"));
  assert.deepEqual(into(quantity(1.5, "km/h"), "m/s"), exportedQuantity(0.4166666666666667, "m/s"));
  assert.deepEqual(into(quantity(3, "whole"), "quarter"), exportedQuantity(12, "quarter"));
  for (const [value, unit] of [
    [quantity(1, "s"), "m"],
    [quantity(1, "s"), "parsec"],
    [quantity(1, "s"), "km / h"],
    [quantity(1, "parsec"), "m"],
  ] as const) {
    assert.equal(inUnit(evaluation, value, unit), undefined, unit);
  }
  assert.equal(inUnit(evaluation, fromHost(1), "s"), undefined);
});

test("a host's quantity is exact or a float as its number is, its unit's spelling the whole text, and it meets as a written one does", () => {
  assert.deepEqual(toHost(quantity(10n ** 20n, "m")), exportedQuantity("100000000000000000000", "m"));
  assert.equal(ofKind(quantity(Number.NaN, "s"), "bottom").error?.code, "type-mismatch");
  for (const unit of ["s // a comment", "s\n", "km/h//", "s ", "km / h"]) {
    assert.equal(ofKind(quantity(1, unit), "bottom").error?.code, "unknown-unit", JSON.stringify(unit));
  }
  const answered = (speed: number) =>
    loadOne("$s: { v: ~speed }\nx: $s.v & 90km/h\ny: $s.v & 90.5km/h", {
      standardLibrary: true,
      constants: { s: { v: quantity(speed, "km/h") } },
    });
  assert.deepEqual(messages(answered(90)), ["y: 90.5km/h and 90km/h are different values"]);
  assert.deepEqual(messages(answered(90.5)), ["x: 90km/h and 90.5km/h are different values"]);
  const met = meet(loadOne("a: 1", { standardLibrary: true }), quantity(90n, "km/h"), quantity(25n, "m/s"));
  assert.deepEqual(met.errors, []);
  assert.deepEqual(toHost(met.value), exportedQuantity(90, "km/h"), "the left unit is kept");
});
