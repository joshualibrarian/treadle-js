/** Hostile input (SPEC §11): nothing throws, nothing hangs, and nothing a document names reaches past the language. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  annotationsOf,
  compilePattern,
  DEFAULT_BUDGETS,
  describeAxes,
  describeDefinitions,
  fromHost,
  PatternError,
  parse,
  Run,
  takeDefaults,
  toHost,
  verify,
} from "../src/index.ts";
import {
  assertClean,
  codes,
  definitionAt,
  doubling,
  field,
  formula,
  loadedClean,
  loadMany,
  loadOf,
  loadOne,
  messages,
  messagesOf,
  ofKind,
  promptly,
  sharedLevels,
  sharedShape,
} from "./support.ts";

test("a range longer than the budget is refused before its first round", () => {
  for (const high of ["50_000_000", "100_000_000_000_000_000_000"]) {
    const evaluation = promptly(`0..${high}`, 2_000, () =>
      loadOne(`a: { for i in 0..${high} { } }`, { standardLibrary: true }),
    );
    assert.deepEqual(codes(evaluation), ["budget-steps"], high);
  }
});

test("patterns nested past the depth budget are refused, not overflowed", () => {
  const deep = `${"(".repeat(20_000)}a${")".repeat(20_000)}`;
  assert.throws(
    () => compilePattern(deep),
    (error: unknown) =>
      error instanceof PatternError && error.message === "this pattern nests groups deeper than 400 levels",
  );
  const evaluation = loadOne(`p: pattern\`${deep}\``, { standardLibrary: true });
  assert.deepEqual(codes(evaluation), ["budget-depth"]);
  assert.ok(messages(evaluation)[0]!.length < 300, "the message quotes the pattern's start, not its 40,001 characters");
  assert.doesNotThrow(() =>
    compilePattern(`${"(".repeat(DEFAULT_BUDGETS.depth)}a${")".repeat(DEFAULT_BUDGETS.depth)}`),
  );
});

test("every brace nests the source, a conditional requirement's and a template's as a field's", () => {
  // A brace read where no expression stands is a level too, or 12 KB of it overflows the host's stack.
  for (const level of ["?a: { ", "if true { "]) {
    assert.deepEqual(messagesOf(`x: { ${level.repeat(20_000)}`), ["this text nests deeper than 400 levels"], level);
  }
});

test("brackets nested deep parse in linear time, the lookahead does not rescan each level", () => {
  const document = promptly("the brackets", 1_000, () => parse(`a: ${"[".repeat(20_000)}${"]".repeat(20_000)}`));
  assert.deepEqual(codes(document), ["budget-depth"]);
});

test("interpolations nested past the depth budget are read in linear time and memory", () => {
  // A level's text is lexed once, and the depth is said once, in a message of its own size.
  const levels = 150_000;
  const nested = `${'"${'.repeat(levels)}1${'}"'.repeat(levels)}`;
  assert.deepEqual(
    messages(promptly("the interpolations", 2_000, () => loadOne(`a: ${nested}`, { standardLibrary: true }))),
    ["this text nests deeper than 400 levels"],
  );
  assert.deepEqual(parse('x: "${"${1}"}"').errors, [], "shallow nesting is fine");
});

test("a doubling string is refused before it is built", () => {
  // `a: b + b` down a page doubles: the source stays linear while the value does not.
  const source = doubling(40);
  assert.ok(source.length < 700, "the whole document is under 700 bytes");
  assert.deepEqual(codes(promptly("the strings", 2_000, () => loadMany(source))), ["budget-string-length"]);
  // Interpolation builds strings too, and meets the same budget.
  const interpolated = Array.from({ length: 40 }, (_, index) => `a${index + 1}: "\${a${index}}\${a${index}}"`);
  assert.deepEqual(
    codes(
      promptly("the interpolations", 2_000, () => loadMany(['a0: "xxxxxxxxxxxxxxxx"', ...interpolated].join("\n"))),
    ),
    ["budget-string-length"],
  );
});

test("a three-million-digit literal comes back promptly", () => {
  const evaluation = promptly("the literal", 2_000, () => loadMany(`big: ${"9".repeat(3_000_000)}`));
  assert.deepEqual(messages(evaluation), [
    "a number literal of 3,000,000 digits is past the number budget of 4,096 bits",
  ]);
});

test("a name on Object.prototype is just a name, not a unit, not a host binding", () => {
  assert.deepEqual(messages(loadOne("a: 5constructor", { standardLibrary: true })), [
    "no measure declares `constructor` — add `constructor: …` to a measure",
  ]);
  // `load` brings `$device`, so the bundle has oracles — and `toString` is not one of them.
  assert.deepEqual(messages(loadOne("a: toString", { standardLibrary: true })), ["`toString` is not in scope"]);
  const declared = loadedClean("~x: { constructor: 1, hasOwnProperty: 2 }\na: 2constructor");
  assert.ok(Object.hasOwn(declared.declarations.units!, "hasOwnProperty"), "a unit may be called hasOwnProperty, too");
  // `__proto__` begins with `_`, which after a number is a digit separator: no unit name (SPEC §6.2).
  assert.deepEqual(codes(loadOne("~x: { u: 1, __proto__: 2 }", { standardLibrary: true })), ["bad-axis"]);
});

test("a refused key among long names costs little, and so do the long names it leaves missing", () => {
  const long = (index: number) => `f${index}_${"x".repeat(3000)}`;
  const shape = `#s: { ${Array.from({ length: 60 }, (_, index) => `${long(index)}: #int`).join(", ")} }`;
  const evaluation = promptly("the refusal", 2_000, () =>
    loadOne(`${shape}\nx: #s & { ${long(99).replace("x", "y")}: 1 }`, { standardLibrary: true }),
  );
  assert.deepEqual(codes(evaluation), [...Array<string>(60).fill("missing-required"), "field-not-allowed"]);
});

test("a wide shape met by many misspelt claims is the budget's to stop", () => {
  const shape = `#s: { ${Array.from({ length: 3000 }, (_, index) => `f${index}?: #int`).join(", ")} }`;
  const claims = Array.from({ length: 1000 }, (_, index) => `c${index}: #s & { g${index}: 1 }`).join("\n");
  const evaluation = promptly("the wide meet", 10_000, () => loadOne(`${shape}\n${claims}`, { standardLibrary: true }));
  assert.deepEqual(codes(evaluation), ["budget-steps"]);
});

test("exporting half a million structs nested a thousand deep comes back promptly", () => {
  // Each line wraps the line before in one more struct.
  const lines = Array.from({ length: 1000 }, (_, index) => `x${index + 1}: { for v in [x${index}] { a: v } }`);
  const evaluation = loadedClean(`x0: 1\n${lines.join("\n")}`);
  promptly("the export", 5_000, () => toHost(evaluation.root, { struct: (fields) => new Map(fields) }));
});

test("conditional requirements that overlap are applied in time proportional to their count", () => {
  const count = 24;
  const fields = Array.from({ length: count + 1 }, (_, index) => `a${index}?: #int`);
  const rules = Array.from({ length: count }, (_, index) => {
    const later = Array.from({ length: count - index }, (_, offset) => `a${index + offset + 1}: #int`);
    return `?a${index}: { b: #int, ${later.join(", ")} }`;
  });
  const values = Array.from({ length: count + 1 }, (_, index) => `a${index}: ${index}`);
  const source = `#s: {\n  b?: #int\n  ${[...fields, ...rules].join("\n  ")}\n}\nx: #s & { b: 1, ${values.join(", ")} }\ny: x.b`;
  assertClean(promptly("the requirements", 5_000, () => loadOne(source, { standardLibrary: true })));
});

test("functions nested thousands deep are walked without the stack, and a long cycle is told in a few names", () => {
  const count = 5_000;
  const nested = Array.from(
    { length: count },
    (_, index) => `a${index + 1}(y): ${index + 1 === count ? "f" : `a${index + 2}`}(y)`,
  );
  const evaluation = promptly("the nesting", 5_000, () =>
    loadOne(`f(x): { ${nested.join(", ")}, r: a1(x) }.r\nv: f(1)`, { standardLibrary: true }),
  );
  assert.deepEqual(messages(evaluation), ["`f` calls itself through `a1` → `a2` → `a3` → `a4` → `a5` → … → `a5000`"]);
  const ring = Array.from({ length: 10_000 }, (_, index) => `r${index + 1}(y): r${((index + 1) % 10_000) + 1}(y)`).join(
    "\n",
  );
  const said = promptly("the ring", 5_000, () => messages(loadOne(ring, { standardLibrary: true })));
  assert.ok(
    said.every((message) => message.length < 200),
    said.join("\n"),
  );
});

test("a default arm read many times is searched for a ⊥ once, whatever reads it first", () => {
  const forms = (count: number): string[] => {
    const big = `big: *{ ${Array.from({ length: count }, (_, index) => `f${index}: ${index}`).join(", ")} } | { g: 1 }`;
    const reads = `xs: math.sum([each i in 1..${count}: big.f1])`;
    const all = "all: math.sum([each k, v in big: v])";
    return [`${big}\n${reads}`, `${reads}\n${big}`, `${all}\n${reads}\n${big}`];
  };
  const took = (count: number): number => {
    const started = performance.now();
    for (const source of forms(count)) assertClean(loadOne(source, { standardLibrary: true }));
    return performance.now() - started;
  };
  const fastest = (count: number): number => Math.min(took(count), took(count));
  // Twice the fields, each read twice as often, take about twice as long; a search per read would take four times.
  const [fewer, more] = [fastest(10_000), fastest(20_000)];
  assert.ok(more < 3 * fewer, `10,000 fields took ${Math.round(fewer)}ms, and 20,000 took ${Math.round(more)}ms`);
});

test("thousands of generated fields join their container in time proportional to their count", () => {
  promptly("the demands", 5_000, () =>
    loadOne('#S: { for i in 1..40000 { ("k${i}"): #int } }', { standardLibrary: true }),
  );
  const written = Array.from({ length: 10_000 }, (_, index) => `w${index}: ${index}`).join(", ");
  promptly("the joining", 5_000, () =>
    loadOne(`s: { ${written}, for i in 1..10000 { ("k\${i}"): i } }`, { standardLibrary: true }),
  );
});

test("a value shared along many paths is charged its export along each, so a clean load exports in bounded size", () => {
  const levels = sharedLevels(22);
  const evaluation = promptly("the load", 5_000, () =>
    loadOne(`l0: { f: 1 }\n${levels.join("\n")}`, { standardLibrary: true }),
  );
  assert.deepEqual(codes(evaluation), ["budget-steps"]);
  assert.equal(evaluation.root.kind, "bottom", "what would export past the budget is ⊥");
  assert.equal(
    promptly("the export", 1_000, () => toHost(evaluation.root)),
    undefined,
  );
  const fewer = loadedClean(`l0: { f: 1 }\n${levels.slice(0, 10).join("\n")}`);
  assert.ok(JSON.stringify(toHost(fewer.root)).length > 10_000);
});

test("the definitions of a shape whose fields share their parts are described in proportion to its size", () => {
  const evaluation = loadOne(sharedShape(26), { standardLibrary: true });
  promptly("its export", 1_000, () => toHost(evaluation.root));
  const reflected = promptly("its reflection", 1_000, () => describeDefinitions(evaluation));
  const shape = ofKind(definitionAt(reflected, "#d").type, "struct");
  const top = ofKind(shape.fields.find(({ name }) => name === "l26")?.type, "struct");
  assert.equal(top.fields[0]!.type, top.fields[1]!.type, "a part two fields share is one type");
});

test("a key rule's test the steps budget stops refuses no field, so the budget's error is said alone", () => {
  const names = Array.from({ length: 60 }, (_, index) => `k${"a".repeat(40)}${index}: 1`).join(", ");
  const source = `#s: { pattern\`k(a|aa)*[0-9]+\`: _ }\nx: #s & { ${names} }`;
  const whole = assertClean(loadMany(source)).budget.stepsTaken;
  for (let steps = Math.floor(whole / 3); steps < whole; steps += Math.ceil(whole / 200)) {
    assert.deepEqual(codes(loadOf([source], { budgets: { steps } })), ["budget-steps"], `steps: ${steps}`);
  }
});

test("ten thousand fragments of one field each load within the default budget", () => {
  // A fragment meets only its own fields into the bundle, not the whole bundle so far.
  const fragments = Array.from({ length: 10_000 }, (_, index) => [`f${index}`, `f${index}: ${index}`] as const);
  const evaluation = promptly("the fragments", 5_000, () => loadOf(fragments));
  assert.deepEqual(codes(evaluation), []);
  assert.equal(Object.keys(toHost(evaluation.root) as object).length, 10_000);
});

test("three thousand fragments that each write a field of one struct load within the default budget, at the root and nested", () => {
  // A field's fragments are gathered in one pass: each brings its own fields, never meeting the whole struct so far.
  for (const [written, path] of [
    [(index: number) => `recipes: { r${index}: { name: "r${index}", serves: ${index % 7} } }`, ["recipes"]],
    [
      (index: number) => `book: { recipes: { r${index}: { name: "r${index}", serves: ${index % 7} } } }`,
      ["book", "recipes"],
    ],
  ] as const) {
    const fragments = Array.from({ length: 3_000 }, (_, index) => [`f${index}`, written(index)] as const);
    const evaluation = promptly(path.join("."), 5_000, () => loadOf(fragments));
    assert.deepEqual(codes(evaluation), []);
    const recipes = path.reduce<unknown>(
      (value, step) => (value as Record<string, unknown>)[step],
      toHost(evaluation.root),
    );
    assert.equal(Object.keys(recipes as object).length, 3_000);
  }
});

test("two thousand fragments that each meet two structs, beside one of another kind, are gathered in one pass, claims and shapes alike", () => {
  for (const [written, other, code] of [
    [(index: number) => `x: { a${index}: 1 } & { b${index}: 2 }`, "x: 5", "conflict"],
    [(index: number) => `#x: { a${index}: #int } & { b${index}: #int }`, "#x: #int", "type-mismatch"],
  ] as const) {
    const fragments = [
      ...Array.from({ length: 2_000 }, (_, index) => [`f${index}`, written(index)] as const),
      ["g", other] as const,
    ];
    assert.deepEqual(codes(promptly(other, 5_000, () => loadOf(fragments))), [code]);
  }
});

test("five thousand struct arms of one shape merge well within the default budget, each compared only with arms of its structure", () => {
  const arms = Array.from({ length: 5_000 }, (_, index) => `{ v: ${index % 2_500}, w: [${index % 2_500}] }`).join(
    " | ",
  );
  const evaluation = loadOne(`x: *{ v: 0, w: [0] } | ${arms}\ny: (${arms}) & { v: 7, w: [7] }`);
  assert.deepEqual([toHost(evaluation.root), codes(evaluation)], [{ x: { v: 0, w: [0] }, y: { v: 7, w: [7] } }, []]);
  const { stepsTaken } = evaluation.budget;
  assert.ok(stepsTaken < DEFAULT_BUDGETS.steps / 5, `${stepsTaken} steps`);
});

test("a chain of disjunctions is met a disjunction at a time, what survives merged at each, so its cost grows with the chain", () => {
  const chain = (count: number, arms: (index: number) => string): string =>
    `x: ${Array.from({ length: count }, (_, index) => `(${arms(index)})`).join(" & ")}`;
  // No arm survives the fourth disjunction, each refusing the one value left, and nothing after it is multiplied out.
  const refused = promptly("the refused chain", 5_000, () => loadOne(chain(16, (i) => `*${i} | ${i + 1} | ${i + 2}`)));
  assert.deepEqual(codes(refused), ["conflict"]);
  const steps = (count: number): number => {
    const evaluation = loadOne(chain(count, () => "1 | 2 | 3 | *4"));
    assert.deepEqual([toHost(evaluation.root), codes(evaluation)], [{ x: 4 }, []]);
    return evaluation.budget.stepsTaken;
  };
  const [fewer, more] = [steps(100), steps(200)];
  assert.ok(more < 2.2 * fewer, `100 disjunctions took ${fewer} steps, and 200 took ${more}`);
});

test("claims' disjunctions whose choices all differ are the steps budget's to stop, promptly, in one chain or across fragments", () => {
  const arms = (index: number): string => `({ a${index}: 1 } | { b${index}: 1 })`;
  const fragments = Array.from({ length: 24 }, (_, index) => [`f${index}`, `x: ${arms(index)}`] as const);
  for (const sources of [[`x: ${Array.from({ length: 24 }, (_, index) => arms(index)).join(" & ")}`], fragments]) {
    assert.deepEqual(codes(promptly("the choices", 10_000, () => loadOf(sources))), ["budget-steps"]);
  }
  // Sixteen thousand arms left undecided are told by the first few, never compared with one another to be told apart.
  const undecided = `x: ${Array.from({ length: 14 }, (_, index) => arms(index)).join(" & ")}`;
  assert.deepEqual(codes(promptly("the undecided claim", 5_000, () => loadOne(undecided))), ["undecided"]);
});

test("a long run of edits to one field is cut in one pass, each reading again what it replaces, a step each", () => {
  const edits = (count: number): [string, string][] => [
    ["f", "x: { a: 0 }"],
    ...Array.from({ length: count }, (_, index): [string, string] => [`e${index}`, `x: { a = ${index + 1} }`]),
  ];
  const chain = `x: { a: 0 }${Array.from({ length: 1_600 }, (_, index) => ` & { a = ${index + 1} }`).join("")}`;
  for (const sources of [edits(1_600), [chain]]) {
    const evaluation = promptly("the edits", 5_000, () => loadOf(sources));
    assert.deepEqual([toHost(evaluation.root), codes(evaluation)], [{ x: { a: 1_600 } }, []]);
  }
  assert.deepEqual(codes(promptly("the longer run", 5_000, () => loadOf(edits(4_000)))), ["budget-steps"]);
});

test("forty thousand conflicts are said promptly, each once", () => {
  // Saying each once must not rescan every error so far, or n conflicts cost n².
  const source = Array.from({ length: 40_000 }, (_, index) => `a${index}: 1 & 2`).join("\n");
  assert.equal(verify(promptly("the conflicts", 10_000, () => loadMany(source))).length, 40_000);
});

test("forty thousand missing fields are said promptly, each once", () => {
  // Whether a missing field waits only on the others is judged once per value, not once per pair of fields.
  const shape = Array.from({ length: 40_000 }, (_, index) => `f${index}: #int`).join(", ");
  const evaluation = promptly("the demands", 10_000, () => loadMany(`#d: { ${shape} }\nx: #d & {}`));
  assert.equal(codes(evaluation).filter((code) => code === "missing-required").length, 40_000);
});

test("a message quotes the start of a long string or key, not all of it", () => {
  const long = "a".repeat(30_000);
  const unread = [`x: 1 "${long}"`, `x: [1 "${long}"]`, `x ${long}`, `for k in a${long} {}`, `x: instant\`${long}\``];
  for (const source of [
    `x: "${long}" & pattern\`b\``,
    `x: "${long}" & 1`,
    `#d: { k?: #int }\nx: #d & { ${long}: 1 }`,
    ...unread,
  ]) {
    const said = messages(loadOne(source));
    assert.equal(said.length, 1, source.slice(0, 20));
    assert.ok(said[0]!.length < 500, `${said[0]!.length} characters`);
  }
});

test("a long meet chain is read without the stack", () => {
  // Reading a value for its annotations (SPEC §4.4) walks an `&` chain, in a locale's facet transform too.
  const chain = Array.from({ length: 50_000 }, () => "1").join(" & ");
  for (const [name, source] of [
    ["t", `a: ${chain} & { @name: { full: "A" } }`],
    ["locale/es", `a: ${chain} & { @name: { full: "A" } }`],
    ["u", `#s: { a?: ${chain} }`],
    ["locale/en", `a: ${Array.from({ length: 50_000 }, () => "{ b: 1 }").join(" & ")}`],
  ] as const) {
    const said = codes(loadOf([[name, source]], { standardLibrary: name.startsWith("locale/") }));
    assert.ok(
      said.every((code) => code === "budget-depth" || code === "budget-steps"),
      `${name}: ${said.join(", ")}`,
    );
  }
});

test("a dense call graph's cycles are the budget's to stop", () => {
  const functions = 400;
  const callees = Array.from({ length: functions }, (_, callee) => `f${callee}(x)`).join(", ");
  const dense = Array.from({ length: functions }, (_, caller) => `f${caller}(x): [${callees}]`).join("\n");
  assert.deepEqual(codes(promptly("the call graph", 5_000, () => loadOne(dense))), ["budget-steps"]);
});

test("two sequences of eighty thousand entries ordered differently are judged in linear time", () => {
  const keys = Array.from({ length: 80_000 }, (_, index) => `k${index}`);
  const swapped = [...keys.slice(0, -2), ...keys.slice(-2).reverse()];
  const entries = (order: string[]) => order.map((key) => `${key}: 1`).join(", ");
  const evaluation = promptly("the order", 5_000, () => loadOne(`a: [${entries(keys)}] & [${entries(swapped)}]`));
  assert.deepEqual(messages(evaluation), [
    "a: `k79999` comes before `k79998` here, and after it in the other sequence — order them alike",
  ]);
});

test("a run its budget stops gives no value", () => {
  const evaluation = assertClean(loadOne("$n: #int\nx: $n > 0 ? { a: $n, b: [each i in 0..$n: i] } : null"));
  const result = new Run(evaluation, { n: 50_000_000 }).evaluate(formula(evaluation, "x"));
  assert.deepEqual(codes(result), ["budget-steps"]);
  assert.equal(result.value.kind, "bottom");
  assert.equal(toHost(result.value), undefined);
});

test("a large argument passed to a host function on many calls crosses once", () => {
  let calls = 0;
  const count = () => {
    calls++;
    return 1;
  };
  const source = 'big: { for i in 1..5000 { ("k${i}"): i } }\nn: math.sum([each i in 1..2000: $count(big)])';
  const evaluation = assertClean(
    promptly("the calls", 2_000, () => loadOne(source, { standardLibrary: true, constants: { count } })),
  );
  assert.equal(toHost(field(evaluation, "n")), 2000);
  assert.equal(calls, 1, "one answer for the same arguments");
});

/** `#t0` to `#t<links>`, each composing the one before, met by `items` claims that each read the last. */
function composedChain(links: number, items: number): string {
  const chain = Array.from({ length: links }, (_, index) => `#t${index + 1}: #t${index} & { a?: #int }`);
  return `#t0: { a?: #int }\n${chain.join("\n")}\n#u: { b?: #int }\nx: [each i in 1..${items}: (#t${links} & #u) & {}]`;
}

