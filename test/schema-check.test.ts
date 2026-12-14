/** The schema check as a host calls it (SPEC §12.4): a bundle's `@schema` against the one a host reads. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSchema } from "../src/index.ts";
import { loadOne, single } from "./support.ts";

const EXPECTED = { id: "example.recipe", version: 1 };
const checked = (source: string): string[] =>
  checkSchema(loadOne(source, { standardLibrary: true }), EXPECTED).map((error) => error.code);

test("the schema check finds one mismatch, whatever else the bundle says", () => {
  assert.deepEqual(checked('@schema: { id: "example.menu", version: 1 }'), ["schema-mismatch"]);
  assert.deepEqual(checked("x: 1 & 2"), ["schema-mismatch"]);
});

test("the schema check of a load a budget stopped is one mismatch with no place, never a pass", () => {
  const stopped = loadOne('@schema: { id: "example.recipe", version: 1 }\na: { for i in 0..10000000 { } }', {
    standardLibrary: true,
  });
  const mismatch = single(checkSchema(stopped, EXPECTED));
  assert.deepEqual([mismatch.code, mismatch.span.line], ["schema-mismatch", 0]);
});
