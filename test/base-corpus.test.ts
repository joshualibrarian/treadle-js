/** The conformance suite's documents loaded over bases: each case of more than one fragment, every prefix of its fragments a base, the
 *  rest loaded over it, held to the load of both, value, errors and reflection alike; two loads over one base the same
 *  in either order, steps and all; the base's own evaluator, once a load has read it, the same whichever load came
 *  first, and moved by no load after; and each case of three fragments or more over a base built over a base. A case
 *  that lowers a budget is left out, since a load over a base spends less. */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { directoryFragments } from "../src/cli.ts";
import { describeDefinitions, type Evaluation, load, toHost, verify } from "../src/index.ts";
import { loadWithJSONConstants } from "../src/json-answers.ts";
import { IN_ORDER } from "../src/ordered-json.ts";
import { keptBy } from "../src/treadle.ts";
import { cases } from "./corpus.ts";
import { DOCUMENTS_DIR } from "./spec.ts";

type Case = ReturnType<typeof cases>[number];

/** A value's text, each object written once where it is first reached: a reflection shares its types, which written out
 *  path by path would grow with the paths through them. */
const once = (value: unknown): string => {
  const seen = new Map<object, number>();
  return JSON.stringify(value, (_key, part: unknown) => {
    if (!part || typeof part !== "object") return part;
    const at = seen.get(part);
    if (at !== undefined) return `#${at}`;
    seen.set(part, seen.size);
    return part;
  });
};

const said = (evaluation: Evaluation) =>
  once({
    value: toHost(evaluation.root, IN_ORDER),
    errors: verify(evaluation).map(({ code, path, span }) => [code, path, span.fragment, span.line, span.column]),
    definitions: [...describeDefinitions(evaluation)],
  });

/** The case's fragments `from` on, loaded as the conformance suite loads them, over `base` where one is given. */
function loaded(testCase: Case, fragments: Case["fragments"], base?: Evaluation): Evaluation {
  const { self, imports, constants } = testCase.options;
  const resolve =
    imports &&
    ((bundle: string) =>
      Object.hasOwn(imports, bundle) ? directoryFragments(join(testCase.directory, imports[bundle]!)) : null);
  return loadWithJSONConstants(fragments, {
    bundleName: self,
    ...(resolve ? { imports: resolve } : {}),
    ...(constants ? { constants } : {}),
    ...(base ? { base } : {}),
  });
}

/** What a base's own evaluator has spent and said. */
const spent = (base: Evaluation): string => {
  const { budget, errors } = keptBy(base).evaluator;
  return `${budget.stepsTaken} steps, ${errors.length} errors`;
};

const baseOf = (testCase: Case, k: number): Evaluation => {
  const { self, imports } = testCase.options;
  const resolve =
    imports &&
    ((bundle: string) =>
      Object.hasOwn(imports, bundle) ? directoryFragments(join(testCase.directory, imports[bundle]!)) : null);
  return load(testCase.fragments.slice(0, k), { bundleName: self, ...(resolve ? { imports: resolve } : {}) });
};

const corpus = cases(DOCUMENTS_DIR).filter((c) => c.fragments.length > 1 && !c.options.budgets);

test("the conformance suite holds cases of more than one fragment", () => {
  assert.ok(corpus.length > 0);
});

for (const testCase of corpus) {
  test(`${testCase.name}, over each base its fragments make`, () => {
    const plain = said(loaded(testCase, testCase.fragments));
    for (let k = 1; k < testCase.fragments.length; k++) {
      const rest = testCase.fragments.slice(k);
      const base = baseOf(testCase, k);
      assert.equal(said(loaded(testCase, rest, base)), plain, `over its first ${k}`);
      const read = spent(base);
      loaded(testCase, rest, base);
      assert.equal(spent(base), read, `over its first ${k}: the base moved by a load over it`);
      if (rest.length < 2) continue;
      // Two loads over one base, in either order, each the same, and spending the same.
      const a = rest,
        b = rest.slice(0, -1);
      const one = baseOf(testCase, k),
        other = baseOf(testCase, k);
      const first = [loaded(testCase, a, one), loaded(testCase, b, one)];
      const then = [loaded(testCase, b, other), loaded(testCase, a, other)];
      assert.equal(spent(other), spent(one), `over its first ${k}: the base read first by another load`);
      for (const [x, y] of [
        [first[0]!, then[1]!],
        [first[1]!, then[0]!],
      ] as const) {
        assert.equal(said(x), said(y), `over its first ${k}, in another order`);
        assert.equal(x.budget.stepsTaken, y.budget.stepsTaken, `over its first ${k}, in another order: steps`);
      }
    }
  });
}

for (const testCase of corpus.filter((c) => c.fragments.length > 2)) {
  test(`${testCase.name}, over a base built over a base`, () => {
    const plain = said(loaded(testCase, testCase.fragments));
    const { fragments } = testCase;
    for (let k = 1; k < fragments.length - 1; k++) {
      for (let j = k + 1; j < fragments.length; j++) {
        const over = loaded(testCase, fragments.slice(k, j), baseOf(testCase, k));
        assert.equal(said(loaded(testCase, fragments.slice(j), over)), plain, `over ${k}, then ${j}`);
      }
    }
  });
}
