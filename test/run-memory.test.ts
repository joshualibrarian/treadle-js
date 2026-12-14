/** What a run keeps of what it computes, and what the runs of one load keep in common (SPEC §10.4, §11). */

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Formula, inspect, Run, type RunResult } from "../src/index.ts";
import { assertClean, codes, field, formula, loadedClean, loadOf, loadOne, promptly, SITE } from "./support.ts";

/** A guard that changes nothing but makes what it guards cost enough to be kept. */
const COSTLY = `true${" && true".repeat(12)} ? `;

/** `f1` to `f<levels>`, each calling the one before twice. */
const doublingCalls = (levels: number): string =>
  Array.from({ length: levels }, (_, level) =>
    level === 0 ? "f1(x): x + x" : `f${level + 1}(x): f${level}(x) + f${level}(x)`,
  ).join("\n");

/** Each of `names` evaluated in one run, in order, and each in a run of its own, of a load of its own. */
function inOneRunAndAlone(source: string, answers: Record<string, unknown>, names: string[]) {
  const load = () => loadedClean(source);
  const evaluation = load();
  const shared = new Run(evaluation, answers);
  const outcome = (result: RunResult) => ({
    value: inspect(result.value),
    codes: codes(result),
    errors: result.errors.map(({ message, span, related }) => ({ message, span, related })),
  });
  return {
    together: names.map((name) => outcome(shared.evaluate(formula(evaluation, name)))),
    alone: names.map((name) => {
      const own = load();
      return outcome(new Run(own, answers).evaluate(formula(own, name)));
    }),
  };
}

test("a run computes a call once, however often its formulas make it", () => {
  const evaluation = loadedClean(`${SITE}${doublingCalls(16)}\ntop: f16($site.n)\nagain: f16($site.n) + 1`);
  const run = new Run(evaluation, { site: { n: 3 } }, { budgets: { steps: 2_000 } });
  assert.deepEqual(
    [run.evaluate(formula(evaluation, "top")), run.evaluate(formula(evaluation, "again"))].map((result) => [
      inspect(result.value),
      result.errors,
    ]),
    [
      [3 * 2 ** 16, []],
      [3 * 2 ** 16 + 1, []],
    ],
    "65,536 calls written, a few dozen computed",
  );
});

test("a call that reads nothing of its run is kept for every run of its load", () => {
  const source = `${SITE}spread(k): { for i in 1..400 { ("x\${i}"): i * k } }.x400\np: spread($site.n * 0 + 1)\nq: spread($site.n + 1)`;
  const evaluation = loadedClean(source);
  assert.equal(inspect(new Run(evaluation, { site: { n: 1 } }).evaluate(formula(evaluation, "p")).value), 400);
  const frugal = { budgets: { steps: 100 } };
  const kept = new Run(evaluation, { site: { n: 7 } }, frugal).evaluate(formula(evaluation, "p"));
  assert.deepEqual([inspect(kept.value), kept.errors], [400, []], "another run reads what the first computed");
  const fresh = new Run(evaluation, { site: { n: 7 } }, frugal).evaluate(formula(evaluation, "q"));
  assert.deepEqual(codes(fresh), ["budget-steps"], "and pays in full for a call no run has made");
});

test("a call that asks a function the host handed over at load is kept for every run, and one asking a run's is not", () => {
  const source = `$oven: { heat(step): #number }\n${SITE}warm(step): math.sum([each i in 1..100: $oven.heat(step + i)]) > 0\np: warm($site.n * 0 + 1)`;
  const asked = (constant: boolean): number => {
    let calls = 0;
    const oven = { heat: (step: number) => ++calls - step };
    const evaluation = assertClean(
      loadOf([["main", source]], { standardLibrary: true, ...(constant ? { constants: { oven } } : {}) }),
    );
    for (const count of [1, 2, 3]) {
      new Run(evaluation, { site: { n: count }, ...(constant ? {} : { oven }) }).evaluate(formula(evaluation, "p"));
    }
    return calls;
  };
  assert.deepEqual([asked(true), asked(false)], [100, 300]);
});

