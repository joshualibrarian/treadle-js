/** The language's TUTORIAL.md, step 10: its TypeScript host, run as written against the examples it builds. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SPEC_DIR } from "./spec.ts";
import { PACKAGE_ROOT } from "./support.ts";

const HOST = mkdtempSync(join(tmpdir(), "treadle-tutorial-"));
after(() => rmSync(HOST, { recursive: true, force: true }));

/** The tutorial's `ts` blocks, in order, each with the output it shows after it; each block continues the one before. */
const steps = [
  ...readFileSync(join(SPEC_DIR, "TUTORIAL.md"), "utf8").matchAll(/^```ts\n([\s\S]*?)^```\n\n```\n([\s\S]*?)^```$/gm),
].map(([, code, shown]) => ({ code: code!, shown: shown! }));

/** A line the host prints between two blocks' output, so each block's output is told apart. */
const BETWEEN_BLOCKS = "\u{1F}";

/** An instant as a host prints a `Date`, which the tutorial shows as of the day it was written. */
const INSTANT = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/;

/** What output must end with where the tutorial shows only its end, after `…`, any instant in it as an instant. */
const endingAs = (shown: string): RegExp =>
  new RegExp(
    `${shown
      .split(INSTANT)
      .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(INSTANT.source)}$`,
  );

test("the tutorial's TypeScript host loads the service and the recipe book it builds, and prints what the tutorial shows", () => {
  assert.equal(steps.length, 3, "a host, its run, and its reader in a locale");
  cpSync(join(SPEC_DIR, "examples/service"), join(HOST, "service"), { recursive: true });
  cpSync(join(SPEC_DIR, "examples/recipes"), join(HOST, "kitchen"), { recursive: true });
  const treadle = JSON.stringify(join(PACKAGE_ROOT, "src/index.ts"));
  const host = steps.map(({ code }) => code).join(`console.log(${JSON.stringify(BETWEEN_BLOCKS)});\n`);
  writeFileSync(join(HOST, "host.ts"), host.replaceAll('from "treadle-js"', `from ${treadle}`));
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "host.ts"], {
    cwd: HOST,
    encoding: "utf8",
    env: { ...process.env, CLUSTER_TOKEN: "a secret" },
  });
  assert.deepEqual({ status, stderr }, { status: 0, stderr: "" }, stdout);
  const printed = stdout.split(`${BETWEEN_BLOCKS}\n`);
  assert.equal(printed.length, steps.length);
  for (const [index, { shown }] of steps.entries()) {
    const through = printed.slice(0, index + 1).join("");
    if (shown.startsWith("…\n")) assert.match(through, endingAs(shown.slice(2)), `block ${index + 1}`);
    else assert.equal(through, shown, `block ${index + 1}`);
  }
});
