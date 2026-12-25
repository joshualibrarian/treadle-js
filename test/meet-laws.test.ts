/** The meet's laws (SPEC §2.7, §3.3, §3.4, §9) on documents a seeded generator writes, and on cases written by hand: `&` commutes, associates and is idempotent in one chain, `|` commutes, `&` distributes over `|`, a field meets alike at the root and nested, its fragments meet as one chain of `&`, a disjunction's claims meet every shape its fragments write, an edit comes to one value however the field before it is written, an edit read through a name is a value, a shape after an edit meets what it gives, list items and tails meet as fields do, a chain reports the same faults however it is grouped, and split where no operand is at fault by itself, a claim's field is one value however it is read, and arms a cheap check drops cost no steps. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { load, type TreadleError, toHost, type Value, verify } from "../src/index.ts";

/** What an operand may write beyond plain data and shapes, which a law is judged with or without. */
type Feature = "disjunctions" | "annotations";

const DEFINITIONS = `~length: { cm: 1/100, m: 1 }
#A: { x: #int, y?: #string }
#B: { x: 1..9, z?: 1..3 }
#E: { x: #int, w?: { q: #int } }
#G: { pattern\`[xy]\`: #int, _: #string }
#L: [...#int]
#S: [a: #int, b?: #int]
#Q: { x?: ~length, y?: 1m..2m }
#C: { x?: *3 | #int, _: #int }
#D: #A | #B
#F: { @k?: #int, x?: _ }
`;

/** The forms an operand's leaf takes, each with the feature it writes. */
const LEAVES: readonly (readonly [string, Feature?])[] = [
  ["1"],
  ["2"],
  ["0"],
  ['"a"'],
  ["true"],
  ["null"],
  ["#int"],
  ["#string"],
  ["_"],
  ["1..5"],
  ["2.5"],
  ["1m"],
  ["100cm"],
  ["~length"],
  ["[a: 1]"],
  ["[b: 2, a: 1]"],
  ["[]"],
  ["{}"],
  ["#A"],
  ["#B"],
  ["#E"],
  ["#G"],
  ["#L"],
  ["#S"],
  ["#Q"],
  ["#C", "disjunctions"],
  ["#D", "disjunctions"],
  ["(*1 | 2)", "disjunctions"],
  ["(1 | 2)", "disjunctions"],
  ["(#int | #string)", "disjunctions"],
  ['(*"a" | "b")', "disjunctions"],
  ["#F", "annotations"],
  ["{ @k: 1 }", "annotations"],
  ['{ @k: "s" }', "annotations"],
];

/** The keys a struct an operand writes may hold, each with the feature it writes. */
const KEYS: readonly (readonly [string, Feature?])[] = [["x"], ["y"], ["z"], ["w"], ["@k", "annotations"]];

/** Operands written from a seed with `features`: one seed, the same operands. */
class Operands {
  private readonly leaves: string[];
  private readonly keys: string[];

  constructor(
    private seed: number,
    private readonly features: ReadonlySet<Feature>,
  ) {
    const allowed = ([, feature]: readonly [string, Feature?]): boolean => !feature || features.has(feature);
    this.leaves = LEAVES.filter(allowed).map(([form]) => form);
    this.keys = KEYS.filter(allowed).map(([key]) => key);
  }

  /** An operand at most `depth` containers deep. */
  next(depth = 2): string {
    const roll = this.random();
    if (depth <= 0 || roll < 0.5) return this.pick(this.leaves);
    if (roll < 0.78) {
      const keys = this.keys.filter(() => this.random() < 0.5);
      return `{ ${keys.map((key) => `${key}: ${this.next(depth - 1)}`).join(", ")} }`;
    }
    if (roll < 0.86) return `[${this.next(depth - 1)}]`;
    const operator = this.features.has("disjunctions") && this.random() < 0.6 ? "|" : "&";
    return `(${this.next(depth - 1)} ${operator} ${this.next(depth - 1)})`;
  }

  private pick<T>(choices: readonly T[]): T {
    return choices[Math.floor(this.random() * choices.length)]!;
  }

