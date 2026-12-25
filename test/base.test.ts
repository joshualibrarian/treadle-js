/** A load over a base, treadle-js's own: the load of both, its value and errors alike, the base's fragments read, bound
 *  and judged once, at the base's own load, and what that spent spent there (what a step is, SPEC §11 leaves to each
 *  implementation). */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeDefinitions,
  type Evaluation,
  type Fragment,
  formatError,
  type LoadOptions,
  load,
  type StructValue,
  toHost,
  verify,
} from "../src/index.ts";
import { keptBy } from "../src/treadle.ts";

const GRAMMAR: Fragment[] = [
  {
    name: "schema",
    source: [
      "#node: { name?: #string, serves?: #int & 1..12, parts?: [...#node], _: #node }",
      "#slug: pattern`[a-z][a-z-]*`",
      "#menu: { (#slug): #node }",
      "#rect: { width: #int, height: #int }",
      "#order: { framed?: #bool, frame?: _, ?framed: { frame: #rect } }",
      "twice(x): x * 2",
      'lapse: { becomes: "missed" }',
      "$site: { n: #int }",
      "~stretch: { beat: 1, stave: 4beat }",
    ].join("\n"),
  },
];
const SHELF: Record<string, Fragment[]> = { sides: [{ source: "salad: #node & { serves: 2 }" }] };
const imports = (bundle: string) => SHELF[bundle] ?? null;

/** A load's root, which is a struct. */
const rootOf = ({ root }: Evaluation): StructValue => {
  assert.equal(root.kind, "struct");
  return root as StructValue;
};

const said = (evaluation: Evaluation) => ({
  root: toHost(evaluation.root),
  errors: verify(evaluation).map(formatError),
  definitions: [...describeDefinitions(evaluation).keys()],
});

/** `own` over a base of `GRAMMAR`, held to the load of both: built over it, spending less, or (`over: false`) the load of
 *  both, spending as much. */
function heldToBoth(
  own: Fragment[],
  options: LoadOptions = {},
  { base = load(GRAMMAR, { imports }), over: built = true } = {},
): Evaluation {
  const over = load(own, { imports, ...options, base });
  const both = load([...GRAMMAR, ...own], { imports, ...options });
  assert.deepEqual(said(over), said(both));
  const steps = `${over.budget.stepsTaken} steps over the base, ${both.budget.stepsTaken} for both`;
  assert.ok(
    built ? over.budget.stepsTaken < both.budget.stepsTaken : over.budget.stepsTaken === both.budget.stepsTaken,
    steps,
  );
  return over;
}

const DISH: Fragment = {
  name: "dish",
  source: [
    "use sides",
    'pancakes: #node & { name: "Pancakes", serves: twice(2), parts: [{ name: "batter" }] }',
    "menu: #menu & { breakfast: pancakes }",
    "rest: 2stave",
    "guests: $site.n",
  ].join("\n"),
};

test("a load over a base is the load of both: its value, errors and definitions", () => {
  heldToBoth([DISH], { constants: { site: { n: 3 } } });
});

test("what it says wrong is said as the load of both says it", () => {
  heldToBoth([
    { name: "dish", source: "pancakes: #node & { serves: 20, sevres: 2 }\nmenu: #menu & { Breakfast: {} }" },
  ]);
});

test("a constant is held to the contract the base declares", () => {
  heldToBoth([DISH], { constants: { site: { n: "three" } } });
});

test("it spends the same however often, and after whatever, it is loaded over the base", () => {
  const base = load(GRAMMAR, { imports });
  const other: Fragment = { name: "dish", source: 'brunch: #menu & { eggs: { name: "Eggs" } }' };
  const steps = [DISH, other, DISH, other, DISH].map(
    (dish) => load([dish], { imports, constants: { site: { n: 3 } }, base }).budget.stepsTaken,
  );
  assert.deepEqual([steps[0], steps[2], steps[4]], [steps[0], steps[0], steps[0]], `${steps.join(", ")}`);
});

test("a load with the standard library ahead is built over the library's own load, read once", () => {
  const bool = (source: string) => rootOf(load([{ source }])).definitions?.get("bool");
  assert.ok(bool("a: #bool & true") === bool("b: 3km"));
  assert.ok(bool("~length: { league: 1 }\na: 1league") !== bool("b: 3km"));
});

test("a contract the load writes reads no claim of the base, as in the load of both", () => {
  const over = heldToBoth([{ name: "dish", source: "$fx: { n: 1..twice(lapse) }" }]);
  assert.deepEqual(
    verify(over).map(({ code }) => code),
    ["unknown-name"],
  );
});

test("a requirement the base writes is applied by the load that arms it, and the base spends nothing for it", () => {
  const base = load(GRAMMAR, { imports });
  const order = (width: string): Fragment[] => [
    { name: "dish", source: `x: #order & { framed: true, frame: { width: ${width}, height: 2 } }` },
  ];
  heldToBoth(order('"wide"'), {}, { base });
  const { budget, errors } = keptBy(base).evaluator;
  const spent = [budget.stepsTaken, errors.length];
  for (const width of ["3", '"wide"', "4"]) heldToBoth(order(width), {}, { base });
  assert.deepEqual([budget.stepsTaken, errors.length], spent);
});