test("a call the host makes is kept for every run of its load, as a call written in the document is", () => {
  const evaluation = loadedClean(`${SITE}spread(k): { for i in 1..400 { ("x\${i}"): i * k } }.x400`);
  assert.equal(inspect(new Run(evaluation, { site: { n: 1 } }).call(field(evaluation, "spread"), [1]).value), 400);
  const kept = new Run(evaluation, { site: { n: 7 } }, { budgets: { steps: 100 } }).call(
    field(evaluation, "spread"),
    [1],
  );
  assert.deepEqual([inspect(kept.value), kept.errors], [400, []]);
});

test("a call taking data the load read whole is kept for every run of its load, and one taking a run's own is not", () => {
  const evaluation = loadedClean(
    [
      "rule: { steps: [1, 2] }",
      'spread(k, r): { for i in 1..400 { ("x${i}"): i * k * r.steps[0] } }.x400',
      "ruled(k, j): spread(k, rule) + j",
      "made(k, j): spread(k, { steps: [1, 2] }) + j",
    ].join("\n"),
  );
  const frugal = { budgets: { steps: 100 } };
  const ask = (name: string, j: number, options = {}) =>
    new Run(evaluation, {}, options).call(field(evaluation, name), [1, j]);
  assert.equal(inspect(ask("ruled", 1).value), 401);
  const kept = ask("ruled", 2, frugal);
  assert.deepEqual([inspect(kept.value), kept.errors], [402, []], "another run reads what the first computed");
  assert.equal(inspect(ask("made", 1).value), 401);
  assert.deepEqual(codes(ask("made", 2, frugal)), ["budget-steps"], "a struct each run makes is that run's own");
});

test("past the most a load keeps, it forgets what cost least", () => {
  const source = `${SITE}spread(k): { for i in 1..400 { ("x\${i}"): i * k } }.x400\ncheap(k): ${COSTLY}k + 1 : 0\np: spread($site.n * 0 + 1)\nmany: math.sum([each k in 1..20000: cheap(k + $site.n)])`;
  const evaluation = loadedClean(source);
  new Run(evaluation, { site: { n: 1 } }).evaluate(formula(evaluation, "p"));
  assert.deepEqual(
    new Run(evaluation, { site: { n: 1 } }).evaluate(formula(evaluation, "many")).errors,
    [],
    "20,000 calls kept",
  );
  const kept = new Run(evaluation, { site: { n: 7 } }, { budgets: { steps: 100 } }).evaluate(formula(evaluation, "p"));
  assert.deepEqual([inspect(kept.value), kept.errors], [400, []]);
});

test("a call that reads the run, itself or through what it calls, is kept for that run alone", () => {
  const source = `${SITE}plus(x): ${COSTLY}x + $site.n : 0\nouter(x): ${COSTLY}plus(x) : 0\nq: plus(1)\np: outer(1)`;
  const evaluation = loadedClean(source);
  const [p, q] = [formula(evaluation, "p"), formula(evaluation, "q")];
  const inRun = (count: number, formulas: Formula[]) => {
    const run = new Run(evaluation, { site: { n: count } });
    return formulas.map((read) => inspect(run.evaluate(read).value));
  };
  assert.deepEqual([inRun(1, [p]), inRun(5, [p]), inRun(1, [q, p]), inRun(7, [p])], [[2], [6], [2, 2], [8]]);
});

