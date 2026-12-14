/** The playground page: its examples say what their titles promise, and the page it builds holds treadle-js whole. */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { EXAMPLES } from "../playground/examples.ts";
import { playgroundPage } from "../scripts/playground.ts";
import { fragmentName, load, toHost, verify } from "../src/index.ts";
import { SPEC_DIR } from "./spec.ts";
import { codes, exampleFragments, field } from "./support.ts";

const loadExample = (id: string) => load(exampleFragments(EXAMPLES.find((example) => example.id === id)!));

test("each example's files are fragments with distinct names", () => {
  for (const example of EXAMPLES) {
    const names = example.files.map((file) => fragmentName(file.path));
    assert.ok(
      example.files.every((file) => file.path.endsWith(".treadle")),
      example.id,
    );
    assert.equal(new Set(names).size, names.length, example.id);
  }
});

test("the recipe book is the language's examples/recipes, file for file, all but tonight.treadle, which reads a host's table", () => {
  const recipes = join(SPEC_DIR, "examples/recipes");
  const files = EXAMPLES.find((example) => example.id === "recipe")!.files;
  const written = readdirSync(recipes, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".treadle") && path !== "tonight.treadle")
    .map((path) => path.split(sep).join("/"));
  assert.deepEqual(files.map((file) => file.path).sort(), written.sort());
  for (const file of files) assert.equal(file.source, readFileSync(join(recipes, file.path), "utf8"), file.path);
});

test("the examples give exactly the errors they are there to show", () => {
  assert.deepEqual(codes(loadExample("recipe")), []);
  assert.deepEqual(codes(loadExample("typo")), ["out-of-range", "field-not-allowed"]);
  assert.deepEqual(codes(loadExample("numbers")), []);
  assert.deepEqual(codes(loadExample("choices")), ["conflict"]);
});

test("an example's error carries its notes", () => {
  const [refused] = verify(loadExample("typo")).filter((error) => error.code === "out-of-range");
  assert.deepEqual(
    refused?.related?.map((note) => [note.message, note.span.line, note.span.column]),
    [["the range", 3, 18]],
  );
});

test("the recipe book gives each recipe its total, its name in every locale, and the American oven in Fahrenheit", () => {
  const book = loadExample("recipe");
  assert.deepEqual(toHost(field(book, "pancakes.name")), { en: "Pancakes", es: "Tortitas" });
  assert.equal(toHost(field(book, "scramble.diet")), "vegan");
  assert.deepEqual(toHost(field(book, "muffins.total")), { value: 37, unit: "min" });
  assert.deepEqual(toHost(field(book, "muffins.steps.bake.text")), {
    en: "Bake at 200°C until golden.",
    "en-US": "Bake at 392°F until golden.",
    es: "Hornea a 200°C hasta que estén doradas.",
  });
});

test("the built page is one whole document, its one script holding treadle-js and the examples, and that script parses", async () => {
  const page = await playgroundPage();
  assert.match(
    page,
    /^<!doctype html>\n<html lang="en">\n<head>\n[\s\S]*<title>Treadle Playground<\/title>[\s\S]*<\/head>\n<body>\n/,
  );
  assert.match(page, /<\/body>\n<\/html>\s*$/);
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!);
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(page, /\/\*PLAYGROUND_SCRIPT\*\//, "the script's placeholder is filled");
  assert.doesNotMatch(scripts[0]!, /PLAYGROUND_BUILD/, "the build's label is written in");
  assert.match(scripts[0]!, /Tortitas/, "the examples are in it");
  new Function(scripts[0]!);
});
