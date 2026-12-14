/** A ring of claims, decided by one run of a load, is decided for every run of it, and no other load's (SPEC §3.2). */

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "../src/index.ts";
import { keptBy } from "../src/treadle.ts";
import { field, loadOf, runField } from "./support.ts";

/** `on` reaches the ring through `x` only where the run's `n` is 1: what it reads is decided at the run. */
const RINGED = ["$n: #int", "x: { q: y, a: 1 }", "y: { r: x, b: 2 }", "z: { c: 3 }", "on: $n == 1 ? x.a : z.c"].join(
  "\n",
);
const answer = (value: { kind: string }) => (value.kind === "bottom" ? "⊥" : inspect(value as never));

test("each run of a load reads its claims as the first did: a ring's ⊥, and past one off it", () => {
  const evaluation = loadOf([RINGED]);
  const read = [0, 1, 0, 1, 1, 0].map((n) => answer(runField(evaluation, "on", { n }).value));
  assert.deepEqual(read, [3, "⊥", 3, "⊥", "⊥", 3]);
});

test("a claim one run read past is decided for every run of the load: it is walked once", () => {
  const evaluation = loadOf([RINGED]);
  const z = field(evaluation, "z");
  assert.equal(keptBy(evaluation).memory.rings.decided.has(z), false);
  runField(evaluation, "on", { n: 0 });
  assert.ok(keptBy(evaluation).memory.rings.decided.has(z), "the run's decision about `z` was not kept for the load");
  assert.equal(keptBy(evaluation).memory.rings.ringed.has(z), false);
});

test("a ring one load decided is not another's: each load's runs decide their own", () => {
  assert.equal(answer(runField(loadOf([RINGED]), "on", { n: 1 }).value), "⊥");
  const open = loadOf([RINGED.replace("y: { r: x, b: 2 }", "y: { b: 2 }")]);
  assert.equal(answer(runField(open, "on", { n: 1 }).value), 1, "a ring decided in another load held this one's claim");
});
