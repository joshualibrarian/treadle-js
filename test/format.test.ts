/** `format`, treadle's one layout: what it normalizes, what it keeps as written, and that a fragment means what it meant. */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXAMPLES } from "../playground/examples.ts";
import { directoryFragments } from "../src/cli.ts";
import { DEFAULT_BUDGETS, format, parse } from "../src/index.ts";
import { readingOf } from "./corpus.ts";
import { SPEC_DIR } from "./spec.ts";
import { codes, exampleFragments, PACKAGE_ROOT } from "./support.ts";

/** What `source` formats to, which formats to itself. */
function formatted(source: string): string {
  const { text, errors } = format(source);
  assert.deepEqual(errors, []);
  assert.ok(text !== undefined, "parses clean");
  assert.equal(format(text).text, text, "formatting it again changes nothing");
  return text;
}

const lines = (...written: string[]): string => `${written.join("\n")}\n`;

test("a key is followed by one space, after its colon, its `?:` or its `=`", () => {
  assert.equal(formatted("a  :1"), "a: 1\n");
  assert.equal(formatted("a ?:#int"), "a?: #int\n");
  assert.equal(formatted("a=1"), "a = 1\n");
  assert.equal(formatted("?gift :{message:#string}"), "?gift: { message: #string }\n");
});

test("a path keeps its keys as written, a function at its end its parameters against its name", () => {
  assert.equal(formatted('"meteor-showers" . bar."x y"  :1'), '"meteor-showers".bar."x y": 1\n');
  assert.equal(formatted("tools.double (x):x*2"), "tools.double(x): x * 2\n");
});

test("a binary operator, and the ternary's marks, take a space on each side", () => {
  assert.equal(formatted("x: a&b|c+d==e*f"), "x: a & b | c + d == e * f\n");
  assert.equal(formatted("x: c?a:b"), "x: c ? a : b\n");
});

test("`/` and `^` written tight on both sides stay tight, as in `1/3` and `2^100`", () => {
  const written = lines("a: 1/3", "b: 2^100", "c: -5/8", "d: 2^3^2", "e: 10^(-3)", "f: (1 + 2)/3", "g: serves/2");
  assert.equal(formatted(written), written);
});

test("a unit is written as one word, against its number where the author wrote it so", () => {
  assert.equal(
    formatted(lines("a: 90 km/h", "b: 40%+5%", "c: 5N·m", "d: 5 $ + 1", "e: 12m² *2")),
    lines("a: 90 km/h", "b: 40% + 5%", "c: 5N·m", "d: 5 $ + 1", "e: 12m² * 2"),
  );
});

test("`/` and `^` written with a space on either side are spaced on both", () => {
  assert.equal(
    formatted(lines("a: serves / 2", "b: 10 /4", "c: 2^ 100", "d: 1/3 + 1 /3", "e: 10 ^(-3)")),
    lines("a: serves / 2", "b: 10 / 4", "c: 2 ^ 100", "d: 1/3 + 1 / 3", "e: 10 ^ (-3)"),
  );
  assert.equal(formatted("x: (a\n/b)"), lines("x: (a", "  / b)"));
});

test("ranges, prefix operators, the default mark, sigils, member access, calls and indexes are written tight", () => {
  assert.equal(
    formatted(lines("a: 1 .. 12", "b: - x", "c: ! x", "d: * 1 | 2", "e: x . y ( 1 , 2 ) [ 0 ]", "f: # x & ~ length")),
    lines("a: 1..12", "b: -x", "c: !x", "d: *1 | 2", "e: x.y(1, 2)[0]", "f: #x & ~length"),
  );
  assert.equal(formatted("f( a , b ): a"), "f(a, b): a\n");
  assert.equal(formatted("o: 0 ..  &  .. 5"), "o: 0.. & ..5\n");
  assert.equal(formatted("#s: { ! pattern`x.*`: _ }"), "#s: { !pattern`x.*`: _ }\n");
  assert.equal(formatted("t: [1, ... #int]"), "t: [1, ...#int]\n");
  assert.equal(formatted('n: m . "b-c" . d'), 'n: m."b-c".d\n');
  assert.equal(
    formatted(lines("a: (- x)", "b: - (x)", "c: 2 * (! x)", "d: ( * 1 | 2)")),
    lines("a: (-x)", "b: -(x)", "c: 2 * (!x)", "d: (*1 | 2)"),
    "in parentheses too",
  );
});

