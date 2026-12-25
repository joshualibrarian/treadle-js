/** A host's function (SPEC §10.2): answered for each call, from its arguments as data, and held to its contract (SPEC §10.3). */

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, Run, toHost, verify } from "../src/index.ts";
import { keptBy } from "../src/treadle.ts";
import { assertClean, codes, field, formula, loadedClean, loadOne, messages, promptly, runField } from "./support.ts";

const PANTRY = "$pantry: { restock(item, after): #instant | null, within(low, high): low..high }\n";
const AT = "at: instant`2026-01-01T00:00:00Z`\n";
const RESTOCKED = "instant`2026-01-04T00:00:00Z`";
const DAY = 86_400_000;

/** A pantry that restocks every item 3 days after the instant it is asked about, but saffron never, and keeps what it is asked. */
function pantry() {
  const asked: unknown[][] = [];
  return {
    asked,
    functions: {
      restock: (stock: { item: string }, after: Date) => {
        asked.push([stock, after]);
        return stock.item === "saffron" ? null : new Date(after.getTime() + 3 * DAY);
      },
      within: (_low: number, high: number) => high + 1,
    },
  };
}

test("a call of a host's function waits for the run, which answers it", () => {
  const evaluation = loadedClean(
    `${PANTRY}${AT}p: $pantry.restock({ item: "flour" }, at)\nq: $pantry.restock({ item: "saffron" }, at)`,
  );
  assert.equal(field(evaluation, "p").kind, "formula");
  const { functions } = pantry();
  assert.equal(inspect(runField(evaluation, "p", { pantry: functions }).value), RESTOCKED);
  assert.equal(inspect(runField(evaluation, "q", { pantry: functions }).value), null);
});

test("a run asks the host once for each set of arguments, and another run asks again", () => {
  const source = `${PANTRY}${AT}flour: { item: "flour" }\nlater(t): $pantry.restock(flour, t)\np: later(at)\nq: later(at) < later(at + 1d)`;
  const evaluation = assertClean(loadOne(source, { standardLibrary: true }));
  const { functions, asked } = pantry();
  const runs = [1, 2].map(() => {
    const run = new Run(evaluation, { pantry: functions });
    const values = ["p", "q"].map((name) => inspect(run.evaluate(formula(evaluation, name)).value));
    return { values, asked: asked.length };
  });
  assert.deepEqual(runs, [
    { values: [RESTOCKED, true], asked: 2 },
    { values: [RESTOCKED, true], asked: 4 },
  ]);
});

test("its arguments cross as data, an instant as the platform's own, and one that is no data is refused at load", () => {
  const evaluation = loadedClean(`${PANTRY}${AT}p: $pantry.restock({ item: "flour", shelf: 0 }, at)`);
  const { functions, asked } = pantry();
  runField(evaluation, "p", { pantry: functions });
  assert.deepEqual(asked, [[{ item: "flour", shelf: 0 }, new Date("2026-01-01T00:00:00Z")]]);
  assert.deepEqual(messages(loadOne(`${PANTRY}${AT}q: $pantry.restock(math.max, at)`, { standardLibrary: true })), [
    "$pantry.restock: the host takes data, and a function is not data",
  ]);
});

test("each answer is held to the shape the contract's function gives for its arguments", () => {
  const evaluation = loadedClean(`${PANTRY}p: $pantry.within(1, 5)`);
  const { functions } = pantry();
  assert.deepEqual(messages(runField(evaluation, "p", { pantry: functions })), [
    "$pantry.within: the host's answer does not satisfy `$pantry` — 6 is outside 1..5",
  ]);
  assert.deepEqual(messages(runField(evaluation, "p", { pantry: { ...functions, within: 5 } })), [
    "$pantry.within: the host's answer does not satisfy `$pantry` — 5 is not a function",
  ]);
});

test("a host that cannot answer makes what reads it ⊥, whether a call or a field it computes", () => {
  const evaluation = loadedClean(
    `$pantry: { restock(item, after): #instant }\n${AT}p: $pantry.restock({ item: "flour" }, at)`,
  );
  const closed = {
    restock: () => {
      throw new Error("the supplier is closed");
    },
  };
  assert.deepEqual(
    runField(evaluation, "p", { pantry: closed }).errors.map(({ code, message }) => [code, message]),
    [["host-failure", "$pantry.restock: the host could not answer — the supplier is closed"]],
  );
  const fields = loadedClean("$db: { count: #int }\np: $db.count + 1");
  const db = {
    get count(): number {
      throw new Error("the database is down");
    },
  };
  assert.deepEqual(
    runField(fields, "p", { db }).errors.map(({ code, message }) => [code, message]),
    [["host-failure", "$db.count: the host could not answer — the database is down"]],
  );
});

