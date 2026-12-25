/** The meet, disjunctions and defaults (SPEC §3.2–3.4) as a host sees them, and a host's own meet of a load's values (SPEC §12.6). */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Evaluation,
  formatError,
  fromHost,
  inspect,
  isUnfilled,
  type MeetResult,
  meet,
  takeDefaults,
  toHost,
  unansweredDemands,
  type Value,
  verify,
} from "../src/index.ts";
import { isShape, type StructValue } from "../src/value.ts";
import { cases, loadCase } from "./corpus.ts";
import { DOCUMENTS_DIR } from "./spec.ts";
import { assertClean, codes, field, loadMany, loadOf, loadOne, messages, ofKind, placedOf } from "./support.ts";

/** What a host's meet says, and the demands what it gives leaves unanswered, each as `formatError` writes it. */
const saidBy = (evaluation: Evaluation, met: MeetResult): string[] =>
  [...met.errors, ...unansweredDemands(evaluation, met.value)].map(formatError);

/** The claim at `path` met by the host with the definition `#shape`, each way round: itself, with nothing said and no demand left. */
function assertWrittenAgainst(evaluation: Evaluation, path: string, shape: string): void {
  const claim = field(evaluation, path);
  const definition = field(evaluation, `#${shape}`);
  for (const met of [meet(evaluation, definition, claim), meet(evaluation, claim, definition)]) {
    assert.ok(met.value === claim, `#${shape} & ${path} is ${path}`);
    assert.deepEqual(saidBy(evaluation, met), [], `#${shape} & ${path}`);
  }
}

test("a definition is vocabulary, a claim that names it claims it, and a meet with a claim is a claim", () => {
  const evaluation = loadMany(
    '#dish: { course: "main", colour: #string }\nnamed: #dish\ninstance: #dish & { colour: "red" }',
  );
  assert.equal(ofKind(field(evaluation, "#dish"), "struct").role, "vocabulary");
  // A claim answers what the definition it names demands, and wins the meet's role (SPEC §3.2, §4.3).
  assert.equal(ofKind(field(evaluation, "named"), "struct").role, "claim");
  assert.deepEqual(codes(evaluation), ["missing-required"]);
  assert.equal(ofKind(field(evaluation, "instance"), "struct").role, "claim");
});

test("constraints meet to a constraint, types narrow by the tower, ranges intersect, a type and a range wait together", () => {
  const evaluation = assertClean(loadMany("a: #int & #rational\nb: 10..40 & 20..99\nc: #int & 0..99"));
  assert.equal(inspect(field(evaluation, "a")), "#int");
  assert.equal(inspect(field(evaluation, "b")), "20..40");
  assert.equal(field(evaluation, "c").kind, "conjunction");
  assert.equal(inspect(field(evaluation, "c")), "#int & 0..99");
});

test("a narrowed disjunction keeps its default mark until something reads it", () => {
  const pick = field(assertClean(loadMany('pick: (*"m" | "s" | "x") & ("m" | "s")')), "pick");
  assert.equal(pick.kind, "disjunction");
  assert.equal(inspect(pick), "*m | s");
  assert.equal(inspect(takeDefaults(pick)), "m");
});

test("a host meets two values as the load does, and is told what is wrong in what the meet gives", () => {
  const recipes = assertClean(loadMany("#recipe: { name: #string, serves: 1..12 }"));
  const recipe = field(recipes, "#recipe");
  const pancakes = meet(recipes, recipe, fromHost({ name: "Pancakes", serves: 4 }));
  assert.deepEqual(pancakes.errors, []);
  assert.deepEqual(toHost(pancakes.value), { name: "Pancakes", serves: 4 });
  assert.deepEqual(messages(meet(recipes, recipe, fromHost({ name: "Banquet", serves: 13 }))), [
    "serves: 13 is outside 1..12",
  ]);
  const misspelt = loadMany('#a: { name: #string }\nx: { name: "n", nmae: "m" }');
  const refused = meet(misspelt, field(misspelt, "#a"), field(misspelt, "x"));
  assert.deepEqual(toHost(refused.value), { name: "n" }, "a field the shape refuses is ⊥, and the claim stands");
  assert.deepEqual(placedOf(refused), ["2:17: nmae: its shape has no such field — it admits only `name`"]);
});

test("a host's meet says nothing a load said already", () => {
  // A field a closed shape refused and a claim that holds itself are judged again by the meet, and said no more.
  for (const [source, code] of [
    ["bad: { a: 1 } & { a: 2 }", "conflict"],
    ["#s: { a: #int }\nx: #s & { a: 1, b: 2 }", "field-not-allowed"],
    ["x: { q: x, r: 1 }", "reference-cycle"],
  ] as const) {
    const evaluation = loadOne(source);
    assert.deepEqual(codes(evaluation), [code], source);
    assert.deepEqual(meet(evaluation, evaluation.root, fromHost({ more: 1 })).errors, [], source);
    if (code === "field-not-allowed") {
      assert.deepEqual(meet(evaluation, field(evaluation, "x"), fromHost({ a: 1 })).errors, [], source);
    }
  }
});

test("a host's meet of a loaded value with a shape it was written against is that value, and says nothing", () => {
  const step = "#step: { note?: #string, time?: #int, pattern`[a-z]+`: (#step | #int) }";
  const metAgain = (source: string, written: object): Evaluation => {
    const evaluation = loadOne(source);
    assert.deepEqual(toHost(field(evaluation, "pancakes")), written, source);
    for (const shape of ["step", "recipe"]) assertWrittenAgainst(evaluation, "pancakes", shape);
    return evaluation;
  };
  // A field a later claim adds where a key rule's arms and a literal of the shape meet.
  assertClean(
    metAgain(
      `${step}\n#recipe: #step & { method: { mix: { time: 5 } } }\npancakes: #recipe & { method: { mix: { note: "gently" } } }`,
      { method: { mix: { note: "gently", time: 5 } } },
    ),
  );
  // An edit of what the shape gives, beneath an arm of a list or a struct.
  assertClean(
    metAgain(
      [
        "#note: { text?: #string }",
        "#step: { tip?: { says?: (#note | [...#note]) }, pattern`[a-z]+`: (#step | #int) }",
        '#recipe: #step & { method?: { mix: { tip: { says: { text: "gently" } } } } }',
        'pancakes: #recipe & { method: { mix: { tip = { says: { text: "slowly" } } } } }',
      ].join("\n"),
      { method: { mix: { tip: { says: { text: "slowly" } } } } },
    ),
  );
  // A field the shape gives that reads a name, where a later claim adds a field beside it.
  assertClean(
    metAgain(
      `${step}\ngently: "gently"\n#recipe: #step & { method: { mix: { note: gently } } }\npancakes: #recipe & { time: 5 }`,
      { time: 5, method: { mix: { note: "gently" } } },
    ),
  );
});

