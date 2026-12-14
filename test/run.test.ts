/** A run (SPEC §10.4, §11): one budget and one report for every formula it evaluates, apart from the load's and other runs'. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_BUDGETS, inspect, Run } from "../src/index.ts";
import {
  assertClean,
  codes,
  field,
  formula,
  loadedClean,
  loadOf,
  messages,
  runField,
  SITE,
  sharedLevels,
} from "./support.ts";

test("a cycle two formulas of one run reach is said once in the run, by the first to reach it", () => {
  // Whether `a` reads `b` is the oracle's to decide, so only a run closes the cycle.
  const evaluation = loadedClean(`${SITE}a: $site.n > 0 ? b : 1\nb: a + 0`);
  const answers = { site: { n: 1 } };
  const run = new Run(evaluation, answers);
  const [first, second] = [run.evaluate(formula(evaluation, "a")), run.evaluate(formula(evaluation, "b"))];
  assert.deepEqual([first.value.kind, second.value.kind], ["bottom", "bottom"]);
  assert.deepEqual(messages(first), ["this read of `b` depends on itself at this run"]);
  assert.deepEqual(second.errors, [], "the second formula of the run is ⊥ silently");
  assert.deepEqual(
    [codes(runField(evaluation, "a", answers)), codes(runField(evaluation, "b", answers))],
    [["reference-cycle"], ["reference-cycle"]],
    "separate runs each say it",
  );
});

test("an answer short of its contract is said once in the run, by the first formula to read it", () => {
  const evaluation = loadedClean("$site: { n: #int, m: #int }\na: $site.n\nb: $site.m");
  const answers = { site: { n: 5 } };
  const run = new Run(evaluation, answers);
  const [first, second] = [run.evaluate(formula(evaluation, "a")), run.evaluate(formula(evaluation, "b"))];
  assert.deepEqual(messages(first), ["$site.m: the host's answer gives it no value — `$site` requires #int"]);
  assert.deepEqual(second.errors, [], "the same fault, said once for the run");
  assert.deepEqual(codes(runField(evaluation, "b", answers)), ["missing-required"], "a run of its own says it again");
});

test("a run's budgets are the load's unless it is given its own", () => {
  const evaluation = assertClean(loadOf(['$name: #string\ngreet: "hi ${$name}"'], { budgets: { stringLength: 100 } }));
  const greet = formula(evaluation, "greet");
  const asTheLoad = new Run(evaluation, { name: "x".repeat(4000) });
  assert.deepEqual(codes(asTheLoad.evaluate(greet)), ["budget-string-length"]);
  assert.equal(asTheLoad.budget.budgets.stringLength, 100);
  const given = new Run(evaluation, { name: "x".repeat(4000) }, { budgets: { stringLength: 10_000 } });
  assert.deepEqual(given.evaluate(greet).errors, [], "the host's own budget for the run replaces the load's");
  assert.equal(given.budget.budgets.steps, DEFAULT_BUDGETS.steps);
});

test("a run charges the size of each formula's value to its steps", () => {
  const levels = sharedLevels(22).join(", ");
  const evaluation = loadedClean(`${SITE}x: $site.n > 0 ? { l0: { f: 1 }, ${levels} }.l22 : 0`);
  const past = new Run(evaluation, { site: { n: 1 } }).evaluate(formula(evaluation, "x"));
  assert.deepEqual([codes(past), past.value.kind], [["budget-steps"], "bottom"]);
});

test("a run evaluates a value that is no formula as itself", () => {
  const evaluation = loadedClean(`${SITE}y: 1`);
  const other = new Run(evaluation, { site: { n: 1 } }).evaluate(field(evaluation, "y"));
  assert.deepEqual([inspect(other.value), other.errors], [1, []]);
});

test("formulas share their run's budget, and once it is spent every later one is ⊥", () => {
  const sum = Array.from({ length: 40 }, () => "$meter.reading").join(" + ");
  const evaluation = loadedClean(`$meter: { reading: #int }\na: ${sum}\nb: ${sum}\nc: $meter.reading`);
  const run = new Run(evaluation, { meter: { reading: 1 } }, { budgets: { steps: 150 } });
  const [a, b, c] = ["a", "b", "c"].map((name) => run.evaluate(formula(evaluation, name)));
  assert.deepEqual([inspect(a!.value), codes(a!)], [40, []]);
  assert.deepEqual([b!.value.kind, codes(b!)], ["bottom", ["budget-steps"]]);
  assert.deepEqual([c!.value.kind, codes(c!)], ["bottom", []], "the run's exhaustion is said once");
});
