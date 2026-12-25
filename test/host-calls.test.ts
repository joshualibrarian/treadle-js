/** A call the host makes at a run (SPEC §10.4): of a function the document holds, with arguments read as answers are. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Evaluation, inspect, instant, load, quantity, Run, resolveLocalized } from "../src/index.ts";
import { assertClean, field, formula, loadedClean, loadOf, messages, SITE } from "./support.ts";

/** Calls of the functions at dotted paths of `evaluation`, in one run, each giving what it returns as `inspect` shows it. */
function callingIn(evaluation: Evaluation): (name: string, ...given: unknown[]) => unknown {
  const run = new Run(evaluation);
  return (name, ...given) => inspect(run.call(field(evaluation, name), given).value);
}

test("the host calls a function at a run, its arguments read as answers are", () => {
  const call = callingIn(loadedClean("later(t, d): t + d\nsecond(r): r[1]\nwhole(x): x * 2"));
  assert.equal(call("later", instant(0), quantity(90, "min")), "instant`1970-01-01T01:30:00Z`");
  assert.equal(call("second", ["a", "b"]), "b");
  assert.deepEqual([call("whole", 3), call("whole", 1.5), call("whole", 3n)], [6, 3, 6]);
});

test("what a call gives, and each part of it, is read as itself where the host hands it back", () => {
  const evaluation = loadedClean("later(t): t + 1h\nboth(t): { at: t + 1h }\nsame(x): x");
  const run = new Run(evaluation);
  const call = (name: string, given: unknown) => run.call(field(evaluation, name), [given]).value;
  const twoHours = "instant`1970-01-01T02:00:00Z`";
  assert.equal(inspect(call("later", call("later", instant(0)))), twoHours);
  const both = call("both", instant(0));
  assert.equal(inspect(call("later", both.kind === "struct" ? both.fields.get("at")?.value : undefined)), twoHours);
  const data = call("same", { kind: "instant", ms: 5 });
  assert.deepEqual(inspect(call("same", data)), inspect(data));
});

test("a host's answer cannot ask the run it answers, by a call or by a formula", () => {
  const evaluation = loadedClean(
    `${SITE}$pantry: { stock(item): #int }\nviaHost(item): $pantry.stock(item)\np: $site.n + 0`,
  );
  let asking: Run;
  const ask = (how: (run: Run) => unknown) => {
    const answer = () => {
      how(asking);
      return 1;
    };
    asking = new Run(evaluation, { site: { n: 1 }, pantry: { stock: answer } });
    return asking.call(field(evaluation, "viaHost"), [1]);
  };
  for (const asked of [
    ask((run) => run.call(field(evaluation, "viaHost"), [2])),
    ask((run) => run.evaluate(formula(evaluation, "p"))),
  ]) {
    assert.deepEqual(messages(asked), [
      "$pantry.stock: the host could not answer — a host's answer cannot ask the run it answers",
    ]);
  }
  assert.equal(
    inspect(asking!.evaluate(formula(evaluation, "p")).value),
    1,
    "and the run answers what it is asked after",
  );
});

test("a function another load gave is called as this run's, reading this run's answers", () => {
  const shared = assertClean(load([{ name: "table", source: `${SITE}plus(x): x + $site.n` }]));
  const reader = loadedClean(`${SITE}k: 1`);
  assert.equal(inspect(new Run(reader, { site: { n: 40 } }).call(field(shared, "plus"), [2]).value), 42);
});

test("the host calls a stamped function at its reader's locale, as it calls one no fragment stamped", () => {
  const evaluation = assertClean(
    loadOf(
      [
        ["main", "dish: { serves: 4, batches(order): order.guests / serves }"],
        ["locale/en", 'dish: { caption(order): "${order.guests} guests" }'],
        ["locale/es", 'dish: { caption(order): "${order.guests} invitados" }'],
      ],
      { standardLibrary: true },
    ),
  );
  const run = new Run(evaluation);
  const order = { guests: 8 };
  const at = (name: string, tag: string) =>
    inspect(run.call(resolveLocalized(field(evaluation, `dish.${name}`), tag)!, [order]).value);
  assert.deepEqual([at("caption", "en-GB"), at("caption", "es"), at("batches", "es")], ["8 guests", "8 invitados", 2]);
});

test("the host calls a built-in as a call written in the document does", () => {
  const evaluation = loadedClean("plus(a, b): a + b");
  const call = callingIn(evaluation);
  assert.equal(call("math.sum", [1, 2, 3]), 6);
  assert.equal(call("math.fold", [1, 2, 3], 0, field(evaluation, "plus")), 6);
  assert.equal(call("math.exact", 0.5), "1/2");
});