test("a host's meet knows a value's shape by the definition it was written against, not by its name", () => {
  const shadowed = assertClean(loadOne('#S: { a: #int }\ninner: { #S: { a: #string }, x: #S & { a: "hi" } }'));
  const inner = field(shadowed, "inner.x");
  for (const met of [
    meet(shadowed, field(shadowed, "inner.#S"), inner),
    meet(shadowed, inner, field(shadowed, "inner.#S")),
  ]) {
    assert.ok(met.value === inner && met.errors.length === 0, "the nested #S it was written against");
  }
  for (const met of [meet(shadowed, field(shadowed, "#S"), inner), meet(shadowed, inner, field(shadowed, "#S"))]) {
    assert.deepEqual(codes(met), ["type-mismatch"], "the root's #S, which the nested one shadows");
  }
  const written = assertClean(loadOne("#S: { a: #int }\nx: #S & { a: 1 }"));
  const another = assertClean(loadOne("#S: { a: #string }"));
  for (const met of [
    meet(another, field(another, "#S"), field(written, "x")),
    meet(another, field(written, "x"), field(another, "#S")),
  ]) {
    assert.deepEqual(codes(met), ["type-mismatch"], "another load's #S");
  }
});

test("a claim that holds itself, met with its shape, is itself", () => {
  const ring = loadOne("#r: { q: _ }\nx: #r & { q: x }");
  assert.deepEqual(codes(ring), ["reference-cycle"]);
  assertWrittenAgainst(ring, "x", "r");
});

test("a field a conditional requirement gives stays, met with the shape again", () => {
  const order = assertClean(
    loadOf(
      [
        [
          "main",
          '#order: { gift?: #bool, wrapping?: { paper?: #string, lining?: #string },\n?gift: { wrapping: { lining: paper } } }\nada: #order & { gift: true, wrapping: { paper: "gold" } }',
        ],
      ],
      { standardLibrary: true },
    ),
  );
  assert.deepEqual(toHost(field(order, "ada")), { gift: true, wrapping: { paper: "gold", lining: "gold" } });
  assertWrittenAgainst(order, "ada", "order");
});

test("an arm the load dropped stays dropped, met with the shape again", () => {
  const badge = assertClean(
    loadOne(
      '#circle: { radius: #int, label?: #string }\n#tag: { label?: #string, colour?: #string }\n#badge: { face?: #circle | #tag }\ny: #badge & { face: { label: "b" } }',
    ),
  );
  assertWrittenAgainst(badge, "y", "badge");
});

test("a read of a claim's disjunction reads the arm the load keeps: an arm that leaves a demand unanswered drops before the default decides", () => {
  const read = assertClean(
    loadOne(
      [
        "#a: { n: { m: #int } }",
        "#mb: { heat: { level: #int }, spoons: #int }",
        '#hot: { heat: { note: "hot" }, spoons: 1 }',
        "#plain: { heat: { level: 0 }, spoons: 0 }",
        "x: (*#a | { n: { m: 2 } }) & {}",
        "t: x.n",
        "u: (*{ q: #a & {} } | { q: { n: { m: 3 } } }) & {}",
        "v: u.q.n",
        "y: (*(#mb & #hot) | #plain) & {}",
        "w: y.spoons + 1",
        "z: (#mb | #hot) & (*#hot | #plain) & {}",
        "s: z.heat & { k: 5 }",
      ].join("\n"),
    ),
  );
  assert.deepEqual(toHost(read.root), {
    x: { n: { m: 2 } },
    t: { m: 2 },
    u: { q: { n: { m: 3 } } },
    v: { m: 3 },
    y: { heat: { level: 0 }, spoons: 0 },
    w: 1,
    z: { heat: { note: "hot" }, spoons: 1 },
    s: { note: "hot", k: 5 },
  });
});

test("a claim the load decided stays as it is, met with a disjunction it chose an arm of", () => {
  const chosen = assertClean(
    loadOne(
      "#a: { a: #int }\n#b: { b: #int }\n#ab: { a: #int, b: #int }\n#x: #a | #b\n#y: #a | #ab\nleft: (#x & #y) & { a: 1, b: 2 }",
    ),
  );
  const left = field(chosen, "left");
  for (const shape of ["#x", "#y"]) {
    for (const met of [meet(chosen, field(chosen, shape), left), meet(chosen, left, field(chosen, shape))]) {
      assert.deepEqual(saidBy(chosen, met), [], `${shape} & left`);
      assert.ok(met.value === left, `${shape} & left`);
      assert.deepEqual(toHost(met.value), { a: 1, b: 2 }, `${shape} & left`);
    }
  }
});

