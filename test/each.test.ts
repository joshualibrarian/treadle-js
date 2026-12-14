/** `each`, which gives a list an item for each element, as a host sees the list it gives (SPEC §7.2). */

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "../src/index.ts";
import { field, loadedClean, ofKind, runField, SITE } from "./support.ts";

test("an each whose source or guard reads an oracle waits for the run, and an item that reads one waits alone", () => {
  const evaluation = loadedClean(
    `${SITE}bound: [each k in 1..$site.n: k]\nguard: [each k in 1..5 if k > $site.n: k]\nitem: [each k in 1..2: k * $site.n]`,
  );
  assert.deepEqual(
    ["bound", "guard"].map((name) => [
      field(evaluation, name).kind,
      inspect(runField(evaluation, name, { site: { n: 3 } }).value),
    ]),
    [
      ["formula", [1, 2, 3]],
      ["formula", [4, 5]],
    ],
  );
  const items = ofKind(field(evaluation, "item"), "list").items.map((item) => item.kind);
  assert.deepEqual(items, ["formula", "formula"]);
});

test("an each over a definition iterates the data it gives, in a function's body as anywhere", () => {
  const evaluation = loadedClean(
    '#units: { US: "lb", world: "kg" }\nunitIn(region): [each r, u in #units if r == region: u]\nus: unitIn("US")\n#sizes: { small: 8, large: 12 }\nall: math.sum(#sizes)',
  );
  assert.deepEqual([inspect(field(evaluation, "us")), inspect(field(evaluation, "all"))], [["lb"], 20]);
});
