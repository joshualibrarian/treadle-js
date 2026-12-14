/** Whatever its nesting, a document within its budgets reads the same on a stack below Node's default, cold (SPEC §11). */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import {
  compilePattern,
  DEFAULT_BUDGETS,
  describeType,
  fromHost,
  inspect,
  isAnswer,
  load,
  meet,
  PatternError,
  takeDefaults,
  toHost,
  unansweredDemands,
  type Value,
  verify,
} from "../src/index.ts";
import { type Readings, readings } from "./cold-host.ts";
import { field } from "./support.ts";

/** A worker's V8 stack is this less Node's 192 KiB guard: some 880 KiB, against Node's default of 984. */
const BELOW_DEFAULT_STACK_MB = 1.05;

const DEPTH = DEFAULT_BUDGETS.depth;
const nested = (opener: string, closer: string, levels: number) => `${opener.repeat(levels)}1${closer.repeat(levels)}`;

/** Each way a document nests, as deep as the depth budget lets it. */
const DOCUMENTS: Record<string, string> = {
  list: `x: ${nested("[", "]", DEPTH)}`,
  struct: `x: ${nested("{ a: ", " }", DEPTH)}`,
  sequence: `x: ${nested("[a: ", "]", DEPTH)}`,
  paren: `x: ${nested("(", ")", DEPTH)}`,
  call: `f(x): x\nx: ${nested("f(", ")", DEPTH)}`,
  index: `x: ${nested("[1][", "]", DEPTH)}`,
  interpolation: `x: ${nested('"${', '}"', DEPTH)}`,
  ternary: `x: ${nested("true ? ", " : 0", DEPTH)}`,
  definition: `x: ${nested("{ #d: ", " }", DEPTH)}`,
  for: `x: ${nested("{ for x in [1] { a: ", " } }", DEPTH / 2)}`,
  if: `x: ${nested("{ if true { a: ", " } }", DEPTH / 2)}`,
  "list of struct": `x: ${nested("[{ a: ", " }]", DEPTH / 2)}`,
  "struct of list": `x: ${nested("{ a: [", "] }", DEPTH / 2)}`,
  "sequence of struct": `x: ${nested("[a: { a: ", " }]", DEPTH / 2)}`,
  "meet of structs": `x: ${nested("{ a: 1 } & { b: ", " }", DEPTH / 2)}`,
  "disjunction arm": `x: ${nested("*{ a: ", " } | 2", DEPTH / 2)}`,
  annotation: `x: ${nested("{ @name: { full: ", " } }", DEPTH / 2)}`,
  contract: `$site: ${nested("{ a: ", " }", DEPTH).replace("1", "#int")}`,
  "reference chain": `${Array.from({ length: DEPTH }, (_, level) => `a${level}: a${level + 1}`).join("\n")}\na${DEPTH}: 1`,
  "call chain": `${Array.from({ length: DEPTH }, (_, level) => `f${level}(x): f${level + 1}(x)`).join("\n")}\nf${DEPTH}(x): x\ny: f0(1)`,
  "member path": `x: ${nested("{ a: ", " }", DEPTH)}\ny: x${".a".repeat(DEPTH)}`,
  formula: `$tick: #int\nx: ${nested("{ a: ", " }", DEPTH).replace("1", "tick")}`,
};

const onSmallerStack = (source: string): Promise<Readings> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./cold-host.ts", import.meta.url), {
      workerData: [{ name: "main", source }],
      resourceLimits: { stackSizeMb: BELOW_DEFAULT_STACK_MB },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
  });

test("every entry point gives on a small stack what it gives on a large one", async () => {
  await Promise.all(
    Object.entries(DOCUMENTS).map(async ([nesting, source]) => {
      const onTheDefaultStack = readings([{ name: "main", source }]);
      assert.ok(!onTheDefaultStack.errors.includes("budget-depth"), `${nesting} is within the depth budget`);
      assert.deepEqual(await onSmallerStack(source), onTheDefaultStack, nesting);
    }),
  );
});

/** A budget no host's stack reaches. */
const PAST_ANY_STACK = { depth: 1_000_000_000 };