test("an edit's replacement stays as the edit leaves it, met with the shape again", () => {
  const room = loadOf([
    ["a", "#room: { width: #int, plan: { area: width * 2 } }\nden: #room & { width: 3 }"],
    ["b", "den = { width: 3, plan: {} }"],
  ]);
  assert.deepEqual(verify(room).map(formatError), [
    "missing-required: b:1:19: den.plan.area: has no value — its shape requires a value",
  ]);
  assertWrittenAgainst(room, "den", "room");
  const mug = assertClean(
    loadOf([
      ["a", '#mug: { colour: "white", holds: #int & 100..500 }\nmine: #mug & { holds: 300 }'],
      ["b", 'mine = { colour: "blue", holds: 400 }'],
    ]),
  );
  assertWrittenAgainst(mug, "mine", "mug");
  const first = loadOf([
    ["a", '#order: { label: #string }\nfirst: #order & { label: "a" }'],
    ["b", "first = { label: 2 }"],
  ]);
  assert.deepEqual(messages(first), ["first.label: 2 is not a #string"]);
  assertWrittenAgainst(first, "first", "order");
  const computed = loadOf([
    ["a", "#d: { a: k * 10, k: 2 }\nx: #d & {}"],
    ["b", "x: { a = 7 }"],
  ]);
  assertWrittenAgainst(computed, "x", "d");
  const shelf = loadOf([
    ["a", "#item: { weight: 12 }\n#shelf: { _: #item }\nb: #shelf & { k: {} }"],
    ["b", "b: { k = { weight: 13 } }"],
  ]);
  assertWrittenAgainst(shelf, "b", "shelf");
  // An edit's replacement meets the shapes what it replaces was written against, whatever it is (SPEC §9, §12.6).
  const replaced = loadOf([
    ["a", "#S: { a: #int }\ntop: #S & { a: 1 }\nfour: #S & { a: 2 }\nwhole: #S & { a: 3 }\nfield: { a: 1 } & #S"],
    ["b", "top = _\nfour = 4\nwhole = { a: 5 }\nfield: { a = 9 }"],
  ]);
  for (const path of ["top", "four", "whole", "field"]) assertWrittenAgainst(replaced, path, "S");
});

test("an edit that replaces the data a shape gives is itself, met with that shape, and so is what a later fragment meets it with", () => {
  const given = loadOf([
    ["a", "#pick: *1 | 2\n#four: 4\n#yes: true\npick: #pick & { a: 1 }\nfour: #four & { a: 1 }\nyes: #yes & { a: 1 }"],
    ["b", "pick = _\nfour = _\nyes = { b: 1 }"],
    ["c", "yes: { c: 2 }"],
  ]);
  for (const [path, shape] of [
    ["four", "four"],
    ["yes", "yes"],
  ] as const) {
    assertWrittenAgainst(given, path, shape);
  }
  assert.deepEqual(saidBy(given, meet(given, field(given, "#pick"), field(given, "pick"))), []);
  assert.deepEqual(toHost(field(given, "yes")), { b: 1, c: 2 });
});

test("a host's questions of a loaded value leave it as the load gave it", () => {
  const order = loadOne('#R: { b?: { b: *"m" | "s", c: *1 | 2 } | { a: #int }, ?b: { b: "t" } }\nx: #R & { b= {} }');
  const x = field(order, "x");
  const before = toHost(x);
  assert.deepEqual(before, {}, "the edit drops the defaults #R gives below it, so no arm of `b` answers");
  assert.deepEqual(unansweredDemands(order, x), []);
  assert.deepEqual(saidBy(order, meet(order, field(order, "#R"), x)), []);
  assert.deepEqual(toHost(x), before);
});

test("a read of a field the claim leaves missing says nothing, met with the shape again", () => {
  const supper = loadOne("#recipe: { label: serves, serves: #int }\nsupper: #recipe & {}");
  assert.deepEqual(messages(supper), ["supper.serves: has no value — its shape requires #int"]);
  assertWrittenAgainst(supper, "supper", "recipe");
  assertWrittenAgainst(loadOne("#S: { b: { ?k: { k: _ } }, k: null | {} }\ny: #S & { b: y.k }"), "y", "S");
});

test("a field holding a choice of a function's results is not missing where it is read", () => {
  const shapes = [
    "#ref: { bundle?: #string, node?: #string }",
    "#tint: { darken: #string, by?: #int }",
    "#ink: (#string | #tint | #ref)",
    "dark(c, a): #tint & { darken: c, by: a }",
    "#pair: { base: #ink, edge: #ink }",
  ].join("\n");
  const ink = assertClean(loadOne(`${shapes}\nink: #pair & { base: dark("teal", 3), edge: base }\ncopied: ink.base`));
  const teal = { darken: "teal", by: 3 };
  assert.deepEqual(toHost(ink.root), { ink: { base: teal, edge: teal }, copied: teal });
  assert.deepEqual(messages(loadOne(`${shapes}\nink: #pair & { base: dark("teal", 3) }\nwrong: #string & ink.base`)), [
    "ink.edge: has no value — its shape requires #string | { darken, by } | { bundle, node }",
    "wrong: a struct is not a #string",
  ]);
});

test("a requirement's fault the load said is not said again", () => {
  const order = loadOf(
    [["main", "#order: { gift?: #bool, label?: #string, ?gift: { label: nope } }\nx: #order & { gift: true }"]],
    { standardLibrary: true },
  );
  assert.deepEqual(codes(order), ["unknown-name"]);
  assertWrittenAgainst(order, "x", "order");
});

test("a claim's data its shape refused is not offered to the shape again", () => {
  const step = "#step: { note?: #string, time?: #int, pattern`[a-z]+`: (#step | #int) }";
  const refused = loadOne(`${step}\n#recipe: #step & { garnish?: { stir: "x" } }\npancakes: #recipe & {}`);
  assert.deepEqual(messages(refused), [
    "pancakes.garnish: no arm of #step | #int admits { stir } — #step refuses `stir`",
  ]);
  assertWrittenAgainst(refused, "pancakes", "recipe");
  assertWrittenAgainst(refused, "pancakes", "step");
  const fields = loadOne("#s: { a: #int }\nx: #s & { a: 1, b: 2 }");
  assert.deepEqual(codes(fields), ["field-not-allowed"]);
  assertWrittenAgainst(fields, "x", "s");
});

test("shapes that hold each other through a disjunction meet a claim of theirs at once", () => {
  const mutual = assertClean(
    loadOne("#A: { a?: (#A | #B) & #A & #B }\n#B: { a?: (#A | #B) & #A & #B }\nx: #A & { a: {} }"),
  );
  assertWrittenAgainst(mutual, "x", "A");
  assertWrittenAgainst(mutual, "x.a", "A");
  assertWrittenAgainst(mutual, "x.a", "B");
});

