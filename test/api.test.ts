/** The public API: what `src/index.ts` exports, and a host's round trip through it alone. */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as treadle from "../src/index.ts";
import { verify } from "../src/index.ts";
import { assertClean, codes, field, formula, loadOne, ofKind, single } from "./support.ts";

test("the package exports exactly its public API", () => {
  assert.deepEqual(Object.keys(treadle).sort(), [
    "DEFAULT_BUDGETS",
    "ERROR_CODES",
    "HOST_FRAGMENT_INDEX",
    "LANGUAGE_VERSION",
    "PARSE_TREE_FORMAT",
    "ParseTreeFormatError",
    "Pattern",
    "PatternError",
    "Run",
    "STANDARD_LIBRARY",
    "VERSION",
    "annotationsOf",
    "bareColors",
    "bindingNamed",
    "bundlesIn",
    "checkSchema",
    "color",
    "compareShapes",
    "compilePattern",
    "describeAxes",
    "describeContracts",
    "describeDefinitions",
    "describeType",
    "emitTypeScript",
    "exact",
    "format",
    "formatError",
    "fragmentName",
    "fromHost",
    "inUnit",
    "inspect",
    "instant",
    "isAnswer",
    "isUnfilled",
    "load",
    "localeTags",
    "meet",
    "namesRead",
    "orderFragments",
    "parse",
    "provenanceOf",
    "quantity",
    "renderError",
    "resolveLocalized",
    "resolveText",
    "tagged",
    "taggedColors",
    "takeDefaults",
    "toHost",
    "unansweredDemands",
    "verify",
    "writesSchema",
    "writtenSpans",
  ]);
});

test("a host loads a bundle, exports its data, and runs its formulas with the oracles' answers", () => {
  const evaluation = treadle.load([
    { name: "kitchen", source: "$order: { guests: #int }\nserves: 4\nportions: $order.guests * 2" },
  ]);
  assert.deepEqual(verify(evaluation), []);
  assert.deepEqual(treadle.toHost(evaluation.root), { serves: 4 });
  const run = new treadle.Run(evaluation, { order: { guests: 3 } });
  const portions = run.evaluate(formula(evaluation, "portions"));
  assert.deepEqual(portions.errors, []);
  assert.equal(treadle.toHost(portions.value), 6);
});

test("a host tells a field no claim fills from one the claim states", () => {
  const evaluation = treadle.load([
    { name: "kitchen", source: '#recipe: { name: #string, serves?: #int }\npancakes: #recipe & { name: "Pancakes" }' },
  ]);
  const pancakes = ofKind(ofKind(evaluation.root, "struct").fields.get("pancakes")?.value, "struct");
  assert.equal(treadle.isUnfilled(pancakes.fields.get("name")!), false);
  assert.equal(treadle.isUnfilled(pancakes.fields.get("serves")!), true);
});

test("a host tells a field a kind writes empty from one no kind writes", () => {
  const evaluation = treadle.load([
    {
      name: "kitchen",
      source:
        "#course: { note?: #string }\n#dish: { starter?: #course, side?: #course, dessert?: #course }\n" +
        '#soup: #dish & { starter: {}, side: { @doc: "none" } }\n#broth: #soup & { dessert: { note: "pear" } }\nbroth: #broth & {}',
    },
  ]);
  const broth = ofKind(ofKind(evaluation.root, "struct").fields.get("broth")?.value, "struct");
  const course = (key: string) => ofKind(broth.fields.get(key)?.value, "struct");
  assert.equal(treadle.isUnfilled(broth.fields.get("starter")!), true);
  assert.equal(course("starter").writtenEmpty, true);
  assert.equal(course("side").writtenEmpty, undefined);
  assert.equal(course("dessert").writtenEmpty, undefined);
  assert.deepEqual(treadle.toHost(broth), { starter: {}, dessert: { note: "pear" } });
});

/** What a load of an axis and a contract declares, for a host to hand the next load. */
const ENVIRONMENTS = treadle.load(
  [{ name: "environments", source: '~environment: ["dev", "staging", "prod"]\n$site: { port: #int }' }],
  { standardLibrary: false },
).declarations;

