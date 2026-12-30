/**
 * A LOAD AND ITS VERIFICATION (SPEC §12.2): a load reads the bundle whole and settles it, and says what that reading met;
 * verification reads what only reports, says every error the load finds, and changes no value. Over every document of
 * the conformance suite: what the load found is among what verification says, verification is said once, the load spends
 * what it spent, and the value a host reads is the same before and after it, but where a budget stopped it (SPEC §11).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeDefinitions,
  type Evaluation,
  formatError,
  fromHost,
  load,
  meet,
  type TreadleError,
  toHost,
  unansweredDemands,
  verify,
} from "../src/index.ts";
import { IN_ORDER, orderedJSONText } from "../src/ordered-json.ts";
import { cases, loadCase } from "./corpus.ts";
import { DOCUMENTS_DIR } from "./spec.ts";
import { field } from "./support.ts";

/** One fragment loaded without the standard library, and not verified. */
const loadOne = (source: string): Evaluation => load([{ source }], { standardLibrary: false });

for (const testCase of cases(DOCUMENTS_DIR)) {
  test(`verified: ${testCase.name}`, () => {
    const evaluation = loadCase(testCase);
    const exported = (): string => orderedJSONText(toHost(evaluation.root, IN_ORDER) ?? null) ?? "";
    const before = exported();
    const found = evaluation.found.map(formatError);
    const steps = evaluation.budget.stepsTaken;
    const said = verify(evaluation);
    assert.equal(evaluation.budget.stepsTaken, steps, "verification spent the load's steps");
    const stopped = said.some((error) => error.code.startsWith("budget-")) && evaluation.root.kind === "bottom";
    if (!stopped) assert.equal(exported(), before, "verification changed a value");
    const verified = new Set(said.map(formatError));
    assert.deepEqual(
      found.filter((error) => !verified.has(error)),
      [],
      "the load found what its verification does not say",
    );
    assert.equal(verify(evaluation), said, "verified twice");
    assert.deepEqual(evaluation.found, said, "what the load has said is not what its verification said");
  });
}

test("a demand nothing answers is said by verification, not by the reading that found no fault", () => {
  const evaluation = loadOne("#s: { a: #int }\nx: #s & {}");
  assert.deepEqual(evaluation.found, []);
  assert.deepEqual(
    verify(evaluation).map(({ code, path }) => [code, path]),
    [["missing-required", "x.a"]],
  );
});

test("a load that took its whole budget verifies on budgets of its own, and spends what it spent", () => {
  const source = "#s: { a: #int, b: *2 | #int, c?: [...#s] }\nx: #s & { a: 1, c: [{ a: 2 }] }\ny: #s";
  const taken = loadOne(source).budget.stepsTaken;
  const evaluation = load([{ source }], { standardLibrary: false, budgets: { steps: taken } });
  assert.deepEqual(
    verify(evaluation).map(({ code, path }) => [code, path]),
    [["missing-required", "y.a"]],
  );
  assert.equal(evaluation.budget.stepsTaken, taken);
  assert.deepEqual(toHost(evaluation.root), { x: { a: 1, b: 2, c: [{ a: 2, b: 2 }] }, y: { b: 2 } });
});

test("a conflict is met by the reading itself, before any verification", () => {
  const evaluation = loadOne("x: 1 & 2");
  assert.deepEqual(
    evaluation.found.map(({ code }) => code),
    ["conflict"],
  );
});

test("what verification says is frozen, so a caller that pushes to it changes nothing it says again", () => {
  const evaluation = loadOne("x: 1 & 2");
  const said = verify(evaluation);
  assert.ok(Object.isFrozen(said));
  assert.throws(() => (said as unknown[]).push(said[0]));
  assert.deepEqual(
    verify(evaluation).map(({ code }) => code),
    ["conflict"],
  );
});

test("a host's meet verifies the load first, and leaves the load's demands to its verification", () => {
  const fragments = [
    { name: "main", source: "#pair: { c: _, n: 1 }\na: { d: c }" },
    { name: "zzz", source: "a = #pair" },
  ];
  const evaluation = load(fragments, { standardLibrary: false });
  meet(evaluation, fromHost(1), fromHost(2));
  assert.deepEqual(
    verify(evaluation).map(({ code, path }) => [code, path]),
    [["missing-required", "a.c"]],
  );
});

test("a host's question reads the load verified: the same answer whether or not the host verified it first", () => {
  const source = "#R: { a: #int }\n#S: { b: 1 & 2 }\n#T: { t: #string }\nx: #R & {}\n";
  const asked = (verifyFirst: boolean): string[][] => {
    const evaluation = load([{ name: "main", source }], { standardLibrary: false });
    if (verifyFirst) verify(evaluation);
    const said = (errors: readonly TreadleError[]): string[] => errors.map(({ code, path }) => `${code}@${path}`);
    return [
      said(unansweredDemands(evaluation, field(evaluation, "x"))),
      said(meet(evaluation, field(evaluation, "#S"), fromHost({})).errors),
      said(meet(evaluation, field(evaluation, "#R"), fromHost({})).errors),
      [...describeDefinitions(evaluation).keys()],
      said(verify(evaluation)),
    ];
  };
  assert.deepEqual(asked(false), asked(true));
});

test("reflection verifies the load first, and says nothing more to it", () => {
  const evaluation = load([
    {
      source:
        '#order: { gift?: #bool, wrapping?: { paper?: #string, lining?: #string }, ?gift: { wrapping: { lining: paper } } }\nada: #order & { gift: true, wrapping: { paper: "gold" } }',
    },
  ]);
  describeDefinitions(evaluation);
  assert.deepEqual(verify(evaluation), []);
});
