/** Bundles that use one bundle, each loaded over one load of it: what each writes is its own, what reads that at any
 *  remove is read again, and the rest is the used bundle's value itself, read once. Each is the load of both. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeDefinitions,
  type Evaluation,
  type Fragment,
  formatError,
  load,
  type StructValue,
  toHost,
  type Value,
  verify,
} from "../src/index.ts";

const SHELF: Record<string, Fragment[]> = {
  calendar: [
    {
      name: "rule",
      source: [
        'name: { icon: "📅", full: "Calendar" }',
        "rule: { leapAfter: 0 }",
        "leap(y): y % 4 == 0 && y > rule.leapAfter",
        "#month: { days: 31, title: monthTitle }",
        'monthTitle: "month"',
        "year: { days: leap(2024) ? 366 : 365, month: [january: #month, april: #month & { days = 30 }] }",
        "day: {",
        '  title: "day"',
        "  hour: { minute: { each: 60, extent: 1 } }",
        "  dawn: { at: math.max(5, 6) }",
        "}",
        "week: { days: 7 }",
      ].join("\n"),
    },
    { name: "locale/en", source: 'day: { hour: { name: "hour" } }' },
  ],
};
const imports = (bundle: string) => SHELF[bundle] ?? null;

/** A load of what uses `calendar`, over which each bundle that uses it is loaded. */
const used = (): Evaluation => load([{ name: "uses", source: "use calendar" }], { imports });

const ERA: Fragment[] = [
  {
    name: "era",
    source: ["use calendar", 'name: { icon = "🎌" }', 'day: { title = "era day" }', "eraOf(y): y - 2018"].join("\n"),
  },
];
const JULIAN: Fragment[] = [{ name: "julian", source: ["use calendar", "rule = { leapAfter: 3000 }"].join("\n") }];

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

/** `own` over `base`, held to `own` loaded alone, which imports the bundle it uses. */
function heldToAlone(own: Fragment[], base: Evaluation): Evaluation {
  const over = load(own, { imports, base });
  const alone = load(own, { imports });
  assert.deepEqual(said(over), said(alone));
  assert.ok(
    over.budget.stepsTaken < alone.budget.stepsTaken,
    `${over.budget.stepsTaken} over, ${alone.budget.stepsTaken} alone`,
  );
  return over;
}

const at = (value: Value, ...path: string[]): Value | undefined => {
  let here: Value | undefined = value;
  for (const key of path) here = (here as StructValue | undefined)?.fields.get(key)?.value;
  return here;
};

test("a bundle that uses another, over a load of it, is the bundle loaded alone", () => {
  const base = used();
  heldToAlone(ERA, base);
  heldToAlone(JULIAN, base);
});

test("what it does not write, nor reads what it writes, is the used bundle's own value", () => {
  const base = used();
  const era = heldToAlone(ERA, base);
  const julian = heldToAlone(JULIAN, base);
  for (const name of ["week", "year", "rule"]) assert.ok(at(era.root, name) === at(base.root, name), name);
  assert.ok(rootOf(era).definitions?.get("month") === rootOf(base).definitions?.get("month"), "the same");
  for (const name of ["week", "day", "name"]) assert.ok(at(julian.root, name) === at(base.root, name), name);
  assert.ok(at(era.root, "day") !== at(base.root, "day"), "another");
  assert.ok(at(era.root, "name") !== at(base.root, "name"), "another");
});

test("a field it writes holds the used bundle's own value of each field inside it that it does not write and that reads no name", () => {
  const base = used();
  const era = heldToAlone(ERA, base);
  assert.ok(at(era.root, "day", "hour") === at(base.root, "day", "hour"), "hour");
  assert.ok(at(era.root, "day", "title") !== at(base.root, "day", "title"), "another");
  const reaching: Fragment[] = [
    { name: "reach", source: 'use calendar\nday: { title = "reach", hour: { label: title } }\nx: day.hour' },
  ];
  const reach = heldToAlone(reaching, base);
  assert.ok(at(reach.root, "day", "hour") !== at(base.root, "day", "hour"), "another");
  assert.ok(at(reach.root, "day", "hour", "minute") === at(base.root, "day", "hour", "minute"), "the same");
});

test("a default the used bundle leaves is the importer's to decide, inside a field it writes too", () => {
  const shelf: Record<string, Fragment[]> = {
    modes: [{ name: "m", source: 'day: { title: "d", hour: { mode: *"a" | "b", other: *1 | 2 } }' }],
  };
  const from = (bundle: string) => shelf[bundle] ?? null;
  const base = load([{ name: "uses", source: "use modes" }], { imports: from });
  for (const source of [
    'use modes\nday: { title = "e" }\nx: day.hour & { mode: "b" }',
    'use modes\nday: { title = "e", hour: { mode: "b" } }',
    "use modes\ny: day.hour.other + 1\nz: day & { hour: { other: 2 } }",
  ]) {
    const own: Fragment[] = [{ name: "own", source }];
    assert.deepEqual(said(load(own, { imports: from, base })), said(load(own, { imports: from })), source);
  }
});

test("a field it writes, whose parts and their parts a key rule claims, is read in fewer steps than alone", () => {
  const shelf: Record<string, Fragment[]> = {
    lunar: [
      {
        name: "rule",
        source: [
          "#node: { extent?: { nth?: 1..30 }, name?: { full?: #string }, title?: #string, pattern`[a-z][a-z0-9]*`: #part }",
          "#part: (*#node | [ pattern`[a-z][a-z0-9]*`: #node ])",
          "#date: #node & { extent: { nth: *2 | 1..2 } }",
          '#month: #node & { extent: { nth: *30 | 29..30 }, date: [ for d in 1..10 { ("d${d}"): #date & { name: { full: "day ${d}" } } } ] }',
          'year: #node & { title: "y", month: [ m1: #month, m2: #month, m3: #month ] }',
        ].join("\n"),
      },
    ],
  };
  const from = (bundle: string) => shelf[bundle] ?? null;
  const base = load([{ name: "uses", source: "use lunar" }], { imports: from });
  const own: Fragment[] = [{ name: "own", source: 'use lunar\nyear: { title = "era" }' }];
  const over = load(own, { imports: from, base });
  const alone = load(own, { imports: from });
  assert.deepEqual(said(over), said(alone));
  assert.ok(
    over.budget.stepsTaken < alone.budget.stepsTaken,
    `${over.budget.stepsTaken} over, ${alone.budget.stepsTaken} alone`,
  );
});

test("what reads what it writes, at any remove, is its own, and says what its own text makes it", () => {
  const base = used();
  const julian = heldToAlone(JULIAN, base);
  for (const name of ["rule", "leap", "year"])
    assert.ok(rootOf(julian).fields.get(name) !== rootOf(base).fields.get(name), name);
  assert.equal((toHost(julian.root) as { year: { days: number } }).year.days, 365);
  assert.equal((toHost(base.root) as { year: { days: number } }).year.days, 366);
});

test("two bundles that use one hold its values alike, and the load of it is as it was", () => {
  const base = used();
  const was = JSON.stringify(said(base));
  const other: Fragment[] = [{ name: "other", source: 'use calendar\nname: { full = "Other" }' }];
  const one = heldToAlone(ERA, base);
  const two = heldToAlone(other, base);
  assert.ok(at(one.root, "week") === at(two.root, "week"), "the same");
  assert.ok(at(one.root, "year") === at(two.root, "year"), "the same");
  assert.equal(JSON.stringify(said(base)), was);
});