test("a host's declarations hold the oracles' contracts too", () => {
  const options = { declarations: ENVIRONMENTS, standardLibrary: false };
  assert.equal(field(assertClean(loadOne("p: $site.port", options)), "p").kind, "formula");
  const refused = loadOne("p: $site.port", { ...options, constants: { site: { port: "eighty" } } });
  assert.deepEqual(codes(refused), ["type-mismatch"]);
});

test("a declared axis that the bundle declares again is a duplicate", () => {
  assert.deepEqual(codes(loadOne('~environment: ["a"]', { declarations: ENVIRONMENTS })), ["duplicate-name"]);
});

test("an instant is built from POSIX milliseconds within an instant's range", () => {
  assert.equal(ofKind(treadle.instant(1_000), "instant").ms, 1_000);
  for (const [ms, code] of [
    [1.5, "type-mismatch"],
    [Number.NaN, "type-mismatch"],
    [Number.POSITIVE_INFINITY, "type-mismatch"],
    [9e15, "out-of-range"],
  ] as const) {
    assert.equal(ofKind(treadle.instant(ms), "bottom").error?.code, code, String(ms));
  }
});

test("an error from a fragment with no name is labelled by its place in the load", () => {
  const second = { source: "b: 1 & 2" };
  const evaluation = treadle.load([{ source: "a: 1" }, second]);
  const error = single(verify(evaluation));
  assert.equal(error.span.fragment, undefined);
  assert.equal(evaluation.fragments[error.span.fragmentIndex!], second);
});

test("a span leads to the very fragment the host gave, though another is equal to it", () => {
  const red = { name: "common", source: "c: { a: 1 & 2 }" };
  const blue = { name: "common", source: "c: { a: 1 & 2 }" };
  const main = { name: "main", source: "use red\nuse blue" };
  const evaluation = treadle.load([main], { imports: (bundle) => [bundle === "red" ? red : blue] });
  const given = [...treadle.STANDARD_LIBRARY, red, blue, main];
  assert.equal(evaluation.fragments.length, given.length);
  for (const [place, fragment] of evaluation.fragments.entries()) {
    assert.equal(fragment, given[place], `fragment ${place}`);
  }
  const reached = verify(evaluation).map((error) => evaluation.fragments[error.span.fragmentIndex!]);
  assert.equal(reached.length, 2, "each writes an operand at fault by itself");
  assert.equal(reached[0], red, "in the fragment `use red` brought");
  assert.equal(reached[1], blue, "and in the fragment `use blue` brought");
});

test("a fragment's name is read in NFC, so two spellings of one name are one name, and a duplicate", () => {
  const composed = { name: "caf\u00e9", source: "a: 1" };
  const decomposed = { name: "cafe\u0301", source: "b: 2" };
  const evaluation = treadle.load([composed, decomposed], { standardLibrary: false });
  assert.deepEqual(
    verify(evaluation).map(({ code, span }) => [code, span.fragment]),
    [["duplicate-name", "caf\u00e9"]],
  );
});

test("a fragment named as another is a duplicate, said at the one kept", () => {
  const first = { name: "math", source: "a: 1" };
  const second = { name: "math", source: "b: 2" };
  const evaluation = treadle.load([first, second]);
  assert.deepEqual(
    verify(evaluation).map(({ code, span }) => [code, evaluation.fragments[span.fragmentIndex!]]),
    [["duplicate-name", first]],
    "the host's first `math`, not the standard library's",
  );
});

test("what reads a field a shape leaves open awaits the names it reads", () => {
  const evaluation = treadle.load([{ source: "#d: { k: #int, v: k * 2 }" }], { standardLibrary: false });
  assert.deepEqual(ofKind(field(evaluation, "#d.v"), "awaiting").names, ["k"]);
});

test("a field carries its doc comment's text, a line each, for a host to read beside its value", () => {
  const evaluation = treadle.load([
    { source: "/// How many people one batch feeds.\n/// Four, unless doubled.\nserves: 4" },
  ]);
  const root = ofKind(evaluation.root, "struct");
  assert.deepEqual(root.fields.get("serves")?.docs, ["How many people one batch feeds.", "Four, unless doubled."]);
});