test("shapes that describe each other through disjunctions compose once, in the load and in a host's meet", () => {
  const shapes = assertClean(
    loadOne(
      "#A: { a?: (#A | #B | #C) & #B }\n#B: { a?: (#A | #B | #C) & #C }\n#C: { a?: (#A | #B | #C) & #A }\ny: { a: {} }",
    ),
  );
  const met = meet(shapes, field(shapes, "#A"), field(shapes, "y"));
  // Each arm gives `a` the same data, so nothing is left to choose (SPEC §3.4).
  assert.deepEqual(met.errors, []);
  assert.deepEqual(toHost(met.value), { a: {} });
});

test("a claim met with a disjunction computes what it writes once, as it does alone", () => {
  // `f(n)` takes 2^depth calls; what a deeper `f` costs is the cost of computing the claim's field once.
  const work = (depth: number) =>
    Array.from({ length: depth }, (_, at) => `f${at + 1}(n): f${at}(n) + f${at}(n + 1)`).join("\n");
  const stepsOf = (claim: string, depth: number) => {
    const source = `f0(n): n + 1\n${work(depth)}\nf(n): f${depth}(n)\n#p: { key?: #string }\nx: ${claim}`;
    return assertClean(loadOne(source)).budget.stepsTaken;
  };
  const computing = (claim: string) => stepsOf(claim, 6) - stepsOf(claim, 2);
  assert.equal(computing('(#p | 1) & { key: "${f(1)}" }'), computing('{ key: "${f(1)}" }'));
});

test("a shape's field nothing writes is a slot wherever it is held, its value the shape's", () => {
  const loaded = assertClean(
    loadOne(
      "#t: { n?: #int }\n#a: { x?: #t, y?: #int }\n#b: #a & { z?: 1 }\n#e: #b & { w?: 2 }\nc: #b & {}\nd: { each: #b }",
    ),
  );
  const fieldOf = (path: string, key: string) => (field(loaded, path) as StructValue).fields.get(key)!;
  assert.ok(fieldOf("#e", "x") === fieldOf("#b", "x"));
  for (const path of ["#b", "#e", "c", "d.each"]) {
    assert.ok(fieldOf(path, "x").value === fieldOf("#a", "x").value, path);
    assert.ok(isUnfilled(fieldOf(path, "x")), path);
  }
});

test("a claim met with a shape one of its shapes composes meets none of its fields again", () => {
  const stepsOf = (fields: number, claim: string) => {
    const declared = Array.from({ length: fields }, (_, at) => `f${at}?: #int`).join(", ");
    return assertClean(loadOne(`#n: { ${declared} }\n#d: #n & { p?: 1 }\nx: ${claim}`)).budget.stepsTaken;
  };
  const again = (fields: number) => stepsOf(fields, "#d & #n & {}") - stepsOf(fields, "#d & {}");
  assert.equal(again(40), again(4));
});

test("a piece met again with the shape it met drops the arm that leaves a demand unnamed", () => {
  const loaded = loadOne(
    [
      '#part: { kind: "panel" | "screw", finish?: _ }',
      "#assembly: { count?: _, note?: #string, pattern`[a-z][a-zA-Z]*`: #piece }",
      "#piece: (#part | #assembly)",
      "desk: #assembly & { later: #assembly & { count: 1, note: nope, again: { count: 2 } } }",
    ].join("\n"),
  );
  assert.deepEqual(codes(loaded), ["unknown-name"]);
  assert.deepEqual(toHost(field(loaded, "desk")), { later: { count: 1, again: { count: 2 } } });
});

test("a disjunction the load decided is decided again, met with the shape", () => {
  const order = assertClean(
    loadOf(
      [
        [
          "main",
          "#order: { gift?: #bool, message?: #string, ?gift: { message: #string } } | { gift?: #bool, message?: #string }\nmine: #order & { gift: true }",
        ],
      ],
      { standardLibrary: true },
    ),
  );
  assert.deepEqual(toHost(field(order, "mine")), { gift: true });
  assertWrittenAgainst(order, "mine", "order");
  const logo = assertClean(
    loadOf([
      ["a", "logo: #shape & {}"],
      ["b", "#shape: { radius: #int } | { side: #int }\nlogo: { radius: 2 }"],
    ]),
  );
  assert.deepEqual(toHost(field(logo, "logo")), { radius: 2 });
  assertWrittenAgainst(logo, "logo", "shape");
});

test("a sequence entry the load said is ⊥ is no key to order, met with the shape again", () => {
  const fried = loadOne("#fried: [mix: #int, fry: #int]\nt: #fried & [mix: 1, fry: nope]");
  assert.deepEqual(codes(fried), ["unknown-name"]);
  assertWrittenAgainst(fried, "t", "fried");
  const planned = loadOne(
    "#plan: { steps?: [ fry?: #int, _: #int ] }\n#fried: { steps?: [ fry: 2.0, _: #int ] }\nt: { steps: [ mix: 1 ] } & #plan & #fried",
  );
  assertWrittenAgainst(planned, "t", "fried");
});

test("a function or a formula a shape declares meets the claim's copy as itself", () => {
  const declared = assertClean(
    loadOne(
      "#d: { k: #int, f(x): x + k }\np: #d & { k: 2 }\n$site: { n: #int }\n#e: { n: #int, m: n + $site.n }\ny: #e & { n: 1 }",
    ),
  );
  assertWrittenAgainst(declared, "p", "d");
  assertWrittenAgainst(declared, "y", "e");
});