test("checking what a load holds is charged to its steps, however many shapes each field composes", () => {
  assertClean(promptly("the check", 2_000, () => loadOne(composedChain(2_000, 5_000))));
  const stopped = promptly("the stopped check", 2_000, () =>
    loadOne(composedChain(150, 100_000), { budgets: { steps: 200_000 } }),
  );
  assert.deepEqual(codes(stopped), ["budget-steps"]);
});

test("key rules that nest a definition a thousand deep are the depth budget's to stop", () => {
  const chain = Array.from({ length: 1_000 }, (_, index) => `#k${index}: { _: #k${index + 1} }`).join("\n");
  assert.deepEqual(codes(promptly("the key rules", 2_000, () => loadOne(`${chain}\n#k1000: #int`))), ["budget-depth"]);
});

test("a read through a long chain of computed fields finds what it leaves missing once, promptly", () => {
  const chain = ["x0: #int", ...Array.from({ length: 6_000 }, (_, index) => `x${index + 1}: x${index} + 1`)];
  const long = promptly("the chain", 5_000, () => loadMany(`#d: { ${chain.join(", ")} }\ny: #d & {}\nz: y.x6000`));
  assert.deepEqual(codes(long), ["missing-required"]);
});

test("a long chain of computed fields waiting on one missing field is swept in linear time", () => {
  const chain = ["x0: #int", ...Array.from({ length: 40_000 }, (_, index) => `x${index + 1}: x${index} + 1`)];
  const evaluation = promptly("the sweep", 10_000, () => loadMany(`#d: { ${chain.join(", ")} }\ny: #d & {}`));
  assert.deepEqual(codes(evaluation), ["missing-required"]);
});

