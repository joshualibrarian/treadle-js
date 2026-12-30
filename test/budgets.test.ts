/** Budgets (SPEC §11) as a host meets them: the number budget, a run's own budgets, and what a spent load returns. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkSchema,
  compilePattern,
  describeAxes,
  describeContracts,
  formatError,
  inspect,
  load,
  parse,
  Run,
  toHost,
  verify,
} from "../src/index.ts";
import {
  assertClean,
  codes,
  doubling,
  formula,
  loadMany,
  loadOf,
  loadOne,
  messages,
  promptly,
  runField,
  SITE,
} from "./support.ts";

/** `a0: seed`, then each of `count` lines the square of the one before. */
const squarings = (seed: number, count: number) => {
  let source = `a0: ${seed}\n`;
  for (let line = 1; line <= count; line++) source += `a${line}: a${line - 1} * a${line - 1}\n`;
  return source;
};

test("the squaring bomb comes back promptly, with the reason once", () => {
  // Squaring doubles the digits: thirty squarings of 10 would be a billion-digit number.
  const said = promptly("the squarings", 2_000, () => messages(loadMany(squarings(10, 30))));
  assert.deepEqual(said, ["an exact number grew past 4,096 bits"]);
});

test("a run spends a budget of its own, and one run's spending is not the next one's", () => {
  // A formula runs again and again, per row or per frame, and no run may bankrupt the next.
  const evaluation = assertClean(loadOf(['$name: #string\ngreet: "hi ${$name}"']));
  const greet = formula(evaluation, "greet");
  const first = new Run(evaluation, { name: "x".repeat(4000) }, { budgets: { stringLength: 100 } });
  const spent = first.evaluate(greet);
  assert.deepEqual(messages(spent), ["a string would be longer than 100 UTF-16 code units"]);
  assert.equal(spent.value.kind, "bottom");
  assert.ok(first.budget.exhaustion, "this run overran its own budget");
  const second = new Run(evaluation, { name: "Ada" }).evaluate(greet);
  assert.deepEqual(second.errors, [], "and the next run starts fresh");
  assert.equal(inspect(second.value), "hi Ada");
});

test("a load past a budget is ⊥ and says so in its budget, and an ordinary one exhausts nothing", () => {
  const spent = loadMany(`keep: "this field is fine"\n${doubling(40)}`);
  assert.deepEqual(codes(spent), ["budget-string-length"]);
  assert.ok(spent.budget.exhaustion);
  assert.equal(spent.root.kind, "bottom");
  const ordinary = assertClean(
    loadMany('id: "pancakes"\nsteps: [for step in ["mix", "fry"] { (step): { n: 1 } }]\nlabel: "a ${id} b"'),
  );
  assert.equal(ordinary.budget.exhaustion, undefined);
});

test("a host reads what a load and a run spent, and cannot spend it", () => {
  const evaluation = loadMany("a: 1");
  for (const spent of [evaluation.budget, new Run(evaluation).budget]) {
    assert.deepEqual(Object.keys(spent).sort(), ["budgets", "exhaustion", "stepsLeft", "stepsTaken"]);
    assert.ok(Object.isFrozen(spent));
  }
});

test("a budget is a whole number, 0 or more, wherever a host gives one, and none can be removed", () => {
  const evaluation = loadMany(`${SITE}x: $site.n`);
  for (const steps of [Number.POSITIVE_INFINITY, Number.NaN, -1, 10.5]) {
    const refused = new RangeError(`the steps budget is ${steps} — a budget is a whole number, 0 or more`);
    assert.throws(() => load([{ source: "x: 1" }], { budgets: { steps } }), refused);
    assert.throws(() => new Run(evaluation, {}, { budgets: { steps } }), refused);
    assert.throws(() => parse("x: 1", { budgets: { steps } }), refused);
    assert.throws(() => compilePattern("a", { budgets: { steps } }), refused);
  }
  assert.deepEqual(codes(load([{ source: "x: [each n in 1..3: n]" }], { budgets: { steps: 0 } })), ["budget-steps"]);
});

test("the load's own exhaustion is said beside a placed one of the same budget", () => {
  const chain = Array.from({ length: 600 }, (_, index) => `a${index}: a${index + 1} + 1`).join("\n");
  const evaluation = loadOne(`p: ${"(".repeat(450)}1${")".repeat(450)}\n${chain}\na600: 1`);
  assert.deepEqual(
    verify(evaluation)
      .filter(({ code }) => code === "budget-depth")
      .map(({ span }) => span.line > 0),
    [true, false],
  );
});

test("an arm whose meet exhausts a budget refutes nothing, so the exhaustion is said alone", () => {
  const evaluation = loadOf(['x: #text & { "en-Latn-GB": "a" }'], {
    standardLibrary: true,
    budgets: { patternSteps: 1 },
  });
  assert.deepEqual(codes(evaluation), ["budget-pattern-steps"]);
});

test("the axes, the contracts and the schema check are asked of the load verified, which spends what it spent", () => {
  const source =
    '@schema: { id: "k", version: 1 }\n~tone: ["casual", "formal"]\n$site: { n: #int }\n#squares: [each n in 1..2000: { square: n * n }]\n#s: { a: #int }\nx: #s & {}';
  const loaded = (budgets = {}) => load([{ source }], { standardLibrary: false, budgets });
  const taken = loaded().budget.stepsTaken;
  const tight = { steps: taken };
  const expected = { id: "k", version: 1 };
  const asked = loaded(tight);
  const axes = describeAxes(asked);
  const contracts = describeContracts(asked);
  const check = checkSchema(asked, expected);
  const verified = loaded(tight);
  assert.deepEqual(
    verify(verified).map(({ code }) => code),
    ["missing-required"],
  );
  assert.equal(verified.budget.stepsTaken, taken, "verification spends budgets of its own");
  assert.notEqual(verified.root.kind, "bottom");
  assert.deepEqual(describeAxes(verified), axes);
  assert.deepEqual(describeContracts(verified), contracts);
  assert.deepEqual(
    checkSchema(verified, expected).map((error) => error.message),
    check.map((error) => error.message),
  );
});