test("where it writes a root name the base writes, that name and what reads it are read again, and the rest is the base's", () => {
  const base = load(GRAMMAR, { imports });
  const was = JSON.stringify(said(base));
  const over = heldToBoth(
    [{ name: "dish", source: 'lapse: { becomes: "kept" }\ntwice(x) = x * 3\nthrice: twice(1)' }],
    {},
    { base },
  );
  assert.ok(rootOf(over).fields.get("lapse") !== rootOf(base).fields.get("lapse"), "another");
  const reshaped = heldToBoth(
    [{ name: "dish", source: '#node: { colour?: #string }\nleaf: #node & { colour: "red" }' }],
    {},
    { base },
  );
  for (const name of ["node", "menu"])
    assert.ok(rootOf(reshaped).definitions?.get(name) !== rootOf(base).definitions?.get(name), "another");
  for (const name of ["slug", "rect"])
    assert.ok(rootOf(reshaped).definitions?.get(name) === rootOf(base).definitions?.get(name), "the same");
  assert.ok(rootOf(reshaped).fields.get("lapse") === rootOf(base).fields.get("lapse"), "the same");
  assert.equal(JSON.stringify(said(base)), was);
});

test("where it writes a contract, an axis or a fragment's name the base writes, a key rule or a requirement at the root, or a root name the base writes by a comprehension, it is the load of both", () => {
  const base = load(GRAMMAR, { imports });
  const was = JSON.stringify(said(base));
  for (const source of [
    "$site: { m?: #int }",
    "~stretch: { beat: 1 }",
    'for k in ["lapse"] { (k): { at: 1 } }',
    "_: #node",
    "?gift: { lapse: { becomes: #string } }\ngift?: #bool",
  ]) {
    heldToBoth([{ name: "dish", source }], {}, { base, over: false });
  }
  heldToBoth([{ name: "schema", source: "mine: 1" }], {}, { base, over: false });
  assert.equal(JSON.stringify(said(base)), was);
});

test("a base that said an error is no base, nor one handed constants other than the load's", () => {
  const broken: Fragment[] = [{ name: "schema", source: '#node: { serves: #int }\noops: #node & { serves: "many" }' }];
  const own: Fragment[] = [{ name: "dish", source: "pancakes: #node & { serves: 4 }" }];
  assert.deepEqual(said(load(own, { base: load(broken) })), said(load([...broken, ...own])));
  const handed = load(GRAMMAR, { imports, constants: { site: { n: 1 } } });
  assert.deepEqual(said(load(own, { imports, base: handed })), said(load([...GRAMMAR, ...own], { imports })));
});

test("a base that reads an oracle is a base for loads that answer it alike, and for no other", () => {
  const reads: Fragment[] = [{ name: "schema", source: "$site: { n: #int }\nguests: $site.n" }];
  const own: Fragment[] = [{ name: "dish", source: "dinner: guests + 1" }];
  const constants = { site: { n: 3 } };
  const over = load(own, { constants, base: load(reads) });
  const both = load([...reads, ...own], { constants });
  assert.deepEqual(said(over), said(both));
  assert.equal(over.budget.stepsTaken, both.budget.stepsTaken);
  const alike = load(own, { constants: { ...constants }, base: load(reads, { constants }) });
  assert.deepEqual(said(alike), said(both));
  assert.ok(alike.budget.stepsTaken < both.budget.stepsTaken);
});

test("a base that reads the device is no base: each load over it answers it from its own", () => {
  const reads: Fragment[] = [{ name: "schema", source: "weekend: $device.region.weekend" }];
  const own: Fragment[] = [{ name: "dish", source: "x: 1" }];
  const constants = { device: { locale: "he-IL" } };
  const over = load(own, { constants, base: load(reads) });
  assert.deepEqual(said(over), said(load([...reads, ...own], { constants })));
  assert.deepEqual((toHost(over.root) as { weekend: number[] }).weekend, [5, 6]);
});

test("a load that reads the base's fragments otherwise than the base's own load did is the load of both", () => {
  const host = load([{ source: "~money: { usd: 1 }" }], { standardLibrary: false }).declarations;
  const own: Fragment[] = [{ name: "dish", source: "rest: 2stave\nprice: 3usd\nwait: 5min" }];
  heldToBoth(own, { declarations: host }, { over: false });
  heldToBoth(own, { declarations: host }, { base: load(GRAMMAR, { imports, declarations: host }) });
  const plain: Fragment[] = [{ name: "schema", source: "a: 1" }];
  const bare = load(plain, { standardLibrary: false });
  assert.deepEqual(said(load(own, { base: bare })), said(load([...plain, ...own])));
  const using: Fragment[] = [{ name: "schema", source: "use sides\na: 1" }];
  const withImports = load(using, { imports });
  assert.deepEqual(said(load(own, { base: withImports })), said(load([...using, ...own])));
});

test("a base that is found to be none stays none, and every load over it spends alike", () => {
  const order: Fragment[] = [
    {
      name: "schema",
      source:
        '#order: { gift?: #bool, wrapping?: { paper?: #string, lining?: #string }, ?gift: { wrapping: { lining: paper } } }\nada: #order & { gift: true, wrapping: { paper: "gold" } }',
    },
  ];
  const base = load(order);
  const spent = [1, 2, 3].map(() => load([{ name: "dish", source: "z: 1" }], { base }).budget.stepsTaken);
  assert.deepEqual(spent, [spent[0], spent[0], spent[0]]);
});

test("what the load imports is placed ahead of the base, as in the load of both", () => {
  const over = heldToBoth([DISH], { constants: { site: { n: 3 } } });
  assert.deepEqual(Object.keys(toHost(over.root) as object).slice(0, 2), ["salad", "lapse"]);
});