test("each is written as it reads: its variables joined by `, `, and its colon tight", () => {
  assert.equal(formatted("p: [each   k,v in {a:1} if v>0 :  k ]"), "p: [each k, v in { a: 1 } if v > 0: k]\n");
});

test("a struct and a sequence take a space inside their brackets, a list none, and an empty container none at all", () => {
  assert.equal(
    formatted(lines("a: {b: 1}", "c: [ 1 , 2 ]", "d: [e: 1,f: 2]", "f: {  }", "g: [ ]", "h: f( )")),
    lines("a: { b: 1 }", "c: [1, 2]", "d: [ e: 1, f: 2 ]", "f: {}", "g: []", "h: f()"),
  );
  assert.equal(
    formatted(lines("i: [for k, v in m { (k): v }]", "j: [(#isbn): #int]", 'k: ["a b": 1]', "l: [{ m: 1 }]")),
    lines("i: [ for k, v in m { (k): v } ]", "j: [ (#isbn): #int ]", 'k: [ "a b": 1 ]', "l: [{ m: 1 }]"),
  );
});

test("a container written on one line stays on one line, its entries joined by `, `", () => {
  assert.equal(formatted("a: { b: 1,c: 2 , }"), "a: { b: 1, c: 2 }\n");
  assert.equal(formatted("for k , v in m { (k): v }"), "for k, v in m { (k): v }\n");
});

test("a container written on several lines keeps the author's rows, and drops the separators that end them", () => {
  assert.equal(formatted("a: { b: 1, c: 2,\n d: 3,\n}"), lines("a: {", "  b: 1, c: 2", "  d: 3", "}"));
  assert.equal(formatted("a: [1,\n 2\n , 3]"), lines("a: [", "  1", "  2", "  3", "]"));
});

test("a container's first and last entries move off the lines of its brackets", () => {
  assert.equal(formatted("a: { b: 1\n c: 2 }"), lines("a: {", "  b: 1", "  c: 2", "}"));
});

test("each container broken across lines indents its rows two spaces; one opened on the same line shares the level", () => {
  assert.equal(
    formatted("a: {\nb: {\nc: 1\n}\n}\nd: [{\n e: 1\n}, {\n f: 2\n}]"),
    lines("a: {", "  b: {", "    c: 1", "  }", "}", "d: [{", "  e: 1", "}, {", "  f: 2", "}]"),
  );
});

test("inside parentheses, the author's line breaks are kept, a level in", () => {
  assert.equal(formatted("total: (prep\n+ cook)"), lines("total: (prep", "  + cook)"));
  assert.equal(formatted("x: f(\na,\n    b\n)"), lines("x: f(", "  a,", "  b", ")"));
});

test("in a run of one-line entries, the values start one space after the longest key", () => {
  assert.equal(
    formatted(lines("name: #text", "serves?: #int", "count = 2", '~locale: "es"')),
    lines("name:    #text", "serves?: #int", "count =  2", '~locale: "es"'),
  );
});

test("a blank line, a comment line or a multi-line entry ends a run", () => {
  assert.equal(
    formatted(lines("a: 1", "bbb: 2", "", "cc: 3", "d: 4", "// note", "e: 5", "ffff: {", "g: 1", "}", "h: 6")),
    lines("a:   1", "bbb: 2", "", "cc: 3", "d:  4", "// note", "e: 5", "ffff: {", "  g: 1", "}", "h: 6"),
  );
});

test("in a run, functions align their values after the longest function head, and fields after the longest key", () => {
  assert.equal(
    formatted(lines("abs(x): x", "clamp(x, low, high): x", "room: 1", "wider: 2")),
    lines("abs(x):              x", "clamp(x, low, high): x", "room:  1", "wider: 2"),
  );
  assert.equal(
    formatted(lines("double(n): n * 2", "room: 1", "wider: 2")),
    lines("double(n): n * 2", "room:  1", "wider: 2"),
  );
  assert.equal(
    formatted(lines("abs(x)=x", "clamp(x, low, high): x")),
    lines("abs(x) =             x", "clamp(x, low, high): x"),
  );
});

test("an entry with no key takes no part in aligning values", () => {
  assert.equal(formatted(lines("use units", "room: 1", "wider: 2")), lines("use units", "room:  1", "wider: 2"));
});