test("what a run kept is not read where computing it again would re-enter a function", () => {
  // `c(d)` gives 1 at the top, but inside `d` it would call `d` again, which the language refuses (SPEC §7.1).
  const reentry = `$site: { one: #int }\nc(k): ${COSTLY}k($site.one) : 0\nd(x): x == $site.one ? 1 : c(d)\nfirst: c(d)\nsecond: d(0)`;
  const calls = inOneRunAndAlone(reentry, { site: { one: 1 } }, ["first", "second"]);
  assert.deepEqual(calls.together, calls.alone);
  assert.deepEqual(calls.together[1]!.codes, ["recursion"]);
  // `w(d)` read `c(d)` kept, so what `c(d)` entered, `w(d)` did too.
  const throughAKeptCall = `$site: { one: #int }\nc(k): ${COSTLY}k($site.one) : 0\nw(k): ${COSTLY}c(k) : 0\nd(x): x == $site.one ? 1 : w(d)\nfirst: c(d)\nmiddle: w(d)\nsecond: d(0)`;
  const kept = inOneRunAndAlone(throughAKeptCall, { site: { one: 1 } }, ["first", "middle", "second"]);
  assert.deepEqual(kept.together, kept.alone);
  assert.deepEqual(kept.together[2]!.codes, ["recursion"]);
  // The way back to `f` goes through a formula, which no call of `f` names.
  const throughAFormula = `${SITE}big: lift($site.n)\nlift(x): ${COSTLY}f(x + 1) : 0\nf(y): y > 100 ? 0 : big + 1\nsmall: f($site.n - 150)`;
  const formulas = inOneRunAndAlone(throughAFormula, { site: { n: 200 } }, ["big", "small"]);
  assert.deepEqual(formulas.together, formulas.alone);
  assert.deepEqual(formulas.together[1]!.codes, ["recursion"]);
});

test("what a run kept is not shared lazily, nor computed by a function the run made", () => {
  // `F` read inside `d` must read `c(d)` there, and so re-enter `d`, as a fresh `F` would.
  const container = `$site: { one: #int }\nc(k): ${COSTLY}k($site.one) : 0\nd(x): x == $site.one ? 1 : F.a + 0\nF: $site.one > 0${" && true".repeat(12)} ? { a: c(d) } : {}\nG: d(0)`;
  const containers = inOneRunAndAlone(container, { site: { one: 1 } }, ["F", "G"]);
  assert.deepEqual(containers.together, containers.alone);
  assert.deepEqual(containers.together[1]!.codes, ["recursion"]);
  const made = `$site: { one: #int }\nbox: $site.one > 0 ? { c(k): ${COSTLY}k($site.one) : 0, d(x): x == $site.one ? 1 : c(d), first: c(d), second: d(0) } : {}`;
  assert.deepEqual(inOneRunAndAlone(made, { site: { one: 1 } }, ["box"]).together[0]!.codes, ["recursion"]);
  // `g` is the load's, but what it applies here the run made.
  const appliedByTheLoad = `$site: { one: #int }\ng(k, v): ${COSTLY}k(v) : 0\nbox: $site.one > 0 ? { d(x): x == $site.one ? 1 : g(d, 1), first: g(d, 1), second: d(0) } : {}`;
  assert.deepEqual(inOneRunAndAlone(appliedByTheLoad, { site: { one: 1 } }, ["box"]).together[0]!.codes, ["recursion"]);
});

test("a call that hands back its argument is computed again, so what it gives keeps its own place", () => {
  const source = `${SITE}same(x): ${COSTLY}x : x\na: same($site.n) & "a"\nb: same($site.n) & "b"`;
  const run = inOneRunAndAlone(source, { site: { n: 1 } }, ["a", "b"]);
  assert.deepEqual(run.together, run.alone);
});

test("a call that says something is computed again, so each run says it", () => {
  const evaluation = loadedClean(`${SITE}f(k): ${COSTLY}({ a: k * 2, b: 1 } & { a: 3 }).a : 0\np: f($site.n * 0 + 1)`);
  assert.deepEqual(
    [1, 2].map((count) => codes(new Run(evaluation, { site: { n: count } }).evaluate(formula(evaluation, "p")))),
    [["conflict"], ["conflict"]],
  );
});

test("a cycle one run closes leaves its formulas ⊥ for that run, and what the run kept as it was", () => {
  const source = `${SITE}a: $site.n > 0 ? b : 1\nb: a + 0\nc: ${COSTLY}$site.n * 2 : 0\nd: c + 1`;
  const run = inOneRunAndAlone(source, { site: { n: 1 } }, ["c", "a", "d", "b"]);
  assert.deepEqual(
    run.together.map((outcome) => [outcome.value, outcome.codes]),
    [
      [2, []],
      ["<error>", ["reference-cycle"]],
      [3, []],
      ["<error>", []],
    ],
  );
});

