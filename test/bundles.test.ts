/** The directory form (SPEC §2.7): a fragment named by its path, fragments in load order, and the bundles a tree of files holds. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { bundlesIn, fragmentName, load, orderFragments, resolveText, writesSchema } from "../src/index.ts";
import { codes, field } from "./support.ts";

/** Each path's file as a fragment, named by its path under `root`. */
const fragmentsAt = (paths: readonly string[], root = "") =>
  paths.map((path) => ({ name: fragmentName(path, root), source: "", path }));

test("a fragment is named by its stem and the one directory that holds it, whichever separator the path uses", () => {
  assert.equal(fragmentName("recipe.treadle"), "recipe");
  assert.equal(fragmentName("kitchen/locale/es.treadle"), "locale/es", "one level of directory, however deep");
  assert.equal(fragmentName("./es.treadle"), "es");
  assert.equal(fragmentName("dir\\win.treadle"), "dir/win");
});

test("a fragment is named from its path below a root, whichever separator the path uses", () => {
  assert.equal(fragmentName("kitchen/recipe.treadle", "kitchen"), "recipe");
  assert.equal(fragmentName("/some/where/recipe.treadle", "/some/where"), "recipe");
  assert.equal(fragmentName("/some/where/recipe.treadle", "/some/where/"), "recipe");
  assert.equal(fragmentName("recipes\\pancakes\\locale\\es.treadle", "recipes\\pancakes"), "locale/es");
});

test("a root is stripped only where it ends at a segment", () => {
  assert.equal(fragmentName("/some/whereelse/x.treadle", "/some/where"), "whereelse/x");
});

test("a directory reads as a bundle, its fragments named and in load order", () => {
  const ordered = orderFragments(
    fragmentsAt(["kitchen/recipe.treadle", "kitchen/locale/es.treadle", "kitchen/en.treadle"], "kitchen"),
  );
  assert.deepEqual(
    ordered.map(({ path, name }) => ({ path, name })),
    [
      { path: "kitchen/en.treadle", name: "en" },
      { path: "kitchen/locale/es.treadle", name: "locale/es" },
      { path: "kitchen/recipe.treadle", name: "recipe" },
    ],
  );
});

test("the order is by UTF-16 code unit, not by code point", () => {
  // U+10000 is the surrogate pair 0xD800 0xDC00, so by code unit it sorts before U+FFFD (SPEC §2.7).
  assert.deepEqual(
    orderFragments(fragmentsAt(["\uFFFD.treadle", "\u{10000}.treadle"])).map((fragment) => fragment.name),
    ["\u{10000}", "\uFFFD"],
  );
});

test("two files of one name are read in their paths' order, and the first binds", () => {
  const sources: Record<string, string> = {
    "kitchen/locale/es.treadle": 'name: "Tortitas"',
    "kitchen/extra/locale/es.treadle": 'name: "Otra"',
  };
  const ordered = orderFragments(
    Object.entries(sources).map(([path, source]) => ({ name: fragmentName(path), source, path })),
  );
  assert.deepEqual(
    ordered.map(({ path }) => path),
    ["kitchen/extra/locale/es.treadle", "kitchen/locale/es.treadle"],
  );
  const evaluation = load(ordered);
  assert.deepEqual(codes(evaluation), ["duplicate-name"]);
  assert.equal(resolveText(field(evaluation, "name"), "es"), "Otra");
});

test("two fragments of one name are ordered by their paths, whatever order they are given in", () => {
  const given = [
    { name: "locale/es", source: "b", path: "z/locale/es.treadle" },
    { name: "locale/es", source: "a", path: "y/locale/es.treadle" },
  ];
  assert.deepEqual(
    orderFragments(given).map(({ source }) => source),
    ["a", "b"],
  );
  assert.deepEqual(
    orderFragments([...given].reverse()).map(({ source }) => source),
    ["a", "b"],
  );
});

test("two fragments of one name are ordered by their paths alike, whichever separator the host writes", () => {
  const paths = (separator: string) =>
    orderFragments(
      ["a0", "a"].map((root) => ({
        name: "locale/es",
        source: root,
        path: [root, "locale", "es.treadle"].join(separator),
      })),
    ).map(({ source }) => source);
  assert.deepEqual(paths("\\"), paths("/"));
});

test("a fragment writes `@schema` where its root writes it, malformed or not, and nowhere else", () => {
  assert.equal(writesSchema('@schema: { id: "example.pantry", version: 1 }'), true);
  assert.equal(writesSchema('@schema: { id: "example.pantry" version: 1 }'), true);
  assert.equal(writesSchema('card: { @schema: { id: "example.card", version: 1 } }'), false);
  assert.equal(writesSchema('#card: { @schema: { id: "example.card", version: 1 } }'), false);
  assert.equal(writesSchema("schema: 1"), false);
});

test("a tree's files are each a fragment of the nearest bundle's own directory above them, else of the top", () => {
  const schema = '@schema: { id: "example.x", version: 1 }';
  const bundles = bundlesIn([
    { path: "cookbook.treadle", source: "" },
    { path: "about/preface.treadle", source: "" },
    { path: "recipes/pancakes/recipe.treadle", source: schema },
    { path: "recipes/pancakes/locale/es.treadle", source: "" },
    { path: "recipes/pancakes/steps/deep/step.treadle", source: schema },
    { path: "recipes/notes.md", source: "" },
  ]);
  assert.deepEqual(
    [...bundles].map(([directory, fragments]) => [directory, fragments.map(({ name, path }) => `${name} ${path}`)]),
    [
      ["", ["about/preface about/preface.treadle", "cookbook cookbook.treadle"]],
      ["recipes/pancakes", ["locale/es locale/es.treadle", "recipe recipe.treadle"]],
      ["recipes/pancakes/steps/deep", ["step step.treadle"]],
    ],
  );
});

test("an archive's entries hold the bundles its directory would, whatever order and separator it writes them in", () => {
  // The container form is the directory form (SPEC §12.4): a `mimetype` entry is no fragment.
  const entries = [
    { path: "mimetype", source: "application/x-treadle" },
    { path: "recipes\\pancakes\\recipe.treadle", source: '@schema: { id: "example.recipe", version: 1 }' },
    { path: "./backup.treadle", source: '@schema: { id: "example.backup", version: 1 }' },
  ];
  const bundles = bundlesIn(entries);
  assert.deepEqual([...bundles.keys()], ["", "recipes/pancakes"]);
  assert.deepEqual(
    [...bundles.values()].map((fragments) => fragments.map(({ name }) => name)),
    [["backup"], ["recipe"]],
  );
  assert.deepEqual([...bundlesIn([...entries].reverse())], [...bundles]);
});

test("a tree whose top holds no fragment of its own has no bundle at the top", () => {
  const bundles = bundlesIn([{ path: "a/x.treadle", source: '@schema: { id: "example.a", version: 1 }' }]);
  assert.deepEqual([...bundles.keys()], ["a"]);
});
