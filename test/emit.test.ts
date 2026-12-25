/** The TypeScript emitter, checked by the compiler itself. Emission is treadle-js's own, not the language's. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeDefinitions, emitTypeScript, toHost } from "../src/index.ts";
import {
  assertClean,
  DURATION,
  loadMany,
  loadOne,
  promptly,
  reflect,
  STANDARD_TYPES,
  sharedShape,
  typecheck,
} from "./support.ts";

/** A schema with one of everything the emitter spells, a TypeScript keyword for a name among them. */
const EVERYTHING = `
/// How long a step takes: a fixed time, or until another step is done.
#timer: { kind: "fixed", length: ~duration } | { kind: "after", step: #string, wait: #number, from?: #timer }
#do: { at: #int }
/// One step of a recipe.
#step: {
  @name: { full: "Step" }
  label?: #label
  count: #int & 0..99
  code?: pattern\`[a-z]+\`
  shape?: #pattern
  timer?: #timer
  action?: #do
  when?: #instant
  tags?: [...#string]
  pair?: [#int, #string]
  scores?: { _: #int }
  steps?: [ pattern\`[a-z]+\`: #int ]
  mode?: *"a" | "b"
  ?timer: { count: _ }
  pattern\`x-[a-z]+\`: #string
}
`;

/** Compiles `emitted` under tsc --strict, outside the project, so the repository's own @types are not resolved. */
function assertCompiles(emitted: string): void {
  const directory = mkdtempSync(join(tmpdir(), "treadle-emit-"));
  try {
    writeFileSync(join(directory, "schema.gen.ts"), emitted);
    const strict = ["--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "ESNext"];
    assert.equal(
      typecheck([...strict, "schema.gen.ts"], directory),
      "",
      `generated TypeScript must compile:\n${emitted}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the emitter spells each shape the way TypeScript would", () => {
  // The shapes that are easy to get subtly wrong; the whole emission is compiled below.
  const emitted = emitTypeScript(
    reflect(
      "#Label: { full?: #string, abbrev?: #string }",
      "#Timer: ({ length: #string } | { from: #Timer, wait: #int })",
      "#N: { name?: #Label, timer: #Timer, count: #int & 0..99, _: _ }",
    ),
  );
  assert.match(emitted, /export interface Label \{/);
  assert.match(emitted, /full\?: string;/);
  assert.match(emitted, /export type Timer =/);
  assert.match(emitted, /from: Timer;/, "a contextual keyword is a legal property name, unquoted");
  assert.match(emitted, /timer: Timer;/);
  assert.match(emitted, /count: number \| string;/);
  assert.match(emitted, /Constrained: 0\.\.99/, "what the type system drops survives as prose");
  assert.match(emitted, /Open: the shape admits fields it does not name\./);
  assert.match(emitted, /The document side/, "the header says which half this is");
});

test("the emitter carries `///` and `@` into one doc block", () => {
  const emitted = emitTypeScript(
    reflect(
      "#Base: { @name?: #string }",
      `/// what a dish is made from
#Recipe: #Base & {
  @name: "Recipe"
  count?: #int
  _: _
}`,
    ),
  );
  assert.match(
    emitted,
    /\/\*\*\n \* what a dish is made from\n \* @name Recipe\n(?: \* [^\n]*\n)* \*\/\nexport interface Recipe \{/,
  );
});

test("a field name TypeScript cannot spell is quoted, and one it can is not", () => {
  const emitted = emitTypeScript(reflect('#N: { "a-b": #int, ok: #int, _: _ }'));
  assert.match(emitted, /"a-b": number \| string;/);
  assert.match(emitted, /\n {2}ok: number \| string;/);
});

test("a character no one can see is written by its escape, in a name, a literal and a doc block alike", () => {
  const emitted = emitTypeScript(
    reflect('#d: { @label: "safe\\u{202E}lacol", k: "x\\u{2066}y" | "z", "a\\u{202E}b": #int, _: _ }'),
  );
  assert.doesNotMatch(emitted, /[\u{202E}\u{2066}]/u);
  assert.match(emitted, /@label safe\\u\{202E\}lacol/);
  assert.match(emitted, /k: "x\\u\{2066\}y" \| "z";/);
  assert.match(emitted, /"a\\u\{202E\}b": number \| string;/);
});

test("a name holding a joiner or a variation selector is written by its escapes, and a type's name spells each as `_`", () => {
  const emitted = emitTypeScript(reflect('#N: { "a\\u{200D}b": #int, "c\\u{FE0F}": #int }', "#a\u{FE0E}: { n: #int }"));
  assert.doesNotMatch(emitted, /[\u{200D}\u{FE0E}\u{FE0F}]/u);
  assert.match(emitted, /"a\\u\{200D\}b": number \| string;/);
  assert.match(emitted, /"c\\u\{FE0F\}": number \| string;/);
  assert.match(emitted, /interface a_ \{/);
});

test("a field named in any script is a property as it is; two type names spelt alike are told apart", () => {
  const emitted = emitTypeScript(reflect('#N: { 斤: #int, "a b": #int }', "#€x: { n: #int }", "#£x: { m: #€x }"));
  assert.match(emitted, /\n {2}斤: number \| string;/);
  assert.match(emitted, /"a b": number \| string;/);
  assert.match(emitted, /interface _x \{/);
  assert.match(emitted, /interface _x_2 \{\n {2}m: _x;/);
});

test("`only` declares the definitions it names and every one they refer to, which compiles", () => {
  const definitions = reflect("#A: { x: #int }", "#B: { a: #A, c?: [...#C] }", "#C: { n: #int }", "#D: { d: #int }");
  const emitted = emitTypeScript(definitions, { only: ["#B"] });
  assert.match(emitted, /interface A \{/);
  assert.match(emitted, /interface B \{/);
  assert.match(emitted, /interface C \{/);
  assert.doesNotMatch(emitted, /interface D/, "what nothing named refers to is left out");
  assertCompiles(emitted);
});

test("a definition named for a TypeScript reserved word emits, and its references follow", () => {
  const emitted = emitTypeScript(reflect("#do: { at: #int }", "#step: { action: #do }"));
  assert.match(emitted, /interface do_ \{/, "`#do`, an ordinary name in treadle, dodges the TypeScript keyword");
  assert.match(emitted, /action: do_;/, "every reference dodges it the same way");
  assert.doesNotMatch(emitted, /interface do \{/);
  assert.match(
    emitTypeScript(reflect("#number: #int")),
    /type number_ =/,
    "a TypeScript primitive type's name is reserved too, and the standard library declares `#number`",
  );
  assert.match(emitted, /interface step \{/, "an ordinary name is untouched");
});

test("the generated schema compiles under tsc --strict", () => {
  const emitted = emitTypeScript(describeDefinitions(assertClean(loadOne(EVERYTHING, { standardLibrary: true }))));
  assertCompiles(emitted);
  assert.match(emitted, /shape\?: string;/, "a #pattern field holds a pattern's source text");
  assert.match(emitted, /pair\?: \[number \| string, string\];/, "a list's items by position");
  assert.match(emitted, /tags\?: Array<string>;/, "a list's tail");
});

test("a struct several fields share is declared once and named, so a shape whose fields share their parts emits promptly and compiles", () => {
  const definitions = describeDefinitions(loadOne(sharedShape(26), { standardLibrary: true }));
  const emitted = promptly("the emission", 1_000, () => emitTypeScript(definitions, { only: ["#d"] }));
  assert.ok(emitted.length < 5_000, `${emitted.length} characters`);
  assert.match(emitted, /export interface d_l25 \{\n {2}a: d_l24;\n {2}b: d_l24;\n\}/);
  assertCompiles(emitted);
});

test("a definition with no named fields emits as an interface of one index signature", () => {
  const emitted = emitTypeScript(reflect("#o: { _: #int }", "#p: { _: _ }", "#n: { pattern`[a-z]+`: #int }", "#e: {}"));
  assert.match(emitted, /export interface o \{ \[key: string\]: number \| string \}/);
  assert.match(emitted, /export interface p \{ \[key: string\]: unknown \}/);
  assert.match(emitted, /export interface n \{ \[key: string\]: number \| string \}/);
  assert.match(emitted, /export interface e \{ \[key: string\]: never \}/, "an empty closed struct admits no field");
});

test("the emitted types are what toHost exports by default, where an exact number may cross as its spelling", () => {
  const source = "#t: { d: ~duration, r: #rational, f: #float, n: #number }";
  const emitted = emitTypeScript(reflect(DURATION, STANDARD_TYPES, source));
  assert.match(emitted, /interface TreadleQuantity \{ value: number \| string; unit: string \}/);
  assert.match(emitted, /r: number \| string;/);
  assert.match(emitted, /f: number;/);
  assert.match(emitted, /export type number_ = number \| string;/, "arms that render alike are one arm");
  const evaluation = assertClean(
    loadMany(STANDARD_TYPES, DURATION, `${source}\nx: #t & { d: 1h + 30min, r: 1/3, f: 0.5, n: 2 }`),
  );
  assert.deepEqual(toHost(evaluation.root), { x: { d: { value: "3/2", unit: "h" }, r: "1/3", f: 0.5, n: 2 } });
});

test("a colour is emitted as the string toHost exports, and an instant as its milliseconds", () => {
  const source = "#t: { c: #color, at: #instant }";
  const emitted = emitTypeScript(reflect(source));
  assert.match(emitted, /c: string;/);
  assert.match(emitted, /at: number;/);
  const evaluation = assertClean(
    loadMany(`${source}\nx: #t & { c: color\`#F80\`, at: instant\`1970-01-01T00:00:01Z\` }`),
  );
  assert.deepEqual(toHost(evaluation.root), { x: { c: "#ff8800", at: 1000 } });
});

test("a reference with what its annotations say beside it is spelt as the reference", () => {
  const emitted = emitTypeScript(
    reflect(
      "#tag: { full?: #string, abbrev?: #string }",
      '#node: { told?: #tag & { @prominence: "simple" }, name?: #tag & { abbrev?: { @prominence: "advanced" } } }',
    ),
  );
  assert.match(emitted, /told\?: tag;/);
  assert.match(emitted, /name\?: tag;/);
  assertCompiles(emitted);
});

test("a list is a tuple of its items, its tail their rest", () => {
  const emitted = emitTypeScript(reflect("#r: { mixed: [#int, #string, ...#float], none: [] }"));
  assert.match(emitted, /mixed: \[number \| string, string, \.\.\.Array<number>\];/);
  assert.match(emitted, /none: \[\];/);
  assertCompiles(emitted);
});

test("a sequence's optional fields and key rules are spelt as a struct's are", () => {
  const emitted = emitTypeScript(reflect("#s: [ a: #int, b?: #string ]", "#m: [ pattern`[a-z]+`: #int ]"));
  assert.match(emitted, /b\?: string;/);
  assert.match(emitted, /export interface m \{ \[key: string\]: number \| string \}/);
});

test("a quantity a shape fixes is spelt literally; only an axis in type position needs TreadleQuantity", () => {
  const emitted = emitTypeScript(reflect(DURATION, "#u: { span: 1h + 30min, rest: 90s }"));
  assert.match(emitted, /span: \{ value: "3\/2"; unit: "h" \};/);
  assert.doesNotMatch(emitted, /TreadleQuantity/, "a fixed quantity is a literal, not a quantity type");
  assert.match(emitTypeScript(reflect(DURATION, "#v: { span: ~duration }")), /interface TreadleQuantity/);
});

test("a quantity type only a key rule gives declares TreadleQuantity too, in a struct and in a sequence", () => {
  for (const shape of ["#s: { _: ~duration }", "#q: [ pattern`[a-z]+`: ~duration ]"]) {
    const emitted = emitTypeScript(reflect(DURATION, shape));
    assert.match(emitted, /interface TreadleQuantity/, shape);
    assert.match(emitted, /\[key: string\]: TreadleQuantity/, shape);
  }
});

test("a function never crosses, so a field holding one is optional and never, and a function's arm leaves a union", () => {
  const emitted = emitTypeScript(
    reflect("#tool: { name: #string, run: #function, twice(x): x * 2 }", "#part: #function | #string"),
  );
  assert.match(emitted, /run\?: never;/);
  assert.match(emitted, /twice\?: never;/);
  assert.match(emitted, /name: string;/);
  assertCompiles(emitted);
});
