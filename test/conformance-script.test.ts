/** The conformance script, `npm run conformance`: the conformance suite run as a command, and the references it writes. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { PACKAGE_ROOT } from "./support.ts";

const SCRIPT = join(PACKAGE_ROOT, "scripts/conformance.ts");

const conformance = (...given: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...given], {
    encoding: "utf8",
  });
  return { status, stdout, stderr };
};

test("the conformance script's --write takes no default, so it never rewrites the pinned conformance suite", () => {
  assert.deepEqual(conformance("--write"), {
    status: 2,
    stdout: "",
    stderr:
      "--write needs the directory to rewrite: a checkout of the language repository's conformance/documents, never the pinned spec/\n",
  });
});

test("the conformance script refuses a flag it does not take, or a second directory, and runs no case", () => {
  assert.deepEqual(conformance("--wirte"), {
    status: 2,
    stdout: "",
    stderr: "conformance takes --write and a directory, not --wirte\n",
  });
  assert.deepEqual(conformance("first", "second"), {
    status: 2,
    stdout: "",
    stderr: "conformance takes one directory, not first and second\n",
  });
});
