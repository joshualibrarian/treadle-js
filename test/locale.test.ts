/** Reading a value in a locale (SPEC §6.4): `resolveText`, its lookup, and the tags a value covers. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, localeTags, resolveLocalized, resolveText } from "../src/index.ts";
import { assertClean, field, find, loadMany, loadOf, STANDARD_TYPES } from "./support.ts";

test("RFC 4647's lookup, the reader's tag, then shorter and shorter, then the unstamped value", () => {
  const evaluation = assertClean(
    loadOf([
      ["types", STANDARD_TYPES],
      ["locale/zh", 'cutlery: "餐具"'],
      ["locale/zh-Hant", 'cutlery: "餐具 (繁)"'],
      ["locale/en", 'cutlery: "Cutlery"'],
      ["locale/und", 'cutlery: "🍴"'],
      'icon: "🍴"',
    ]),
  );
  const cutlery = find(evaluation.root, "cutlery");
  assert.equal(resolveText(cutlery, "zh-Hant-TW"), "餐具 (繁)", "zh-Hant-TW → zh-Hant");
  assert.equal(resolveText(cutlery, "zh-Hans-CN"), "餐具", "zh-Hans-CN → zh-Hans → zh");
  assert.equal(resolveText(cutlery, "en-x-pirate"), "Cutlery", "a private-use singleton goes with its subtag");
  assert.equal(resolveText(cutlery, "EN-gb"), "Cutlery", "tags match without regard to case");
  assert.equal(resolveText(cutlery, "fr"), undefined, "`und` is a tag like any other, not a wildcard");
  assert.equal(resolveText(find(evaluation.root, "icon"), "fr"), "🍴", "the unstamped value serves every reader");
  assert.equal(resolveText(cutlery, "fr", "en"), "Cutlery", "a host's own last resort, tried after the reader's tag");
  assert.deepEqual(localeTags(cutlery), ["zh", "zh-Hant", "en", "und"], "every locale a value is stamped with");
});

test("a tag falls back by dropping its last subtag", () => {
  // A singleton left last goes with the subtag after it, and an empty subtag is none (RFC 4647 §3.4).
  const titled = (tags: readonly string[]) =>
    find(
      assertClean(
        loadOf([["types", STANDARD_TYPES], ...tags.map((tag) => [`locale/${tag}`, `title: "${tag}"`] as const)]),
      ).root,
      "title",
    );
  for (const [tag, chain] of [
    ["zh-Hant-TW", ["zh-Hant-TW", "zh-Hant", "zh"]],
    ["de-DE-x-goethe", ["de-DE", "de"]],
    ["en-", ["en"]],
    ["zh-Hant-CN-x-private1-private2", ["zh-Hant-CN", "zh-Hant", "zh"]],
  ] as const) {
    for (const [step, read] of chain.entries()) {
      assert.equal(resolveText(titled(chain.slice(step)), tag), read, `${tag} reads ${read}`);
    }
  }
});

test("text written by hand, a string for each locale tag, is read as stamped text is", () => {
  const evaluation = assertClean(loadMany(STANDARD_TYPES, 'name: { en: "Pancakes", es: "Tortitas" }'));
  const name = field(evaluation, "name");
  assert.equal(resolveText(name, "es-MX"), "Tortitas");
  assert.deepEqual(localeTags(name), ["en", "es"]);
});

test("a value that is no text and that no locale stamped is read as it is", () => {
  const evaluation = assertClean(loadMany(STANDARD_TYPES, "box: { w: 1, h: 2 }\nsizes: { en: 1, es: 2 }"));
  for (const path of ["box", "sizes"]) {
    const value = field(evaluation, path);
    assert.equal(resolveLocalized(value, "es"), value, path);
    assert.deepEqual(localeTags(value), [], path);
    assert.equal(resolveText(value, "es"), undefined, path);
  }
});

test("resolveText reads a size file's bare value as every locale's", () => {
  const { declarations } = loadMany(STANDARD_TYPES);
  const evaluation = assertClean(
    loadOf(['~locale: "en"\nbatter: { label: { full: "Batter" } }', ["size/icon", 'batter: { label: "🥣" }']], {
      declarations,
    }),
  );
  const label = field(evaluation, "batter.label");
  assert.equal(inspect(field(label, "full.en")), "Batter");
  assert.equal(resolveText(field(label, "icon"), "zh"), "🥣");
});
