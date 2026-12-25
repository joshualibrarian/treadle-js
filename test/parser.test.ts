/** The parser (SPEC §2.2–2.6): the tree each construct parses to, and recovery that says each mistake once. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Document,
  type Entry,
  type Expr,
  type Field,
  load,
  parse,
  type Span,
  type UseEntry,
} from "../src/index.ts";
import { parseUnit } from "../src/parser.ts";
import { codes, messages, messagesOf, ofKind, promptly } from "./support.ts";

/** The tree of a source that parses clean. */
const tree = (source: string) => {
  const document = parse(source);
  assert.deepEqual(document.errors, [], "parses clean");
  return document;
};

/** The field `name` among `entries`, asserting it is there. */
const entryNamed = (entries: readonly Entry[], name: string): Field => {
  const found = entries.find((entry): entry is Field => entry.kind === "field" && entry.name === name);
  assert.ok(found, `field ${name} missing`);
  return found;
};

/** The fields of a struct literal. */
const body = (expression: Expr): readonly Entry[] => ofKind(expression, "struct").entries;

/** The text of `source` that `span` covers. */
const written = (source: string, span: { start: number; end: number }): string => source.slice(span.start, span.end);

/** A document's root entries by name, a malformed field's marked ⊥. */
const entries = (document: Document): string[] =>
  document.entries.map((entry) =>
    entry.kind === "field" ? (entry.malformed ? `${entry.name} ⊥` : entry.name) : entry.kind,
  );

test("doc comments attach to the entry below", () => {
  const document = tree(
    "/// The pancakes the whole kitchen knows.\n/// Batter, then the pan.\npancakes: { serves: 4 }",
  );
  assert.deepEqual(entryNamed(document.entries, "pancakes").docs, [
    "The pancakes the whole kitchen knows.",
    "Batter, then the pan.",
  ]);
});

test("a path is its nesting written out, its doc comment its last key's", () => {
  const document = tree("/// Drawn as a bar.\nmars.presentation.bar: true");
  const mars = entryNamed(document.entries, "mars");
  const presentation = entryNamed(body(mars.value), "presentation");
  const bar = entryNamed(body(presentation.value), "bar");
  assert.deepEqual(
    [mars.docs, presentation.docs, bar.docs, bar.value.kind],
    [undefined, undefined, ["Drawn as a bar."], "boolean"],
  );
});

test("an expression stays an expression, and a sequence keeps its order", () => {
  const document = tree(`
pancakes: {
  crowd: n > 6 && (n < 20 || n % 2 == 0)
  batter: {
    tag: true
    start: bowl
    makes: { start: bowl, count: 1 }
  }
  method: {
    tag: true
    steps: [
      mix: 5
      rest: crowd ? 20 : 10
    ]
  }
}
`);
  const fields = body(entryNamed(document.entries, "pancakes").value);

  // An expression has no sigil: whether it is a formula is the evaluator's to infer.
  assert.equal(entryNamed(fields, "crowd").value.kind, "binary");

  const tag = entryNamed(body(entryNamed(fields, "batter").value), "tag").value;
  assert.equal(ofKind(tag, "boolean").value, true);

  // A sequence: its order is data.
  const steps = entryNamed(body(entryNamed(fields, "method").value), "steps").value;
  const stepFields = ofKind(steps, "sequence").entries.filter((entry): entry is Field => entry.kind === "field");
  assert.deepEqual(
    stepFields.map((entry) => entry.name),
    ["mix", "rest"],
  );
  assert.equal(stepFields[1]!.value.kind, "conditional");
});

test("ranges, default marks and units parse to their nodes, a star a default in operand position and a product between operands", () => {
  const document = tree(`
percent: #int & 0..100
theme: *"light" | "dark"
rest: 90s
`);
  const percent = ofKind(entryNamed(document.entries, "percent").value, "meet");
  assert.deepEqual(
    percent.operands.map((operand) => operand.kind),
    ["reference", "range"],
  );

  const theme = ofKind(entryNamed(document.entries, "theme").value, "disjunction");
  assert.deepEqual(
    theme.arms.map((arm) => arm.kind),
    ["defaultMark", "string"],
  );

  const rest = ofKind(entryNamed(document.entries, "rest").value, "quantity");
  assert.deepEqual([rest.value, rest.unit], [90, "s"]);

  const stars = tree("a: x | *y\nb: x * y");
  assert.deepEqual(
    ofKind(entryNamed(stars.entries, "a").value, "disjunction").arms.map((arm) => arm.kind),
    ["reference", "defaultMark"],
  );
  assert.equal(ofKind(entryNamed(stars.entries, "b").value, "binary").operator, "*");
});