test("a field of what a call gives is kept as the call is, for every run of its load, at any depth", () => {
  const source = `${SITE}batch(k): { total: { for i in 1..400 { ("x\${i}"): i * k } }.x400, label: { count: total + 1 } }\np: batch($site.n * 0 + 1).total\nq: batch($site.n * 0 + 1).label.count\nr: batch($site.n + 1).total`;
  const evaluation = loadedClean(source);
  const first = new Run(evaluation, { site: { n: 1 } });
  assert.deepEqual(
    [inspect(first.evaluate(formula(evaluation, "p")).value), inspect(first.evaluate(formula(evaluation, "q")).value)],
    [400, 401],
  );
  const frugal = { budgets: { steps: 100 } };
  const kept = ["p", "q"].map((name) =>
    new Run(evaluation, { site: { n: 7 } }, frugal).evaluate(formula(evaluation, name)),
  );
  assert.deepEqual(
    kept.map((result) => [inspect(result.value), result.errors]),
    [
      [400, []],
      [401, []],
    ],
  );
  assert.deepEqual(codes(new Run(evaluation, { site: { n: 7 } }, frugal).evaluate(formula(evaluation, "r"))), [
    "budget-steps",
  ]);
});

test("the fields of what a call gives are kept for that run alone where the call or the field reads the run", () => {
  const source = `${SITE}pick(k): $site.n > 0 ? { a: ${COSTLY}k : 0 } : { a: ${COSTLY}k + 100 : 0 }\nown(k): { a: ${COSTLY}k + $site.n : 0 }\np: pick(1).a\nq: own(1).a`;
  const evaluation = loadedClean(source);
  const run = (count: number) =>
    ["p", "q"].map((name) =>
      inspect(new Run(evaluation, { site: { n: count } }).evaluate(formula(evaluation, name)).value),
    );
  assert.deepEqual(
    [run(1), run(-1), run(5)],
    [
      [1, 2],
      [101, 0],
      [1, 6],
    ],
  );
});

test("a field that reads the run through a field computed before it is kept for that run alone", () => {
  const source = `${SITE}pair(offset): { a: ${COSTLY}$site.n + offset : 0, b: ${COSTLY}a * 2 : 0 }\nx: { made: pair(1), r: made.a + made.b }.r`;
  const evaluation = loadedClean(source);
  assert.deepEqual(
    [1, 5, 10].map((count) =>
      inspect(new Run(evaluation, { site: { n: count } }).evaluate(formula(evaluation, "x")).value),
    ),
    [6, 18, 33],
  );
});

test("a field met where it is read is computed there, not read from what the call gave", () => {
  const source = `${SITE}f(k): { a: ${COSTLY}k + 4 : 0 }\np: f($site.n * 0 + 1).a\nq: (f($site.n * 0 + 1) & { a: 6 }).a`;
  const run = inOneRunAndAlone(source, { site: { n: 1 } }, ["p", "q"]);
  assert.deepEqual(run.together, run.alone);
  assert.deepEqual(run.together[1]!.codes, ["conflict"]);
});

test("a field of what a call that hands back its argument gives is computed again, and keeps its own place", () => {
  const source = `${SITE}box(x): { v: ${COSTLY}x : x }\na: box($site.n).v & "a"\nb: box($site.n).v & "b"`;
  const run = inOneRunAndAlone(source, { site: { n: 1 } }, ["a", "b"]);
  assert.deepEqual(run.together, run.alone);
});

test("a run that reads eighty thousand formulas, each from the one before, keeps each once and reads none again", () => {
  const chain = Array.from({ length: 80_000 }, (_, index) => `x${index + 1}: x${index} + 1`).join("\n");
  const evaluation = assertClean(loadOne(`$o: { v: #int }\nx0: $o.v\n${chain}`));
  const run = new Run(evaluation, { o: { v: 1 } });
  const results = promptly("the run", 5_000, () =>
    Array.from({ length: 80_001 }, (_, index) => run.evaluate(formula(evaluation, `x${index}`))),
  );
  assert.deepEqual(results.at(-1)!.errors, []);
  assert.equal(inspect(results.at(-1)!.value), 80_001);
  assert.ok(results.every(({ errors }) => errors.length === 0));
});