test("thousands of measures, and thousands of definitions each written against another, are reflected promptly", () => {
  const measures = loadMany(
    Array.from({ length: 4_000 }, (_, index) => `~m${index}: { u${index}: 1, v${index}: 2u${index} }`).join("\n"),
  );
  assert.equal(promptly("the axes", 1_000, () => describeAxes(measures)).length, 4_000);
  const pairs = Array.from(
    { length: 10_000 },
    (_, index) => `#d${index}: { a: ${index}, f: #e${index} & {} }\n#e${index}: { b?: #int }`,
  );
  const definitions = loadMany(pairs.join("\n"));
  assert.equal(promptly("the definitions", 3_000, () => describeDefinitions(definitions)).size, 20_000);
});

/** `{ c: 1 }` doubled `times` over by `two`, which gives a struct holding its argument twice. */
const doubled = (times: number): string =>
  Array.from({ length: times }).reduce<string>((inner) => `two(${inner})`, "{ c: 1 }");

test("a call that waits for a run on an argument many paths share loads promptly", () => {
  const source = `$fx: { f(x): #int }\ntwo(x): { a: x, b: x }\ny: $fx.f(${doubled(22)})`;
  const evaluation = assertClean(promptly("the load", 2_000, () => loadOne(source)));
  assert.equal(field(evaluation, "y").kind, "formula");
});

