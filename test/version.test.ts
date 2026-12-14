/** `VERSION` is the package's, `LANGUAGE_VERSION` the SPEC's, and `PARSE_TREE_FORMAT` stamps each parse tree: a tree of another format is refused. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Document,
  LANGUAGE_VERSION,
  load,
  PARSE_TREE_FORMAT,
  ParseTreeFormatError,
  parse,
  VERSION,
  verify,
} from "../src/index.ts";
import { SPEC_DIR } from "./spec.ts";
import { PACKAGE_ROOT } from "./support.ts";

/** A JSON file of the checkout. */
const packageFile = (name: string): unknown => JSON.parse(readFileSync(join(PACKAGE_ROOT, name), "utf8"));

test("VERSION is the package's version, and package-lock.json is at it too", () => {
  const { version } = packageFile("package.json") as { version: string };
  assert.equal(VERSION, version);
  const lock = packageFile("package-lock.json") as { version: string; packages: Record<string, { version: string }> };
  assert.deepEqual([lock.version, lock.packages[""]!.version], [version, version]);
});

test("LANGUAGE_VERSION is the version SPEC.md specifies", () => {
  const specified = /This document specifies \*\*treadle ([0-9.]+)\*\*/.exec(
    readFileSync(join(SPEC_DIR, "SPEC.md"), "utf8"),
  )?.[1];
  assert.equal(LANGUAGE_VERSION, specified);
});

test("a parse tree is stamped with its tree format, apart from the version that made it", () => {
  const tree = parse("x: 1");
  assert.equal(tree.treeFormat, PARSE_TREE_FORMAT);
  assert.deepEqual(Object.keys(tree), ["entries", "errors", "treeFormat"]);
});

test("a tree that survives storage as JSON loads", () => {
  const stored = JSON.parse(JSON.stringify(parse("x: 1\ny: x + 1")));
  assert.deepEqual(verify(load([{ document: stored }])), []);
});

test("a tree of another format, or with none, is refused before anything reads it, and says what to do", () => {
  const other = { ...parse("x: 1"), treeFormat: PARSE_TREE_FORMAT + 1 };
  const unstamped: Record<string, unknown> = { ...parse("x: 1") };
  delete unstamped.treeFormat;
  for (const [tree, found] of [
    [other, `is in tree format ${PARSE_TREE_FORMAT + 1}`],
    [unstamped, "has no tree format"],
  ] as const) {
    const forged = tree as unknown as Document;
    assert.throws(
      () => load([{ document: forged }]),
      (error: unknown) => {
        assert.ok(error instanceof ParseTreeFormatError);
        assert.equal(
          error.message,
          `this parse tree ${found}, and treadle-js ${VERSION} reads tree format ${PARSE_TREE_FORMAT} — parse the source again`,
        );
        return true;
      },
    );
  }
});
