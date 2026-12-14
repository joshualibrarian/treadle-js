/** Every fragment of the conformance suite's documents, formatted: it means what it meant, and formats to itself. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { format, parse } from "../src/index.ts";
import { cases, reading } from "./corpus.ts";
import { DOCUMENTS_DIR } from "./spec.ts";

for (const testCase of cases(DOCUMENTS_DIR)) {
  test(`format: ${testCase.name}`, () => {
    const fragments = testCase.fragments.map((fragment) => {
      const syntaxErrors = parse(fragment.source).errors;
      const { text, errors } = format(fragment.source);
      if (syntaxErrors.length) {
        assert.deepEqual({ text, errors }, { text: undefined, errors: syntaxErrors }, fragment.name);
        return fragment;
      }
      assert.ok(text !== undefined, fragment.name);
      assert.equal(format(text).text, text, `${fragment.name} formats to itself`);
      return { ...fragment, source: text };
    });
    assert.equal(reading({ ...testCase, fragments }), reading(testCase));
  });
}
