/** The standard library this package carries (SPEC §12.5): it loads clean, and a host can leave it out. */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { directoryFragments } from "../src/cli.ts";
import { describeDefinitions, inspect, load, localeTags, Run, STANDARD_LIBRARY, verify } from "../src/index.ts";
import { SPEC_DIR } from "./spec.ts";
import { assertClean, codes, field, loadMany, loadOf, messages } from "./support.ts";

const LOCALE_RANGE = "[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?(-([a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*";

const CORE = join(SPEC_DIR, "core");

test("the standard library is its four fragments, in load order", () => {
  assert.deepEqual(
    STANDARD_LIBRARY.map((fragment) => fragment.name),
    ["types", "math", "measures", "device"],
  );
});

test("the standard library loads clean, its facets in nesting order", () => {
  const library = assertClean(load(STANDARD_LIBRARY, { standardLibrary: false }));
  assert.deepEqual(
    [...describeDefinitions(library).keys()],
    ["#bool", "#number", "#text", "#image", "#label", "#localeTag"],
  );
  assert.deepEqual(Object.entries(library.declarations.facets ?? {}), [
    ["size", { keys: ["full", "abbrev", "icon"] }],
    ["locale", { pattern: LOCALE_RANGE }],
  ]);
});

test("the library's measures are kept sized as a load sizes the same text afresh", () => {
  const measures = STANDARD_LIBRARY.find((fragment) => fragment.name === "measures")!.source;
  const afresh = assertClean(load([{ name: "main", source: measures }], { standardLibrary: false }));
  assert.deepStrictEqual(load([]).declarations.units, afresh.declarations.units);
});

test("a host reads a locale tag by the library's own #localeTag", () => {
  for (const tag of ["en", "zh-Hant", "es-419", "de-DE-1996", "sl-rozaj", "EN", "e", "en_US", "x-pirate", "en-"]) {
    const accepted = verify(load([{ name: "main", source: `t: #localeTag & ${JSON.stringify(tag)}` }])).length === 0;
    const written = field(assertClean(loadMany(`name: { ${JSON.stringify(tag)}: "x" }`)), "name");
    assert.deepEqual(localeTags(written), accepted ? [tag] : [], tag);
  }
});

test("the library loaded as the bundle spends one budget whether a host hands it over parsed or as its text", () => {
  const budgets = { steps: 300 };
  const asText = STANDARD_LIBRARY.map(({ name, source }) => ({ name, source }));
  const [parsed, written] = [STANDARD_LIBRARY, asText].map((fragments) =>
    assertClean(load(fragments, { standardLibrary: false, budgets })),
  );
  assert.equal(written!.budget.stepsTaken, parsed!.budget.stepsTaken);
});

test("a fragment is the library's where its name and its text are, never by its name alone", () => {
  const each = "x: [each i in 1..5000: i * 2]";
  const budgets = { steps: 1_000 };
  const alone = () => codes(load([{ name: "types", source: each }], { standardLibrary: false, budgets }));
  assert.deepEqual(alone(), ["budget-steps"]);
  const others = ["math", "measures", "device"].map((name) => ({ name, source: "" }));
  assert.deepEqual(codes(load([{ name: "types", source: each }, ...others], { standardLibrary: false, budgets })), [
    "budget-steps",
  ]);
  assert.deepEqual(alone(), ["budget-steps"], "a load named like the library marks nothing for the next");
});

test("a host that loads the library itself gets it whole, its primitives included", () => {
  const evaluation = assertClean(load([...STANDARD_LIBRARY, { source: "x: math.exp(0)" }], { standardLibrary: false }));
  assert.equal(inspect(field(evaluation, "x")), 1);
});

test("a bundle of exactly the library's fragments is the library, and loads with nothing ahead of it", () => {
  for (const standardLibrary of [true, false]) {
    const library = assertClean(load(directoryFragments(CORE), { standardLibrary }));
    assert.deepEqual(
      library.fragments.map((fragment) => fragment.name),
      ["device", "math", "measures", "types"],
    );
    assert.equal(
      inspect(new Run(library).call(field(library, "math.ln"), [1]).value),
      0,
      "its math holds the primitives",
    );
  }
});

test("a bundle that holds the library's fragments beside one more loads behind the library", () => {
  const evaluation = load([...directoryFragments(CORE), { name: "main", source: "x: 1" }]);
  assert.equal(
    evaluation.fragments.length,
    2 * STANDARD_LIBRARY.length + 1,
    "the library in front, its fragments again, and main",
  );
  assert.deepEqual([...new Set(codes(evaluation))].sort(), ["conflict", "duplicate-name"]);
});

test("only the library's own math holds the primitives, whatever a host names its fragments", () => {
  assert.deepEqual(messages(loadOf([["math", "math: { twice(x): x * 2 }\na: math.exp(0)"]])), [
    "{ twice } has no field `exp`",
  ]);
});

test("a load puts the standard library in front unless told not to", () => {
  assertClean(load([{ name: "main", source: 'x: #text & "a"' }]));
  assert.deepEqual(messages(load([{ name: "main", source: 'x: #text & "a"' }], { standardLibrary: false })), [
    "`#text` is not in scope",
  ]);
});

test("the library is read and checked once, under the default budgets, whatever budgets a host gives", () => {
  const budgetsGiven = [
    { depth: 1 },
    { depth: 2 },
    { depth: 3 },
    { patternProgram: 1 },
    { numberBits: 1 },
    { numberBits: 8 },
    { fields: 1 },
  ];
  for (const budgets of budgetsGiven) {
    const evaluation = assertClean(load([{ name: "main", source: "x: 1" }], { budgets }));
    assert.equal(evaluation.fragments[0], STANDARD_LIBRARY[0], "every load holds the library as it was read once");
  }
  const spent = (standardLibrary: boolean): number =>
    load([{ name: "main", source: "x: 1" }], { standardLibrary }).budget.stepsTaken;
  assert.equal(spent(true), spent(false));
});

test("what a document evaluates of the library spends the document's budgets", () => {
  assert.deepEqual(codes(load([{ name: "main", source: "x: { a: 1, b: 2 }" }], { budgets: { fields: 2 } })), [
    "budget-fields",
  ]);
  assert.deepEqual(codes(load([{ name: "main", source: "x: 1ns + 1s" }], { budgets: { numberBits: 8 } })), [
    "budget-number-bits",
  ]);
  assert.deepEqual(codes(load([{ name: "main", source: 'x: #localeTag & "en"' }], { budgets: { patternSteps: 1 } })), [
    "budget-pattern-steps",
  ]);
  assert.deepEqual(messages(load([{ name: "main", source: "p: pattern`((a))`" }], { budgets: { depth: 1 } })), [
    "this pattern nests groups deeper than 1 level",
  ]);
});