test("each name an entry or a member writes has its own span, and so do a quantity's digits and unit", () => {
  const source =
    '~length: { m: 1 }\n$site: { port: #int }\n?gift: { note: _ }\nuse "other-bundle"\nx: $site.port\ny: 1_000.5km/h';
  const document = tree(source);
  const axis = ofKind(document.entries[0], "axis");
  const contract = ofKind(document.entries[1], "contract");
  const requirement = ofKind(document.entries[2], "requirement");
  const use = ofKind(document.entries[3], "use");
  assert.deepEqual(
    [
      written(source, axis.nameSpan),
      written(source, contract.nameSpan),
      written(source, requirement.whenPresentSpan),
      written(source, use.bundleSpan),
    ],
    ["length", "site", "gift", '"other-bundle"'],
  );
  assert.equal(written(source, ofKind(entryNamed(document.entries, "x").value, "member").nameSpan), "port");
  const quantity = ofKind(entryNamed(document.entries, "y").value, "quantity");
  assert.deepEqual([written(source, quantity.numberSpan), written(source, quantity.unitSpan)], ["1_000.5", "km/h"]);
});

test("a tagged literal spans its tag and its payload, the payload its own text with its backticks, each interpolation its own", () => {
  const source = "x: instant`2364-01-01T08:00:00Z`\ny: pattern`a${n}b${m}`\nz: 𝓉ag`q`";
  const document = tree(source);
  const place = ({ start, end, line, column }: Span) => [start, end, line, column];
  const plain = ofKind(entryNamed(document.entries, "x").value, "tagged");
  assert.deepEqual([plain.span, plain.tagSpan, plain.payload.span].map(place), [
    [3, 32, 1, 4],
    [3, 10, 1, 4],
    [10, 32, 1, 11],
  ]);
  const interpolated = ofKind(entryNamed(document.entries, "y").value, "tagged");
  const payload = ofKind(interpolated.payload, "interpolation");
  const parts = payload.parts.filter((part) => typeof part !== "string");
  assert.deepEqual(
    [interpolated.span, interpolated.tagSpan, payload.span, ...parts.map((part) => part.span)].map((span) =>
      written(source, span),
    ),
    ["pattern`a${n}b${m}`", "pattern", "`a${n}b${m}`", "n", "m"],
  );
  assert.deepEqual([payload.span.line, payload.span.column], [2, 11]);
  const astral = ofKind(entryNamed(document.entries, "z").value, "tagged");
  assert.deepEqual([written(source, astral.tagSpan), astral.payload.span.column], ["𝓉ag", 7]);
});

test("a power binds tighter than a prefix and groups to the right, and a superscript is a postfix power", () => {
  const shape = (source: string): string => {
    const grouped = (expression: Expr): string => {
      switch (expression.kind) {
        case "binary":
          return `(${grouped(expression.left)} ${expression.operator} ${grouped(expression.right)})`;
        case "unary":
          return `(${expression.operator}${grouped(expression.operand)})`;
        case "number":
          return expression.integer?.text ?? String(expression.value);
        case "reference":
          return expression.name;
        case "call":
          return `${grouped(expression.base)}(…)`;
        case "member":
          return `${grouped(expression.base)}.${expression.name}`;
        case "group":
          return `(${grouped(expression.inner)})`;
        default:
          return expression.kind;
      }
    };
    return grouped(entryNamed(tree(`a: ${source}`).entries, "a").value);
  };
  assert.equal(shape("-2^2"), "(-(2 ^ 2))");
  assert.equal(shape("2^3^2"), "(2 ^ (3 ^ 2))");
  assert.equal(shape("2^(-2)"), "(2 ^ ((-2)))");
  assert.equal(shape("2^(-3)*4"), "((2 ^ ((-3))) * 4)");
  assert.equal(shape("a * b^2"), "(a * (b ^ 2))");
  assert.equal(shape("-x²"), "(-(x ^ 2))");
  assert.equal(shape("10⁻³"), "(10 ^ -3)");
  assert.equal(shape("f(x)²"), "(f(…) ^ 2)");
  assert.equal(shape("a.b²"), "(a.b ^ 2)");
  assert.equal(shape("x⁰"), "(x ^ 0)");
  assert.equal(shape("90s²"), "quantity", "a unit's superscript is the unit's");
  assert.equal(shape("(90s)²"), "((quantity) ^ 2)");
});