test("a field a shape computes is the claim's as the load computed it, and is computed for the host's data", () => {
  const computed = assertClean(
    loadOne(
      "#batch: { pan: { eggs: size * 2, size: *1 | 2 } }\npancakes: #batch & { pan: { size: 2 } }\n#rect: { width: #int, height: #int, area: width * height }\n#square: { side: #int, area: side * side }\ndoor: (#rect | #square) & { width: 3, height: 2 }",
    ),
  );
  assertWrittenAgainst(computed, "pancakes", "batch");
  assertWrittenAgainst(computed, "door", "rect");
  const doubled = assertClean(loadMany("#d: { k: #int, v: k * 2 }", "x: #d & { k: 5 }"));
  assertWrittenAgainst(doubled, "x", "d");
  assert.deepEqual(toHost(field(doubled, "x")), { k: 5, v: 10 });
  const built = meet(computed, field(computed, "#rect"), fromHost({ width: 3, height: 2 }));
  assert.deepEqual(saidBy(computed, built), []);
  assert.deepEqual(toHost(built.value), { width: 3, height: 2, area: 6 });
  const labels = loadOne("#r: { serves: #int, label: serves }\nx: #r & {}");
  const labelled = meet(labels, field(labels, "x"), fromHost({ serves: 2 }));
  assert.deepEqual(saidBy(labels, labelled), []);
  assert.deepEqual(toHost(labelled.value), { serves: 2, label: 2 });
});

test("a host's meet merges two loaded values as fragments merge, and says their conflict at the later's value, offering no edit", () => {
  const batters = assertClean(
    loadMany('a: { batter: { tag: true, start: "cue" } }\nb: { batter: { title: { en: "Batter", es: "Masa" } } }'),
  );
  const merged = meet(batters, field(batters, "a"), field(batters, "b"));
  assert.deepEqual(merged.errors, []);
  assert.deepEqual(toHost(merged.value), {
    batter: { tag: true, start: "cue", title: { en: "Batter", es: "Masa" } },
  });
  const claims = loadOne('#S: { a: #int, b?: #string }\nx: #S & { b: "s" }\ny: { b: "t" }');
  const conflicting = meet(claims, field(claims, "x"), field(claims, "y"));
  assert.deepEqual(placedOf(conflicting), ['3:9: b: "t" and "s" are different values']);
  assert.deepEqual(unansweredDemands(claims, conflicting.value), [], "the load said `x.a`");
  assert.deepEqual(placedOf(meet(claims, field(claims, "y"), field(claims, "x"))), [
    '2:14: b: "s" and "t" are different values',
  ]);
});

test("a demand the load said is not said again, and one a host's meet leaves is said where the claim wrote its container", () => {
  const steps = loadOf([
    ["shape", "#step: { minutes: #int, note?: #string }\n#timed: { minutes: #int, extra: #int }"],
    ["written", 'stir: #step & {}\nvocab: { c: { note: "x" } }'],
  ]);
  assert.deepEqual(verify(steps).map(formatError), [
    "missing-required: written:1:1: stir.minutes: has no value — its shape requires #int",
  ]);
  assert.deepEqual(unansweredDemands(steps, field(steps, "stir")), []);
  assertWrittenAgainst(steps, "stir", "step");
  assert.deepEqual(saidBy(steps, meet(steps, field(steps, "#timed"), field(steps, "stir"))), [
    "missing-required: written:1:1: extra: has no value — its shape requires #int",
  ]);
  const vocabulary = meet(steps, field(steps, "#step"), field(steps, "vocab.c"));
  assert.deepEqual(vocabulary.errors, []);
  assert.deepEqual(unansweredDemands(steps, vocabulary.value).map(formatError), [
    "missing-required: written:2:10: minutes: has no value — its shape requires #int",
  ]);
});

test("a host's meet spends the load's budgets on counters of its own, the load's untouched, and one a budget stops is ⊥, said once", () => {
  const source = '#recipe: { name: #string, serves: 1..12 }\nr: #recipe & { name: "a", serves: 2 }';
  const taken = assertClean(loadOne(source)).budget.stepsTaken;
  const tight = assertClean(loadOne(source, { budgets: { steps: taken + 1 } }));
  const recipe = field(tight, "#recipe");
  for (let time = 0; time < 3; time++) {
    const met = meet(tight, recipe, fromHost({ name: "b", serves: 3 }));
    assert.deepEqual(met.errors, []);
    assert.deepEqual(toHost(met.value), { name: "b", serves: 3 });
    assert.ok(meet(tight, recipe, field(tight, "r")).value === field(tight, "r"));
  }
  const notes = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`n${index}`, index]));
  const stopped = meet(tight, recipe, fromHost({ name: "Toast", serves: 1, notes }));
  assert.equal(stopped.value.kind, "bottom");
  assert.deepEqual(codes(stopped), ["budget-steps"]);
  assert.equal(tight.budget.stepsTaken, taken);
  assert.equal(tight.budget.exhaustion, undefined);
});

test("a conflict a host's datum introduces is said at no place, offering no edit, and a ⊥ datum is said once, led by its path", () => {
  const shaped = assertClean(loadOne("#s: { a: #int }\nx: #s & { a: 1 }\n#recipe: { name: #string, serves: 1..12 }"));
  for (const met of [
    meet(shaped, field(shaped, "x"), fromHost({ a: "s" })),
    meet(shaped, fromHost({ a: "s" }), field(shaped, "x")),
  ]) {
    assert.deepEqual(codes(met), ["conflict"]);
    assert.equal(met.errors[0]!.span.fragment, undefined);
    assert.ok(!met.errors[0]!.message.includes("write `=`"));
  }
  assert.deepEqual(meet(shaped, field(shaped, "#s"), fromHost({ a: "s" })).errors.map(formatError), [
    'type-mismatch: a: "s" is not an #int',
  ]);
  const toast = meet(shaped, field(shaped, "#recipe"), fromHost({ name: "Toast", serves: Number.NaN }));
  assert.deepEqual(toast.errors.map(formatError), [
    "type-mismatch: serves: the host's answer NaN is not finite, and treadle has no infinity or NaN",
  ]);
});

test("a host's meet of values the host built says a conflict at no place, and gives no edit hint", () => {
  const met = meet(loadMany(""), fromHost({ a: 1 }), fromHost({ a: 2 }));
  assert.deepEqual(met.errors.map(formatError), ["conflict: a: 2 and 1 are different values"]);
});

