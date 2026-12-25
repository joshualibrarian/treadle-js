/** Plain data handed in as a treadle value (SPEC §12.6): a constant, a run's answer, and `fromHost`. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { hostValue } from "../src/import.ts";
import {
  exact,
  fromHost,
  inspect,
  instant,
  type LoadOptions,
  quantity,
  type TreadleError,
  toHost,
  type Value,
  verify,
} from "../src/index.ts";
import { isMadeByTreadle } from "../src/value.ts";
import {
  assertClean,
  codes,
  field,
  find,
  loadedClean,
  loadOf,
  loadOne,
  messages,
  ORDER,
  ofKind,
  runField,
  single,
} from "./support.ts";

test("a host value comes in as it says it is", () => {
  assert.equal(fromHost(new Date(1_000)).kind, "instant");
  assert.equal(fromHost(null).kind, "null");
  assert.equal(fromHost([1, 2]).kind, "list");
  for (const struct of [
    { b: 1, a: 2 },
    new Map([
      ["b", 1],
      ["a", 2],
    ]),
  ]) {
    assert.deepEqual([...ofKind(fromHost(struct), "struct").fields.keys()], ["b", "a"], "a struct keeps its order");
  }
  const evaluation = loadedClean(
    `${ORDER}$mine: { n: #number }\ng: $order.guests\nt: $order.oven.temp / 2\nu: $mine.n / 2`,
  );
  const answers = { order: { guests: 4096, kitchen: "main", oven: { temp: 51 } }, mine: { n: 51 } };
  const guests = runField(evaluation, "g", answers);
  assert.deepEqual(guests.errors, []);
  assert.deepEqual(ofKind(guests.value, "number").exact, { numerator: 4096n, denominator: 1n }, "the exact integer");
  assert.equal(
    inspect(runField(evaluation, "t", answers).value),
    25.5,
    "a whole number is exact unless its contract asks for #float, and under #float a float",
  );
  assert.equal(inspect(runField(evaluation, "u", answers).value), "51/2", "under #number, exact");
  assert.deepEqual(
    messages(runField(evaluation, "g", { order: { guests: 1.5, kitchen: "main" } })),
    ["$order.guests: the host's answer does not satisfy `$order` — 1.5 is not an #int"],
    "a fraction is a float, and no #int",
  );
  assert.deepEqual(
    fromHost(2n ** 70n),
    { kind: "number", value: 2 ** 70, exact: { numerator: 2n ** 70n, denominator: 1n } },
    "a bigint is an exact #int",
  );
});

test("a host may hand over treadle values, held to the same rules as any answer", () => {
  const handed = (contract: string, value: unknown) =>
    loadOf([["main", `$s: { t: ${contract} }\na: $s.t`]], { standardLibrary: true, constants: { s: { t: value } } });
  assert.deepEqual(toHost(assertClean(handed("#instant", instant(1_000))).root), { a: 1_000 });
  assert.deepEqual(
    messages(handed("#instant", instant(9e15))),
    [
      "$s.t: the host's instant, 9000000000000000 ms, is past the instants treadle holds, ±8,640,000,000,000,000 ms from the epoch",
    ],
    "an instant past the range",
  );
  assert.deepEqual(
    messages(handed("#instant", instant(1_767_225_600_000.5))),
    ["$s.t: the host's instant, 1767225600000.5 ms, is not a whole number of milliseconds"],
    "a fractional instant has no treadle meaning",
  );
  assert.deepEqual(messages(handed("~duration", quantity(90, "zz"))), [
    "$s.t: no measure declares `zz` — add `zz: …` to a measure",
  ]);
  assert.deepEqual(
    messages(handed("~duration", quantity(Number.NaN, "s"))),
    ["$s.t: the host's answer NaN is not finite, and treadle has no infinity or NaN"],
    "a quantity is finite",
  );
});

test("every value a load gives is read as itself where the host hands it back, a field only its shapes give a claim included", () => {
  const evaluation = loadedClean(
    "#herb: { leaf: #string }\n#spice: { grind?: #string }\n#dish: { topping?: { garnish?: (#herb | #spice) } }\n" +
      '#soup: #dish & { topping: { garnish: { grind: "fine" } } }\nbowl: #soup & {}',
  );
  for (const path of ["bowl", "bowl.topping", "bowl.topping.garnish"]) {
    const given = field(evaluation, path);
    assert.ok(isMadeByTreadle(given), path);
    assert.equal(fromHost(given), given, path);
  }
});

test("a host's plain data with a field called kind is data, never a treadle value", () => {
  const read = (data: unknown, contract = "_") =>
    loadOf([["main", `$s: ${contract}\na: $s`]], { standardLibrary: true, constants: { s: data } });
  assert.deepEqual(
    toHost(assertClean(read({ kind: "string", value: "hello" }, "{ kind: #string, value: #string }")).root),
    {
      a: { kind: "string", value: "hello" },
    },
  );
  assert.deepEqual(toHost(assertClean(read({ kind: "null" })).root), { a: { kind: "null" } });
  assert.deepEqual(toHost(assertClean(read({ kind: "type", name: "banana" })).root), {
    a: { kind: "type", name: "banana" },
  });
  assert.deepEqual(toHost(assertClean(read(JSON.parse('{ "kind": "disjunction", "parts": [1, 2] }'))).root), {
    a: { kind: "disjunction", parts: [1, 2] },
  });
  assert.deepEqual(toHost(assertClean(read({ kind: "struct", fields: new Map(), role: "claim" })).root), {
    a: { kind: "struct", fields: {}, role: "claim" },
  });
});

test("a host value treadle cannot hold is said where it is read, never dropped, and undefined is absence", () => {
  const said: string[] = [];
  const value = hostValue(
    { f: () => 1, s: Symbol("s"), n: NaN, gone: undefined, kept: 1 },
    { onRefusal: ({ reason }) => said.push(reason) },
  );
  assert.deepEqual(
    [...ofKind(value, "struct").fields.keys()],
    ["f", "s", "n", "kept"],
    "an undefined property is left out",
  );
  assert.deepEqual(said, [], "a field is judged when it is read (SPEC §12.6)");
  const host = { h: { f: () => 1, s: Symbol("s"), n: NaN, kept: 1 } };
  const read = loadOne("a: $h.f()\nb: $h.s\nc: $h.n\nd: $h.kept", { standardLibrary: true, constants: host });
  assert.deepEqual(
    messages(read),
    [
      "$h.s: the host's answer, a symbol, has no treadle meaning",
      "$h.n: the host's answer NaN is not finite, and treadle has no infinity or NaN",
    ],
    "a function is the host's to answer calls of",
  );
  assert.equal(inspect(field(read, "a")), 1);
  assertClean(loadOne("d: $h.kept", { standardLibrary: true, constants: host }));
  const evaluation = assertClean(
    loadOne("$h: { n: #int }\nt: $h.n", { standardLibrary: true, constants: { h: { n: 1 }, skipped: undefined } }),
  );
  assert.equal(find(evaluation, "skipped"), undefined);
});

/** Why `fromHost` gave ⊥: the error its ⊥ holds, with no place. */
function refusalOf(value: Value): TreadleError {
  const { error } = ofKind(value, "bottom");
  assert.ok(error && error.span.line === 0, "a ⊥ fromHost gives says why, at no place");
  return error;
}

