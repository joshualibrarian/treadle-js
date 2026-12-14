/** Provenance (SPEC §4.5): a struct remembers the definitions it was written against. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationsOf, inspect, provenanceOf } from "../src/index.ts";
import { assertClean, field, loadMany } from "./support.ts";

const RECIPES = `
#dish: { name?: #string, _: _ }
#recipe: #dish & { @name: "Recipe", serves: #int }
book: { pancakes: #recipe & { serves: 4 }, waffles: #recipe & { serves: 2 } }
`;

test("an instance remembers the definition it was written against, and reaches its name through it", () => {
  const evaluation = assertClean(loadMany(RECIPES));
  const pancakes = field(evaluation, "book.pancakes");
  assert.deepEqual(provenanceOf(pancakes), ["#recipe"]);
  assert.equal(annotationsOf(pancakes), undefined, "the shape's annotations are not the instance's");
  const recipe = field(evaluation, provenanceOf(pancakes)[0]!);
  assert.equal(inspect(field(annotationsOf(recipe), "name")), "Recipe", "it reaches them through its provenance");
});

test("a definition records what it names directly, not what those name", () => {
  const evaluation = assertClean(loadMany(RECIPES));
  assert.deepEqual(provenanceOf(field(evaluation, "book.pancakes")), ["#recipe"], "not [dish, recipe]");
  assert.deepEqual(provenanceOf(field(evaluation, "#recipe")), ["#dish"]);
});

test("a mixin is recorded where it is worn, beside the shape it was worn with", () => {
  const evaluation = assertClean(
    loadMany(`
#dish: { serves: #int, _: _ }
#vegan: { colour: "green", _: _ }
#spicy: { colour: "red", _: _ }
tofu: #dish & #vegan & { serves: 2 }
chili: #spicy & #dish & { serves: 4 }
`),
  );
  assert.deepEqual(provenanceOf(field(evaluation, "tofu")), ["#dish", "#vegan"]);
  assert.deepEqual(provenanceOf(field(evaluation, "chili")), ["#spicy", "#dish"]);
});

test("a definition of annotations alone is recorded where it is worn", () => {
  const shapes = '#dish: { serves?: #int }\n#vegan: { @name: { full: "Vegan" } }';
  const one = assertClean(loadMany(`${shapes}\ntofu: #vegan & #dish & { serves: 2 }`));
  assert.deepEqual(provenanceOf(field(one, "tofu")), ["#vegan", "#dish"]);
  const coAuthored = assertClean(loadMany(`${shapes}\ntofu: #vegan`, "tofu: #dish & { serves: 2 }"));
  assert.deepEqual(provenanceOf(field(coAuthored, "tofu")), ["#vegan", "#dish"]);
});

test("co-authoring fragments each contribute theirs, and an edit keeps the base's", () => {
  const evaluation = assertClean(
    loadMany(RECIPES, `book: { pancakes: { name: "Pancakes" } }`, `book: { pancakes: { serves = 6 } }`),
  );
  const pancakes = field(evaluation, "book.pancakes");
  assert.equal(inspect(field(pancakes, "name")), "Pancakes");
  assert.equal(inspect(field(pancakes, "serves")), 6);
  assert.deepEqual(provenanceOf(pancakes), ["#recipe"]);
});

test("a narrowed disjunction keeps its surviving arm's", () => {
  const evaluation = assertClean(
    loadMany("#circle: { radius: #int }\n#square: { side: #int }\ns: (#circle | #square) & { side: 3 }"),
  );
  assert.deepEqual(provenanceOf(field(evaluation, "s")), ["#square"]);
});

test("comprehension output is written against what its body names", () => {
  const evaluation = assertClean(
    loadMany('#slot: { n: #int }\ngrid: { for i in [0, 1, 2] { ("s${i}"): #slot & { n: i } } }'),
  );
  for (const slot of ["s0", "s1", "s2"]) {
    assert.deepEqual(provenanceOf(field(evaluation, `grid.${slot}`)), ["#slot"], slot);
  }
});

test("two values that differ only in provenance meet as one, and nothing reads it", () => {
  const evaluation = assertClean(loadMany("#a: { v: #int }\n#b: { v: #int }\nx: #a & { v: 1 }", "x: #b & { v: 1 }"));
  assert.equal(inspect(field(evaluation, "x.v")), 1);
  assert.deepEqual(provenanceOf(field(evaluation, "x")), ["#a", "#b"]);
});

test("only a struct carries it, and a constraint or a predeclared type records nothing", () => {
  const evaluation = assertClean(loadMany('#small: 0..9\nn: #small & 3\ns: #string & "x"'));
  assert.deepEqual(provenanceOf(field(evaluation, "n")), []);
  assert.deepEqual(provenanceOf(field(evaluation, "s")), []);
});

test("a recursive definition meets itself, recording one value per definition", () => {
  const evaluation = assertClean(
    loadMany(`
#node: { name?: #string, kids?: [ _: #node ] }
tree: #node & { name: "a", kids: [ b: { name: "b", kids: [ c: { name: "c" } ] } ] }
`),
  );
  assert.deepEqual(provenanceOf(field(evaluation, "tree")), ["#node"]);
  assert.deepEqual(
    provenanceOf(field(evaluation, "tree.kids.b")),
    ["#node"],
    "the fields a sequence's key rule admits are written against its type",
  );
});