test("a unit is what follows its number that the grammar does not read there, glued or after a space", () => {
  const readAs = (source: string): Expr => entryNamed(tree(`a: ${source}`).entries, "a").value;
  const unitOf = (source: string) => {
    const quantity = ofKind(readAs(source), "quantity");
    return [quantity.value, quantity.unit, quantity.terms];
  };
  assert.deepEqual(unitOf("250g"), [250, "g", undefined]);
  assert.deepEqual(unitOf("1_500ms"), [1500, "ms", undefined]);
  assert.deepEqual(unitOf("12.5 cm"), [12.5, "cm", undefined]);
  assert.deepEqual(unitOf("40%"), [40, "%", undefined]);
  assert.deepEqual(unitOf("40 %"), [40, "%", undefined]);
  assert.deepEqual(unitOf("100°C"), [100, "°C", undefined]);
  assert.deepEqual(unitOf("90°"), [90, "°", undefined]);
  assert.deepEqual(unitOf("5μs"), [5, "μs", undefined]);
  assert.deepEqual(unitOf("12m²"), [12, "m²", [{ name: "m", power: 2 }]]);
  assert.deepEqual(unitOf("1s⁻¹"), [1, "s⁻¹", [{ name: "s", power: -1 }]]);
  assert.deepEqual(unitOf("9.81 m/s²"), [
    9.81,
    "m/s²",
    [
      { name: "m", power: 1 },
      { name: "s", power: -2 },
    ],
  ]);
  assert.deepEqual(unitOf("5N·m"), [
    5,
    "N·m",
    [
      { name: "N", power: 1 },
      { name: "m", power: 1 },
    ],
  ]);
  assert.equal(readAs("40 % 3").kind, "binary", "an operator with an operand after it is the grammar's");
  assert.equal(readAs("40% * 2").kind, "binary");
  assert.equal(readAs("5\n").kind, "number", "a unit begins on its number's line");
});

test("a unit's spelling is read as a quantity in it would be", () => {
  assert.deepEqual(parseUnit("km/h"), [
    { name: "km", power: 1 },
    { name: "h", power: -1 },
  ]);
  assert.deepEqual(parseUnit("kg·m/s²"), [
    { name: "kg", power: 1 },
    { name: "m", power: 1 },
    { name: "s", power: -2 },
  ]);
  assert.deepEqual(parseUnit("%"), [{ name: "%", power: 1 }]);
  assert.equal(parseUnit("m/s/s"), undefined, "a unit has one slash");
  // A unit's text begins with its name: digits or a point before it make it no unit.
  for (const text of ["2", "e6", "2m", ".5m", "0m", "_m", "·m", "m·"]) assert.equal(parseUnit(text), undefined, text);
});

test("a unit's text is the whole text, nothing may follow it, not even a comment or a space", () => {
  for (const text of ["s // a comment", "s\n", "s ", "km/h//", " s", "km h"]) {
    assert.equal(parseUnit(text), undefined, JSON.stringify(text));
  }
});

test("every sigil entry is a node of its own, a definition a field marked #, and #name in a value a reference to it", () => {
  const kindOf = (source: string): string => {
    const [entry] = tree(source).entries;
    return entry!.kind === "field"
      ? entry!.definition
        ? "definition"
        : entry!.annotation
          ? "annotation"
          : "field"
      : entry!.kind;
  };
  assert.deepEqual(
    [
      "#recipe: { a: #int }",
      '@name: "Recipe"',
      "~locale: #localeTag",
      "~duration: { s: 1000, ms: 1 }",
      '~locale: "he"',
      "?gift: { message: _ }",
      "for k, v in xs { (k): v }",
      "if on { a: 1 }",
    ].map(kindOf),
    ["definition", "annotation", "axis", "axis", "axis", "requirement", "for", "if"],
  );
  const document = tree("#step: { tag: true | #string }\nbatter: #step & { tag: true }");
  assert.ok(entryNamed(document.entries, "step").definition);
  const [step] = ofKind(entryNamed(document.entries, "batter").value, "meet").operands;
  assert.deepEqual(step, { kind: "reference", name: "step", definition: true, span: step!.span });
});

test("a function is declared with a colon, and with an equals sign is an edit declaring one", () => {
  const document = tree("f(x): x\ng(a, b) = a + b");
  const [declared, edited] = [entryNamed(document.entries, "f"), entryNamed(document.entries, "g")];
  assert.deepEqual([declared.edit, edited.edit], [undefined, true]);
  assert.deepEqual(ofKind(edited.value, "function").parameters, ["a", "b"]);
});