test("a host's meets of a schema document, as a host that checks one makes them, say what each meet introduces where it is written", () => {
  const document = loadOf([
    [
      "shape",
      "#recipe: { name: #string, serves: #int & 1..12, meta?: { source?: #string }, steps?: [...{ minutes: #int }], total?: serves * 2 }\n#step: { minutes: #int, note?: #string }",
    ],
    ["doc", 'name: "Pancakes"\nserves: 20\nmeta: { sorce: "book" }\nsteps: [{ minutes: "five" }]\ntotal: 41'],
    [
      "written",
      'mix: #step & { minutes: 3 }\nfry: #step & { minutes: 4, nate: "hot" }\nstir: #step & {}\nvocab: { a: { minutes: "x" }, b: { minutes: 2, nate: 1 } }\nplan: [boil: #step & { minutes: 5, nate: 2 }]',
    ],
  ]);
  assert.deepEqual(codes(document), ["field-not-allowed", "missing-required", "field-not-allowed"]);
  const recipe = ofKind(field(document, "#recipe"), "struct");
  const step = field(document, "#step");
  // Each field the root's shape declares, met with the root's field: a schema document checked field by field.
  assert.deepEqual(
    [...recipe.fields].map(([name, declared]) =>
      saidBy(document, meet(document, declared.value!, field(document, name))),
    ),
    [
      [],
      ["out-of-range: doc:2:9: 20 is outside 1..12"],
      ["field-not-allowed: doc:3:9: sorce: its shape has no such field — it admits only `source`"],
      ['type-mismatch: doc:4:20: [0].minutes: "five" is not an #int'],
      [],
    ],
  );
  // A root child already written against the shape, bare or under a keyed sequence: the load said what is wrong in it.
  for (const path of ["mix", "fry", "stir", "plan.boil"]) {
    assert.deepEqual(saidBy(document, meet(document, step, field(document, path))), [], path);
  }
  // Vocabulary entries written against nothing: what the meet finds is new, and said at the entry.
  assert.deepEqual(saidBy(document, meet(document, step, field(document, "vocab.a"))), [
    'type-mismatch: written:4:24: minutes: "x" is not an #int',
  ]);
  assert.deepEqual(saidBy(document, meet(document, step, field(document, "vocab.b"))), [
    "field-not-allowed: written:4:48: nate: its shape has no such field — it admits only `minutes`, `note`",
  ]);
});

/** Each claim the root holds, at the first path that reaches it, and the claims it holds in turn. */
function claimsOf(root: Value): [string, Value][] {
  const found = new Map<Value, string[]>();
  const toVisit: [string[], Value][] = [[[], root]];
  for (let next = toVisit.pop(); next; next = toVisit.pop()) {
    const [path, value] = next;
    if (found.has(value)) continue;
    found.set(value, path);
    if (value.kind !== "struct" && value.kind !== "sequence") continue;
    for (const [key, binding] of value.fields) if (binding.value) toVisit.push([[...path, key], binding.value]);
  }
  found.delete(root);
  return [...found].map(([value, path]) => [path.join("."), value]);
}

test("each named claim of the conformance suite, met with each definition it was written against, is itself, in either order", () => {
  for (const testCase of cases(DOCUMENTS_DIR)) {
    const evaluation = loadCase(testCase);
    for (const [path, claim] of claimsOf(evaluation.root)) {
      for (const definition of claim.kind === "struct" ? (claim.provenance ?? []) : []) {
        const shape = definition.value;
        if (!shape) continue;
        const demands = unansweredDemands(evaluation, claim).map(formatError);
        for (const met of [meet(evaluation, shape, claim), meet(evaluation, claim, shape)]) {
          const at = `${testCase.name}: #${definition.key} & ${path}`;
          // A shape a field holds composes with its own again, to what it is (SPEC §3.3).
          assert.ok(met.value === claim || isShape(claim), at);
          assert.deepEqual(toHost(met.value), toHost(claim), at);
          assert.deepEqual(met.errors.map(formatError), [], at);
          assert.deepEqual(unansweredDemands(evaluation, met.value).map(formatError), demands, at);
        }
      }
    }
  }
});

test("a host's meet of two structs keeps the meet's order either way round, and a value met with itself is itself", () => {
  const evaluation = assertClean(loadMany("first: { x: { p: 1 } }\nsecond: { x: { q: 2 } }"));
  const [first, second] = [field(evaluation, "first"), field(evaluation, "second")];
  assert.deepEqual(toHost(meet(evaluation, first, second).value), { x: { p: 1, q: 2 } });
  assert.deepEqual(toHost(meet(evaluation, second, first).value), { x: { q: 2, p: 1 } });
  const same = meet(evaluation, first, first);
  assert.deepEqual(toHost(same.value), { x: { p: 1 } });
  assert.deepEqual(same.errors, []);
});

test("a host's meet narrows a sequence in the larger one's order, and refuses one that orders it differently", () => {
  const stepKeys = (value: Value) => [...ofKind(value, "sequence").fields.keys()];
  const meetOf = (first: string, second: string) => {
    const evaluation = loadMany(`first: ${first}\nsecond: ${second}`);
    const met = meet(evaluation, field(evaluation, "first"), field(evaluation, "second"));
    return { met: met.value, said: messages(met) };
  };
  const narrowed = meetOf("[mix: 5, rest: #int]", "[rest: 20]");
  assert.deepEqual(narrowed.said, []);
  assert.deepEqual(stepKeys(narrowed.met), ["mix", "rest"]);
  assert.equal(inspect(field(narrowed.met, "rest")), 20);
  const subset = meetOf("[mix: 5, rest: 10, fry: 15]", "[mix: #int, fry: #int]");
  assert.deepEqual(subset.said, []);
  assert.deepEqual(stepKeys(subset.met), ["mix", "rest", "fry"]);

  // The meet narrows and never replaces: two values are a conflict, at its path.
  assert.deepEqual(meetOf("[rest: 20]", "[rest: 10]").said, ["rest: 10 and 20 are different values"]);
  // Shared keys in another order are refused, and two sides that each add a key have no one order (SPEC §3.7).
  const differently = (before: string, after: string) =>
    `\`${before}\` comes before \`${after}\` here, and after it in the other sequence — order them alike`;
  assert.deepEqual(meetOf("[mix: 5, rest: 10]", "[rest: 10, mix: 5]").said, [differently("rest", "mix")]);
  assert.deepEqual(meetOf("[rest: 10, mix: 5]", "[mix: 5, rest: 10]").said, [differently("mix", "rest")]);
  assert.deepEqual(meetOf("[mix: 5, rest: 10, fry: 15]", "[fry: #int, mix: #int]").said, [differently("fry", "mix")]);
  assert.deepEqual(meetOf("[fry: 15]", "[serve: 1]").said, [
    "this sequence adds `serve` and the other adds `fry`, and nothing orders the two — write them in one sequence",
  ]);
});