test("a definition's annotations many paths share reflect promptly, and past the steps budget as none", () => {
  const many = assertClean(
    loadOne(`two(x): { a: x, b: x }\n#d: { @x: ${doubled(22)}, @name: "D", v: #int }\ny: #d & { v: 1 }`),
  );
  const reflected = promptly("the reflection", 2_000, () => describeDefinitions(many));
  assert.deepEqual(definitionAt(reflected, "#d").annotations, {});
  const annotations = annotationsOf(many, "#d");
  assert.deepEqual(annotations?.kind === "struct" ? [...annotations.fields.keys()] : [], ["x", "name"]);
  const few = assertClean(loadOne(`two(x): { a: x, b: x }\n#d: { @x: ${doubled(8)}, @name: "D", v: #int }`));
  assert.deepEqual(Object.keys(definitionAt(describeDefinitions(few), "#d").annotations), ["x", "name"]);
});

test("annotations eight hundred fields share are reflected once, promptly", () => {
  const fields = Array.from({ length: 800 }, (_, index) => `f${index}: #int & { @note: big }`).join("\n  ");
  const evaluation = assertClean(loadOne(`big: [each i in 1..20000: { k: i }]\n#d: {\n  ${fields}\n}`));
  const reflected = promptly("the reflection", 2_000, () => describeDefinitions(evaluation));
  const shape = ofKind(definitionAt(reflected, "#d").type, "struct");
  assert.equal(shape.fields.length, 800);
  assert.deepEqual(
    shape.fields.map(({ annotations }) => (annotations.note as unknown[]).length),
    Array(800).fill(20_000),
  );
});

