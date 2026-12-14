/** `load` as a host calls it: a parse given whole, loaded again or twice. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describeDefinitions, type Evaluation, isUnfilled, load, parse, Run, verify } from "../src/index.ts";
import { assertClean, placedOf } from "./support.ts";

/** `value` frozen, and everything it holds. */
function deepFrozen<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const part of Object.values(value)) deepFrozen(part);
  }
  return value;
}

test("a document is not changed by loading it, the same parse loads twice, the same way", () => {
  // A parse wrapped in place would nest its facet keys a second time; one written to would throw, frozen.
  const es = deepFrozen(parse('#recipe: { @name: "Receta" }'));
  const loadEs = () => load([{ name: "locale/es", document: es }]);
  for (const evaluation of [loadEs(), loadEs()]) {
    assertClean(evaluation);
    assert.deepEqual(describeDefinitions(evaluation).get("#recipe")?.annotations, { name: { es: "Receta" } });
  }
});

test("an error keeps its fragment's name when the same parse is loaded again under another", () => {
  const document = parse("a: 1\na: 2");
  const first = load([{ name: "recipe", document }], { standardLibrary: false });
  const second = load([{ name: "menu", document }], { standardLibrary: false });
  assert.deepEqual(placedOf(first), [
    "recipe:2:1: `a` is written twice in one literal — write its fields in the first",
  ]);
  assert.deepEqual(placedOf(second), ["menu:2:1: `a` is written twice in one literal — write its fields in the first"]);
});

test("what a computed key read in one load is that load's, so the same parse loaded twice says the same", () => {
  const document = parse('x: { ("a" + x.b): 1 }');
  const loadIt = () => placedOf(load([{ name: "main", document }], { standardLibrary: false }));
  const said = ["main:1:13: `b` could come from an entry still being decided, and deciding that entry reads `b`"];
  assert.deepEqual(loadIt(), said);
  assert.deepEqual(loadIt(), said);
});

test("one parse given as two fragments of a load is two operands, each saying its own conflict in its own fragment", () => {
  const document = parse("x: { a: 1 & 2 }");
  const evaluation = load([{ document }, { document }], { standardLibrary: false });
  assert.deepEqual(
    verify(evaluation).map((error) => error.span.fragmentIndex),
    [0, 1],
  );
});

test("a parse that names a built-in body treadle does not supply is ⊥ there, said once", () => {
  const document = parse("x: 1\ny: 2");
  const [x, y] = document.entries;
  assert.ok(x && y?.kind === "field");
  const built = {
    ...document,
    entries: [x, { ...y, value: { kind: "builtIn" as const, name: "nope", span: y.value.span } }],
  };
  const evaluation = load([{ name: "main", document: built }], { standardLibrary: false });
  assert.deepEqual(placedOf(evaluation), ["main:2:4: `nope` is not a built-in function"]);
});

test("a load and its runs are let go once nothing holds them, whatever value they read whole", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  // Beneath the edit, the shape's `margin?: _` gives `edge` its constraint, `_` itself, which every load shares; the disjunctions search their arms for a ⊥.
  const source = `#cut: { tool?: #string, size?: #int, margin?: _ }
#board: { edge?: #cut } & { edge: { tool: "saw", size: 31 } }
shelf: #board & { edge = { tool: "saw", size: 28 } }
#a: { a: #int }
#b: { b: #int }
part: (#a | #b) & { a: 1 }
arm: { k: 1 } | { k: nope }`;
  const roots = [1, 2].map(() => {
    const evaluation = load([{ name: "main", source }]);
    new Run(evaluation).evaluate(evaluation.root);
    return new WeakRef(evaluation.root);
  });
  for (let turn = 0; turn < 5; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
    collect();
  }
  assert.deepEqual(
    roots.map((root) => root.deref() === undefined),
    [true, true],
  );
});

test("a claim costs a load what it writes, not each field its shape declares and it leaves unanswered", () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const recipes = 1_000;
  const book = (steps: number) => {
    const declared = Array.from({ length: steps }, (_, step) => `step${step}?: #int`).join(", ");
    const written = Array.from({ length: recipes }, (_, recipe) => `r${recipe}: #recipe & { step0: ${recipe} }`);
    return parse(`#recipe: { ${declared} }\n${written.join("\n")}`);
  };
  let held: Evaluation | undefined;
  const eachHolds = (steps: number): number => {
    const document = book(steps);
    held = undefined;
    collect();
    const before = process.memoryUsage().heapUsed;
    held = load([{ document }], { standardLibrary: false });
    collect();
    return (process.memoryUsage().heapUsed - before) / recipes;
  };
  for (const steps of [2, 160]) eachHolds(steps);
  const unanswered = (eachHolds(160) - eachHolds(2)) / 158;
  assertClean(held!);
  assert.ok(unanswered < 32, `a field a claim leaves unanswered costs it ${Math.round(unanswered)} bytes`);
});

test("a claim's fields read as a map's: in order, the shape's first, a field no claim answers one binding wherever it is held", () => {
  const source = `#recipe: { name?: #int, serves?: #int, prep?: #int }
pancakes: #recipe & { serves: 4, rating: 5 }
muffins: #recipe & { serves: 12 }`;
  const { root } = load([{ source }], { standardLibrary: false });
  assert.ok(root.kind === "struct");
  const [pancakes, muffins] = ["pancakes", "muffins"].map((name) => root.fields.get(name)?.value);
  assert.ok(pancakes?.kind === "struct" && muffins?.kind === "struct");
  const { fields } = pancakes;
  assert.deepEqual([...fields.keys()], ["name", "serves", "prep", "rating"]);
  assert.equal(fields.size, 4);
  assert.ok(isUnfilled(fields.get("name")!) && !isUnfilled(fields.get("serves")!));
  assert.equal(fields.get("name"), muffins.fields.get("name"));
  // A loop that leaves early leaves the iterator where it was, as a map's own does.
  const entries = fields.entries();
  for (const [key] of entries) if (key === "serves") break;
  assert.deepEqual(
    [...entries].map(([key]) => key),
    ["prep", "rating"],
  );
});
