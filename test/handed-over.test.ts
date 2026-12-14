/** A value one load gave, handed to another as a constant or an answer: read as it is (SPEC §12.6). */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Evaluation,
  HOST_FRAGMENT_INDEX,
  inspect,
  load,
  Run,
  type TreadleError,
  toHost,
  verify,
} from "../src/index.ts";
import { assertClean, field, formula } from "./support.ts";

const DIET = "$diet: { food: #string }\n";
const READER = `${DIET}$nutrition: { _: _ }\n`;

/** A nutrition table of eggs, oats and `foods` more, which a diet reads. */
const nutritionOf = (foods: number): string =>
  `${DIET}table: { egg: 78, oat: 68, ${Array.from({ length: foods }, (_, index) => `food${index}: ${index}`).join(", ")} }
caloriesHere: table[$diet.food]
withSide(calories): calories + table[$diet.food]
perServing(calories, servings): calories / servings`;

/** The table evaluated once, its values as a host hands them over. */
function nutritionTable(foods = 24): Record<string, unknown> {
  const shared = assertClean(load([{ name: "nutrition", source: nutritionOf(foods) }]));
  return Object.fromEntries(
    ["table", "caloriesHere", "withSide", "perServing"].map((name) => [name, field(shared, name)]),
  );
}

const readerOf = (source: string, foods = 24): Evaluation =>
  load([{ name: "reader", source: `${READER}${source}` }], {
    standardLibrary: false,
    constants: { nutrition: nutritionTable(foods) },
  });

/** Each error's code, message, fragment, line and fragment index. */
const placed = (errors: readonly TreadleError[]): unknown[][] =>
  errors.map(({ code, message, span }) => [code, message, span.fragment, span.line, span.fragmentIndex]);

test("a value another load gave is read as it is, not evaluated again", () => {
  const stepsWith = (foods: number) => assertClean(readerOf("eggs: $nutrition.table.egg", foods)).budget.stepsTaken;
  assert.equal(stepsWith(2000), stepsWith(2), "a load reads two thousand foods for what it reads of two");
});

test("what in it reads an oracle reads the run that evaluates it", () => {
  const evaluation = assertClean(readerOf("here: $nutrition.caloriesHere\nmeal: $nutrition.withSide(30)"));
  assert.deepEqual(
    ["egg", "oat"].map((food) => {
      const run = new Run(evaluation, { diet: { food } });
      return ["here", "meal"].map((name) => inspect(run.evaluate(formula(evaluation, name)).value));
    }),
    [
      [78, 108],
      [68, 98],
    ],
  );
});

test("an error that arises in it is said of its own load's fragment, by name, at no place in this load or its runs", () => {
  const evaluation = readerOf(
    "none: $nutrition.perServing(1, 0)\nlate: $nutrition.perServing($nutrition.caloriesHere, 0)",
  );
  const said = [["out-of-range", "division by zero", "nutrition", 5, HOST_FRAGMENT_INDEX]];
  assert.deepEqual(placed(verify(evaluation)), said);
  const late = new Run(evaluation, { diet: { food: "egg" } }).evaluate(formula(evaluation, "late"));
  assert.deepEqual(placed(late.errors), said);
});

test("an error said of another load's fragment comes before this load's own, whichever is written first", () => {
  const own = "bad: 1 & 2";
  const handedOver = "none: $nutrition.perServing(1, 0)";
  for (const source of [`${own}\n${handedOver}`, `${handedOver}\n${own}`]) {
    assert.deepEqual(
      verify(readerOf(source)).map(({ span }) => span.fragment),
      ["nutrition", "reader"],
      source,
    );
  }
});

test("a ⊥ its own load said is read as ⊥, and said no more", () => {
  const nutrition = load([{ name: "nutrition", source: 'bad: { a: 1 } & { a: 2 }\nlazyBad: 1 + "x"\nok: 3' }]);
  assert.equal(verify(nutrition).length, 2);
  const evaluation = load(
    [{ name: "reader", source: "$nutrition: { _: _ }\nb: $nutrition.bad\nl: $nutrition.lazyBad\nk: $nutrition.ok" }],
    { constants: { nutrition: nutrition.root } },
  );
  assert.deepEqual(verify(evaluation), []);
  assert.deepEqual(toHost(evaluation.root), { k: 3 });
});

test("a function another load gave says its own errors of that load's fragment, and this load's argument of this load's", () => {
  const given = assertClean(
    load([{ name: "nutrition", source: 'perGram(food): food.calories / 100\nlabel(n): n + " kcal"' }]),
  );
  const evaluation = load(
    [
      { name: "first", source: "egg: 78" },
      { name: "main", source: "y: $perGram({ calories: 1 & 2 })\nz: $label(1)" },
    ],
    { constants: { perGram: field(given, "perGram"), label: field(given, "label") } },
  );
  assert.deepEqual(placed(verify(evaluation)), [
    ["type-mismatch", '`+` does not combine 1 and " kcal"', "nutrition", 2, HOST_FRAGMENT_INDEX],
    ["conflict", "y.calories: 2 and 1 are different values", "main", 1, evaluation.fragments.length - 1],
  ]);
});