test("annotations are charged as annotationsUnder writes them, so a clean load exports them in bounded size", () => {
  const levels = (count: number): string =>
    [
      "#tagged: { @note: _, a: #int }",
      "l0: #tagged & { @note: 1, a: 0 }",
      ...Array.from(
        { length: count },
        (_, index) => `l${index + 1}: #tagged & { @note: [l${index}, l${index}], a: ${index + 1} }`,
      ),
    ].join("\n");
  const many = promptly("the load", 2_000, () => loadOne(levels(40)));
  assert.deepEqual(codes(many), ["budget-steps"]);
  const few = assertClean(loadOne(levels(10)));
  assert.ok(JSON.stringify(toHost(few.root, { annotationsUnder: "@" })).length > 10_000);
});

test("host data that holds one object twice at every level is read once, through fromHost, a constant and an answer", () => {
  let shared: object = { c: 1 };
  for (let level = 0; level < 22; level++) shared = { a: shared, b: shared };
  assert.equal(promptly("fromHost", 1_000, () => fromHost(shared)).kind, "struct");
  const read = (through: string) => `$s: _\nx: $s.${`${through}.`.repeat(22)}c`;
  const constant = promptly("the constant", 1_000, () => loadOne(read("a"), { constants: { s: shared } }));
  assert.deepEqual(toHost(assertClean(constant).root), { x: 1 });
  const evaluation = loadOne(read("b"));
  const { value, errors } = promptly("the answer", 1_000, () =>
    new Run(evaluation, { s: shared }).evaluate(formula(evaluation, "x")),
  );
  assert.deepEqual([toHost(value), errors], [1, []]);
});

