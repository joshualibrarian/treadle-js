/** Names and references (SPEC §2.3, §3.5): what is predeclared, and what the standard library brings. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { PRIMITIVE_TYPES } from "../src/ast.ts";
import { assertClean, loadMany, messages } from "./support.ts";

test("a primitive type resolves with nothing declared", () => {
  for (const name of PRIMITIVE_TYPES) assertClean(loadMany(`x: #${name}`));
});

test("without the standard library, its types and functions are not there", () => {
  for (const name of ["#bool", "#number", "#text", "math"]) {
    assert.deepEqual(messages(loadMany(`x: ${name}`)), [`\`${name}\` is not in scope`], name);
  }
  assert.deepEqual(messages(loadMany("x: math.abs(1)")), ["`math` is not in scope"]);
});

test("the standard library's types are content, so a document may declare them itself", () => {
  assertClean(loadMany("#bool: true | false\n#number: #int | #float\nx: 1 & #number"));
});

test("a name a shape's field captures, which nothing fills, leads to an error that names the declaration it found", () => {
  const evaluation = loadMany(
    [
      "serves:   4",
      "#recipe:  { name: #string, serves?: #int, flour?: #int }",
      'pancakes: #recipe & { name: "Pancakes", flour: serves * 100 }',
      "#batch:   #recipe & { flour: serves * 50 }",
      'crepes:   #batch & { name: "Crêpes" }',
    ].join("\n"),
  );
  assert.deepEqual(messages(evaluation).sort(), [
    "`*` needs values, and `serves` here is `#recipe.serves`, which nothing fills",
    "crepes.flour: has no value — `serves` here is `#recipe.serves`, which nothing fills",
  ]);
});