  /** xorshift32: a fixed sequence for each seed. */
  private random(): number {
    this.seed ^= this.seed << 13;
    this.seed ^= this.seed >>> 17;
    this.seed ^= this.seed << 5;
    return (this.seed >>> 0) / 4_294_967_296;
  }
}

/** What a load comes to: the export at a path, a struct's fields sorted, a sequence's in order, a length in metres whichever unit spells it (SPEC §6.2), and annotations among them; the codes it reports, each once; and whether it reports none. */
interface Outcome {
  value: string;
  codes: string;
  clean: boolean;
}

/** `fragments`, named `a`, `b`, … in load order, loaded, and what they come to at `path`, each error `apart` says is another field's own left out. */
function outcomeOf(
  fragments: readonly string[],
  path: readonly string[],
  apart: (error: TreadleError) => boolean = () => false,
): Outcome {
  const named = fragments.map((source, index) => ({ name: String.fromCharCode(97 + index), source }));
  const evaluation = load(named, { standardLibrary: false });
  let value = toHost(evaluation.root, {
    struct: (entries) => Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    sequence: (entries) => ({ sequence: entries }),
    quantity: ({ value, unit }) => ({ metres: Number((value * (unit === "cm" ? 0.01 : 1)).toPrecision(12)) }),
    annotationsUnder: "@",
  });
  for (const step of path) value = (value as Record<string, unknown> | undefined)?.[step];
  const errors = verify(evaluation).filter((error) => !apart(error));
  return {
    value: JSON.stringify(value) ?? "nothing",
    codes: [...new Set(errors.map((error) => error.code))].sort().join(" "),
    clean: errors.length === 0,
  };
}

/** `v` written as `expression`, beside the definitions. */
const meetOf = (expression: string): Outcome => outcomeOf([`${DEFINITIONS}v: ${expression}\n`], ["v"]);

/** An outcome's value, and whether it reports anything: which error a ⊥ reports follows the order its operands are written in (SPEC §3.7, §12.2). */
const judged = ({ value, clean }: Outcome): Outcome => ({ value, clean, codes: "" });

/** How many triples of operands each law is judged on. */
const OPERANDS = 150;

/** One case of a law: what it writes, and the two outcomes the law says are one. */
type Case = readonly [written: string, left: unknown, right: unknown];

/** The cases of `law` for `OPERANDS` triples written from `seed` with `features`. */
function casesOf(seed: number, features: readonly Feature[], law: (a: string, b: string, c: string) => Case[]): Case[] {
  const operands = new Operands(seed, new Set(features));
  return Array.from({ length: OPERANDS }, () => law(operands.next(), operands.next(), operands.next())).flat();
}

/** Each case of a law comes to one outcome. */
function holds(cases: readonly Case[]): void {
  for (const [written, left, right] of cases) assert.deepEqual(left, right, written);
}

/** A law judged by hand on one pair of loads: what each side's fragments write, and the path both are read at. */
const byHand =
  (written: string, left: readonly string[], right: readonly string[], path: readonly string[]) => (): Case[] => [
    [written, judged(outcomeOf(left, path)), judged(outcomeOf(right, path))],
  ];

/** Whether an error says a claim is undecided: said once for a disjunction however many fields hold it, and seen in the value, which leaves the field out (SPEC §3.4). */
const undecided = ({ code }: TreadleError): boolean => code === "undecided";

/** `{ v: a } & e`, `e: { v = r }`, and the same edit a ternary chooses, against `{ v: a } & { v: r }`: a name and a ternary hand over a value, never an edit (SPEC §9). */
const editsReadByName = (): Case[] =>
  casesOf(0xa2b, ["disjunctions"], (a, r) => {
    const met = judged(outcomeOf([`${DEFINITIONS}x: { v: ${a} } & { v: ${r} }\n`], ["x", "v"], undecided));
    return [
      [
        `{ v: ${a} } & e, e: { v = ${r} }`,
        judged(outcomeOf([`${DEFINITIONS}e: { v = ${r} }\nx: { v: ${a} } & e\n`], ["x", "v"], undecided)),
        met,
      ],
      [
        `{ v: ${a} } & (true ? { v = ${r} } : {})`,
        judged(outcomeOf([`${DEFINITIONS}x: { v: ${a} } & (true ? { v = ${r} } : {})\n`], ["x", "v"], undecided)),
        met,
      ],
    ];
  });

