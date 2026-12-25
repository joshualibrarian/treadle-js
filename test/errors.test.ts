/** Errors (SPEC §12.2) as a host reads them: the code, the place, the line format, the rendering and the order. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSchema, ERROR_CODES, formatError, load, parse, renderError, verify } from "../src/index.ts";
import { cases, expectedOf } from "./corpus.ts";
import { DOCUMENTS_DIR } from "./spec.ts";
import { EDIT_HINT, loadOf, loadOne, single } from "./support.ts";

test("every code in the vocabulary is one the conformance suite reports, and the suite reports no other", () => {
  // A code nothing produces is dead vocabulary; one no case reports is unpinned.
  const reported = new Set<string>();
  for (const testCase of cases(DOCUMENTS_DIR)) {
    for (const error of expectedOf(testCase).errors) reported.add(error.code);
    for (const run of testCase.options.runs ?? []) for (const error of run.errors ?? []) reported.add(error.code);
  }
  assert.deepEqual([...reported].sort(), [...ERROR_CODES].sort());
});

test("an error formats on one line, its code first, then its place where it has one", () => {
  const errors = verify(load([{ name: "kitchen", source: "serves = 4\nserves = 5" }]));
  assert.deepEqual(errors.map(formatError), [
    "duplicate-name: kitchen:2:1: `serves` is edited twice in one literal — keep one edit",
  ]);
  // A budget exhausted by evaluation, and a missing @schema, belong to the whole load (SPEC §12.2).
  const expensive = loadOf([["main", 'x: { for i in 1..100000 { ("k${i}"): i } }\n']], { budgets: { steps: 1000 } });
  const exhausted = single(verify(expensive));
  assert.equal(
    formatError(exhausted),
    "budget-steps: a comprehension's range of 100,000 integers is longer than the steps left",
  );
  assert.equal(renderError(exhausted, expensive.fragments), `error[budget-steps]: ${exhausted.message}`);
  const unmarked = single(checkSchema(loadOf([["main", "a: 1\n"]]), { id: "example", version: 1 }));
  assert.equal(
    formatError(unmarked),
    'schema-mismatch: this bundle has no `@schema` — add `@schema: { id: "example", version: 1 }`',
  );
});

test("a conflict between fragments is said at the later one, and names the earlier", () => {
  const evaluation = loadOf([
    ["base", "// base\nvalue: 1\n"],
    ["other", "\n\n\n\n// other\nvalue: 2\n"],
  ]);
  const conflict = single(verify(evaluation));
  assert.equal(formatError(conflict), `conflict: other:6:8: value: 2 and 1 are different values${EDIT_HINT}`);
  assert.equal(conflict.span.fragment, "other");
  assert.equal(conflict.related?.[0]?.span.fragment, "base");
});

test("a rendered error shows a character no one can see by its escape, and lines the caret up under that", () => {
  const evaluation = loadOf([["kitchen", 'label: "a\u{202E}b" & 2\n']]);
  assert.equal(
    renderError(single(verify(evaluation)), evaluation.fragments)
      .split("\n")
      .slice(3, 5)
      .join("\n"),
    ['1 | label: "a\\u{202E}b" & 2', `  | ${" ".repeat(22)}^`].join("\n"),
  );
});

test("a rendered error shows the line it points at, with a caret under it", () => {
  const evaluation = loadOf([["kitchen", `serves: 4${"\n".repeat(9)}prep: 10 & 20\n`]]);
  assert.equal(
    renderError(single(verify(evaluation)), evaluation.fragments),
    [
      "error[conflict]: prep: 20 and 10 are different values",
      "  --> kitchen:10:12",
      "   |",
      "10 | prep: 10 & 20",
      "   |            ^^",
      "  note: the other value (kitchen:10:7)",
    ].join("\n"),
  );
  const unwritten = load([{ name: "kitchen", document: parse("a: 1 & 2\n") }], { standardLibrary: false });
  assert.equal(
    renderError(single(verify(unwritten)), unwritten.fragments),
    "error[conflict]: a: 2 and 1 are different values\n  --> kitchen:1:8\n  note: the other value (kitchen:1:4)",
    "a fragment given as a parsed document has no source line to show",
  );
});

test("a rendered error's caret stands under the columns its text takes on the screen, two for a wide character", () => {
  const evaluation = loadOf([["main", '名字: "面条" & "米饭"\n']]);
  assert.equal(
    renderError(single(verify(evaluation)), evaluation.fragments)
      .split("\n")
      .slice(2, 5)
      .join("\n"),
    ["  |", '1 | 名字: "面条" & "米饭"', `  | ${" ".repeat(15)}^^^^^^`].join("\n"),
  );
});

test("a rendered line shows each tab as four spaces, and the caret stands under them", () => {
  const evaluation = loadOf([["main", "a: {\n\tb: 1 & 2\n}"]]);
  assert.deepEqual(
    renderError(single(verify(evaluation)), evaluation.fragments)
      .split("\n")
      .slice(3, 5),
    ["2 |     b: 1 & 2", `  | ${" ".repeat(11)}^`],
  );
});

test("a column counts code points, so a character outside the BMP is one column", () => {
  const evaluation = loadOf([["main", "🍕: 1 & 2\n"]]);
  const error = single(verify(evaluation));
  assert.equal(error.span.column, 8);
  assert.equal(
    renderError(error, evaluation.fragments).split("\n").slice(3, 5).join("\n"),
    ["1 | 🍕: 1 & 2", `  | ${" ".repeat(8)}^`].join("\n"),
  );
});

test("a load's errors come in the order of their places, fragment by fragment in load order", () => {
  const evaluation = loadOf([
    ["a", '#recipe: { name: #string, serves: #int }\npancakes: #recipe & {\n  name: "Pancakes"\n  srves: 4\n}\n'],
    ["b", "x: 1 & 2\n"],
  ]);
  assert.deepEqual(
    verify(evaluation).map((error) => `${error.code}: ${error.span.fragment}:${error.span.line}:${error.span.column}`),
    ["missing-required: a:2:1", "field-not-allowed: a:4:3", "conflict: b:1:8"],
  );
});

test("an error in a fragment of an imported bundle is placed by the bundle's name and the fragment's", () => {
  const imported = [{ name: "main", source: "y: 1 & 2" }];
  const evaluation = loadOf([["main", "use pantry\nx: 1"]], {
    imports: (bundle) => (bundle === "pantry" ? imported : null),
  });
  const error = single(verify(evaluation));
  assert.equal(error.span.fragment, "pantry:main");
  assert.equal(evaluation.fragments[error.span.fragmentIndex!], imported[0]);
  assert.equal(formatError(error), "conflict: pantry:main:1:8: y: 2 and 1 are different values");
  assert.match(renderError(error, evaluation.fragments), /--> pantry:main:1:8\n/);
});

test("a pattern's refusal is the character it refuses where the payload is the source read, else the literal", () => {
  const refusedAt = (source: string): number[] => {
    const error = single(verify(loadOne(source)));
    return [error.span.start, error.span.end];
  };
  for (const written of [
    "p: pattern`ab(?:c)`",
    "p: pattern`a\\`b(?:c)`",
    "p: pattern`x\\\\(?:c)`",
    "p: pattern`a\r\nb(?:c)`",
    "p: (pattern`ab(?:c)`)",
  ]) {
    assert.deepEqual(refusedAt(written), [written.indexOf("(?:"), written.indexOf("(?:") + 1], written);
  }
  const interpolated = `s: "${"a".repeat(50)}"\np: pattern\`\${s}(?:x)\``;
  assert.deepEqual(refusedAt(interpolated), [interpolated.indexOf("pattern`"), interpolated.length], "interpolated");
});

test("two edits of one field in one literal are said at the later, naming the earlier", () => {
  const source = 'x: { a = 1, a = 2, @n = 1, @n = 2, "q r" = 1, "q r" = 2, ("s") = 1, ("s") = 2 }';
  const text = ({ start, end }: { start: number; end: number }) => source.slice(start, end);
  const said = verify(loadOne(source)).map(({ code, span, related }) =>
    [code, text(span), ...(related ?? []).map((note) => text(note.span))].join(" | "),
  );
  assert.deepEqual(said, [
    "duplicate-name | a = 2 | a = 1",
    "duplicate-name | @n = 2 | @n = 1",
    'duplicate-name | "q r" = 2 | "q r" = 1',
    'duplicate-name | ("s") = 2 | ("s") = 1',
  ]);
});