test("a host's throw is its failure to answer, said with no reason where it gives none or its reason cannot be read", () => {
  const evaluation = loadedClean("$scale: { weigh(item): #int }\np: $scale.weigh(1)");
  const unreadable = new Error("unread");
  Object.defineProperty(unreadable, "message", {
    get() {
      throw new Error("the message itself throws");
    },
  });
  const objectMessage = Object.defineProperty(new Error(), "message", { value: Object.create(null) });
  const trap = () => {
    throw new Error("a trap");
  };
  const proxy = new Proxy({}, { get: trap, getPrototypeOf: trap, has: trap });
  for (const thrown of [new Error(), Object.create(null), unreadable, objectMessage, proxy, undefined, null]) {
    const weigh = () => {
      throw thrown;
    };
    assert.deepEqual(
      runField(evaluation, "p", { scale: { weigh } }).errors.map(({ code, message }) => [code, message]),
      [["host-failure", "$scale.weigh: the host could not answer"]],
    );
  }
});

test("two of a host's functions meet only where they are one function, at the load and at a run", () => {
  const { functions } = pantry();
  const source = `${PANTRY}same: $pantry.restock & $pantry.restock\nother: $pantry.restock & $pantry.within`;
  const atLoad = loadOne(source, { standardLibrary: true, constants: { pantry: functions } });
  assert.deepEqual(messages(atLoad), [
    "other: a function meets only `_`, `#function` and itself, not another function",
  ]);
  assert.equal(inspect(field(atLoad, "same")), "$pantry.restock(item, after)");
  const evaluation = loadedClean(source);
  assert.equal(inspect(runField(evaluation, "same", { pantry: functions }).value), "$pantry.restock(item, after)");
  assert.deepEqual(messages(runField(evaluation, "other", { pantry: functions })), [
    "other: a function meets only `_`, `#function` and itself, not another function",
  ]);
});

test("a fold applies a host's function as any other", () => {
  const evaluation = loadedClean("$tally: { add(total, x): #int }\np: math.fold(1..4, 0, $tally.add)");
  const tally = { add: (total: number, x: number) => total + x * 10 };
  assert.equal(inspect(runField(evaluation, "p", { tally }).value), 100);
});

test("an argument that holds a formula makes the call wait for the run, which reads it", () => {
  const evaluation = loadedClean(
    `$site: { staple: #string }\n${PANTRY}${AT}order: { item: $site.staple }\np: $pantry.restock(order, at)`,
  );
  assert.equal(field(evaluation, "p").kind, "formula");
  const { functions, asked } = pantry();
  runField(evaluation, "p", { site: { staple: "flour" }, pantry: functions });
  assert.deepEqual(asked, [[{ item: "flour" }, new Date("2026-01-01T00:00:00Z")]]);
});

test("a function no contract declares takes the arguments it is given", () => {
  const shop = { count: (...items: unknown[]) => items.length };
  const evaluation = assertClean(loadOne('a: $shop.count()\nb: $shop.count(1, "two")', { constants: { shop } }));
  assert.deepEqual(toHost(evaluation.root), { a: 0, b: 2 });
});

test("a function no contract declares that cannot answer is said without a path", () => {
  const evaluation = loadedClean("$shop: _\nclosed: $shop.restock()");
  const shop = {
    restock: () => {
      throw new Error("the supplier is closed");
    },
  };
  assert.deepEqual(messages(runField(evaluation, "closed", { shop })), [
    "the host could not answer — the supplier is closed",
  ]);
});

test("a run asks the host again for arguments that cross alike but differ, an instant and its text, an integer and a float", () => {
  const evaluation = loadedClean(
    '$catalog: { kind(x): #string }\na: $catalog.kind(instant`2026-01-01T00:00:00Z`)\nb: $catalog.kind("2026-01-01T00:00:00.000Z")\nc: $catalog.kind(1)\nd: $catalog.kind(1.0)',
  );
  const asked: unknown[] = [];
  const kind = (argument: unknown): string => {
    asked.push(argument);
    return argument instanceof Date ? "date" : typeof argument;
  };
  const run = new Run(evaluation, { catalog: { kind } });
  assert.deepEqual(
    ["a", "b", "c", "d"].map((name) => inspect(run.evaluate(formula(evaluation, name)).value)),
    ["date", "string", "number", "number"],
  );
  assert.equal(asked.length, 4);
});

test("an integer past a safe integer reaches a host's function as a bigint, and its answer reads back exact", () => {
  const evaluation = loadedClean("$calc: { twice(n): #int }\nbig: $calc.twice(2^70)\nsmall: $calc.twice(21)");
  const given: unknown[] = [];
  const calc = {
    twice: (n: bigint | number) => {
      given.push(n);
      return typeof n === "bigint" ? n * 2n : n * 2;
    },
  };
  assert.equal(inspect(runField(evaluation, "big", { calc }).value), String(2n ** 71n));
  assert.equal(inspect(runField(evaluation, "small", { calc }).value), 42);
  assert.deepEqual(given, [2n ** 70n, 21]);
});

