/** The values a host walks (SPEC §4.3): what they leave unanswered, their defaults, and where each was written. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatError,
  fromHost,
  inspect,
  isAnswer,
  meet,
  takeDefaults,
  unansweredDemands,
  writtenSpans,
} from "../src/index.ts";
import { assertClean, codes, field, loadedClean, loadMany, loadOf, ofKind, placedOf } from "./support.ts";

test("a pattern in a #pattern field is data and answers, and a bare pattern only constrains", () => {
  const evaluation = assertClean(
    loadMany("#notation: { shape: #pattern }\niso: #notation & { shape: pattern`[a-z]+` }"),
  );
  assert.equal(isAnswer(field(evaluation, "iso.shape")), true, "a pattern`…` in a #pattern field is data");
  assert.equal(
    isAnswer(field(loadMany("x: pattern`[a-z]+`"), "x")),
    false,
    "a bare pattern constrains; it is not data",
  );
});

test("a host is told the demands its load did not say, at the claim that writes the value, and at no place for a value it built", () => {
  const evaluation = loadMany('#recipe: { name: #string, serves: #int }\npancakes: #recipe & { name: "Pancakes" }');
  assert.deepEqual(codes(evaluation), ["missing-required"]);
  assert.deepEqual(unansweredDemands(evaluation, field(evaluation, "pancakes")), []);
  const recipes = assertClean(loadMany('#recipe: { name: #string, serves: 1..12 }\ntoast: { name: "Toast" }'));
  const recipe = field(recipes, "#recipe");
  const pancakes = meet(recipes, recipe, fromHost({ name: "Pancakes" })).value;
  assert.deepEqual(unansweredDemands(recipes, pancakes).map(formatError), [
    "missing-required: serves: has no value — its shape requires 1..12",
  ]);
  assert.deepEqual(unansweredDemands(recipes, meet(recipes, recipe, fromHost({ name: "Toast", serves: 1 })).value), []);
  const toast = meet(recipes, recipe, field(recipes, "toast")).value;
  assert.deepEqual(placedOf({ errors: unansweredDemands(recipes, toast) }), [
    "2:1: serves: has no value — its shape requires 1..12",
  ]);
});

test("a host value no arm of a type admits is refused for what the arms agree on, in the arms' words", () => {
  const types = loadedClean('#scale: #number & 0.25..2\n#size: "s" | "m"\n#either: #int | "auto"');
  const refusal = (type: string, value: unknown): string[] =>
    meet(types, field(types, type), fromHost(value)).errors.map(({ code, message }) => `${code}: ${message}`);
  assert.deepEqual(refusal("#scale", 3), ["out-of-range: 3 is outside 0.25..2"]);
  assert.deepEqual(refusal("#scale", 3.5), ["out-of-range: 3.5 is outside 0.25..2"]);
  assert.deepEqual(refusal("#scale", "x"), ['type-mismatch: "x" is not a #number & 0.25..2']);
  assert.deepEqual(refusal("#size", "xl"), ['conflict: no arm of "s" | "m" admits "xl"']);
  assert.deepEqual(refusal("#either", 3.5), ['no-disjunct: no arm of #int | "auto" admits 3.5']);
  assert.deepEqual(refusal("#scale", 1), []);
});

test("a host's demands walk spends the load's budgets, and says the one that stops it", () => {
  let nested: unknown = { a: 1 };
  for (let level = 0; level < 450; level++) nested = { a: nested };
  const deep = fromHost(nested, { budgets: { depth: 4_500 } });
  assert.deepEqual(unansweredDemands(loadOf([""], { budgets: { depth: 4_500 } }), deep), []);
  assert.deepEqual(
    unansweredDemands(loadOf([""]), deep).map(({ code, message }) => [code, message]),
    [["budget-depth", "evaluation nests deeper than 400 levels"]],
  );
});

test("a host takes every default of what has been read, at every depth", () => {
  const evaluation = assertClean(loadMany('config: { theme: *"light" | "dark", nested: { n: *1 | 2 } }'));
  const resolved = takeDefaults(field(evaluation, "config"));
  assert.equal(inspect(field(resolved, "theme")), "light");
  assert.equal(inspect(field(resolved, "nested.n")), 1);
});

test("a field tells where each fragment wrote it, in load order", () => {
  const evaluation = assertClean(
    loadOf([
      ["a", "kitchen: { pancakes: { serves: 4 } }"],
      ["b", 'kitchen: { for k in ["pancakes"] { (k): { serves: 4 } } }\ntoast: { serves: 1 }'],
      ["c", "kitchen: { pancakes: { serves: 4 } }"],
    ]),
  );
  const writtenAt = (path: string) => {
    const [container, key] = [path.slice(0, path.lastIndexOf(".")), path.slice(path.lastIndexOf(".") + 1)];
    const binding = ofKind(field(evaluation, container), "struct").fields.get(key)!;
    return writtenSpans(binding).map(({ fragment, line, column }) => `${fragment}:${line}:${column}`);
  };
  assert.deepEqual(writtenAt("kitchen.pancakes"), ["a:1:12", "b:1:36", "c:1:12"], "a generated field among them");
  assert.deepEqual(writtenAt("kitchen.pancakes.serves"), ["a:1:24", "b:1:43", "c:1:24"]);
  assert.deepEqual(writtenAt("toast.serves"), ["b:2:10"]);
});