test("a row of several entries is aligned with nothing", () => {
  assert.equal(formatted(lines("a: 1, bb: 2", "ccc: 3", "d: 4")), lines("a: 1, bb: 2", "ccc: 3", "d:   4"));
});

test("trailing comments in a run line up two spaces after the longest line that has one", () => {
  assert.equal(
    formatted(lines("a: 1 // one", "bb: 22     // two", "longest: 333")),
    lines("a:       1   // one", "bb:      22  // two", "longest: 333"),
  );
  assert.equal(formatted("a: { b: 1 }    // alone"), "a: { b: 1 }  // alone\n");
});

test("a run lines up by the columns its text takes: two for a wide character, none for a mark or a joined emoji", () => {
  assert.equal(
    formatted(lines("面粉: 2斤 // flour", "糖: 3两", "abc: 1 // a")),
    lines("面粉: 2斤  // flour", "糖:   3两", "abc:  1    // a"),
  );
  assert.equal(formatted(lines("é: 1", "ab: 2")), lines("é:  1", "ab: 2"));
  assert.equal(
    formatted(lines('a: "👨‍👩‍👧" // family', "bb: 1 // b", "🍕: 2")),
    lines('a:  "👨‍👩‍👧"  // family', "bb: 1     // b", "🍕: 2"),
  );
});

test("a comment line that continues a trailing comment, in its column, stays in that column as it moves", () => {
  assert.equal(
    formatted(
      lines("a: 1          // first", "              // continues it", "bbb: 2  // second", "// not under one", "c: 3"),
    ),
    lines("a:   1  // first", "        // continues it", "bbb: 2  // second", "// not under one", "c: 3"),
  );
  assert.equal(
    formatted("x: {\n  a: 1 // one\n       // two\n      // not under one\n}"),
    lines("x: {", "  a: 1  // one", "        // two", "  // not under one", "}"),
  );
});

test("at most one blank line between entries, none just inside a bracket, one final newline and no trailing space", () => {
  assert.equal(
    formatted("\n\na: {\n\n  b: 1   \n\n\n  c: 2\n\n}\n\n\nd: 3   \n\n\n"),
    lines("a: {", "  b: 1", "", "  c: 2", "}", "", "d: 3"),
  );
  assert.equal(formatted(""), "");
  assert.equal(formatted(" \n\n"), "");
});

test("a comment stays with the entry it precedes or trails, re-indented", () => {
  assert.equal(
    formatted("a: { // about a\n      // before b\n b: 1    // after b\n\n// last\n}\n// end"),
    lines("a: {  // about a", "  // before b", "  b: 1  // after b", "", "  // last", "}", "// end"),
  );
  assert.equal(formatted("x: f(a, // first\n b)"), lines("x: f(a,  // first", "  b)"));
});

test("a doc comment stays directly above its entry, and a blank line between doc comments stays", () => {
  assert.equal(formatted("/// a file\n\n/// what x is\n\nx: 1"), lines("/// a file", "", "/// what x is", "x: 1"));
});

test("a comment's text is kept as written, but for the whitespace that ends its line", () => {
  assert.equal(formatted("//no space   \n///  doc\t\nx: 1 //  two"), lines("//no space", "///  doc", "x: 1  //  two"));
});

test("literals, names and quoted keys are printed exactly as written", () => {
  const written = lines(
    "a:        90_000ms",
    'b:        "tab\\there ${x  +  1}"',
    "c:        pattern`[a-z]+  `",
    "d:        1.50",
    "e:        instant`2026-01-01T00:00:00Z`",
    '"my key": 0010',
    "f:        10⁻³",
  );
  assert.equal(formatted(written), written);
  const decomposed = "cafe\u0301: 5µs\n";
  assert.equal(formatted(decomposed), decomposed, "a name as written, not as names are compared");
});

test("a multiline string keeps its text byte for byte, wherever its entry moves", () => {
  assert.equal(
    formatted('a: {\n        s: """\n    kept\n  as is\n    """\n}'),
    lines("a: {", '  s: """', "    kept", "  as is", '    """', "}"),
  );
});

test("CRLF line ends become LF, inside a multiline string and a payload too, which read them as LF", () => {
  assert.equal(
    formatted('a:1\r\nb: """\r\n  x\r\n  """\r\nc: pattern`x\r\ny`\r\n'),
    'a: 1\nb: """\n  x\n  """\nc: pattern`x\ny`\n',
  );
});