/** A field written as one chain, at the root or one level down, as two literals of one chain, and across two fragments, then edited in a third: one value (SPEC §9). */
const editsAfterEachWriting = (): Case[] =>
  casesOf(0xed17, ["disjunctions"], (a, b, c) => {
    const edited = (first: string, ...more: string[]): Outcome =>
      judged(outcomeOf([`${DEFINITIONS}${first}`, ...more, `n: { v = ${c} }\n`], ["n", "v"]));
    const chain = edited(`n: { v: (${a}) & (${b}) }\n`);
    const atRoot = judged(outcomeOf([`${DEFINITIONS}v: (${a}) & (${b})\n`, `v = ${c}\n`], ["v"]));
    return [
      [`v: ${a} & ${b}, then v = ${c}, and one level down`, atRoot, chain],
      [`n: { v: ${a} } & { v: ${b} }, then n: { v = ${c} }`, chain, edited(`n: { v: ${a} } & { v: ${b} }\n`)],
      [
        `n: { v: ${a} }, then n: { v: ${b} }, then n: { v = ${c} }`,
        chain,
        edited(`n: { v: ${a} }\n`, `n: { v: ${b} }\n`),
      ],
    ];
  });

const SHAPES = "#A: { a?: #int }\n#B: { b?: #int }\n";
const MUG = '#mug: { colour: "white" }\n';
const SIZED = "#s: { n: 1..10 & 4 }\n";
const ARMS = "#circle: { radius: #int }\n#square: { side: #int }\n#lab: { label?: #string }\n";
const STEP = "#step: { minutes?: #int, pattern`[a-z]+`: #step | #int }\n#shaped: #step & { serves?: #int }\n";

/** A field's fragments at the root, and the same fragments one level down: one outcome (SPEC §2.7, §3.3). */
const rootAndNested = (): Case[] =>
  casesOf(0x5eed, ["disjunctions"], (a, b) => [
    [
      `v: ${a}, then v: ${b}`,
      outcomeOf([`${DEFINITIONS}v: ${a}\n`, `v: ${b}\n`], ["v"]),
      outcomeOf([`${DEFINITIONS}n: { v: ${a} }\n`, `n: { v: ${b} }\n`], ["n", "v"]),
    ],
  ]);

/** Whether `written`, loaded alone, is no fault of its own: undecided, or with a demand another operand may answer, at most. */
const faultless = (written: string): boolean =>
  meetOf(written)
    .codes.split(" ")
    .every((code) => code === "" || code === "undecided" || code === "missing-required");

/** `(a | b) & c` against `(a & c) | (b & c)`, an arm whose meet is ⊥ dropped, its demands judged once the load is whole, where neither `a | b` nor `c` is a fault of its own (SPEC §3.4). */
const distributes = (): Case[] =>
  casesOf(0xd157, ["disjunctions"], (a, b, c) => {
    if (!faultless(`${a} | ${b}`) || !faultless(c)) return [];
    const kept = [a, b].filter((arm) => faultless(`${arm} & ${c}`));
    const distributed =
      kept.length === 2
        ? meetOf(`(${a} & ${c}) | (${b} & ${c})`)
        : kept.length === 1
          ? meetOf(`${kept[0]} & ${c}`)
          : { value: "nothing", codes: "", clean: false };
    return [[`(${a} | ${b}) & ${c}`, judged(meetOf(`(${a} | ${b}) & ${c}`)), judged(distributed)]];
  });

/** What a load reports: each fault by its code and the path it is about, each once, sorted (SPEC §12.2). */
function faultsOf(fragments: readonly string[], { standardLibrary = false } = {}): string {
  const named = fragments.map((source, index) => ({ name: String.fromCharCode(97 + index), source }));
  const errors = verify(load(named, { standardLibrary }));
  return [...new Set(errors.map(({ code, path }) => `${code} at ${path ?? "no field"}`))].sort().join(", ");
}