test("a chain of one operator is one list, and another operator ends it", () => {
  const arms = Array.from({ length: 1000 }, (_, index) => `"v${index}"`).join(" | ");
  const chain = ofKind(entryNamed(tree(`e: ${arms}`).entries, "e").value, "disjunction");
  assert.equal(chain.arms.length, 1000);
  const mixed = ofKind(entryNamed(tree("m: a & b | c & d | e").entries, "m").value, "disjunction");
  assert.deepEqual(
    mixed.arms.map((arm) => (arm.kind === "meet" ? arm.operands.length : arm.kind)),
    [2, 2, "reference"],
  );
});

test("inside parentheses a line break is whitespace, so an operator may end a line", () => {
  // A dangling operator at the end of a line is one error, and the document survives.
  const broken = parse("a: 1 +\n  2\nb: 3");
  assert.deepEqual(codes(broken), ["syntax"]);
  assert.equal(entryNamed(broken.entries, "b").value.kind, "number");
  const ok = tree("a: (1 +\n  2)\nb: 3");
  assert.equal(ofKind(entryNamed(ok.entries, "a").value, "group").inner.kind, "binary");
  assert.equal(entryNamed(ok.entries, "b").value.kind, "number");
  assert.equal(entryNamed(tree("a: f(\n  1,\n  2\n)").entries, "a").value.kind, "call");
  assert.equal(
    ofKind(ofKind(entryNamed(tree("a: [(1 +\n  2)]").entries, "a").value, "list").items[0], "group").inner.kind,
    "binary",
  );
});

test("keys and unit suffixes in any script, and a name is NFC", () => {
  const document = tree(`
食谱: {
  份数: 4
  重量: 250克
}
рецепт: "блины"
מתכון: "לביבות"
`);
  const recipe = body(entryNamed(document.entries, "食谱").value);
  assert.equal(entryNamed(recipe, "份数").value.kind, "number");
  const weight = ofKind(entryNamed(recipe, "重量").value, "quantity");
  assert.deepEqual([weight.value, weight.unit], [250, "克"]);
  assert.ok(entryNamed(document.entries, "рецепт"));
  assert.ok(entryNamed(document.entries, "מתכון"));
  // A composed and a decomposed é are one key, so fragments meet on it.
  const nameOf = (source: string) => ofKind(parse(source).entries[0], "field").name;
  assert.equal(nameOf("café: 1"), nameOf("cafe\u0301: 1"));
});

test("a quoted key is a name, and NFC like one; a string value is kept as written", () => {
  assert.equal(ofKind(parse('"cafe\u0301": 1').entries[0], "field").name, "café");
  const value = ofKind(ofKind(parse('x: "cafe\u0301"').entries[0], "field").value, "string");
  assert.equal(value.value, "cafe\u0301");
});

test("the entries after a mistake are read", () => {
  const document = parse(`
a: @@
b: 2
c }{ nonsense }
d: 4
`);
  assert.deepEqual(
    document.errors.map((error) => [error.code, error.span.line]),
    [
      ["syntax", 2],
      ["syntax", 4],
    ],
  );
  assert.equal(entryNamed(document.entries, "b").value.kind, "number");
  assert.equal(entryNamed(document.entries, "d").value.kind, "number");
});

test("an unclosed struct makes its entry malformed, whose text writes no field", () => {
  const document = parse("x: {\n  y: 1\n");
  assert.deepEqual(messages(document), ["a `}` is missing before the end of the fragment"]);
  const x = entryNamed(document.entries, "x");
  assert.deepEqual([x.malformed, x.value.kind], [true, "error"]);
});

test("an error says what it expected and what it found, and where, an interpolation's where it is written, as its entry's", () => {
  const at = (source: string) =>
    parse(source).errors.map((error) => [error.message, error.span.line, error.span.column]);
  assert.deepEqual(at("a: ]"), [["a value is missing before `]`", 1, 4]]);
  assert.deepEqual(at('x: "a ${ % } b"'), [["a value is missing before `%`", 1, 10]]);
  const source = 'a: "x ${n +}"\nb: 2';
  const document = parse(source);
  assert.deepEqual(
    document.errors.map((error) => error.span.start),
    [source.indexOf("}")],
  );
  assert.equal(entryNamed(document.entries, "a").malformed, true);
  assert.equal(entryNamed(document.entries, "b").value.kind, "number");
});