test("a load and a run each say what they spent", () => {
  const budgets = { steps: 1_000 };
  const spent = loadOne("$host: { n: #int }\nx: 1 + 1\ny: $host.n * 2", { budgets }).budget;
  assert.equal(spent.budgets.steps, 1_000);
  assert.ok(spent.stepsTaken > 0);
  assert.equal(spent.stepsTaken + spent.stepsLeft, 1_000);
  assert.equal(spent.exhaustion, undefined);
  const exhausted = loadOne("x: [each k in 1..100: k * 2]", { budgets: { steps: 10 } });
  const exhaustion = exhausted.budget.exhaustion;
  assert.ok(exhaustion);
  assert.equal(exhaustion.code, "budget-steps");
  assert.equal(exhaustion.span.line, 0, "a budget is the load's as a whole");
  assert.equal(formatError(exhaustion), `budget-steps: ${exhaustion.message}`);
  assert.deepEqual(verify(exhausted), [exhaustion], "and the load reports it as it is");
  const evaluation = assertClean(loadOne("$host: { n: #int }\ny: $host.n * 2"));
  const run = new Run(evaluation, { host: { n: 3 } });
  const before = run.budget.stepsTaken;
  run.evaluate(formula(evaluation, "y"));
  assert.ok(run.budget.stepsTaken > before, "a run spends its own budget, and says so");
});

test("what a run compiles and builds is held to the run's budgets, not the load's", () => {
  const evaluation = assertClean(
    loadOne("$host: { p: #string, n: #int }\nm: pattern`${$host.p}`\nu: 1m ^ $host.n", { standardLibrary: true }),
  );
  const host = { host: { p: "a{1,20}", n: 20 } };
  const said = (path: string, budgets = {}) => codes(runField(evaluation, path, host, { budgets }));
  assert.deepEqual(said("m"), []);
  assert.deepEqual(said("m", { patternProgram: 10 }), ["budget-pattern-program"]);
  assert.deepEqual(said("u"), []);
  assert.deepEqual(said("u", { numberBits: 16 }), ["budget-number-bits"]);
});

test("a host's exact number in an answer is held to the run's number budget", () => {
  const evaluation = assertClean(loadOne("$host: { n: #number }\nm: $host.n * 2", { standardLibrary: true }));
  const huge = { host: { n: 10n ** 2_000n } };
  const refused = runField(evaluation, "m", huge);
  assert.deepEqual([refused.value.kind, codes(refused)], ["bottom", ["budget-number-bits"]]);
  assert.deepEqual(codes(runField(evaluation, "m", huge, { budgets: { numberBits: 8_192 } })), []);
});

test("a number budget is held by bit count, however many bits it allows", () => {
  for (const numberBits of [2 ** 30, 2 ** 31 - 1, Number.MAX_SAFE_INTEGER]) {
    const evaluation = assertClean(loadOne("x: 2 ^ 100", { budgets: { numberBits } }));
    assert.deepEqual(toHost(evaluation.root), { x: String(2n ** 100n) }, String(numberBits));
  }
});

test("the sweeps that judge a load enter only what holds parts, so a field holding a scalar costs what reading, gathering and exporting it cost", () => {
  // What the load spent, before its verification spends more.
  const steps = (fields: number, entry: (index: number) => string): number => {
    const written = Array.from({ length: fields }, (_, index) => entry(index)).join(", ");
    const loaded = load([{ source: `x: { ${written} }` }], { standardLibrary: false });
    const spent = loaded.budget.stepsTaken;
    assertClean(loaded);
    return spent;
  };
  for (const [kind, entry] of [
    ["a number", (index: number) => `a${index}: ${index}`],
    ["a string", (index: number) => `a${index}: "s${index}"`],
    ["a boolean", (index: number) => `a${index}: ${index % 2 === 0}`],
    ["a function", (index: number) => `a${index}(n): n + ${index}`],
  ] as const) {
    const each = (steps(1_000, entry) - steps(0, entry)) / 1_000;
    assert.ok(each <= 3, `a field holding ${kind} cost ${each} steps`);
  }
});

test("an arm's search for a ⊥ its own meet made enters only what holds fields or items, so a scalar a claim met with two arms holds costs only what the arms' meets cost", () => {
  const written = (fields: number): string =>
    Array.from({ length: fields }, (_, index) => `, f${index}: ${index}`).join("");
  const steps = (source: string): number => load([{ source }], { standardLibrary: false }).budget.stepsTaken;
  const beyondPlain = (fields: number): number =>
    steps(`x: (*{ k: "a" } | { k: "b" }) & { k: "a"${written(fields)} }`) - steps(`x: { k: "a"${written(fields)} }`);
  // Each arm gathers the field, and the met claim reads it once more.
  const each = (beyondPlain(1_000) - beyondPlain(0)) / 1_000;
  assert.ok(each <= 3, `a field met with two arms cost ${each} steps more than met with none`);
});