/** A chain of three operands written flat and grouped: the same faults; and split across three fragments, at the root and one level down, the same where no operand is at fault by itself (SPEC §2.7, §12.2). */
const faultsAlike = (): Case[] =>
  casesOf(0xe77, ["disjunctions"], (a, b, c) => {
    const nested = faultsOf([`${DEFINITIONS}n: { v: (${a}) & (${b}) & (${c}) }\n`]);
    const grouped: Case = [
      `n: { v: (${a} & ${b}) & ${c} }`,
      faultsOf([`${DEFINITIONS}n: { v: ((${a}) & (${b})) & (${c}) }\n`]),
      nested,
    ];
    if ([a, b, c].some((operand) => faultsOf([`${DEFINITIONS}v: ${operand}\n`]) !== "")) return [grouped];
    return [
      grouped,
      [
        `n: { v: ${a} }, then n: { v: ${b} }, then n: { v: ${c} }`,
        faultsOf([`${DEFINITIONS}n: { v: ${a} }\n`, `n: { v: ${b} }\n`, `n: { v: ${c} }\n`]),
        nested,
      ],
      [
        `v: ${a}, then v: ${b}, then v: ${c}`,
        faultsOf([`${DEFINITIONS}v: ${a}\n`, `v: ${b}\n`, `v: ${c}\n`]),
        faultsOf([`${DEFINITIONS}v: (${a}) & (${b}) & (${c})\n`]),
      ],
    ];
  });

/** What `fragments` report, against the faults they hold: `faults`, each by its code and path. */
const reports = (written: string, fragments: readonly string[], faults: readonly string[]) => (): Case[] => [
  [written, faultsOf(fragments, { standardLibrary: true }), [...faults].sort().join(", ")],
];

/** A list's items written across fragments, and its tail as shapes give it, against one chain of `&`, at the root and one level down: one outcome (SPEC §2.7, §3.3). */
const listsAlike = (): Case[] =>
  casesOf(0x115, ["disjunctions"], (a, b, c) => {
    const tails = `${DEFINITIONS}#ta: [...${a}]\n#tb: [...${b}]\n`;
    return [
      [
        `v: [${a}], then v: [${b}]`,
        judged(outcomeOf([`${DEFINITIONS}v: [${a}]\n`, `v: [${b}]\n`], ["v"])),
        judged(outcomeOf([`${DEFINITIONS}v: [${a}] & [${b}]\n`], ["v"])),
      ],
      [
        `n: { v: [${a}] }, then n: { v: [${b}] }`,
        judged(outcomeOf([`${DEFINITIONS}n: { v: [${a}] }\n`, `n: { v: [${b}] }\n`], ["n", "v"])),
        judged(outcomeOf([`${DEFINITIONS}n: { v: [${a}] & [${b}] }\n`], ["n", "v"])),
      ],
      [
        `#ta: [...${a}], #tb: [...${b}], v: #ta, then v: #tb, then v: [${c}]`,
        judged(outcomeOf([`${tails}v: #ta\n`, "v: #tb\n", `v: [${c}]\n`], ["v"])),
        judged(outcomeOf([`${tails}v: #ta & #tb & [${c}]\n`], ["v"])),
      ],
    ];
  });

/** A list item's field written as one chain, as two literals and across two fragments, and its shapes' tails composed, as two shapes and across two fragments, then edited in a third: one value (SPEC §9). */
const editsInItems = (): Case[] =>
  casesOf(0xed1e, ["disjunctions"], (a, b, c) => {
    const tails = `${DEFINITIONS}#ta: [...{ v: ${a} }]\n#tb: [...{ v: ${b} }]\n#tab: [...{ v: (${a}) & (${b}) }]\n`;
    const edited = (first: string, ...more: string[]): Outcome =>
      judged(outcomeOf([first, ...more, `n: [{ v = ${c} }]\n`], ["n"]));
    const chain = edited(`${DEFINITIONS}n: [{ v: (${a}) & (${b}) }]\n`);
    const composed = edited(`${tails}n: #tab\n`);
    return [
      [
        `n: [{ v: ${a} }] & [{ v: ${b} }], then n: [{ v = ${c} }]`,
        edited(`${DEFINITIONS}n: [{ v: ${a} }] & [{ v: ${b} }]\n`),
        chain,
      ],
      [
        `n: [{ v: ${a} }], then n: [{ v: ${b} }], then n: [{ v = ${c} }]`,
        edited(`${DEFINITIONS}n: [{ v: ${a} }]\n`, `n: [{ v: ${b} }]\n`),
        chain,
      ],
      [`n: #ta & #tb, then n: [{ v = ${c} }]`, edited(`${tails}n: #ta & #tb\n`), composed],
      [`n: #ta, then n: #tb, then n: [{ v = ${c} }]`, edited(`${tails}n: #ta\n`, "n: #tb\n"), composed],
    ];
  });