test("an error names a lookalike in the name where it is placed, or else in the name just before it", () => {
  const colon = " — U+FF1A `：` resembles `:`, and is not it";
  assert.deepEqual(messagesOf("a： 1"), [`a \`:\` is missing between \`a：\` and \`1\`${colon}`]);
  assert.deepEqual(messagesOf("a：1"), [`\`a：1\` needs a value — write \`a：1: <value>\`${colon}`]);
  assert.deepEqual(messagesOf("x: [1, …#int]"), [
    "a `,` or a line break is missing before `#` — U+2026 `…` resembles `...`, and is not it",
  ]);
  assert.deepEqual(messagesOf("x: a ＜ b"), [
    "a `,` or a line break is missing before `＜` — U+FF1C `＜` resembles `<`, and is not it",
  ]);
  assert.deepEqual(
    messagesOf('x: ["a：" 2]'),
    ["a `,` or a line break is missing before `2`"],
    "a string's text is the author's",
  );
});

test("a fragment that opens with a brace, as a JSON object does, is told to drop the braces", () => {
  const said = "`{` cannot start an entry";
  const hint = " — drop the braces around the whole fragment";
  assert.deepEqual(messagesOf('{ "name": "Pancakes" }'), [`${said}${hint}`]);
  assert.deepEqual(messagesOf("/// document\n\n{ a: 1 }"), [`${said}${hint}`]);
  assert.deepEqual(messagesOf("x: 1\n{ a: 1 }"), [said], "a brace further down");
});

test("a malformed entry binds its field as ⊥, with its one error", () => {
  // An axis is `~name: value` too (SPEC §6.1): the value decides whether it declares or selects.
  assert.deepEqual(codes(parse('~env: "dev"')), [], "a string literal selects a key");
  assert.deepEqual(codes(parse('~env: ["dev", "prod"]')), [], "a list of keys declares a facet");
  for (const source of ["batter { tag }", "batter 1", "batter"]) {
    const document = parse(source);
    const batter = entryNamed(document.entries, "batter");
    assert.deepEqual([batter.malformed, batter.value.kind, document.errors.length], [true, "error", 1], source);
  }
});

test("use imports a bundle, and use with a colon is a field", () => {
  const imported = tree("use house_style\nheading: { n: 1 }");
  const uses = imported.entries.filter((entry): entry is UseEntry => entry.kind === "use");
  assert.deepEqual(
    uses.map((use) => use.bundle),
    ["house_style"],
  );
  assert.equal(
    imported.entries.filter((entry) => entry.kind === "field").length,
    1,
    "the fields beside it are untouched",
  );
  // A `///` before it does not hide it.
  const documented = tree("/// the shared unit table\nuse units\nid: 1");
  assert.equal(documented.entries.filter((entry) => entry.kind === "use").length, 1);
  assert.equal(entryNamed(tree("use: 5").entries, "use").value.kind, "number");
});

test("a bracket opens a sequence when its first entry is keyed", () => {
  const kind = (source: string) => ofKind(tree(`x: ${source}`).entries[0], "field").value.kind;
  for (const source of [
    "[a: 1]",
    "[a?: 1]",
    "[a = 1]",
    '["a": 1]',
    "[(k): 1]",
    "[_: #int]",
    "[pattern`a`: 1]",
    "[!pattern`a`: 1]",
    "[for v in xs { (v): 1 }]",
    "[if true { a: 1 }]",
  ]) {
    assert.equal(kind(source), "sequence", source);
  }
  for (const source of ["[a]", "[pattern`a`, pattern`b`]", "[(1 + 2)]", "[if]", "[...#int]"]) {
    assert.equal(kind(source), "list", source);
  }
});

test("the named use binds nothing, and what follows it stands", () => {
  const named = parse("use house_style (fonts, colours)\nx: 1");
  assert.deepEqual(codes(named), ["syntax"]);
  assert.deepEqual(
    named.entries.map((entry) => entry.kind),
    ["field"],
  );
});

test("a quoted name after a dot is the name it spells, NFC as a key is", () => {
  const member = (source: string) => entryNamed(parse(source).entries, "a").value;
  assert.deepEqual(
    ['a: m."b-c"', 'a: m."e\u0301"', "a: m.b"].map((source) => {
      const read = member(source);
      return read.kind === "member" ? read.name : read.kind;
    }),
    ["b-c", "\u00e9", "b"],
  );
});

