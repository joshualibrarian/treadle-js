/** A host's own tags (SPEC §8.1): values of their own type, held by the canonical text their parsers give. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { describeDefinitions, emitTypeScript, inspect, type LoadOptions, load, tagged, toHost } from "../src/index.ts";
import { assertClean, codes, definitionAt, field, loadOf, messages, runField } from "./support.ts";

const sku = (payload: string): string | undefined =>
  /^[a-z]{2}-\d+$/i.test(payload) ? payload.toUpperCase() : undefined;
const withSku: LoadOptions = { declarations: { tags: { sku } } };

test("a host's tag writes values of its own type, each its canonical text", () => {
  const evaluation = assertClean(loadOf(["a: sku`ab-12`\nb: #sku & sku`AB-12`"], withSku));
  assert.equal(inspect(field(evaluation, "a")), "sku`AB-12`");
  assert.deepEqual(toHost(evaluation.root), { a: "AB-12", b: "AB-12" });
  assert.deepEqual(messages(loadOf(["a: sku`a1`"], withSku)), ["sku`a1` is no payload of the host's tag `sku`"]);
});

test("a host may give no tag a definition may not have", () => {
  for (const name of ["int", "color", "instant", "true", "_", "e\u0301", "a-b", ""]) {
    assert.throws(() => load([{ name: "main", source: "a: 1" }], { declarations: { tags: { [name]: sku } } }), {
      name: "RangeError",
      message: `${JSON.stringify(name)} cannot be a host's tag — a host's tag is a name a definition may have, in NFC, and no primitive type's`,
    });
  }
});

test("a parser that cannot answer fails as a host's function does", () => {
  const offline = () => {
    throw new Error("the catalogue is offline");
  };
  const failing = loadOf(["a: sku`ab-12`"], { declarations: { tags: { sku: offline } } });
  assert.deepEqual(codes(failing), ["host-failure"]);
  assert.deepEqual(messages(failing), ["the host could not read sku`ab-12` — the catalogue is offline"]);
  const numbered = loadOf(["a: sku`ab-12`"], { declarations: { tags: { sku: () => 12 as unknown as string } } });
  assert.deepEqual(messages(numbered), ["the host's tag `sku` gives no text for sku`ab-12`"]);
});

test("a payload a run gives is read by the host's parser at the run", () => {
  const evaluation = assertClean(loadOf(["$shelf: { code: #string }\nitem: sku`${$shelf.code}-12`"], withSku));
  assert.deepEqual(toHost(runField(evaluation, "item", { shelf: { code: "cd" } }).value), "CD-12");
});

test("a host builds a value of its own tag from its canonical text", () => {
  const handed = (value: unknown) =>
    loadOf(["$stock: { best: #sku }\nbest: $stock.best"], { ...withSku, constants: { stock: { best: value } } });
  assert.deepEqual(toHost(assertClean(handed(tagged("sku", "AB-12"))).root), { best: "AB-12" });
  assert.deepEqual(messages(handed(tagged("color", "#fff"))), [
    "$stock.best: \"color\" cannot be a host's tag — a host's tag is a name a definition may have, in NFC, and no primitive type's",
  ]);
  assert.deepEqual(messages(handed("AB-12")), [
    '$stock.best: the host\'s answer does not satisfy `$stock` — "AB-12" is not a #sku',
  ]);
});

test("a host's tag's type reflects as the tag, and emits as the string its values export as", () => {
  const definitions = describeDefinitions(assertClean(loadOf(["#Item: { code: #sku }"], withSku)));
  const item = definitionAt(definitions, "#Item").type;
  assert.deepEqual(item.kind === "struct" ? item.fields.map((field) => field.type) : item, [
    { kind: "tag", name: "sku" },
  ]);
  assert.match(emitTypeScript(definitions), /code: string;/);
});