/** What a load of `x: c` says, with the host's `c`. */
const readingConstant = (constant: unknown, options: LoadOptions = {}) =>
  loadOf([["main", "x: $c"]], { constants: { c: constant }, ...options });

test("host data nested past the depth budget is ⊥, never a stack overflow", () => {
  let nested: unknown = 1;
  for (let level = 0; level < 5_000; level++) nested = level % 2 ? [nested] : { a: nested };
  const evaluation = readingConstant(nested);
  assert.deepEqual(codes(evaluation), ["budget-depth"]);
  assert.equal(evaluation.root.kind, "bottom");
  assert.equal(refusalOf(fromHost(nested)).code, "budget-depth");
  assert.equal(fromHost(nested, { budgets: { depth: 10_000 } }).kind, "list", "within a host's raised depth");
});

test("a host integer is held to the number budget, whatever type carries it", () => {
  assert.deepEqual(codes(readingConstant(2n ** 100_000n)), ["budget-number-bits"]);
  assert.equal(refusalOf(fromHost(2n ** 100_000n)).code, "budget-number-bits");
  const within32Bits = { budgets: { numberBits: 32 } };
  assert.deepEqual(codes(readingConstant(2 ** 40, within32Bits)), ["budget-number-bits"]);
  assert.deepEqual(codes(readingConstant(2n ** 40n, within32Bits)), ["budget-number-bits"]);
  assert.deepEqual(toHost(assertClean(readingConstant(2 ** 20, within32Bits)).root), { x: 2 ** 20 });
  assert.deepEqual(
    [refusalOf(fromHost(2 ** 40, within32Bits)).message, toHost(fromHost(2 ** 20, within32Bits))],
    ["the host's number 1099511627776 is past the number budget of 32 bits", 2 ** 20],
  );
});

