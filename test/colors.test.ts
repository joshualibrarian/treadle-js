/** Colours (SPEC §8.4): one colour however its payload spells it, exported as its canonical text, and built by a host from its text. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { bareColors, color, fromHost, inspect, parse, taggedColors, toHost } from "../src/index.ts";
import { assertClean, codes, field, loadedClean, loadOf, messages, runField } from "./support.ts";

test("a colour is spelt and exported by its canonical text", () => {
  const evaluation = loadedClean("a: color`#F80`\nb: color`#ff880080`");
  assert.equal(inspect(field(evaluation, "a")), "color`#ff8800`");
  assert.deepEqual(toHost(evaluation.root), { a: "#ff8800", b: "#ff880080" });
});

test("a host builds a colour from its text, and its string stays a string", () => {
  const handed = (value: unknown) =>
    loadOf([["main", "$s: { c: #color }\na: $s.c"]], { standardLibrary: true, constants: { s: { c: value } } });
  assert.deepEqual(toHost(assertClean(handed(color("#ABC"))).root), { a: "#aabbcc" });
  assert.equal(inspect(fromHost(color("#0008"))), "color`#00000088`");
  assert.deepEqual(messages(handed(color("orange"))), [
    '$s.c: the host\'s text "orange" is not a colour — write `#` and three, four, six or eight hex digits: `#f28c00`, or `#f28c0080` with alpha',
  ]);
  assert.deepEqual(messages(handed("#aabbcc")), [
    '$s.c: the host\'s answer does not satisfy `$s` — "#aabbcc" is not a #color',
  ]);
});

test("a host's function takes colours as their text and answers one it builds, at load and at a run", () => {
  const seen: unknown[][] = [];
  const mix = (a: unknown, b: unknown, by: unknown) => {
    seen.push([a, b, by]);
    return color("#808080");
  };
  const source = [
    "$colors: { mix(a, b, by): #color, teal: #color }",
    "$theme: { accent: #color }",
    "m: $colors.mix(color`#F00`, $colors.teal, 20)",
    "accent: $colors.mix($theme.accent, $colors.teal, 50)",
  ].join("\n");
  const evaluation = assertClean(loadOf([source], { constants: { colors: { mix, teal: color("#008080") } } }));
  assert.deepEqual(toHost(field(evaluation, "m")), "#808080");
  assert.deepEqual(toHost(runField(evaluation, "accent", { theme: { accent: color("#ABC") } }).value), "#808080");
  assert.deepEqual(seen, [
    ["#ff0000", "#008080", 20],
    ["#aabbcc", "#008080", 50],
  ]);
  const wrong = loadOf([source], { constants: { colors: { mix: () => "#808080", teal: color("#008080") } } });
  assert.deepEqual(codes(wrong), ["type-mismatch"]);
});

test("a colour field shows each colour literal bare, and takes each bare colour back as the tag, all else as written", () => {
  const pairs: [written: string, shown: string][] = [
    ["$colors.mix($colors.ink.muted, color`#f28c00`, 20%)", "$colors.mix($colors.ink.muted, #f28c00, 20%)"],
    ["color`#F80`", "#F80"],
    ["mix(color`#123456`,\n  color`#abcdef80`)", "mix(#123456,\n  #abcdef80)"],
    ["#partStyle & { ink: color`#face`, on: #facet }", "#partStyle & { ink: #face, on: #facet }"],
    ['"a ${color`#abc`} b" // color`#abc` #abc', '"a ${#abc} b" // color`#abc` #abc'],
    ['"#abc color`#abc`"', '"#abc color`#abc`"'],
    ["color`${color`#abc`}` & color`red` & instant`2026-12-25`", "color`${#abc}` & color`red` & instant`2026-12-25`"],
  ];
  for (const [written, shown] of pairs) {
    assert.equal(bareColors(written), shown, written);
    assert.deepEqual(taggedColors(shown), { text: written, errors: [] }, shown);
    assert.deepEqual(parse(`x: ${written}`).errors, [], written);
  }
});

test("a bare colour that is no colour is refused where its payload is written, and is still written as the tag", () => {
  const refused = (payload: string, start: number, line: number, column: number) => ({
    code: "color-syntax",
    message: `\`${payload}\` is not a colour — write \`#\` and three, four, six or eight hex digits: \`#f28c00\`, or \`#f28c0080\` with alpha`,
    span: { start, end: start + payload.length, line, column },
  });
  assert.deepEqual(taggedColors("mix(ink.muted, #f28c0, 20%)"), {
    text: "mix(ink.muted, color`#f28c0`, 20%)",
    errors: [refused("#f28c0", 15, 1, 16)],
  });
  assert.deepEqual(taggedColors("a\n  #12 & #f28c0x"), {
    text: "a\n  color`#12` & #f28c0x",
    errors: [refused("#12", 4, 2, 3)],
  });
  assert.equal(bareColors("color`#f28c0`"), "#f28c0");
});
