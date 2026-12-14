/** Oracles and contracts from the host's side (SPEC §10.1–10.3): formulas, answers held to their contracts, and what a host is asked. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, Run, toHost, verify } from "../src/index.ts";
import {
  assertClean,
  codes,
  field,
  formula,
  loadedClean,
  loadMany,
  loadOf,
  loadOne,
  messages,
  ORDER,
  runField,
  single,
} from "./support.ts";

const ROUNDS =
  "$order: { guests: #int, round: #int }\nnext: $order.round + 1\nturn: next % 3 == 0\nsame: next\nplain: 2 * 3";

test("reading an oracle makes a formula, and so does reading a formula", () => {
  const evaluation = assertClean(loadMany(ROUNDS));
  assert.equal(field(evaluation, "next").kind, "formula");
  assert.equal(field(evaluation, "turn").kind, "formula");
  assert.equal(field(evaluation, "same"), field(evaluation, "next"), "a value that names a formula is that formula");
  assert.equal(inspect(field(evaluation, "plain")), 6, "a value that reads no oracle is known at load");
});

test("a run evaluates a formula with what the host answers", () => {
  const evaluation = assertClean(loadMany(ROUNDS));
  const turn = (round: number) => {
    const result = runField(evaluation, "turn", { order: { guests: 4, round } });
    assert.deepEqual(result.errors, []);
    return inspect(result.value);
  };
  assert.deepEqual([-4, -2, 0, 2, 3].map(turn), [true, false, false, true, false]);
});

test("an answer that fails its contract is ⊥, said at the contract", () => {
  const evaluation = loadedClean(`${ORDER}t: $order.guests + 1`);
  const bad = runField(evaluation, "t", { order: { guests: "many", kitchen: "main" } });
  assert.equal(bad.value.kind, "bottom");
  const error = single(bad.errors);
  assert.deepEqual(
    [error.code, error.message],
    ["type-mismatch", '$order.guests: the host\'s answer does not satisfy `$order` — "many" is not an #int'],
  );
  assert.equal(error.span.line, 1, "at the contract, the first line");
});

test("an answer missing a field its contract requires is said once, naming the field, and its other fields stand", () => {
  const evaluation = loadedClean(`${ORDER}t: $order.guests + 1`);
  const result = runField(evaluation, "t", { order: { guests: 5 } });
  assert.equal(inspect(result.value), 6);
  assert.deepEqual(codes(result), ["missing-required"]);
  assert.deepEqual(messages(result), [
    "$order.kitchen: the host's answer gives it no value — `$order` requires #string",
  ]);
});

test("a host field the formula never reads is never read to be checked", () => {
  const evaluation = assertClean(loadOf([["main", `${ORDER}t: $order.guests + 1`]], { standardLibrary: true }));
  let reads = 0;
  const order = {
    guests: 5,
    kitchen: "main",
    get oven() {
      reads++;
      return { temp: "hot" };
    }, // would fail its contract, were it read
  };
  const result = runField(evaluation, "t", { order });
  assert.deepEqual(result.errors, []);
  assert.equal(inspect(result.value), 6);
  assert.equal(reads, 0);
});

test("a host field the formula reads is read once, however often, and one _ asks for is never read", () => {
  const evaluation = assertClean(
    loadOf([["main", "$stats: { cheap: #int, dear: #int, data: _ }\nonce: $stats.dear + $stats.dear"]], {
      standardLibrary: true,
    }),
  );
  let dear = 0;
  let data = 0;
  const stats = {
    cheap: 1,
    get dear() {
      dear++;
      return 41;
    },
    get data() {
      data++;
      return { a: 1 };
    },
  };
  const twice = runField(evaluation, "once", { stats });
  assert.deepEqual(twice.errors, []);
  assert.equal(inspect(twice.value), 82);
  assert.equal(dear, 1, "a getter the formula reads is invoked once, however often it is read");
  assert.equal(data, 0, "`_` in a contract asks nothing, so it reads nothing");
});

test("a constant the document never names is never read, nor any field of one it never reads", () => {
  let reads = 0;
  const stats = {
    get cheap() {
      reads++;
      return { n: 1 };
    },
    get dear() {
      reads++;
      return { n: 2 };
    },
  };
  const unused = assertClean(loadOne("x: 1", { standardLibrary: true, constants: { stats } }));
  assert.deepEqual(toHost(unused.root), { x: 1 });
  assert.equal(reads, 0, "a table nothing reads stays unread");
  const used = assertClean(loadOne("x: $stats.cheap.n", { standardLibrary: true, constants: { stats } }));
  assert.deepEqual(toHost(used.root), { x: 1 });
  assert.equal(reads, 1, "only what the document reads is read");
});

test("a constant with no treadle meaning is said once, where the load first reads it", () => {
  for (const constant of [Number.NaN, new Set([1]), "\uD800", new Map([[1, 2]])]) {
    const evaluation = loadOf([["t", "x: $c\ny: $c"]], { constants: { c: constant } });
    assert.deepEqual(
      verify(evaluation).map(({ code, span }) => [code, span.line]),
      [["type-mismatch", 1]],
      String(constant),
    );
  }
});

test("a host list's item answers to its contract once, however often it is read", () => {
  // Read three times or once, the extra reads cost the same whatever the contract asks of the item.
  const cost = (contract: string, reads: number) => {
    const sum = Array(reads).fill("$xs[0]").join(" + ");
    return assertClean(loadOne(`$xs: ${contract}\np: ${sum}`, { standardLibrary: true, constants: { xs: [1, 2] } }))
      .budget.stepsLeft;
  };
  const extraReads = (contract: string) => cost(contract, 1) - cost(contract, 3);
  assert.equal(extraReads("[...#int & 0..9]"), extraReads("[...#int]"));
});

test("a bundle declares its own measures and oracles, its declarations holding their units and names", () => {
  const evaluation = assertClean(
    loadMany("~length: { km: 1000, m: 1, cm: 1/100 }\n~angle: { deg: 1 }\n$order: { guests: #int }"),
  );
  assert.equal(evaluation.declarations.units?.km?.size, 1000);
  assert.equal(evaluation.declarations.units?.deg?.measure, "angle", "a unit's axis is its measure's name");
  assert.ok(evaluation.declarations.contracts?.order, "the `$order` contract declared `order` an oracle");
});

test("an answer a getter gives is read only when its name is, and a getter that throws is a host-failure there", () => {
  let reads = 0;
  const failing = {
    get site() {
      reads++;
      throw new Error("site is down");
    },
  };
  const unread = loadOf([["main", "$site: { n: #int }\nx: 1"]], { standardLibrary: true, constants: failing });
  assert.deepEqual([codes(unread), reads], [[], 0]);
  const read = loadOf([["main", "$site: { n: #int }\nx: $site.n"]], { standardLibrary: true, constants: failing });
  assert.deepEqual([messages(read), reads], [["$site: the host could not answer — site is down"], 1]);
  const evaluation = loadedClean("$site: { n: #int }\nx: $site.n + 1");
  const run = new Run(evaluation, failing);
  assert.equal(reads, 1, "a run reads no answer when it is made");
  assert.deepEqual(codes(run.evaluate(formula(evaluation, "x"))), ["host-failure"]);
});