test("a pattern nested past this host's stack under a raised depth is budget-depth, never overflowed", () => {
  const groups = `${"(".repeat(200_000)}a${")".repeat(200_000)}`;
  const refusal = ["budget-depth", "this pattern nests deeper than this host's stack allows"];
  assert.throws(
    () => compilePattern(groups, { budgets: PAST_ANY_STACK }),
    (thrown: unknown) => thrown instanceof PatternError && thrown.code === refusal[0] && thrown.message === refusal[1],
  );
  const evaluation = load([{ name: "main", source: `p: pattern\`${groups}\`\nq: 1` }], { budgets: PAST_ANY_STACK });
  assert.deepEqual(
    verify(evaluation).map(({ code, message }) => [code, message]),
    [refusal],
  );
  assert.deepEqual(toHost(evaluation.root), { q: 1 }, "the load says it at the pattern and reads on");
});

/** `<name>0` to `<name>20000`, each the next, the last `end`. */
const chainOf = (name: string, end: string) =>
  `${Array.from({ length: 20_000 }, (_, level) => `${name}${level}: ${name}${level + 1}`).join("\n")}\n${name}20000: ${end}`;

test("a load nested past this host's stack under a raised depth is budget-depth, and ⊥, whatever reads the chain", () => {
  const readers: Record<string, string> = {
    "a field": chainOf("a", "1"),
    "a condition": `${chainOf("a", "true")}\nif a0 { x: 1 }`,
    "a contract": `${chainOf("#d", "{ n: #int }")}\n$site: #d0`,
    "a unit's size": `${chainOf("#s", "2")}\n~stuff: { u: 1, w: #s0 * 1u }\nq: 3w`,
  };
  for (const [reader, source] of Object.entries(readers)) {
    const evaluation = load([{ source }], { budgets: { depth: 100_000 } });
    assert.deepEqual(
      verify(evaluation).map(({ code, message }) => [code, message]),
      [["budget-depth", "the load nests deeper than this host's stack allows"]],
      reader,
    );
    assert.equal(evaluation.root.kind, "bottom", reader);
  }
});

/** How many lists deep `data` nests, walked without the host's stack. */
function listDepth(data: unknown): number {
  let depth = 0;
  for (let at = data; Array.isArray(at); at = at[0]) depth++;
  return depth;
}

test("a value nested past this host's stack exports whole, each other public walk answers for it, and none throws", () => {
  let nested: unknown = 1;
  for (let level = 0; level < 20_000; level++) nested = [nested];
  const deep = fromHost(nested, { budgets: { depth: 100_000 } });
  assert.equal(deep.kind, "list", "within the host's raised depth");
  const defaulted = takeDefaults(deep);
  assert.deepEqual(
    {
      exported: listDepth(toHost(deep)),
      type: describeType(deep),
      printed: inspect(deep),
      defaulted: [defaulted.kind, defaulted.kind === "bottom" && defaulted.error?.code],
      answer: isAnswer(deep),
    },
    {
      exported: 20_000,
      type: { kind: "unknown", note: "error" },
      printed: "…",
      defaulted: ["bottom", "budget-depth"],
      // A container a claim writes answers whatever it holds, so nothing is walked (SPEC §4.3).
      answer: true,
    },
  );
  const chain = ["a0: [1]", ...Array.from({ length: 1_800 }, (_, level) => `a${level + 1}: [a${level}]`)].join("\n");
  const evaluation = load([{ source: chain }], { budgets: { depth: 2_000 } });
  assert.deepEqual(verify(evaluation), []);
  const last = field(evaluation, "a1800");
  for (const walk of [toHost, describeType, inspect, takeDefaults, isAnswer] as ((value: Value) => unknown)[]) {
    assert.doesNotThrow(() => walk(last), walk.name);
  }
  assert.equal(listDepth(toHost(last)), 1_801, "a value exports alike wherever the walk starts");
});

test("a host's meet or demands walk past this host's stack is budget-depth, said once, and throws nothing", () => {
  const nested = (): unknown => {
    let data: unknown = 1;
    for (let level = 0; level < 3_000; level++) data = { a: data };
    return data;
  };
  const budgets = { depth: 5_000 };
  const met = meet(load([], { budgets }), fromHost(nested(), { budgets }), fromHost(nested(), { budgets }));
  assert.equal(met.value.kind, "bottom");
  assert.deepEqual(
    met.errors.map(({ code, message }) => [code, message]),
    [["budget-depth", "this meet nests deeper than this host's stack allows"]],
  );
  let wide: unknown = { a: 1 };
  for (let level = 0; level < 20_000; level++) wide = [wide];
  const deep = { depth: 100_000 };
  const demands = unansweredDemands(load([], { budgets: deep }), fromHost(wide, { budgets: deep }));
  assert.deepEqual(
    demands.map(({ code, message }) => [code, message]),
    [["budget-depth", "this value nests deeper than this host's stack allows"]],
  );
});