/** `[a | b] & [c]` against `[(a & c) | (b & c)]`, as `distributes` judges them; and a shape's `a | b` met with `c` through its tail as through its item (SPEC §3.4). */
const distributesInLists = (): Case[] =>
  casesOf(0xd15e, ["disjunctions"], (a, b, c) => {
    const shapes = `${DEFINITIONS}#t: [...(${a} | ${b})]\n#i: [${a} | ${b}]\n`;
    const throughShapes: Case = [
      `#t: [...(${a} | ${b})] & [${c}], and #i: [${a} | ${b}] & [${c}]`,
      judged(outcomeOf([`${shapes}v: #t & [${c}]\n`], ["v"])),
      judged(outcomeOf([`${shapes}v: #i & [${c}]\n`], ["v"])),
    ];
    if (!faultless(`${a} | ${b}`) || !faultless(c)) return [throughShapes];
    const kept = [a, b].filter((arm) => faultless(`${arm} & ${c}`));
    const distributed =
      kept.length === 2
        ? judged(meetOf(`[(${a} & ${c}) | (${b} & ${c})]`))
        : kept.length === 1
          ? judged(meetOf(`[${kept[0]} & ${c}]`))
          : { value: "nothing", codes: "", clean: false };
    return [[`[${a} | ${b}] & [${c}]`, judged(meetOf(`[${a} | ${b}] & [${c}]`)), distributed], throughShapes];
  });

/** What `value` holds at `keys`, field by field. */
const valueAt = (value: Value | undefined, ...keys: string[]): Value | undefined =>
  keys.reduce<Value | undefined>(
    (reached, key) => (reached && "fields" in reached ? reached.fields.get(key)?.value : undefined),
    value,
  );

/** A claim's field, given by its shape and read in it, read by name, through an arm and as an operand: the value built where the claim is written (SPEC §3.5). */
const builtOnce = (): Case[] => {
  const source = `#S: { n: #int, t: { m: n }, e?: #int }
#R: { z: #int }
x: #S & { n: 2 }
y: (#S | #R) & { n: 2 }
xByName: x
xThroughArm: (x | [1]) & { e: 1 }
xAsOperand: x & { e: 1 }
yByName: y
yThroughArm: (y | [1]) & { e: 1 }
yAsOperand: y & { e: 1 }
`;
  const loaded = load([{ name: "a", source }], { standardLibrary: false });
  const errors = verify(loaded);
  const { root } = loaded;
  const readers = ["ByName", "ThroughArm", "AsOperand"];
  const read = (claim: string): Record<string, boolean> =>
    Object.fromEntries(readers.map((by) => [by, valueAt(root, `${claim}${by}`, "t") === valueAt(root, claim, "t")]));
  const each = Object.fromEntries(readers.map((by) => [by, true]));
  return [
    [
      "x: #S & { n: 2 } and y: (#S | #R) & { n: 2 }, read by name, through an arm and as an operand",
      { x: read("x"), y: read("y"), clean: errors.length === 0 },
      { x: each, y: each, clean: true },
    ],
  ];
};

/** A piece's shapes, `#piece` written as `piece`: a part demands its `kind`, an assembly holds pieces, and a sequence of assemblies. */
const pieceShapes = (piece: string): string => `#detail: { name?: #string, _: _ }
#part: { name?: #string, kind: "panel" | "screw", finish?: _, pattern\`[a-z][a-z0-9]*\`: #detail }
#assembly: { name?: #string, count?: #int, steps?: [pattern\`[a-z][a-z0-9]*\`: #assembly], pattern\`[a-z][a-z0-9]*\`: #piece }
#piece: ${piece}
`;