test("an undecided disjunction is a value, its arms in order, the default marked", () => {
  const theme = ofKind(field(assertClean(loadMany('theme: *"light" | "dark" | "contrast"')), "theme"), "disjunction");
  assert.deepEqual(
    theme.arms.map((arm) => [inspect(arm.value), arm.isDefault]),
    [
      ["light", true],
      ["dark", false],
      ["contrast", false],
    ],
  );
});

test("a chain of disjunctions decides its default from every mark that survives, however long, and a claim chosen from three is conformed to every shape the arms chosen with it hold, together", () => {
  const marked = loadOne("x: (*1 | 2 | 3) & (1 | *2 | 3) & (1 | 3)\ny: (*1 | 2) & (1 | *2) & (1 | 2 | 3)");
  assert.deepEqual(inspect(field(marked, "x")), "*1 | 3");
  assert.deepEqual(codes(marked), ["ambiguous-default"]);
  const conformed = loadOne(
    "#A: { a: #int }\n#Z: { z: #int }\nx: ({ z: 1 } | { w: 1 }) & ((#A & { a: 1 }) | { q: 1 }) & ((#Z & { z: 1 }) | { r: 1 }) & #A",
  );
  assert.deepEqual([toHost(conformed.root), codes(conformed)], [{ x: { a: 1, z: 1 } }, []]);
});

test("a choice of arms is the chain it spells: a shape an arm brings composes with every shape outside it, beside it, in a disjunction or below", () => {
  const evaluation = loadOne(
    [
      "#A: { a: #int }",
      "#Z: { z: #int }",
      '#r: { a: #int, k: "r" }',
      '#q: { a: #int, k: "q" }',
      "#N: { n: #Z }",
      "x: ({ z: 1 } | { w: 1 }) & ((#A & { a: 1 }) | { q: 1 }) & #A & #Z",
      "y: #Z & ({ z: 1 } | { w: 1 }) & ((#A & { a: 1 }) | { q: 1 }) & #A",
      'k: (#r | #q) & ({ k: "r" } | { m: 1 }) & ((#A & { a: 1 }) | { w: 1 })',
      "n: ({ n: { z: 1 } } | { w: 1 }) & ({ n: #A & { a: 1 } } | { q: 1 }) & #N",
    ].join("\n"),
  );
  assert.deepEqual(
    [toHost(evaluation.root), codes(evaluation)],
    [{ x: { a: 1, z: 1 }, y: { z: 1, a: 1 }, k: { a: 1, k: "r" }, n: { n: { a: 1, z: 1 } } }, []],
  );
});

test("equal arms are one arm, and arms apart in a mark or a rule are two", () => {
  // A disjunction of one arm is that arm's value (SPEC §3.4), seen here in the definition, which a claim would decide.
  const kindOf = (source: string) => field(assertClean(loadMany(source)), "#t").kind;
  assert.equal(kindOf("#t: #int | #int"), "type");
  assert.equal(kindOf("#t: 0..5 | 0..5"), "range");
  assert.equal(kindOf("#t: { x?: #int } | { x: #int }"), "disjunction");
  assert.equal(kindOf("#t: { a: #int } | { a: #int, _: _ }"), "disjunction");
  // A claim's arms that agree on its data leave nothing to choose (SPEC §3.4).
  assert.deepEqual(toHost(assertClean(loadMany("#s: { a: 1 }\nx: { a: 1 } | #s")).root), { x: { a: 1 } });
});

test("a claim takes the data a disjunction of shapes gives it, read while the load runs, its definition left as written", () => {
  const media = "#media: #stored | #file\n#stored: { hash: #string }\n#file: { file: #string }\n";
  const evaluation = assertClean(
    loadMany(`${media}#kind: { m: #media } & { m: { file: "f" } }\nx: #kind & {}\nfile: x.m.file`),
  );
  assert.deepEqual(toHost(evaluation.root), { x: { m: { file: "f" } }, file: "f" });
  assert.equal(field(evaluation, "#kind.m").kind, "disjunction");
  // No arm gives data, so the field has none; arms that give different data leave each claim undecided (SPEC §3.4, §4.3).
  const errorsOf = (source: string) => verify(loadMany(source)).map(({ code, path }) => [code, path]);
  assert.deepEqual(errorsOf(`${media}#k: { m: #media }\nz: #k & {}`), [["missing-required", "z.m"]]);
  assert.deepEqual(errorsOf("#t: { a: { k: 1 } | { k: 2 } }\na: #t & {}\nb: #t & {}"), [
    ["undecided", "a.a"],
    ["undecided", "b.a"],
  ]);
  // Shapes that give data where every arm leaves a demand unanswered: a demanded field is ⊥, written or not, and an optional one has nothing.
  const tagged = `${media}#t: { m: #media } & { m: { tag: "t" } }\n#o: { m?: #media & { tag: "t" } }\n`;
  assert.deepEqual(errorsOf(`${tagged}x: #t & {}\ny: #t & { m: {} }\nz: #o & {}`), [
    ["no-disjunct", "x.m"],
    ["no-disjunct", "y.m"],
  ]);
});