test("a claim given shape data many paths share is swept and charged promptly", () => {
  const levels = Array.from({ length: 22 }, (_, index) => `#n${index + 1}: { a: #n${index}, b: #n${index} }`).join(
    "\n",
  );
  const evaluation = promptly("the load", 3_000, () => loadOne(`#n0: { v: 1 }\n${levels}\nx: #n22 & {}`));
  assert.deepEqual(codes(evaluation), ["budget-steps"]);
});

test("an annotation against a chain of two thousand definitions is judged by the declaration at its end, without the host's stack", () => {
  const chain = Array.from({ length: 2_000 }, (_, index) => `#n${index + 1}: #n${index}`).join("\n");
  const source = (label: string) => `#n0: _ & { @label?: #string }\n${chain}\nx: 5 & #n2000 & { @label: ${label} }`;
  assertClean(promptly("the load", 2_000, () => loadOne(source('"a"'))));
  assert.deepEqual(messages(loadOne(source("7"))), ["x.@label: 7 is not a #string"]);
});

test("defaults are taken of a shape many paths share in proportion to its size", () => {
  const levels = Array.from({ length: 40 }, (_, index) => `#n${index + 1}: { a: #n${index}, b: #n${index} }`).join(
    "\n",
  );
  const evaluation = assertClean(loadOne(`#n0: { c: *1 | 2 }\n${levels}`));
  assert.equal(promptly("the defaults", 1_000, () => takeDefaults(field(evaluation, "#n40"))).kind, "struct");
});