/** Three rooms of three beds, each bed a sequence of six steps, every piece an assembly. */
const HOUSE = (() => {
  const steps = Array.from({ length: 6 }, (_, step) => `s${step}: { count: ${step + 1} }`).join(", ");
  const beds = Array.from({ length: 3 }, (_, bed) => `b${bed}: { name: "b${bed}", steps: [${steps}] }`).join(", ");
  const rooms = Array.from({ length: 3 }, (_, room) => `r${room}: { name: "r${room}", ${beds} }`).join("\n  ");
  return `house: #assembly & {\n  ${rooms}\n}\n`;
})();

/** The house's export, whether it is clean, and the steps it takes, where `#piece` is written as `piece`. */
function pieceLoad(piece: string): { value: string; clean: boolean; steps: number } {
  const loaded = load([{ name: "a", source: `${pieceShapes(piece)}${HOUSE}` }], {
    standardLibrary: false,
  });
  const errors = verify(loaded);
  const { root, budget } = loaded;
  return { value: JSON.stringify(toHost(root)), clean: errors.length === 0, steps: budget.stepsTaken };
}

/** A piece of three arms, of which a part drops by the demand nothing answers and a sequence by its kind, takes the steps of the one arm that is left, and a tenth more at most: a cheap check drops an arm before anything under it is built (SPEC §3.4, §11). */
const armsDroppedCheaply = (): Case[] => {
  const one = pieceLoad("#assembly");
  const three = pieceLoad("#part | #assembly | [pattern`[a-z][a-z0-9]*`: #assembly]");
  const within = three.steps <= one.steps + one.steps / 10;
  return [
    [
      "#piece: #part | #assembly | [pattern: #assembly], against #piece: #assembly",
      {
        value: three.value,
        clean: three.clean,
        steps: within ? "within a tenth" : `${three.steps} against ${one.steps}`,
      },
      { value: one.value, clean: one.clean, steps: "within a tenth" },
    ],
  ];
};

test("a nested field's entries meet as one chain, a key rule's shape judging the claim's data, and its fragments meet alike at the root and one level down", () => {
  holds([
    ...byHand(
      "n: { x: ({ a: 1 } | { k: 3 }) & #B }, then n: { x: #A }",
      [`${SHAPES}n: { x: ({ a: 1 } | { k: 3 }) & #B & #A }\n`],
      [`${SHAPES}n: { x: ({ a: 1 } | { k: 3 }) & #B }\n`, "n: { x: #A }\n"],
      ["n", "x"],
    )(),
    ...byHand(
      'n: { x: (#circle | #square) & { side: 1, label: "a" } }, then n: { x: #lab }',
      [`${ARMS}n: { x: (#circle | #square) & { side: 1, label: "a" } & #lab }\n`],
      [`${ARMS}n: { x: (#circle | #square) & { side: 1, label: "a" } }\n`, "n: { x: #lab }\n"],
      ["n", "x"],
    )(),
    [
      "x: #shaped & { prep: { minutes: \"ten\" } }, its key rule's shape judging the claim's data",
      outcomeOf([`${STEP}x: { prep: { minutes: "ten" } & (#step | #int) }\n`], ["x"]),
      outcomeOf([`${STEP}x: #shaped & { prep: { minutes: "ten" } }\n`], ["x"]),
    ],
    ...rootAndNested(),
  ]);
});

test("a disjunction's claims meet every shape the field's fragments write, as one chain", () => {
  const flat = [`${SHAPES}x: ({ a: 1 } | { k: 3 }) & #B & #A\n`];
  holds([
    ...byHand(
      "x: ({ a: 1 } | { k: 3 }) & #B, then x: #A",
      flat,
      [`${SHAPES}x: ({ a: 1 } | { k: 3 }) & #B\n`, "x: #A\n"],
      ["x"],
    )(),
    ...byHand(
      "x: #A, then x: ({ a: 1 } | { k: 3 }) & #B",
      flat,
      [`${SHAPES}x: #A\n`, "x: ({ a: 1 } | { k: 3 }) & #B\n"],
      ["x"],
    )(),
    ...byHand(
      "x: { a: 1 } | { k: 3 }, then x: #B, then x: #A",
      flat,
      [`${SHAPES}x: { a: 1 } | { k: 3 }\n`, "x: #B\n", "x: #A\n"],
      ["x"],
    )(),
  ]);
});

