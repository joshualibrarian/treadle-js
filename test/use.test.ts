/** `use B` (SPEC §2.8): the host resolves imports, and `load` splices them in before the importer, each bundle once. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Fragment, inspect, Run, resolveLocalized, toHost } from "../src/index.ts";
import { assertClean, codes, field, loadOf, loadOne, placedOf } from "./support.ts";

const SHELF: Record<string, Fragment[]> = {
  fonts: [{ source: "fonts: { body: 16 }" }],
  house_style: [
    { source: 'use fonts\nstyle: "house"\nspacing: 1' },
    { name: "locale/es", source: 'label: "de la casa"' },
  ],
  cookbook: [
    { source: "dish: { serves: 4, batches(guests): math.ceil(guests / serves) }" },
    { name: "locale/en", source: 'dish: { caption(guests): "${batches(guests)} batches for ${guests}" }' },
    { name: "locale/es", source: 'dish: { caption(guests): "${batches(guests)} tandas para ${guests}" }' },
  ],
  ping: [{ source: "use pong\nping: true" }],
  pantry: [
    { name: "shelf", source: "flour: 1" },
    { name: "shelf", source: "sugar: 2" },
  ],
  pong: [{ source: "use ping\npong: true" }],
};
const shelf = (bundle: string) => SHELF[bundle] ?? null;

test("a use the shelf does not have is an unresolved-import error", () => {
  const evaluation = loadOf([["recipe", "a: 1\nuse house_stlye"]], { standardLibrary: true, imports: shelf });
  assert.deepEqual(placedOf(evaluation), ["recipe:2:1: this host has no bundle named `house_stlye`"]);
});

test("an import splices its fragments in, recursively, before the importer's own", () => {
  const evaluation = assertClean(loadOne("use house_style\nspacing = 0", { standardLibrary: true, imports: shelf }));
  assert.deepEqual(toHost(evaluation.root), {
    fonts: { body: 16 },
    style: "house",
    spacing: 0,
    label: { es: "de la casa" },
  });
});

test("a cycle terminates and each bundle arrives once", () => {
  // ping uses pong, pong uses ping: each is spliced once, imports first, and the loop stops.
  const evaluation = assertClean(loadOne("use ping\nuse ping\nmine: 1", { standardLibrary: true, imports: shelf }));
  assert.deepEqual(toHost(evaluation.root), { pong: true, ping: true, mine: 1 });
});

test("a host that splices an import itself says so with an empty answer", () => {
  const evaluation = assertClean(
    loadOf(
      [
        ["fonts", "fonts: { body: 16 }"],
        ["main", "use fonts\nx: fonts.body"],
      ],
      { standardLibrary: true, imports: () => [] },
    ),
  );
  assert.deepEqual(toHost(evaluation.root), { fonts: { body: 16 }, x: 16 });
});

test("an imported bundle that names itself is told so at its own line, and the rest of it arrives", () => {
  const evaluation = loadOne("use narcissus", {
    standardLibrary: true,
    imports: (name) => (name === "narcissus" ? [{ name: "main", source: "use narcissus\nx: 1" }] : null),
  });
  assert.deepEqual(placedOf(evaluation), [
    "narcissus:main:1:1: `use narcissus` names the bundle it is in — delete it: its names are already in scope",
  ]);
  assert.equal(inspect(field(evaluation, "x")), 1);
});

test("a cycle back to the root is no self-import, and the root arrives once", () => {
  const evaluation = assertClean(
    loadOne("use b\nmine: 1", {
      standardLibrary: true,
      bundleName: "a",
      imports: (name) => (name === "b" ? [{ source: "use a\ntheirs: 2" }] : null),
    }),
  );
  assert.deepEqual(toHost(evaluation.root), { theirs: 2, mine: 1 });
});

test("a use binds no field of its own", () => {
  const evaluation = assertClean(loadOf(["use house_style\nn: 1"], { imports: () => [] }));
  assert.deepEqual(toHost(evaluation.root), { n: 1 });
});

test("an edit of a function an import's locale wrote replaces that language's alone", () => {
  const evaluation = assertClean(
    loadOf(
      [
        ["main", "use cookbook"],
        ["locale/en", 'dish: { caption(guests) = "${batches(guests)} rounds for ${guests}" }'],
      ],
      { standardLibrary: true, imports: shelf },
    ),
  );
  const run = new Run(evaluation);
  const caption = (tag: string) =>
    inspect(run.call(resolveLocalized(field(evaluation, "dish.caption"), tag)!, [10]).value);
  assert.deepEqual([caption("en"), caption("es")], ["3 rounds for 10", "3 tandas para 10"]);
  assert.deepEqual(toHost(evaluation.root), { dish: { serves: 4 } });
});

test("an imported bundle that holds two fragments of one name binds the first, and the later is a duplicate-name", () => {
  const evaluation = loadOne("use pantry\nmine: 1", { standardLibrary: true, imports: shelf });
  assert.deepEqual(codes(evaluation), ["duplicate-name"]);
  assert.deepEqual(placedOf(evaluation), [
    "pantry:shelf:1:1: two fragments are named `shelf` — a bundle holds one fragment of each name",
  ]);
  assert.deepEqual(toHost(evaluation.root), { flour: 1, mine: 1 });
});
