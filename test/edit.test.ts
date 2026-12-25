/** Editing (SPEC §9): what describes the value an edit leaves, as a host reads it. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationsOf, type Evaluation, inspect, verify } from "../src/index.ts";
import { assertClean, EDIT_HINT, field, loadMany, loadOf, ONLY_WRITTEN_EDITS, single } from "./support.ts";

test("an annotation outlives an edit of its field's value, and an edit that gives a container replaces it", () => {
  for (const [wrap, at, path] of [
    [(entry: string) => entry, (evaluation: Evaluation) => evaluation.root, "g"],
    [(entry: string) => `s: { ${entry} }`, (evaluation: Evaluation) => field(evaluation, "s"), "s.g"],
  ] as const) {
    const fragments = (...sources: string[]) =>
      loadOf(
        sources.map((source, index) => [`f${index}`, wrap(source)] as const),
        { standardLibrary: true },
      );
    const kept = assertClean(fragments('g: 1 & { @name: "x" }', "g = 2"));
    assert.equal(inspect(field(annotationsOf(at(kept), "g"), "name")), "x");
    const conflict = single(verify(fragments('g: 1 & { @name: "x" }', 'g = 2 & { @name: "y" }'))).message;
    assert.ok(conflict.startsWith(`${path}.@name: "y" and "x" are different values`), conflict);
    for (const edit of ['g = #label & { @name: "y" }', 'g = #label & { @name = "y" }']) {
      assert.equal(
        inspect(field(annotationsOf(at(assertClean(fragments('g: { @name: "x" }', edit))), "g"), "name")),
        "y",
      );
    }
    const container = assertClean(fragments('g: { k: 1 } & { @name: "x" }', 'g = { k: 2 } & { @name: "y" }'));
    assert.equal(inspect(field(annotationsOf(at(container), "g"), "name")), "y");
  }
});

test("the hint to write `=` is offered where the chain's own literals conflict, and never for a value a name, a call, a ternary, an arm or another entry of its literal hands over", () => {
  const message = (...sources: string[]): string => single(verify(loadMany(...sources))).message;
  assert.ok(message("x: { a: 1 } & { a: 2 }").endsWith(EDIT_HINT));
  assert.ok(message("x: { a: 1 }", "x: { a: 2 }").endsWith(EDIT_HINT));
  assert.ok(message("x: 1", "x: 2").endsWith(EDIT_HINT));
  for (const sources of [
    ["e: { a = 2 }\nx: { a: 1 } & e"],
    ["f(k): { a = k }\nx: { a: 1 } & f(2)"],
    ["x: { a: 1 } & (true ? { a = 2 } : {})"],
    ["e: 2\nx: 1", "x: e"],
    ["x: 1\nx: 2"],
    ["x: { a: 1 }\nx: { a: 2 }"],
  ]) {
    assert.ok(!message(...sources).includes("write `=`"), sources.join(" / "));
  }
});

test("a conflict at an `=` entry that a name, a call or a ternary hands over says only the field's own chain writes an edit", () => {
  const message = (source: string): string => single(verify(loadMany(source))).message;
  for (const source of [
    "#light: { after: 2 }\natNightfall(): { after = 4 }\nx: #light & atNightfall()",
    "e: { a = 2 }\nx: { a: 1 } & e",
    "f(k): { a = k }\nx: { a: 1 } & f(2)",
    "x: { a: 1 } & (true ? { a = 2 } : {})",
  ]) {
    assert.ok(message(source).endsWith(ONLY_WRITTEN_EDITS), source);
  }
  for (const source of ['#mug: { colour: "white" }\nx: { colour = "blue" } & #mug', "f: { a: 2 }\nx: { a: 1 } & f"]) {
    assert.ok(!message(source).includes("own chain"), source);
  }
});
