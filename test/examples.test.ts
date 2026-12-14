/** The language's examples (its `examples/`), loaded as its README runs them: each clean at load and at a run. */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { directoryFragments } from "../src/cli.ts";
import { type Evaluation, formatError, fragmentName, Run, type TreadleError, toHost, verify } from "../src/index.ts";
import { type JSONMembers, loadWithJSONConstants } from "../src/json-answers.ts";
import { orderedJSON } from "../src/ordered-json.ts";
import { SPEC_DIR } from "./spec.ts";
import { codes } from "./support.ts";

const EXAMPLES = join(SPEC_DIR, "examples");

/** Each example's paths, loaded as one bundle in the order given, and the file of constants answered at load. */
const BUNDLES: { paths: string[]; constants?: string }[] = [
  { paths: ["bookshop"] },
  { paths: ["build-matrix"] },
  { paths: ["game/base"] },
  { paths: ["game/base", "game/mods/balance.treadle"] },
  { paths: ["game/base", "game/mods/undead.treadle"] },
  { paths: ["labels"] },
  { paths: ["radio"] },
  { paths: ["recipes"], constants: "recipes/guests.json" },
  { paths: ["service"], constants: "service/cluster.json" },
  { paths: ["units"] },
];

/** The paths as the `treadle` command loads them: a directory in the directory form, a file named by its stem. */
function loadedAt(paths: readonly string[], constants?: string): Evaluation {
  const fragments = paths.flatMap((path) => {
    const at = join(EXAMPLES, path);
    return statSync(at).isDirectory()
      ? directoryFragments(at)
      : [{ name: fragmentName(basename(path)), source: readFileSync(at, "utf8") }];
  });
  return loadWithJSONConstants(
    fragments,
    constants
      ? {
          constants: orderedJSON(readFileSync(join(EXAMPLES, constants), "utf8"), {
            writtenFloats: true,
          }) as JSONMembers,
        }
      : {},
  );
}

/** What one run of every formula in the bundle says, the device's time the platform's. */
function saidAtARun(evaluation: Evaluation): TreadleError[] {
  const run = new Run(evaluation);
  const said: TreadleError[] = [];
  toHost(evaluation.root, {
    formula: (formula) => {
      said.push(...run.evaluate(formula).errors);
      return undefined;
    },
  });
  return said;
}

test("every example is one the suite loads", () => {
  const examples = readdirSync(EXAMPLES).filter((name) => statSync(join(EXAMPLES, name)).isDirectory());
  const loaded = new Set(BUNDLES.flatMap(({ paths }) => paths.map((path) => path.split("/")[0])));
  assert.deepEqual(
    examples.filter((example) => !loaded.has(example)),
    [],
  );
});

test("each example loads clean, and its formulas run clean", async (context) => {
  for (const { paths, constants } of BUNDLES) {
    await context.test(paths.join(" + "), () => {
      const evaluation = loadedAt(paths, constants);
      assert.deepEqual(verify(evaluation).map(formatError), []);
      assert.deepEqual(saidAtARun(evaluation).map(formatError), []);
    });
  }
});

test("the game's horde mod is refused, as its README says, for a function that calls itself and a loop past its budget", () => {
  assert.deepEqual(codes(loadedAt(["game/base", "game/mods/horde.treadle"])), ["recursion", "budget-steps"]);
});
