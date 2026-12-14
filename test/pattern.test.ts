/** The pattern engine's API (SPEC §8.2): what the subset refuses, and matching bounded by the budget. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { compilePattern, PatternError, type PatternOptions } from "../src/index.ts";

const match = (source: string, subject: string): boolean | undefined => compilePattern(source).matches(subject);

/** The PatternError `source` is refused with, compiled within `budgets`. */
function refusalOf(source: string, budgets: PatternOptions["budgets"] = {}): PatternError {
  let refusal: PatternError | undefined;
  assert.throws(
    () => compilePattern(source, { budgets }),
    (error: unknown) => {
      assert.ok(error instanceof PatternError, `${source} is refused with a PatternError`);
      refusal = error;
      return true;
    },
  );
  return refusal!;
}

/** Patterns a schema writes, at boundaries the conformance suite's patterns do not state, each checked against JavaScript's engine. */
const AGREED: [pattern: string, subject: string, hit: boolean][] = [
  ["[a-z]{2,3}(-[A-Za-z0-9]+)*", "English", false],
  ["[a-z]{2,3}(-[A-Za-z0-9]+)*", "e", false],
  ["25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9]", "0", true],
  ["25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9]", "255", true],
  ["25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9]", "199", true],
  ["25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9]", "256", false],
  ["[0-9]+[.][0-9]+[.][0-9]+(-[a-z0-9.]+)?", "1.2.3-beta.1", true],
  ["[0-9]+[.][0-9]+[.][0-9]+(-[a-z0-9.]+)?", "1.2", false],
  ["[a-z][a-z0-9]*([.][a-z][a-z0-9]*)*", "example.recipes", true],
  ["[a-z][a-z0-9]*([.][a-z][a-z0-9]*)*", "Example.Recipes", false],
  // the constructs the subset names, each on its own
  ["a|b|c", "b", true],
  ["colou?r", "colour", true],
  ["colou?r", "color", true],
  ["\\d+", "42", true],
  ["\\d+", "4a", false],
  ["\\w+", "a_9", true],
  ["[^0-9]+", "abc", true],
  ["[^0-9]+", "ab1", false],
  ["a.c", "abc", true],
  ["a{3}", "aa", false],
  ["a{2,}", "aaaa", true],
  ["\\u{1F600}+", "\u{1F600}\u{1F600}", true],
  ["[\u{1F600}-\u{1F602}]", "\u{1F601}", true],
  ["\\.", "x", false],
];

test("the subset means what a conventional engine means by it", () => {
  for (const [source, subject, hit] of AGREED) {
    assert.equal(match(source, subject), hit, `${source} vs ${JSON.stringify(subject)}`);
    assert.equal(
      new RegExp(`^(?:${source})$`, "u").test(subject),
      hit,
      `${source} vs ${JSON.stringify(subject)}, as JavaScript's engine reads it`,
    );
  }
});

test("a refusal says what it refuses", () => {
  assert.equal(refusalOf("(a").message, "this `(` is never closed");
  assert.equal(refusalOf("a)").message, "this `)` closes no group — write `\\)` for the character");
  assert.equal(refusalOf("[").message, "this `[` is never closed");
  assert.equal(refusalOf("a\\").message, "the pattern ends in a lone `\\` — write `\\\\` for the character");
  assert.equal(refusalOf("a*?").message, "`*?` is a lazy quantifier — write `*`");
  assert.equal(
    refusalOf("(a?)*").message,
    "this quantifier repeats what can match nothing — make each repetition match at least one character",
  );
});

test("a bounded repetition counts toward the program budget", () => {
  assert.equal(
    refusalOf("a{1,1000000}").message,
    "this pattern compiles to more than 10,000 instructions — a bounded quantifier is compiled once per repetition",
  );
  assert.equal(refusalOf("(a{100}){200}").code, "budget-pattern-program");
});

test("a long subject overflows nothing, matching keeps no stack", () => {
  const pattern = compilePattern("[a-z]*", { budgets: { patternSteps: 5_000_000 } });
  assert.equal(pattern.matches("a".repeat(200_000)), true);
});

test("a match says whether it matches, and nothing where it runs past the steps the pattern was compiled within", () => {
  assert.equal(compilePattern("[a-z]+").matches("treadle!"), false);
  assert.equal(compilePattern("a*", { budgets: { patternSteps: 100 } }).matches("a".repeat(1_000)), undefined);
  assert.equal(compilePattern("a*", { budgets: { patternSteps: 10_000 } }).matches("a".repeat(1_000)), true);
});

test("a host's match takes only the pattern steps, so two equal patterns answer every subject alike", () => {
  const fewSteps = compilePattern("a*", { budgets: { steps: 50, patternSteps: 1_000 } });
  const manySteps = compilePattern("a*", { budgets: { patternSteps: 1_000 } });
  for (const subject of ["a".repeat(100), "a".repeat(2_000), "b"]) {
    assert.equal(fewSteps.matches(subject), manySteps.matches(subject), subject.slice(0, 5));
  }
  assert.equal(fewSteps.matches("a".repeat(100)), true);
});

test("a refusal's offset is where in the source it is, and none where the whole pattern is at fault", () => {
  assert.equal(refusalOf("abc(?:d)").offset, 3);
  assert.equal(refusalOf("a[b").offset, 1);
  assert.equal(refusalOf("(a{100}){200}").offset, undefined);
});

test("groups nest only as deep as the depth budget", () => {
  const budgets = { depth: 10 };
  compilePattern(`${"(".repeat(10)}a${")".repeat(10)}`, { budgets });
  assert.equal(refusalOf(`${"(".repeat(11)}a${")".repeat(11)}`, budgets).code, "budget-depth");
});