test("a quantity a host builds is ⊥ holding why where its number or its unit's spelling has no treadle meaning", () => {
  assert.deepEqual(toHost(quantity(90, "km/h")), { value: 90, unit: "km/h" });
  assert.deepEqual(
    [Number.NaN, Number.POSITIVE_INFINITY].map((number) => [
      refusalOf(quantity(number, "h")).code,
      toHost(quantity(number, "h")),
    ]),
    [
      ["type-mismatch", undefined],
      ["type-mismatch", undefined],
    ],
  );
  assert.equal(refusalOf(quantity(2n ** 5_000n, "h")).code, "budget-number-bits");
  const unspelt = refusalOf(quantity(1, "kg/m/s"));
  assert.deepEqual(
    [unspelt.code, unspelt.message],
    ["unknown-unit", "`kg/m/s` is no unit's spelling — write it as a quantity does, as `km/h` or `m/s²`"],
  );
});

test("an exact number a host builds is in lowest terms, out of range for a zero denominator, and held to the number budget", () => {
  assert.deepEqual(
    [exact(2n, 4n), exact(6n, -4n), exact(4n, 2n)].map((number) => toHost(number)),
    ["1/2", "-3/2", 2],
  );
  assert.equal(inspect(exact(1n, 3n)), "1/3");
  const byZero = refusalOf(exact(1n, 0n));
  assert.deepEqual([byZero.code, byZero.message], ["out-of-range", "division by zero"]);
  assert.equal(refusalOf(exact(2n ** 5_000n, 3n)).code, "budget-number-bits");
  assert.deepEqual(toHost(assertClean(readingConstant(exact(1n, 3n))).root), { x: "1/3" });
});

test("a Map with string keys is a struct in its insertion order", () => {
  const map = new Map([
    ["b", 1],
    ["a", 2],
  ]);
  assert.deepEqual(Object.keys(toHost(field(assertClean(readingConstant(map)), "x")) as object), ["b", "a"]);
});

test("a host map with a key that is no string is no struct", () => {
  assert.deepEqual(
    verify(readingConstant(new Map([[1, 1]]))).map(({ code, message }) => [code, message]),
    [["type-mismatch", "$c: the host's answer, a Map, holds a key that is not a string"]],
  );
  for (const map of [
    new Map([[1, 1]]),
    new Map<unknown, number>([
      ["a", 1],
      [Symbol("b"), 2],
    ]),
  ]) {
    const refusal = refusalOf(fromHost(map));
    assert.deepEqual(
      [refusal.code, refusal.message],
      ["type-mismatch", "the host's answer, a Map, holds a key that is not a string"],
    );
  }
});

test("a plain object, one with no prototype and a Date cross", () => {
  assert.deepEqual(toHost(assertClean(readingConstant(Object.assign(Object.create(null), { a: 1 }))).root), {
    x: { a: 1 },
  });
  assert.deepEqual(toHost(assertClean(readingConstant(new Date(1_000))).root), { x: 1_000 });
});

test("what has no treadle meaning, and a structure holding itself, are ⊥, never a hang", () => {
  class Thing {
    a = 1;
  }
  for (const [kind, data] of [
    ["a RegExp", /a/],
    ["a Uint8Array", new Uint8Array([7, 8])],
    ["a Thing", new Thing()],
  ] as const) {
    assert.deepEqual(
      verify(readingConstant(data)).map(({ code, message }) => [code, message]),
      [["type-mismatch", `$c: the host's answer, ${kind}, has no treadle meaning`]],
    );
    assert.equal(refusalOf(fromHost(data)).message, `the host's answer, ${kind}, has no treadle meaning`);
  }
  const loop: Record<string, unknown> = { n: 1 };
  loop.self = loop;
  const said: string[] = [];
  const value = hostValue(loop, { onRefusal: ({ reason }) => said.push(reason) });
  assert.equal(value.kind, "struct");
  assert.deepEqual(said, [], "the field that holds it is judged when it is read (SPEC §12.6)");
  assert.deepEqual(messages(loadOne("a: $c.self", { standardLibrary: true, constants: { c: loop } })), [
    "$c.self: the host's answer contains itself",
  ]);
});

test("only an ordered collection is a list, so a set has no treadle meaning", () => {
  assert.deepEqual(
    verify(readingConstant(new Set([1, 2]))).map(({ code, message }) => [code, message]),
    [["type-mismatch", "$c: the host's answer, a set, has no treadle meaning"]],
  );
  assert.equal(refusalOf(fromHost(new Set([1]))).message, "the host's answer, a set, has no treadle meaning");
  assert.equal(fromHost([1, 2]).kind, "list");
});

test("a host string holding a lone surrogate has no treadle meaning", () => {
  assert.deepEqual(
    verify(readingConstant("a\uD800b")).map(({ code, message }) => [code, message]),
    [["type-mismatch", "$c: the host's string holds a lone surrogate, which no treadle text can write"]],
  );
  assert.equal(
    refusalOf(fromHost("a\uD800b")).message,
    "the host's string holds a lone surrogate, which no treadle text can write",
  );
  assert.deepEqual(toHost(assertClean(readingConstant("a\u{1F600}b")).root), { x: "a\u{1F600}b" });
});

