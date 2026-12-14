/** The conformance suite's patterns, `conformance/patterns.tsv` (SPEC §8.2), matched by treadle's own engine. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compilePattern, type Pattern, PatternError } from "../src/index.ts";
import { codePointEscape } from "../src/unicode-escape.ts";
import { SPEC_DIR } from "./spec.ts";
import { promptly } from "./support.ts";

/** A match budget no case reaches: the conformance suite asserts answers, and running out would be another failure. */
const GENEROUS = { patternSteps: 50_000_000 };

interface Case {
  line: number;
  verb: "match" | "reject" | "refuse";
  pattern: string;
  argument: string;
}

/** A subject's `\uXXXX` and `\u{X…}` decoded as treadle reads them, failing on a bad one; a pattern is taken exactly as written. */
function decode(written: string): string {
  let decoded = "";
  for (let at = 0; at < written.length; ) {
    if (!written.startsWith("\\u", at)) {
      decoded += written[at];
      at++;
      continue;
    }
    const escaped = codePointEscape(written, at + 2);
    if ("problem" in escaped) assert.fail(`the subject ${JSON.stringify(written)}: ${escaped.problem}`);
    decoded += String.fromCodePoint(escaped.codePoint);
    at += 2 + escaped.length;
  }
  return decoded;
}

/** Each line of `patterns.tsv` that states a case, by its line number. */
function corpus(): Case[] {
  const text = readFileSync(join(SPEC_DIR, "conformance/patterns.tsv"), "utf8");
  const cases: Case[] = [];
  text.split("\n").forEach((written, index) => {
    if (!written.trim() || written.startsWith("#")) return;
    const [verb, pattern, argument = ""] = written.split("\t");
    assert.ok(verb === "match" || verb === "reject" || verb === "refuse", `line ${index + 1}: bad verb "${verb}"`);
    cases.push({ line: index + 1, verb, pattern: pattern!, argument });
  });
  return cases;
}

/** What treadle's engine does other than the case says, or nothing where it agrees. */
function disagreement(testCase: Case): string | undefined {
  let compiled: Pattern;
  try {
    compiled = compilePattern(testCase.pattern, { budgets: GENEROUS });
  } catch (error) {
    if (!(error instanceof PatternError)) throw error;
    if (testCase.verb !== "refuse") return `refused: ${error.message}`;
    if (error.message.includes(testCase.argument)) return undefined;
    return `refused, but the message does not contain ${JSON.stringify(testCase.argument)}: ${error.message}`;
  }
  if (testCase.verb === "refuse") {
    return `expected a refusal naming ${JSON.stringify(testCase.argument)}, but it compiled`;
  }
  const subject = decode(testCase.argument);
  const verdict = compiled.matches(subject);
  if (verdict === undefined) return "no verdict, the budget ran out";
  const expected = testCase.verb === "match";
  return verdict === expected ? undefined : `against ${JSON.stringify(subject)}: ${verdict}, expected ${expected}`;
}

const CASES = corpus();

test("the conformance suite's patterns are found, and hold cases", () => {
  assert.ok(CASES.length > 0, "the conformance suite holds no patterns");
});

for (const testCase of CASES) {
  test(`patterns.tsv:${testCase.line} ${testCase.verb} ${testCase.pattern}`, () => {
    const found = disagreement(testCase);
    assert.equal(found, undefined, found);
  });
}

test("matching is linear, so a nest of repetitions against ten thousand characters answers at once", () => {
  // 2^10000 paths to a backtracking engine, and one pass to a Thompson simulation.
  const nest = compilePattern("(a+)+b", { budgets: GENEROUS });
  promptly("the match", 5_000, () => assert.equal(nest.matches(`${"a".repeat(10_000)}c`), false));
});