test("JSON's `\\uXXXX` escapes in a string, its key or an interpolation's, are written `\\u{X…}`; a payload and a multiline string keep theirs", () => {
  assert.equal(
    formatted('a: "caf\\u00e9 \\uD83D\\uDE00 \\\\u0041 \\u{e9}"'),
    'a: "caf\\u{E9} \\u{1F600} \\\\u0041 \\u{e9}"\n',
  );
  assert.equal(formatted('"k\\u0041y": "${"\\u0000"}"'), '"k\\u{41}y": "${"\\u{0}"}"\n');
  const raw = lines("p: pattern`\\u00e9`", 'm: """', "  \\u00e9", '  """');
  assert.equal(formatted(raw), raw);
  assert.equal(format('a: "\\uD83D"').text, undefined, "a lone surrogate is an error, and its fragment is left alone");
});

test("a byte-order mark stays where it is", () => {
  assert.equal(formatted("\uFEFFa:1"), "\uFEFFa: 1\n");
});

test("a fragment with a syntax error is left alone: no text, and its errors", () => {
  const broken = "a: {\nb 1";
  assert.deepEqual(format(broken), { errors: parse(broken).errors });
  assert.deepEqual(codes(format(broken)), ["syntax", "syntax"]);
});

test("a fragment whose pattern written whole is refused is left alone too, with that refusal", () => {
  assert.deepEqual(codes(format("x:   pattern`a{9999999}`\n")), ["budget-pattern-program"]);
  assert.equal(format("x:   pattern`a{9999999}`\n").text, undefined);
});

test("a document as deep as the depth budget lets it, however it nests, formats", () => {
  const nested = (opener: string, closer: string) =>
    `x: ${opener.repeat(DEFAULT_BUDGETS.depth)}1${closer.repeat(DEFAULT_BUDGETS.depth)}`;
  for (const [opener, closer] of [
    ["{ a: ", " }"],
    ["{\na: ", "\n}"],
    ["[", "]"],
    ["(\n", "\n)"],
    ["[1][", "]"],
    ['"${', '}"'],
    ["true ? ", " : 0"],
  ] as const) {
    assert.ok(formatted(nested(opener, closer)).startsWith("x: "), opener);
  }
});

test("a container of more entries than a call takes arguments formats", () => {
  const written = `x: { ${Array.from({ length: 130_000 }, (_, place) => `a${place}: ${place}`).join(", ")} }\n`;
  assert.deepEqual(format(written), { text: written, errors: [] });
});

/** The bundle with each fragment that parses formatted, checked to format to itself. */
const formattedBundle = (fragments: { name: string; source: string }[]) =>
  fragments.map((fragment) => {
    const { text } = format(fragment.source);
    return text === undefined ? fragment : { ...fragment, source: formatted(text) };
  });

/** The ```treadle blocks of a Markdown file. */
function markdownExamples(path: string): string[] {
  return [...readFileSync(path, "utf8").matchAll(/^```treadle\n([\s\S]*?)^```$/gm)].map((match) => match[1]!);
}

test("every treadle example in the docs and the playground means what it meant, formatted", () => {
  const documents = [
    ...["README.md", "TUTORIAL.md", "SPEC.md"].map((document) => join(SPEC_DIR, document)),
    join(PACKAGE_ROOT, "README.md"),
  ];
  const examples = join(SPEC_DIR, "examples");
  type Bundle = { name: string; source: string }[];
  const bundles: [where: string, fragments: Bundle][] = [
    ...documents.flatMap((document) =>
      markdownExamples(document).map((source, index): [string, Bundle] => [
        `${document}, example ${index + 1}`,
        [{ name: "main", source }],
      ]),
    ),
    ...EXAMPLES.map((example): [string, Bundle] => [example.title, exampleFragments(example)]),
    ...readdirSync(examples)
      .filter((directory) => statSync(join(examples, directory)).isDirectory())
      .map((directory): [string, Bundle] => [join(examples, directory), directoryFragments(join(examples, directory))]),
  ];
  for (const [where, fragments] of bundles) {
    assert.equal(readingOf(formattedBundle(fragments)), readingOf(fragments), where);
  }
});