test("a host number that is not finite has no treadle meaning", () => {
  for (const number of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.deepEqual(codes(readingConstant(number)), ["type-mismatch"], String(number));
    assert.deepEqual(codes(readingConstant(quantity(number, "m"))), ["type-mismatch"], `${number}m`);
    assert.equal(refusalOf(fromHost(number)).code, "type-mismatch", String(number));
  }
});

test("a host quantity's unit is spelt as a quantity writes it, whole, and is read in a measure the bundle declares", () => {
  const read = (unit: string) =>
    loadOf([["main", "x: $c"]], { standardLibrary: true, constants: { c: quantity(1, unit) } });
  assert.deepEqual(toHost(assertClean(read("km/h")).root), { x: { value: 1, unit: "km/h" } });
  assert.deepEqual(messages(read("zz")), ["$c: no measure declares `zz` — add `zz: …` to a measure"]);
  for (const unit of ["km//h", "", "s // a comment", "s ", "km / h"]) {
    assert.deepEqual(codes(read(unit)), ["unknown-unit"], `a unit's spelling is the whole text: '${unit}'`);
  }
});

test("a refused datum in a constant is said where it is read, named by its path from the constant", () => {
  const constants = { c: { a: Number.NaN, b: 1 } };
  for (const source of ["x: $c", "x: $c.a"]) {
    const error = single(verify(loadOf([["main", source]], { constants })));
    assert.equal(error.message, "$c.a: the host's answer NaN is not finite, and treadle has no infinity or NaN");
    assert.equal(error.span.column, 4, "at the read");
  }
  const locked = {
    get a(): number {
      throw new Error("the cellar is locked");
    },
  };
  const refused = single(verify(loadOf([["main", "x: $c.a"]], { constants: { c: locked } })));
  assert.deepEqual(
    [refused.code, refused.message, refused.span.column],
    ["host-failure", "$c.a: the host could not answer — the cellar is locked", 4],
  );
});

test("a refused field or item in what fromHost reads is ⊥ holding its error, named by its path", () => {
  const port = ofKind(field(fromHost({ site: { port: Number.NaN } }), "site.port"), "bottom");
  assert.equal(
    port.error?.message,
    "site.port: the host's answer NaN is not finite, and treadle has no infinity or NaN",
  );
  const [item] = ofKind(fromHost([Number.NaN]), "list").items;
  assert.equal(
    ofKind(item, "bottom").error?.message,
    "[0]: the host's answer NaN is not finite, and treadle has no infinity or NaN",
  );
});

test("a refused datum a fromHost value holds is said where a load or a run reads it, named by its path from the constant or answer", () => {
  const notFinite = "the host's answer NaN is not finite, and treadle has no infinity or NaN";
  const site = fromHost({ port: Number.NaN, name: "pantry" });
  const read = loadOf([["main", "x: $c.site.port\ny: $c.site.name"]], { constants: { c: { site } } });
  assert.deepEqual(
    verify(read).map(({ message, span }) => [message, span.column]),
    [[`$c.site.port: ${notFinite}`, 4]],
  );
  assert.deepEqual(toHost(read.root), { y: "pantry" });
  const items = loadOne("x: math.sum($c.items)", {
    standardLibrary: true,
    constants: { c: fromHost({ items: [1, Number.NaN] }) },
  });
  assert.deepEqual(messages(items), [`$c.items[1]: ${notFinite}`]);
  const contract = loadOf([["main", "$c: { site: { port: #int, name: #string } }\nx: $c.site.port"]], {
    constants: { c: { site } },
  });
  assert.deepEqual(
    verify(contract).map(({ message, span }) => [message, span.line]),
    [[`$c.site.port: ${notFinite}`, 1]],
  );
  assert.deepEqual(messages(runField(loadOne("$site: { port: #int }\nx: $site.port + 1"), "x", { site })), [
    `$site.port: ${notFinite}`,
  ]);
  assert.deepEqual(codes(loadOne("x: $c * 1", { constants: { c: exact(2n ** 5000n, 1n) } })), ["budget-number-bits"]);
});

test("an undefined answer is told to leave its name out only where it answers for a name", () => {
  const host = {
    q: {
      get a() {
        return undefined;
      },
    },
    items: [1, undefined],
  };
  const read = loadOne("x: $q.a\ny: $items[1]", { standardLibrary: true, constants: host });
  assert.deepEqual(messages(read), [
    "$q.a: the host's answer is undefined — leave the name out instead",
    "$items[1]: the host's answer is undefined",
  ]);
  assert.equal(refusalOf(fromHost(undefined)).message, "the host's answer is undefined");
});