test("an export many paths share is charged before it is built, under any budgets", () => {
  for (const budgets of [DEFAULT_BUDGETS, { steps: 1_000_000_000 }]) {
    const evaluation = promptly("the load", 2_000, () =>
      loadOne(`two(x): { a: x, b: x }\ny: ${doubled(30)}`, { budgets }),
    );
    assert.deepEqual(codes(evaluation), ["budget-steps"], String(budgets.steps));
  }
});

test("a shape that holds itself through a key rule across three fragments loads within the default budgets", () => {
  const evaluation = promptly("the load", 2_000, () =>
    loadOf(
      [
        ["a", `#R: { f(p): p + 1, a: #S & { b: null, k: null, n?: 12 }, @note: "N" }\n#S: {}`],
        ["b", '#R: { !pattern`k`: #R }\nx: "s"'],
        [
          "locale/es",
          "#S: { b: [], if k { a: 1 }, a: {} }\nx: [n: n, a: 2]\ny: #R & { k: y.k, if k { n: 1 }, b: true | 2, n: {} }",
        ],
      ],
      { standardLibrary: true },
    ),
  );
  assert.ok(!codes(evaluation).some((code) => code.startsWith("budget")), codes(evaluation).join(", "));
  assert.deepEqual(toHost(evaluation.root), { y: { n: {} } });
});

test("an edit that reads itself in a selecting fragment is its cycle, said promptly", () => {
  const evaluation = promptly("the load", 2_000, () =>
    loadOf([
      ["a", "#T: { a?: { b: 1..12, c?: #string } }\ny: #T & { a: { b: 2 } }"],
      ["locale/es", "y = y & { a: { b: y.a.b + 1 } }"],
    ]),
  );
  assert.deepEqual(codes(evaluation), ["reference-cycle"]);
});