test("an edit keeps the constraints of a shape before it, the data it gives dropped", () => {
  holds([
    ...byHand(
      "x: #s, then x: { n = 11 }",
      [`${SIZED}x: { n: 1..10 & 11 }\n`],
      [`${SIZED}x: #s\n`, "x: { n = 11 }\n"],
      ["x"],
    )(),
    ...byHand(
      "m: { x: #s }, then m: { x: { n = 11 } }",
      [`${SIZED}m: { x: { n: 1..10 & 11 } }\n`],
      [`${SIZED}m: { x: #s }\n`, "m: { x: { n = 11 } }\n"],
      ["m", "x"],
    )(),
    ...byHand("x: #s & { n = 11 }", [`${SIZED}x: { n: 1..10 & 11 }\n`], [`${SIZED}x: #s & { n = 11 }\n`], ["x"])(),
    ...editsAfterEachWriting(),
  ]);
});

test("what a name, a call or a ternary gives is a value, never an edit", () => {
  holds([
    ...byHand(
      "x: { a: 1 } & e, e: { a = 2 }",
      ["x: { a: 1 } & { a: 2 }\n"],
      ["e: { a = 2 }\nx: { a: 1 } & e\n"],
      ["x"],
    )(),
    ...byHand(
      "x: { a: 1 } & f(2), f(k): { a = k }",
      ["x: { a: 1 } & { a: 2 }\n"],
      ["f(k): { a = k }\nx: { a: 1 } & f(2)\n"],
      ["x"],
    )(),
    ...byHand(
      "x: { a: 1 } & (t ? { a = 2 } : {})",
      ["x: { a: 1 } & { a: 2 }\n"],
      ["t: true\nx: { a: 1 } & (t ? { a = 2 } : {})\n"],
      ["x"],
    )(),
    ...editsReadByName(),
  ]);
});

test("edits are strictly sequential: a shape after an edit meets what it gives", () => {
  holds(
    byHand(
      'x: { colour = "blue" } & #mug',
      [`${MUG}x: { colour: "blue" } & #mug\n`],
      [`${MUG}x: { colour = "blue" } & #mug\n`],
      ["x"],
    )(),
  );
});

test("`&` commutes, associates and is idempotent in one chain, and `|` commutes", () => {
  holds(
    casesOf(0x7ead1e, ["disjunctions"], (a, b, c) => {
      const throughNames = (first: string, second: string): Outcome =>
        outcomeOf([`${DEFINITIONS}p: ${a}\nq: ${b}\nv: ${first} & ${second}\n`], ["v"]);
      return [
        [`${a} & ${b}`, judged(meetOf(`${a} & ${b}`)), judged(meetOf(`${b} & ${a}`))],
        [`(${a} & ${b}) & ${c}`, judged(meetOf(`(${a} & ${b}) & ${c}`)), judged(meetOf(`${a} & (${b} & ${c})`))],
        [`${a} & ${b} & ${c}`, judged(meetOf(`${a} & ${b} & ${c}`)), judged(meetOf(`${a} & (${b} & ${c})`))],
        [`p & q, p: ${a}, q: ${b}`, judged(throughNames("p", "q")), judged(throughNames("q", "p"))],
        [`${a} & ${a}`, meetOf(`${a} & ${a}`), meetOf(a)],
        [`${a} | ${b}`, meetOf(`${a} | ${b}`), meetOf(`${b} | ${a}`)],
      ];
    }),
  );
});

test("a meet with a disjunction meets each arm, as `&` distributes over `|`, in a list's item and through its tail too", () => {
  holds([...distributes(), ...distributesInLists()]);
});

test("a list's items, and the tails its shapes give, come to what one chain of `&` comes to across fragments", () => {
  holds(listsAlike());
});

test("an edit in a list's item comes to one value however the item is written before it", () => {
  holds(editsInItems());
});

