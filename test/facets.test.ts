/** Facets as a host reads them (SPEC §6.3, §6.4): the axes declared, one the host declares, and a fragment name the host gives. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { type Declarations, formatError, inspect, toHost, verify } from "../src/index.ts";
import { assertClean, field, loadOf, loadOne } from "./support.ts";

const ENVIRONMENTS: Partial<Declarations> = { facets: { environment: { keys: ["dev", "staging", "prod"] } } };

test("a facet the host declares is selected by a fragment's directory, as a document's own is", () => {
  const evaluation = assertClean(
    loadOf(
      [
        ["base", "db: { port: 5432 }"],
        ["environment/dev", 'db: { host: "localhost", pool: 2 }'],
        ["environment/prod", 'db: { host: "db.internal", pool: 40 }'],
      ],
      { declarations: ENVIRONMENTS },
    ),
  );
  assert.equal(inspect(field(evaluation, "db.host.dev")), "localhost");
  assert.equal(inspect(field(evaluation, "db.pool.prod")), 40);
  assert.equal(inspect(field(evaluation, "db.port")), 5432, "the base fragment's value is every environment's");
});

test("an axis is declared by its value, a struct of units a measure and a list of keys a facet", () => {
  const { declarations } = assertClean(loadOne('~theme: ["light", "dark"]', { standardLibrary: true }));
  assert.equal(declarations.units.min?.measure, "duration");
  assert.deepEqual(declarations.facets.theme, { keys: ["light", "dark"] });
  assert.ok(declarations.axes.includes("duration") && declarations.axes.includes("theme"));
});

test("a fragment's name selects as the host gives it, its facet all of it before the last slash", () => {
  const suffixed = loadOf([["locale/es.treadle", "x: 1"]], { standardLibrary: true });
  assert.deepEqual(verify(suffixed).map(formatError), [
    'unknown-axis: locale/es.treadle:1:1: `~locale` has no key "es.treadle"',
  ]);
  const nested = assertClean(loadOf([["extra/locale/es", "x: 1"]], { standardLibrary: true }));
  assert.deepEqual(toHost(nested.root), { x: 1 });
});
