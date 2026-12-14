/** Drift between a schema and a host's hand-written mirror of it. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { compareShapes, type HostShapes } from "../src/index.ts";
import { reflect } from "./support.ts";

const SCHEMA = "#Item: { id: #string, name?: #string, count: #int, _: _ }";

test("a mirror that agrees has no drift", () => {
  const host: HostShapes = { "#Item": { id: "required", name: "optional", count: "required" } };
  assert.deepEqual(compareShapes(reflect(SCHEMA), host), []);
});

test("a field the schema has and the host lacks is drift", () => {
  const host: HostShapes = { "#Item": { id: "required", name: "optional" } };
  assert.deepEqual(compareShapes(reflect(SCHEMA), host), [
    {
      definition: "#Item",
      field: "count",
      kind: "field-missing-in-host",
      message: "#Item.count: the schema has it, the host does not",
    },
  ]);
});

test("a field the host has and the schema does not is drift", () => {
  const host: HostShapes = { "#Item": { id: "required", name: "optional", count: "required", legacy: "optional" } };
  assert.deepEqual(compareShapes(reflect(SCHEMA), host), [
    {
      definition: "#Item",
      field: "legacy",
      kind: "field-missing-in-schema",
      message: "#Item.legacy: the host has it, the schema does not",
    },
  ]);
});

test("a field the schema requires and the host makes optional is drift", () => {
  const host: HostShapes = { "#Item": { id: "optional", name: "optional", count: "required" } };
  assert.deepEqual(compareShapes(reflect(SCHEMA), host), [
    {
      definition: "#Item",
      field: "id",
      kind: "optionality",
      message: "#Item.id: the schema says required, the host says optional",
    },
  ]);
});

test("a whole definition missing on either side is drift", () => {
  assert.deepEqual(compareShapes(reflect(SCHEMA), { "#Ghost": { a: "required" } }), [
    {
      definition: "#Ghost",
      kind: "definition-missing-in-schema",
      message: "the host mirrors `#Ghost`, but the schema declares no `#Ghost`",
    },
  ]);
  assert.deepEqual(compareShapes(reflect(SCHEMA), {}, { requireHostToMirrorEverything: true }), [
    {
      definition: "#Item",
      kind: "definition-missing-in-host",
      message: "the schema declares `#Item`, and the host does not mirror it",
    },
  ]);
});

test("by default only the definitions a host mirrors are compared", () => {
  assert.deepEqual(
    compareShapes(reflect(SCHEMA, "#Extra: { z: #int }"), {
      "#Item": { id: "required", name: "optional", count: "required" },
    }),
    [],
  );
});

test("a definition with no field list, as a union, is compared by nothing but its name", () => {
  assert.deepEqual(compareShapes(reflect("#A: (#string | #int)"), { "#A": {} }), []);
});

test("a composed shape compares as the union of what its parts name", () => {
  const definitions = reflect("#Info: { name?: #string, _: _ }", "#Author: #Info & { email?: #string, _: _ }");
  assert.deepEqual(compareShapes(definitions, { "#Author": { name: "optional", email: "optional" } }), []);
});

test("a sequence's optional field is optional", () => {
  assert.deepEqual(
    compareShapes(reflect("#Steps: [ mix: #string, rest?: #string ]"), {
      "#Steps": { mix: "required", rest: "optional" },
    }),
    [],
  );
});

test("a definition named like an Object.prototype property is found only in a mirror that names it", () => {
  const drift = compareShapes(reflect("#constructor: { a: #int }"), {}, { requireHostToMirrorEverything: true });
  assert.deepEqual(
    drift.map((finding) => finding.kind),
    ["definition-missing-in-host"],
  );
});