test("a chain meets alike at the root and nested, and a field's fragments alike one level down and two", () => {
  holds(
    casesOf(0x2007, ["disjunctions"], (a, b) => [
      [
        `v: ${a} & ${b}, and nested two levels down`,
        outcomeOf([`${DEFINITIONS}v: (${a}) & (${b})\n`], ["v"]),
        outcomeOf([`${DEFINITIONS}n: { m: { v: (${a}) & (${b}) } }\n`], ["n", "m", "v"]),
      ],
      [
        `n: { v: ${a} }, then n: { v: ${b} }, and two levels down`,
        outcomeOf([`${DEFINITIONS}n: { v: ${a} }\n`, `n: { v: ${b} }\n`], ["n", "v"]),
        outcomeOf([`${DEFINITIONS}n: { m: { v: ${a} } }\n`, `n: { m: { v: ${b} } }\n`], ["n", "m", "v"]),
      ],
    ]),
  );
});

test("a field's fragments come to what one chain of `&` comes to, and are clean where it is", () => {
  holds(
    casesOf(0xc4a1, [], (a, b) => [
      [
        `n: { v: ${a} }, then n: { v: ${b} }`,
        judged(outcomeOf([`${DEFINITIONS}n: { v: ${a} }\n`, `n: { v: ${b} }\n`], ["n", "v"])),
        judged(outcomeOf([`${DEFINITIONS}n: { v: (${a}) & (${b}) }\n`], ["n", "v"])),
      ],
    ]),
  );
});

test("three fragments with disjunctions among them come to what one chain comes to", () => {
  holds(
    casesOf(0xd15c, ["disjunctions"], (a, b, c) => [
      [
        `n: { v: ${a} }, then n: { v: ${b} }, then n: { v: ${c} }`,
        judged(outcomeOf([`${DEFINITIONS}n: { v: ${a} }\n`, `n: { v: ${b} }\n`, `n: { v: ${c} }\n`], ["n", "v"])),
        judged(outcomeOf([`${DEFINITIONS}n: { v: (${a}) & (${b}) & (${c}) }\n`], ["n", "v"])),
      ],
    ]),
  );
});

test("a fault is said at its place: two fields one edit makes ⊥ are two, and a cycle is the field that holds it", () => {
  holds([
    ...reports(
      'x: #o & ({ g: true } & eb), y: #o & eb & { g: true }, eb: { m = "y" }',
      [
        '#o: { g?: #bool, m?: #string, ?g: { m: "x" } }\neb: { m = "y" }\nx: #o & ({ g: true } & eb)\ny: #o & eb & { g: true }\n',
      ],
      ["conflict at x.m", "conflict at y.m"],
    )(),
    ...reports(
      "y: { v: 1, gift: y & { q: v } }",
      ["y: { v: 1, gift: y & { q: v } }\n"],
      ["reference-cycle at y.gift"],
    )(),
  ]);
});

test("a chain reports the same faults however it is grouped, and split where no operand is at fault by itself: a claim beside a field's ⊥ is judged against every shape of the field", () => {
  holds(faultsAlike());
});

test("a claim no field holds is judged where it is read, one a call's body builds included", () => {
  holds(
    reports(
      'make(n): #info & { name: n, nmae: n }, a: make("Ada").name',
      ['#info: { name: #string }\nmake(n): #info & { name: n, nmae: n }\na: make("Ada").name\n'],
      ["field-not-allowed at a.nmae"],
    )(),
  );
});

test("a nested field ⊥ by its sequence order meets nothing below it", () => {
  holds(
    reports(
      "plan: { steps: [ fry = 3 ] }, then plan: #plan & { steps: [ fry: 1, mix: 2 ] }",
      [
        "plan: { steps: [ fry = 3 ] }\n",
        "#plan: { steps: [ mix?: #int, fry?: #int, _: #int ] }\nplan: #plan & { steps: [ fry: 1, mix: 2 ] }\n",
      ],
      ["sequence-order at plan.steps"],
    )(),
  );
});

test("a claim's field is the value built where the claim is written, read by name, through an arm or as an operand", () => {
  holds(builtOnce());
});

test("arms a cheap check drops cost no steps: a part's question and sequence drop before anything under them is built", () => {
  holds(armsDroppedCheaply());
});
