/** Reflection (SPEC §12.3): shapes, axes and contracts as plain JSON, for a host that needs them at run time. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  annotationsOf,
  bindingNamed,
  describeAxes,
  describeContracts,
  describeDefinitions,
  describeType,
  inspect,
  namesRead,
  type SchemaType,
} from "../src/index.ts";
import {
  assertClean,
  DURATION,
  definitionAt,
  field,
  loadedClean,
  loadOf,
  loadOne,
  ofKind,
  reflect,
} from "./support.ts";

const struct = (type: SchemaType) => ofKind(type, "struct");

test("reflection is all JSON, which a host can ship to a front end that never heard of treadle", () => {
  const definitions = [...reflect("#reading: { a: #int, b?: #string, _: _ }").values()];
  assert.deepEqual(JSON.parse(JSON.stringify(definitions)), definitions, "round-trips through JSON unchanged");
});

test("a shape that holds itself through a meet reflects, naming itself where it recurs", () => {
  const definitions = reflect("#note: { text?: #string, reply?: #note & {} }", "#thread: { notes?: [#thread & {}] }");
  assert.deepEqual(struct(definitionAt(definitions, "#note").type).fields[1], {
    name: "reply",
    required: false,
    type: { kind: "reference", path: "#note" },
    docs: [],
    annotations: {},
  });
  assert.deepEqual(struct(definitionAt(definitions, "#thread").type).fields[0]!.type, {
    kind: "list",
    items: [{ kind: "reference", path: "#thread" }],
  });
});

test("a struct definition reads back its fields, types, conditionals, key rules and annotations", () => {
  const evaluation = loadedClean(`#tag: { full?: #string }
#base: { @name?: #string, @summary?: #string }
#order: #base & {
  @name: "Order"
  @summary: "What a guest asks for"
  gift?: #bool | #string
  message?: #string
  wrapping?: #string
  count: #int
  label?: #tag
  ?gift: { message: _, wrapping: _ }
  pattern\`[a-z][a-z0-9]*\`: #tag
  _: _
}`);
  const definitions = describeDefinitions(evaluation);
  const order = struct(definitionAt(definitions, "#order").type);
  assert.equal(order.closed, true, "`_: _` admits every field, and the shape is closed");
  assert.deepEqual(
    order.fields.map(({ name, required }) => [name, required]),
    [
      ["gift", false],
      ["message", false],
      ["wrapping", false],
      ["count", true],
      ["label", false],
    ],
  );
  const typeOf = (name: string) => order.fields.find((declared) => declared.name === name)!.type;
  assert.deepEqual(typeOf("count"), { kind: "scalar", name: "int" });
  assert.deepEqual(typeOf("label"), { kind: "reference", path: "#tag" });
  assert.deepEqual(ofKind(typeOf("gift"), "union").arms, [
    { kind: "reference", path: "#bool" },
    { kind: "scalar", name: "string" },
  ]);
  assert.deepEqual(
    order.conditionals.map(({ whenPresent, requires }) => [whenPresent, requires.map(({ name }) => name)]),
    [["gift", ["message", "wrapping"]]],
  );
  assert.deepEqual(order.keyRules, [
    { pattern: "[a-z][a-z0-9]*", negated: false, type: { kind: "reference", path: "#tag" } },
    { negated: false, type: { kind: "any" } },
  ]);
  assert.deepEqual(definitionAt(definitions, "#order").annotations, {
    name: "Order",
    summary: "What a guest asks for",
  });
  assert.deepEqual(order.annotations, {}, "a definition's own annotations are the definition's");
  assert.deepEqual(definitionAt(definitions, "#base").annotations, {}, "a declared slot is vocabulary, not a label");
});

test("a self-naming shape resolves to a reference, so the tree is always finite", () => {
  const definitions = reflect("#shape: ({ radius: #string } | { inner: #shape, margin: #int })");
  const union = ofKind(definitionAt(definitions, "#shape").type, "union");
  const nested = struct(union.arms[1]!);
  assert.deepEqual(nested.fields.find((declared) => declared.name === "inner")!.type, {
    kind: "reference",
    path: "#shape",
  });
});

test("a constraint reads back as data, a pattern, a range, a default or a literal, whether a definition or a field holds it", () => {
  const evaluation = loadedClean(
    '#reach: ~length\n#wait: 90s\n#serves: 1..12\n#count: 0..\n#most: ..10\n#size: *"m" | "l"\n#settings: { tag: pattern`[a-z]{2}`, percent: #int & 0..100, theme: *"light" | "dark", course: "main" }',
  );
  const definitions = describeDefinitions(evaluation);
  const typeOf = (name: string) => definitionAt(definitions, `#${name}`).type;
  assert.deepEqual(typeOf("reach"), { kind: "measure", name: "length" });
  assert.deepEqual(typeOf("wait"), { kind: "quantity", value: 90, unit: "s" });
  assert.deepEqual(typeOf("serves"), { kind: "range", low: 1, high: 12 });
  assert.deepEqual(typeOf("count"), { kind: "range", low: 0 });
  assert.deepEqual(typeOf("most"), { kind: "range", high: 10 });
  assert.deepEqual(typeOf("size"), {
    kind: "union",
    arms: [
      { kind: "literal", value: "m" },
      { kind: "literal", value: "l" },
    ],
    defaultIndex: 0,
  });
  const settings = struct(typeOf("settings"));
  const fieldType = (name: string) => settings.fields.find((declared) => declared.name === name)!.type;
  assert.deepEqual(fieldType("tag"), { kind: "pattern", source: "[a-z]{2}" });
  assert.deepEqual(fieldType("course"), { kind: "literal", value: "main" });
  assert.deepEqual(ofKind(fieldType("percent"), "all").parts, [
    { kind: "scalar", name: "int" },
    { kind: "range", low: 0, high: 100 },
  ]);
  assert.equal(ofKind(fieldType("theme"), "union").defaultIndex, 0, "the editor can preselect the default");
});

test("a definition reads back its doc comments, and a formula describes as a formula", () => {
  const evaluation = assertClean(
    loadOne("$host: { n: #int }\n/// A portion of food.\n#portion: { grams: #int, live?: _ }\nx: $host.n"),
  );
  assert.deepEqual(definitionAt(describeDefinitions(evaluation), "#portion").docs, ["A portion of food."]);
  assert.deepEqual(describeType(field(evaluation, "x"), evaluation), { kind: "formula" });
});

test("a literal in a shape describes as a literal type", () => {
  // As it exports, exact at the host boundary, so the two compare equal.
  const definitions = reflect('#t: { kind: "circle", third: 1/3, count: 12, ratio: 0.5 }');
  const shape = struct(definitionAt(definitions, "#t").type);
  const typeOf = (name: string) => shape.fields.find((declared) => declared.name === name)!.type;
  assert.deepEqual(typeOf("kind"), { kind: "literal", value: "circle" });
  assert.deepEqual(typeOf("third"), { kind: "literal", value: "1/3" });
  assert.deepEqual(typeOf("count"), { kind: "literal", value: 12 });
  assert.deepEqual(typeOf("ratio"), { kind: "literal", value: 0.5 });
});

test("a sequence reads back in order as a struct does, a number range by its bounds, and a quantity range as unknown", () => {
  const evaluation = loadedClean(`#method: [
  /// The first step.
  mix: #int
  fry?: #int
  _: #string
]
#matched: [ pattern\`[a-z]+\`: #int ]
#recipe: { method: #method, steps: [ mix: #int, rest?: #int ], serves: 1..12, prep: 1min..2h }`);
  const definitions = describeDefinitions(evaluation);
  const method = ofKind(definitionAt(definitions, "#method").type, "sequence");
  assert.equal(method.closed, true);
  assert.deepEqual(
    method.fields.map(({ name, required, docs }) => [name, required, docs]),
    [
      ["mix", true, ["The first step."]],
      ["fry", false, []],
    ],
  );
  assert.deepEqual(method.keyRules, [{ negated: false, type: { kind: "scalar", name: "string" } }]);
  assert.deepEqual(ofKind(definitionAt(definitions, "#matched").type, "sequence").keyRules, [
    { pattern: "[a-z]+", negated: false, type: { kind: "scalar", name: "int" } },
  ]);
  const recipe = struct(definitionAt(definitions, "#recipe").type);
  const typeOf = (name: string) => recipe.fields.find((declared) => declared.name === name)!.type;
  assert.deepEqual(typeOf("method"), { kind: "reference", path: "#method" });
  assert.deepEqual(
    ofKind(typeOf("steps"), "sequence").fields.map(({ name, required }) => [name, required]),
    [
      ["mix", true],
      ["rest", false],
    ],
  );
  assert.deepEqual(typeOf("serves"), { kind: "range", low: 1, high: 12 });
  assert.deepEqual(typeOf("prep"), { kind: "unknown", note: "range" });
});

test("a quantity a shape fixes reflects as it exports, exact", () => {
  const definitions = reflect(DURATION, "#u: { span: 1h + 30min, rest: 90s }");
  const shape = struct(definitionAt(definitions, "#u").type);
  assert.deepEqual(
    shape.fields.map((declared) => declared.type),
    [
      { kind: "quantity", value: "3/2", unit: "h" },
      { kind: "quantity", value: 90, unit: "s" },
    ],
  );
});

test("annotations cross as toHost exports them, an instant among them", () => {
  const definitions = reflect(
    DURATION,
    '#a: { @name: "A", @at: instant`2020-01-01T00:00:00Z`, @span: 1h + 30min, x: #int }',
  );
  assert.deepEqual(definitionAt(definitions, "#a").annotations, {
    name: "A",
    at: 1577836800000,
    span: { value: "3/2", unit: "h" },
  });
});

test("the axes come in declaration order, the library's first", () => {
  // The library declares ~size before ~locale, so a label reads label.full.en (SPEC §6.4).
  const evaluation = loadedClean('~mood: ["calm", "loud"]');
  const facets = describeAxes(evaluation)
    .filter((described) => described.kind === "facet")
    .map((described) => described.name);
  assert.deepEqual(facets, ["size", "locale", "mood"], "the library's, then the bundle's own");
});

test("a contract several fragments compose reads back whole, each field as the parts give it", () => {
  const evaluation = assertClean(
    loadOf(["$site: { name: #string, port: #int }", "$site: { port: 1..65535, admins?: [...#string] }"]),
  );
  const site = ofKind(describeContracts(evaluation).get("site")!, "struct");
  assert.deepEqual(
    site.fields.map(({ name, type }) => [name, type.kind]),
    [
      ["name", "scalar"],
      ["port", "all"],
      ["admins", "list"],
    ],
  );
});

test("a load a budget stopped reflects no definition, contract, axis or annotation, and declares nothing", () => {
  const evaluation = loadOf(
    [
      '#recipe: { @name: "Recipe", serves: #int }\n$site: { menu: #recipe }\n~m: { u: 1 }\nx: [each i in 1..100000: i * 2]',
    ],
    { budgets: { steps: 2000 } },
  );
  assert.equal(evaluation.root.kind, "bottom");
  assert.equal(describeDefinitions(evaluation).size, 0);
  assert.equal(describeContracts(evaluation).size, 0);
  assert.deepEqual(describeAxes(evaluation), []);
  assert.equal(annotationsOf(evaluation, "#recipe"), undefined);
  assert.deepEqual(evaluation.declarations, { units: {}, facets: {}, axes: [], contracts: {}, tags: {} });
});

test("the device's contract is among the contracts, with every field a host answers", () => {
  const evaluation = loadedClean("x: 1");
  const device = ofKind(describeContracts(evaluation).get("device")!, "struct");
  assert.deepEqual(
    device.fields.map((declared) => declared.name),
    ["now", "zone", "locale", "region"],
  );
});

test("a field written against a definition reflects as a reference to it only where it asks nothing more", () => {
  const definitions = reflect("#a: { x: #int }", "#c: { y: #a & { x: 1..5 }, z: #a & {} }");
  const fields = ofKind(definitionAt(definitions, "#c").type, "struct").fields;
  const narrowed = ofKind(fields.find((declared) => declared.name === "y")!.type, "struct");
  assert.deepEqual(narrowed.fields[0]!.type, {
    kind: "all",
    parts: [
      { kind: "scalar", name: "int" },
      { kind: "range", low: 1, high: 5 },
    ],
  });
  assert.deepEqual(fields.find((declared) => declared.name === "z")!.type, { kind: "reference", path: "#a" });
});

test("a union holds by its path each definition it is written with whose arms it holds, the longest first", () => {
  const definitions = describeDefinitions(
    loadedClean(`#portion: #number & 0..1
#key:     #string
#stage:   (#key | #instant | { at: #int })
#rest:    (~duration | #portion | #stage)
#wider:   (#rest | #bool)
#size:    *"m" | "l"
#fit:     ("s" | #size | "xl")
#spelt:   ("s" | "m" | "l")`),
  );
  const arms = (path: string) => ofKind(definitionAt(definitions, path).type, "union");
  assert.deepEqual(arms("#rest").arms, [
    { kind: "measure", name: "duration" },
    { kind: "reference", path: "#portion" },
    { kind: "reference", path: "#stage" },
  ]);
  assert.deepEqual(arms("#stage").arms[0], { kind: "reference", path: "#key" });
  assert.deepEqual(arms("#wider").arms, [
    { kind: "reference", path: "#rest" },
    { kind: "reference", path: "#bool" },
  ]);
  assert.deepEqual(
    [arms("#fit").arms.map((arm) => arm.kind), arms("#fit").defaultIndex],
    [["literal", "reference", "literal"], 1],
    "a definition's default is the union's where it is the only one",
  );
  assert.deepEqual(
    arms("#spelt").arms.map((arm) => arm.kind),
    ["literal", "literal", "literal"],
    "arms written anew are not a definition's",
  );
});

test("a union holds by its path a definition another fragment meets, as one it is written with", () => {
  const evaluation = assertClean(
    loadOf(
      [
        [
          "schema",
          '#target: (#least | #best)\n#least: ~duration & 0s..\n#best: "best"\n#span: ~duration\n#within: (#span | #best)',
        ],
        ["locale/en", '#least: { @name: { full: "At least" } }'],
        ["more", "#span: 0s.."],
      ],
      { standardLibrary: true },
    ),
  );
  const arms = (path: string) => ofKind(definitionAt(describeDefinitions(evaluation), path).type, "union").arms;
  assert.deepEqual(
    arms("#target"),
    [
      { kind: "reference", path: "#least" },
      { kind: "reference", path: "#best" },
    ],
    "annotated in a locale",
  );
  assert.deepEqual(
    arms("#within"),
    [
      { kind: "reference", path: "#span" },
      { kind: "reference", path: "#best" },
    ],
    "narrowed in another fragment",
  );
});

test("a value that is a definition but for what annotations say reflects as that definition, what they say beside it", () => {
  const definitions = reflect(`#tag: { full?: #string, abbrev?: #string }
#node: {
  plain?:  #tag
  told?:   #tag & { @prominence: "simple" }
  name?:   #tag & { @prominence: "simple" } & {
    /// Its short form.
    abbrev?: { @prominence: "advanced" }
  }
  more?:   #tag & { full: #string }
  either?: (#tag & { @prominence: "advanced", full?: { @prominence: "simple" } } | #int)
}`);
  const typeOf = (name: string) =>
    ofKind(definitionAt(definitions, "#node").type, "struct").fields.find((declared) => declared.name === name)!.type;
  const described = (type: SchemaType) => {
    const [reference, beside] = ofKind(type, "all").parts;
    const { fields, closed, keyRules, annotations } = ofKind(beside!, "struct");
    return {
      reference,
      fields: fields.map(({ name, required, type, docs, annotations }) => [
        name,
        required,
        type.kind,
        docs,
        annotations,
      ]),
      closed,
      keyRules,
      annotations,
    };
  };
  const tag = { kind: "reference", path: "#tag" };
  assert.deepEqual(typeOf("plain"), tag);
  assert.deepEqual(described(typeOf("told")), {
    reference: tag,
    fields: [],
    closed: false,
    keyRules: [],
    annotations: { prominence: "simple" },
  });
  assert.deepEqual(described(typeOf("name")), {
    reference: tag,
    fields: [["abbrev", false, "any", ["Its short form."], { prominence: "advanced" }]],
    closed: false,
    keyRules: [],
    annotations: { prominence: "simple" },
  });
  assert.equal(typeOf("more").kind, "struct", "a value that asks more than the definition is not it");
  assert.deepEqual(
    described(ofKind(typeOf("either"), "union").arms[0]!).annotations,
    { prominence: "advanced" },
    "an arm's braces that describe a field may describe the arm",
  );
});

test("a definition written inside a container reflects once, at the path it is written at, and a value that is one by that path", () => {
  const evaluation = loadedClean(`#o: { #i: 1..9, a?: #i }
x: #o & { a: 5 }
y: #o & { #i: 5..6, a: 5 }
menu: {
  /// A course on the menu.
  #course: { @name: "Course", name: #string }
  #meal: { main: #course }
}`);
  const definitions = describeDefinitions(evaluation);
  assert.deepEqual(
    [...definitions.values()].filter(({ scope }) => scope).map(({ path, scope, name }) => [path, scope, name]),
    [
      ["#o.#i", "#o", "i"],
      ["y.#i", "y", "i"],
      ["menu.#course", "menu", "course"],
      ["menu.#meal", "menu", "meal"],
    ],
  );
  assert.deepEqual(struct(definitionAt(definitions, "#o").type).fields[0]!.type, { kind: "reference", path: "#o.#i" });
  assert.deepEqual(struct(definitionAt(definitions, "menu.#meal").type).fields[0]!.type, {
    kind: "reference",
    path: "menu.#course",
  });
  const course = definitionAt(definitions, "menu.#course");
  assert.deepEqual([course.docs, course.annotations], [["A course on the menu."], { name: "Course" }]);
  assert.equal(inspect(field(annotationsOf(evaluation, "menu.#course"), "name")), "Course");
});

test("a contract is reflected under its own name, whatever that name is", () => {
  const evaluation = loadedClean("$__proto__: { a: #int }");
  const contracts = describeContracts(evaluation);
  assert.deepEqual(
    [...contracts.keys()].filter((name) => name === "__proto__"),
    ["__proto__"],
  );
});

test("a value a host holds reads back as the type it is, a definition of its evaluation by path", () => {
  const evaluation = loadedClean(
    '$site: { n: #int }\n#recipe: { serves: #int }\nx: $site.n + 1\ns: { a: 1, b: "x" }\n#held: { p: #recipe, q: _ }',
  );
  assert.deepEqual(describeType(field(evaluation, "x")), { kind: "formula" });
  assert.deepEqual(
    struct(describeType(field(evaluation, "s"))).fields.map(({ name, required, type }) => [name, required, type]),
    [
      ["a", false, { kind: "literal", value: 1 }],
      ["b", false, { kind: "literal", value: "x" }],
    ],
  );
  const held = struct(describeType(field(evaluation, "#held"), evaluation));
  assert.deepEqual(
    held.fields.map(({ type }) => type),
    [{ kind: "reference", path: "#recipe" }, { kind: "any" }],
  );
  const inlined = struct(describeType(field(evaluation, "#held")));
  assert.equal(inlined.fields[0]!.type.kind, "struct", "with no evaluation, a definition is described as its shape");
  const recipe = struct(describeType(field(evaluation, "#recipe"), evaluation));
  assert.deepEqual(
    recipe.fields.map(({ name, required, type }) => [name, required, type]),
    [["serves", true, { kind: "scalar", name: "int" }]],
  );
});

test("a field computed from what its shape leaves open keeps what every fragment says of it, in either order", () => {
  const computed = '#d: { k: #int, v: k * 2 & { @label: "a" } }';
  const described = '#d: { v: { @help: "b" } }';
  for (const [first, second] of [
    [computed, described],
    [described, computed],
  ] as const) {
    const evaluation = assertClean(
      loadOf(
        [
          ["a", first],
          ["b", second],
        ],
        { standardLibrary: true },
      ),
    );
    assert.deepEqual(inspect(annotationsOf(field(evaluation, "#d"), "v")), { label: "a", help: "b" }, first);
    const reflected = ofKind(definitionAt(describeDefinitions(evaluation), "#d").type, "struct");
    assert.deepEqual(reflected.fields.find(({ name }) => name === "v")!.annotations, { label: "a", help: "b" }, first);
  }
});

test("each of math's built-ins reflects with its one-line doc", () => {
  const evaluation = assertClean(loadOne("x: 1", { standardLibrary: true }));
  const math = struct(describeType(field(evaluation, "math"), evaluation));
  const docs = (name: string) => math.fields.find((described) => described.name === name)?.docs;
  assert.deepEqual(docs("ln"), ["The natural logarithm of x: a float, fdlibm's (SPEC §5.4)."]);
  assert.deepEqual(docs("log10"), ["The logarithm of x in base ten: a float, fdlibm's (SPEC §5.4)."]);
  assert.deepEqual(docs("exp"), ["e raised to the power x: a float, fdlibm's (SPEC §5.4)."]);
  assert.deepEqual(docs("exact"), [
    "x as the exact number it is: a float to the ratio it holds, an exact number itself, a quantity in its unit (SPEC §5.3).",
  ]);
  assert.deepEqual(docs("sum"), ["The elements added left to right, from the first; 0 for none (SPEC §7.5)."]);
  assert.deepEqual(docs("fold"), [
    "start carried through step(carried, element) for each element in order (SPEC §7.5).",
  ]);
});

test("bindingNamed is the binding a name reads where a field is written: a call's field reads the root's, a parameter hides it, `#` reads a definition", () => {
  const evaluation = loadOne(
    "temp: 20\n#oven: { temp: 7 }\nat(d): { value: temp, step: d, typed: #oven.temp }\nfrom(temp): { value: temp }\nbake: at(3)\nhidden: from(9)\n",
  );
  const root = evaluation.root.kind === "struct" ? evaluation.root : assert.fail("no root struct");
  const fieldOf = (path: string, key: string) => {
    const container = field(evaluation, path);
    return container.kind === "struct" ? container.fields.get(key)! : assert.fail(`${path} is no struct`);
  };
  const value = fieldOf("bake", "value");
  assert.equal(bindingNamed(value, "temp"), root.fields.get("temp"), "a call's field reads the root's temp");
  assert.equal(bindingNamed(value, "d")?.value?.kind, "number", "and its call's parameter");
  const hidden = bindingNamed(fieldOf("hidden", "value"), "temp");
  assert.notEqual(hidden, root.fields.get("temp"), "a parameter named temp hides the root's");
  assert.equal(hidden?.value?.kind === "number" ? hidden.value.value : undefined, 9, "it reads the parameter's 9");
  assert.equal(bindingNamed(fieldOf("bake", "typed"), "oven", { definition: true }), root.definitions?.get("oven"));
  assert.equal(bindingNamed(fieldOf("bake", "typed"), "oven"), undefined, "a definition is no field");
  assert.equal(bindingNamed(value, "rest"), undefined, "a name nothing declares");
});

test("namesRead is each name a field's entries read where each is written: a template's field a call fills reads the root's choice", () => {
  const evaluation = loadOne(
    "#heat: { value?: _ }\n#recipe: { heat?: #heat }\noven: { value: *{ temp: 200 } | _ }\noffset: 0\nat(extra): { heat: { value: oven.value.temp + offset + extra } }\nbread: #recipe & at(3)\n",
  );
  const root = evaluation.root.kind === "struct" ? evaluation.root : assert.fail("no root struct");
  const heat = field(evaluation, "bread.heat");
  const value = heat.kind === "struct" ? heat.fields.get("value")! : assert.fail("heat is no struct");
  assert.equal(value.chain[0]?.kind, "template", "this proves nothing: the field is not the template's");
  const read = namesRead(value).map(({ name, members, binding }) => ({
    name,
    members,
    value: binding?.value && inspect(binding.value),
  }));
  assert.deepEqual(read, [
    { name: "oven", members: ["value", "temp"], value: inspect(root.fields.get("oven")!.value!) },
    { name: "offset", members: [], value: 0 },
    { name: "extra", members: [], value: 3 },
  ]);
  assert.deepEqual(namesRead(root.fields.get("offset")!), [], "a number reads no name");
});
