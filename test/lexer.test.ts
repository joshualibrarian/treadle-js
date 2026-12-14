/** The lexer (SPEC §2.1, §2.5): its tokens, and the errors only it raises; malformed input recovers, and never throws. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { lex, type Token } from "../src/lexer.ts";
import { unitText } from "../src/unit-text.ts";
import { codes, messages, ofKind, single } from "./support.ts";

const kinds = (source: string): string[] => lex(source).tokens.map((token) => token.kind);
const one = (source: string, at = 0): Token => lex(source).tokens[at]!;
const lexes = (source: string): boolean => lex(source).tokens.at(-1)?.kind === "eof";

test("consecutive line breaks are one token, and a trailing one is none", () => {
  assert.deepEqual(kinds("a: 1\n\n\nb: 2\n"), ["name", ":", "number", "newline", "name", ":", "number", "eof"]);
});

test("a definition and a leading-dot name lex as their parts", () => {
  assert.deepEqual(kinds("#step"), ["#", "name", "eof"]);
  assert.deepEqual(kinds("size: .large"), ["name", ":", ".", "name", "eof"]);
});

test("integers and floats lex as numbers, an integer exact past a double, separators between digits, in the fraction too", () => {
  assert.deepEqual(ofKind(one("31"), "number").integer?.text, "31");
  assert.equal(ofKind(one("1_000_000"), "number").value, 1000000);
  assert.deepEqual(ofKind(one("12_000"), "number").integer?.text, "12000");
  assert.deepEqual(ofKind(one("9007199254740993"), "number").integer?.text, "9007199254740993");
  assert.equal(ofKind(one("0.5"), "number").integer, undefined, "a float holds no integer's digits");
  assert.equal(ofKind(one("3.14"), "number").value, 3.14);
  assert.equal(ofKind(one("1_000.5"), "number").value, 1000.5);
  assert.deepEqual(lex("x: 1_000.000_5").errors, []);
  for (const [bad, fixed] of [
    ["1__0", "1_0"],
    ["1_", "1"],
    ["1_.5", "1.5"],
    ["1.5_", "1.5"],
    ["1.5__5", "1.5_5"],
  ]) {
    assert.deepEqual(
      messages(lex(`x: ${bad}`)),
      [`a \`_\` may appear only between two digits — write \`${fixed}\``],
      bad,
    );
  }
  assert.ok(lexes("1__0"), "and the stream reaches eof");
});

test("a superscript lexes as a power of its own, after whatever it follows", () => {
  const read = (source: string) =>
    lex(source)
      .tokens.filter((token) => token.kind !== "eof")
      .map((token) => (token.kind === "superscript" ? `sup ${token.integer?.text}` : token.kind));
  assert.deepEqual(read("90s²"), ["number", "name", "sup 2"]);
  assert.deepEqual(read("2²"), ["number", "sup 2"]);
  assert.deepEqual(read("10⁻³"), ["number", "sup -3"]);
  assert.deepEqual(read("x¹⁰"), ["name", "sup 10"]);
  assert.deepEqual(read("2^3"), ["number", "^", "number"]);
});
test("a string decodes its escapes", () => {
  assert.equal(one('"a\\n\\"b\\" \\u00e9"').text, 'a\n"b" é');
  assert.equal(one('"\\u{1F600}"').text, "\u{1F600}", "an astral one too");
});

test("a string not closed on its line is said where it opens", () => {
  const { message, span } = single(lex('a: "open').errors);
  assert.deepEqual([message, span.line, span.column], ["this string is not closed on its line", 1, 4]);
});

test("a multiline string is a token of its own, and loses its closing line's margin", () => {
  const token = lex('body: """\n    line one\n      indented\n    """').tokens[2]!;
  assert.equal(token.kind, "multilineString");
  assert.equal(token.text, "line one\n  indented");
});

test("a name is any run of characters not treadle's own, none begins with an ASCII digit, and with no keywords every word is one", () => {
  const name = (source: string): string | undefined => {
    const { tokens, errors } = lex(source);
    return tokens.length === 2 && tokens[0]!.kind === "name" && !errors.length ? tokens[0]!.text : undefined;
  };
  for (const text of [
    "€",
    "🍕",
    "½",
    "¿",
    "¡",
    "x·y",
    "·",
    "nº",
    "٣x",
    "x2",
    "e\u0301",
    "_",
    "°C",
    "a：b",
    "“x”",
    "a–b",
    "N⋅m",
    "a…",
    "x˚",
    "don't",
    "a;b",
    "a\\b",
  ]) {
    assert.equal(name(text), text.normalize("NFC"), text);
  }
  const own = [
    "²",
    "⁻",
    "\u00a0",
    "\u2003",
    "\u2028",
    "\u0001",
    "\u0008",
    "\u001b",
    "\u007f",
    "\u0085",
    "\ue000",
    "\uf8ff",
    "\u{f0000}",
    "\u{10fffd}",
    "\ufdd0",
    "\ufffe",
    "\u{1ffff}",
    "\u00ad",
    "\u034f",
    "\u115f",
    "\u1160",
    "\u17b4",
    "\u180e",
    "\u200b",
    "\u200d",
    "\u2060",
    "\u206f",
    "\u3164",
    "\ufeff",
    "\uffa0",
    "\ufff8",
    "\u{1bca3}",
    "\u{1d17a}",
    "\u{e0001}",
    "\u{e0fff}",
  ];
  for (const character of own) {
    assert.notEqual(
      name(`a${character}b`),
      `a${character}b`,
      `U+${character.codePointAt(0)!.toString(16)} is treadle's own`,
    );
  }
  assert.deepEqual(kinds("2x"), ["number", "name", "eof"], "a name begins with no ASCII digit");
  assert.deepEqual(kinds("for m in true"), ["name", "name", "name", "name", "eof"]);
});

test("a variation selector after a character of a name is part of it, and alone is refused", () => {
  for (const selector of ["\ufe0f", "\ufe00", "\u180b", "\u180f", "\u{e0100}", "\u{e01ef}"]) {
    assert.equal(one(`❤${selector}`).text, `❤${selector}`, selector);
    assert.deepEqual(codes(lex(`a: ${selector}`)), ["unexpected-character"], selector);
  }
});

test("a doc comment is a token and a line comment is not", () => {
  const tokens = lex("/// the serving size\nserves: 4 // trailing\n").tokens;
  assert.equal(tokens[0]!.kind, "docComment");
  assert.equal(tokens[0]!.text, "the serving size");
  assert.deepEqual(
    tokens.slice(1).map((token) => token.kind),
    ["newline", "name", ":", "number", "eof"],
  );
});

test("every punctuation kind is lexed from its own text, the longest first, in one stream with data", () => {
  const punctuation = "... && || == != <= >= .. { } [ ] ( ) : , . ? @ = # ~ $ + - * / % ^ < > & | !".split(" ");
  for (const text of punctuation) assert.deepEqual(kinds(text), [text, "eof"], text);
  assert.deepEqual(kinds("<= >= == != && || < > = ! & |"), [
    "<=",
    ">=",
    "==",
    "!=",
    "&&",
    "||",
    "<",
    ">",
    "=",
    "!",
    "&",
    "|",
    "eof",
  ]);
  assert.deepEqual(kinds("a+b-c*d/e%f"), [
    "name",
    "+",
    "name",
    "-",
    "name",
    "*",
    "name",
    "/",
    "name",
    "%",
    "name",
    "eof",
  ]);
  assert.deepEqual(kinds("even: n % 2 == 0 && (n % 10 != 0)"), [
    "name",
    ":",
    "name",
    "%",
    "number",
    "==",
    "number",
    "&&",
    "(",
    "name",
    "%",
    "number",
    "!=",
    "number",
    ")",
    "eof",
  ]);
  assert.deepEqual(kinds("{count: crowd ? 24 : 12}"), [
    "{",
    "name",
    ":",
    "name",
    "?",
    "number",
    ":",
    "number",
    "}",
    "eof",
  ]);
  assert.deepEqual(kinds('~size: "full"'), ["~", "name", ":", "string", "eof"]);
});

test("one bad character costs one message, and the rest of the document survives", () => {
  const lexed = lex("good: 1\nalso: 2\nbad\u200B: 3\nmore: 4\n");
  assert.deepEqual(
    lexed.errors.map((error) => [error.code, error.span.line]),
    [["unexpected-character", 3]],
  );
  assert.deepEqual(
    lexed.tokens.filter((token) => token.kind === "name").map((token) => token.text),
    ["good", "also", "bad", "more"],
    "every field after the bad character lexes",
  );
});

test("a bidi control is refused outside a string, in comments too (Trojan Source), and kept inside one", () => {
  for (const [source, named] of [
    ["a: 1 \u202Eevil", "U+202E"],
    ["// a\u202Eb\nx: 1", "U+202E"],
    ["/// a\u2066b\nx: 1", "U+2066"],
  ] as const) {
    assert.deepEqual(messages(lex(source)), [`${named} is allowed only in a string or a payload — delete it`], source);
  }
  const inside = lex('a: "\u202Eshalom\u202C"');
  assert.deepEqual(inside.errors, [], "an author's own right-to-left text is theirs");
  assert.equal(inside.tokens[2]!.kind, "string");
});

test("each bidi control in a comment is placed at its own column", () => {
  const columns = lex("x: 1 // a\u202E\u202Eb\u2066").errors.map((error) => error.span.column);
  assert.deepEqual(columns, [10, 11, 13]);
});

test("an error at an astral character spans the whole character", () => {
  const [refused] = lex("a: \u{F0000}").errors;
  assert.deepEqual([refused?.span.start, refused?.span.end], [3, 5]);
});

test("a unit's text puts its positive powers first", () => {
  const terms = [
    { name: "kg", power: 1 },
    { name: "s", power: -2 },
    { name: "m", power: 1 },
  ];
  assert.equal(unitText(terms), "kg·m/s²");
});

test("invisible but harmless spaces are whitespace (NBSP, ideographic space)", () => {
  assert.deepEqual(kinds("a:\u00A01\u3000b: 2"), ["name", ":", "number", "name", ":", "number", "eof"]);
});

test("a token's line and column are where it stands", () => {
  const second = lex("a: 1\nbb: 2").tokens.find((token) => token.text === "bb")!;
  assert.equal(second.line, 2);
  assert.equal(second.column, 1);
});

test("an unclosed \\u{…} never swallows the lines after it", () => {
  const open = lex('x: "\\u{41"\ny: 1\nz: { }');
  assert.deepEqual(
    open.tokens.filter((token) => token.kind === "name").map((token) => token.text),
    ["x", "y", "z"],
    "y and z survive",
  );
});
