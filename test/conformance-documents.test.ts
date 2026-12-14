/** The conformance suite's documents, the language's `conformance/documents/`, which treadle-jvm runs too. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { cases, disagreements } from "./corpus.ts";
import { DOCUMENTS_DIR } from "./spec.ts";

const all = cases(DOCUMENTS_DIR);

test("the conformance suite is found, and holds cases", () => {
  assert.ok(all.length > 0, `${DOCUMENTS_DIR} holds no cases`);
});

for (const testCase of all) {
  test(testCase.name, () => {
    // The load, and each run the case states, on its own (SPEC §10.4).
    for (const [expected, actual] of disagreements(testCase)) assert.equal(actual, expected);
  });
}