test("a claim whose arms agree on its data is that data, the first arm's, whether it writes the field or its shapes give it", () => {
  const operand =
    '#operand: "red" | #lighter | #ref\n#lighter: { lighten: #operand, by?: #float }\n#ref: { node?: #string }\n';
  const tint = `${operand}#tint: { color?: #operand } & { color: { lighten: { node: "h" }, by: 0.4 } }\n`;
  const color = { color: { lighten: { node: "h" }, by: 0.4 } };
  const evaluation = assertClean(loadMany(`${tint}given: #tint & {}\nwritten: #tint & { color: {} }`));
  assert.deepEqual(toHost(evaluation.root), { given: color, written: color });
  assert.equal(field(evaluation, "written.color").kind, "struct");
  // Arms apart in a definition give different data (SPEC §3.4).
  assert.deepEqual(codes(loadMany("size: { #unit: 1, cups: 2 } | { #unit: 2, cups: 2 }")), ["undecided"]);
});

test("an arm a definition the data holds refuses is refused before it is worked out: twenty pieces of an assembly's kind, within 4,000 steps", () => {
  const evaluation = assertClean(
    loadOf(
      [
        `#assembly: { #is: "assembly", name?: _, pattern\`p[0-9]+|[a-z]+\`: #piece }
#part: { #is: "part", name?: _, finish?: _, pattern\`[a-z][a-z0-9]*\`: { name?: _ } }
#piece: *#assembly | #part
#k: #assembly & { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } }
pieces: #assembly & {
${Array.from({ length: 20 }, (_, i) => `  p${i}: #k & { name: "P${i}" }`).join("\n")}
}
`,
      ],
      { budgets: { steps: 4_000 } },
    ),
  );
  assert.deepEqual(toHost(field(evaluation.root, "pieces.p19")), {
    name: "P19",
    a: { name: "A" },
    b: { name: "B" },
    c: { name: "C" },
  });
});

test("what a shape's field gives, judged by the key rules that claim it, is judged once for every claim, and what is wrong in it is said at each", () => {
  const grammar = `#assembly: { #is: "assembly", name?: _, pattern\`p[0-9]+|[a-z]+\`: #piece }
#piece: { name: #string, size: #int, colour?: "red" | "blue" }
#k: #assembly & { r?: { name: "R", colour: "green" } }
`;
  const nested = `#assembly: { #is: "assembly", name?: _, pattern\`p[0-9]+|[a-z]+\`: #piece }
#part: { #is: "part", name?: _, finish?: _, pattern\`[a-z][a-z0-9]*\`: { name?: _ } }
#piece: *#assembly | #part
#k: #assembly & { r?: { name: "R", a?: { name: "A" }, b?: { name: "B" } } }
`;
  const pieces = (count: number, words = grammar): Evaluation =>
    loadOf([
      `${words}pieces: #assembly & {\n${Array.from({ length: count }, (_, i) => `  p${i}: #k & { name: "P${i}" }`).join("\n")}\n}\n`,
    ]);
  const three = pieces(3);
  const said = (evaluation: Evaluation): string[] =>
    verify(evaluation)
      .filter(({ path }) => path?.includes(".r"))
      .map(({ code, path }) => `${code}@${path}`)
      .sort();
  assert.deepEqual(said(three), [
    "conflict@pieces.p0.r.colour",
    "conflict@pieces.p1.r.colour",
    "conflict@pieces.p2.r.colour",
    "missing-required@pieces.p0.r.size",
    "missing-required@pieces.p1.r.size",
    "missing-required@pieces.p2.r.size",
  ]);
  const perPiece = (pieces(6, nested).budget.stepsTaken - pieces(3, nested).budget.stepsTaken) / 3;
  assert.ok(perPiece < 60, `${perPiece} steps a piece`);
});

test("what a kind's words give that no piece writes is judged at each piece, every piece holding it still a choice, at a cost that grows with the pieces", () => {
  const grammar = `#assembly: { #is: "assembly", name?: _, x?: _, y?: _, ?x: { y: _ }, pattern\`p[0-9]+|[a-z]+\`: #piece }
#part: { #is: "part", name?: _, finish?: _, pattern\`[a-z][a-z0-9]*\`: { name?: _ } }
#piece: *#assembly | #part
`;
  const pieces = (count: number): Evaluation =>
    assertClean(
      loadOf([
        `${grammar}#k: #assembly & { r?: { name: "R", a?: { name: "A" }, b?: { name: "B" }, c?: { name: "C" } } }
pieces: #assembly & {
${Array.from({ length: count }, (_, i) => `  p${i}: #k & { name: "P${i}" }`).join("\n")}
}
`,
      ]),
    );
  const evaluation = pieces(20);
  const [fewer, more] = [evaluation.budget.stepsTaken, pieces(40).budget.stepsTaken];
  assert.ok(more < 2.2 * fewer, `20 pieces took ${fewer} steps, and 40 took ${more}`);
  const words = { name: "R", a: { name: "A" }, b: { name: "B" }, c: { name: "C" } };
  assert.deepEqual(toHost(field(evaluation.root, "pieces.p19")), { name: "P19", r: words });
  // Each piece's words are an assembly or a part as they were, the assembly the default (SPEC §3.4).
  const r = ofKind(field(evaluation.root, "pieces.p19.r"), "disjunction");
  assert.deepEqual(
    r.arms.map(({ value, isDefault }) => [isDefault === true, [...(value as StructValue).fields.keys()]]),
    [
      [true, ["name", "x", "y", "a", "b", "c"]],
      [false, ["name", "finish", "a", "b", "c"]],
    ],
  );
  // What the load says of the words, it says at each piece that holds them (SPEC §4.3, §12.2).
  const unmet = loadMany(
    `${grammar}#u: #assembly & { r?: { name: "R", x: 1 } }\npieces: #assembly & { p0: #u & {}, p1: #u & {} }`,
  );
  assert.deepEqual(
    verify(unmet).map(({ code, path }) => [code, path]),
    [
      ["missing-required", "pieces.p0.r.y"],
      ["missing-required", "pieces.p1.r.y"],
    ],
  );
});