test("a source past the depth budget costs its own entry, and the fragment is read on", () => {
  // The entry that nests too deep is malformed, its field ⊥ (SPEC §12.2); the root entries after it read.
  const deep = `${"{ a: ".repeat(20_000)}1${" }".repeat(20_000)}`;
  const document = parse(`x: ${deep}\ny: 7\nz: 8`);
  assert.deepEqual(codes(document), ["budget-depth"]);
  assert.deepEqual(entries(document), ["x ⊥", "y", "z"]);
  // Two of them say so twice, and neither spins on the entry it could not read.
  const two = promptly("two entries past the depth", 5_000, () => parse(`x: ${deep}\ny: ${deep}\nz: 9`));
  assert.deepEqual(codes(two), ["budget-depth", "budget-depth"]);
  assert.deepEqual(entries(two), ["x ⊥", "y ⊥", "z"]);
});

test("a stack that gives out before the budget leaves the tree the budget would", () => {
  // A budget no stack holds lets the host's stack give out first; the two differ in the message alone.
  const deep = `${"{ a: ".repeat(20_000)}1${" }".repeat(20_000)}`;
  for (const source of [
    `x: ${deep}\ny: 7`,
    `/// documented\nx: [${deep}]\ny: 7`,
    `x: "\${${deep}}"\ny: 7`,
    // An inner entry's error before the depth, and a character the lexer refused, are said once, not once a read.
    `x: { a: 1 1, b: ${deep} }\ny: 7`,
    `x: { a: \u0007, b: ${deep} }\ny: 7`,
  ]) {
    const budget = parse(source);
    const host = promptly("a read past the host's stack", 5_000, () => parse(source, { budgets: { depth: 1e9 } }));
    assert.deepEqual(entries(host), entries(budget), source.slice(0, 20));
    assert.deepEqual(codes(host), codes(budget), source.slice(0, 20));
    assert.ok(
      messages(host).at(-1)!.endsWith("this text nests deeper than this host's stack allows"),
      source.slice(0, 20),
    );
  }
  // The entry's own error before the depth ends its reading, so the depth is never reached (SPEC §12.2).
  const failedFirst = parse(`x: (*1) + ${deep}\ny: 7`, { budgets: { depth: 1e9 } });
  assert.deepEqual(codes(failedFirst), ["syntax"]);
  assert.deepEqual(entries(failedFirst), ["x ⊥", "y"]);
  // What reads a field past the depth is ⊥ quietly, as after any malformed entry, and no unknown name.
  const evaluation = load([{ document: parse(`x: ${deep}\nw: x\ny: 7`, { budgets: { depth: 1e9 } }) }]);
  assert.deepEqual(codes(evaluation), ["budget-depth"]);
});

test("a key spans its name past any sigil, a quoted name with its quotes, a computed key with its parentheses", () => {
  const source = 'x: { a: 1, "b c": 2, #d: 3, @e: 4, (f): 5 }';
  const fields = ofKind(entryNamed(tree(source).entries, "x").value, "struct").entries;
  assert.deepEqual(
    fields.map((entry) => ("keySpan" in entry ? written(source, entry.keySpan) : entry.kind)),
    ["a", '"b c"', "d", "e", "(f)"],
  );
});

test("parentheses are a group around what they hold, which keeps its own span", () => {
  const source = "a: x & ((y & z))";
  const meet = ofKind(entryNamed(tree(source).entries, "a").value, "meet");
  const outer = ofKind(meet.operands[1]!, "group");
  const inner = ofKind(outer.inner, "group");
  assert.deepEqual(
    [outer.span, inner.span, inner.inner.span].map((span) => written(source, span)),
    ["((y & z))", "(y & z)", "y & z"],
  );
  assert.equal(entryNamed(parse("b: ( )").entries, "b").value.kind, "error", "what holds no expression is no group");
});

test("an operation spans its first operand through its last, as a chain and a prefix do, a group its parentheses", () => {
  const source =
    "a: (1) + (2)\nb: (1) & (2) | 3\nc: -(1)\nd: (true) ? 1 : (2)\ne: ((x) == 1 ? y : z)\nf: (x).y == 1\ng: (x)";
  const values = tree(source).entries.map((entry) => written(source, ofKind(entry, "field").value.span));
  assert.deepEqual(values, [
    "(1) + (2)",
    "(1) & (2) | 3",
    "-(1)",
    "(true) ? 1 : (2)",
    "((x) == 1 ? y : z)",
    "(x).y == 1",
    "(x)",
  ]);
});