test("a function handed over at load is asked once, and the load keeps its answer for every run", () => {
  const { functions, asked } = pantry();
  const flour = '$pantry.restock({ item: "flour" }, at)';
  const evaluation = assertClean(
    loadOne(`${PANTRY}${AT}$tick: #int\np: ${flour}\nq: $tick > 0 ? ${flour} : null`, {
      constants: { pantry: functions },
    }),
  );
  assert.equal(inspect(field(evaluation, "p")), RESTOCKED);
  for (const tick of [1, 2]) assert.equal(inspect(runField(evaluation, "q", { tick }).value), RESTOCKED);
  assert.equal(asked.length, 1, "the same arguments get the same answer at the load and at every run (SPEC §10.2)");
});

test("what a run asks a host is the run's to keep, so the load keeps nothing of 20,000 runs' arguments", () => {
  const evaluation = assertClean(loadOne("$req: { id: #string }\n$fx: { f(x): #int }\nout: $fx.f($req.id)"));
  for (let run = 0; run < 20_000; run++) {
    runField(evaluation, "out", { req: { id: `request ${run}` }, fx: { f: () => run } });
  }
  assert.equal(keptBy(evaluation).memory.constantDataIds.size, 0);
});

test("one function's answer is held to the contract of each oracle that hands it over", () => {
  const roll = () => 3;
  for (const written of ["x: $a.roll(6)\ny: $b.roll(6)", "y: $b.roll(6)\nx: $a.roll(6)"]) {
    const evaluation = loadOne(`$a: { roll(sides): 1..sides }\n$b: { roll(sides): #string }\n${written}`, {
      constants: { a: { roll }, b: { roll } },
    });
    assert.deepEqual(toHost(evaluation.root), { x: 3 }, written);
    assert.deepEqual(messages(evaluation), ["$b.roll: the host's answer does not satisfy `$b` — 3 is not a #string"]);
  }
});

test("one host function handed over twice meets itself", () => {
  const roll = (sides: number) => sides;
  const evaluation = assertClean(loadOne("both: $one & $two\nx: both(6)", { constants: { one: roll, two: roll } }));
  assert.equal(inspect(field(evaluation, "x")), 6);
});

test("a formula that is null at the run crosses to the host as null", () => {
  const evaluation = loadedClean(
    '$flags: { quiet: #bool }\n$log: { write(entry): #string }\nentry: { level: $flags.quiet ? null : "info" }\nout: $log.write(entry)',
  );
  const written: unknown[] = [];
  const write = (entry: unknown) => {
    written.push(entry);
    return "ok";
  };
  assert.equal(inspect(runField(evaluation, "out", { flags: { quiet: true }, log: { write } }).value), "ok");
  assert.deepEqual(written, [{ level: null }]);
});

test("an argument is charged to steps as its export is, so one that shares its parts along every path stops the load", () => {
  let nested = "[1, 2]";
  for (let level = 0; level < 24; level++) nested = `two(${nested})`;
  const fx = { rate: () => 1 };
  const evaluation = promptly("the argument", 2_000, () =>
    loadOne(`$fx: { rate(x): #int }\ntwo(x): [x, x]\ny: $fx.rate(${nested})`, { constants: { fx } }),
  );
  assert.deepEqual(codes(evaluation), ["budget-steps"]);
});

test("a call of more arguments than this host's stack can pass is budget-depth, and the host is not asked", () => {
  // How many arguments a call can pass is the platform's (SPEC §14, item 11).
  let given = 0;
  const fx = {
    rate: (...numbers: number[]) => {
      given = numbers.length;
      return 1;
    },
  };
  const calling = (count: number) =>
    loadOne(`y: $fx.rate(${Array.from({ length: count }, () => "1").join(", ")})`, { constants: { fx } });
  assert.deepEqual(toHost(assertClean(calling(50_000)).root), { y: 1 });
  assert.equal(given, 50_000);
  given = 0;
  const past = calling(150_000);
  assert.deepEqual(
    verify(past).map(({ code, message }) => [code, message]),
    [["budget-depth", "the load nests deeper than this host's stack allows"]],
  );
  assert.equal(given, 0);
});

test("a sequence crosses with its order, so two that differ only in order are asked for apart", () => {
  const first = (sequence: Record<string, unknown>) => Object.keys(sequence)[0];
  const evaluation = assertClean(
    loadOne("$fx: { first(s): #string }\nx: $fx.first([ a: 1, b: 2 ])\ny: $fx.first([ b: 2, a: 1 ])", {
      constants: { fx: { first } },
    }),
  );
  assert.deepEqual(toHost(evaluation.root), { x: "a", y: "b" });
});

test("a host's function meets a contract's `#function`, and its calls are answered", () => {
  const evaluation = loadedClean("$tools: { twice: #function }\nfour: $tools.twice(2)");
  const twice = (x: number) => x * 2;
  assert.equal(inspect(runField(evaluation, "four", { tools: { twice } }).value), 4);
});
