/** Annotations (SPEC §4.4) as a host reads them: `annotationsOf` and reflection. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationsOf, describeDefinitions, inspect, provenanceOf, resolveText, toHost } from "../src/index.ts";
import { assertClean, codes, definitionAt, field, loadedClean, loadOf, loadOne, ofKind } from "./support.ts";

/** The `full` name in a set of annotations. */
const full = (annotations: ReturnType<typeof annotationsOf>) => inspect(field(annotations, "name.full"));

/** A shape whose fields of three types are each named for their role. */
const ROLES = `
#author: { who: #string, @name: { full: "Author" } }
#recipe: {
  source?: #author & { @name: { full: "From" } }
  prep?:   ~duration & { @name: { full: "Preparation" } }
  diet?:   ("vegan" | "vegetarian") & { @name: { full: "Suitable for" } }
}
r: #recipe & { source: { who: "Ada" }, prep: 30min, diet: "vegan" }
n: (5 & { @name: { full: "Five" } })
`;

test("a claim inherits no annotations from the shape it satisfies", () => {
  const evaluation = assertClean(
    loadOne(
      '#p: { a?: #int & { @name: { full: "A" } }, o?: { k?: #int } & { @name: { full: "O" } }, @name: { full: "P" } }\nx: #p & { a: 1, o: { k: 2 } }',
    ),
  );
  const x = field(evaluation, "x");
  assert.deepEqual(toHost(x), { a: 1, o: { k: 2 } });
  assert.equal(annotationsOf(x, "a"), undefined, "what describes a field stays with the shape");
  assert.equal(annotationsOf(x, "o"), undefined);
  assert.equal(annotationsOf(x), undefined, "and so does the shape's own");
  assert.equal(full(annotationsOf(field(evaluation, "#p"))), "P");
  assert.equal(full(annotationsOf(field(evaluation, "#p"), "o")), "O");
});

test("a shape's annotations are separate from its fields, name for name", () => {
  const evaluation = loadedClean('#m: { @name: "the shape", name?: #string, _: _ }');
  assert.equal(inspect(field(annotationsOf(field(evaluation, "#m")), "name")), "the shape");
  assert.equal(inspect(field(evaluation, "#m.name")), "#string", "the field of the same name is untouched");
});

test("annotations translate, each locale fragment naming a shape or a field in its language, and the languages merge", () => {
  const evaluation = assertClean(
    loadOf(
      [
        ["schema", '#dish: { _: _ }\n#recipe: #dish & { course?: "main", _: _ }'],
        ["locale/en", '#recipe: { @name: { full: "Recipe", abbrev: "Rec" } }'],
        ["locale/es", '#recipe: { @name: { full: "Receta" } }'],
      ],
      { standardLibrary: true },
    ),
  );
  const recipe = field(evaluation, "#recipe");
  const name = field(annotationsOf(recipe), "name");
  assert.deepEqual(inspect(name), { full: { en: "Recipe", es: "Receta" }, abbrev: { en: "Rec" } });
  assert.equal(resolveText(field(name, "full"), "es"), "Receta");
  assert.equal(
    inspect(field(recipe, "course")),
    "main",
    "braces holding only annotations close none of the base's fields",
  );
  const meal = assertClean(
    loadOf(
      [
        ["locale/en", '#meal: { cook?: ~duration & { @name: { full: "Cooking time" } } }'],
        ["locale/es", '#meal: { cook?: { @name: { full: "Cocción" } } }'],
        ["main", "m: #meal & { cook: 30min }"],
      ],
      { standardLibrary: true },
    ),
  );
  assert.deepEqual(inspect(field(annotationsOf(field(meal, "#meal"), "cook"), "name")), {
    full: { en: "Cooking time", es: "Cocción" },
  });
  assert.deepEqual(toHost(meal.root), { m: { cook: { value: 30, unit: "min" } } }, "the type is not translated");
});

test("a shape is not translated, and its annotations are", () => {
  const evaluation = assertClean(
    loadOf([["locale/es", '#recipe: { @name: "Receta", count: #int, _: _ }']], { standardLibrary: true }),
  );
  const recipe = field(evaluation, "#recipe");
  assert.deepEqual(inspect(field(annotationsOf(recipe), "name")), { es: "Receta" });
  assert.equal(inspect(field(recipe, "count")), "#int");
});

test("two fragments may each annotate one shape, and their annotations meet", () => {
  const evaluation = assertClean(
    loadOf(
      [
        ["a", "#m: { @a: 1, _: _ }"],
        ["b", "#m: { @b: 2, _: _ }"],
      ],
      { standardLibrary: true },
    ),
  );
  assert.deepEqual(inspect(ofKind(annotationsOf(field(evaluation, "#m")), "struct")), { a: 1, b: 2 });
});

test("annotations met into a field describe it, in every locale they were written in", () => {
  const evaluation = assertClean(
    loadOf(
      [
        ["schema", "#recipe: { serves?: #int, prep?: ~duration }"],
        ["locale/en", '#recipe: { serves?: { @name: { full: "Serves" } } }'],
        ["locale/es", '#recipe: { serves?: { @name: { full: "Raciones" } } }'],
        ["main", "x: #recipe & { serves: 4 }"],
      ],
      { standardLibrary: true },
    ),
  );
  assert.deepEqual(toHost(evaluation.root), { x: { serves: 4 } }, "annotations are never exported");
  const recipe = field(evaluation, "#recipe");
  assert.deepEqual(inspect(field(annotationsOf(recipe, "serves"), "name")), { full: { en: "Serves", es: "Raciones" } });
  assert.equal(annotationsOf(recipe, "prep"), undefined, "a field nobody described has no annotations");
  assert.equal(annotationsOf(recipe), undefined, "and the field's are not the shape's own");
  assert.equal(annotationsOf(field(evaluation, "x"), "serves"), undefined, "they stay with the shape");
  const described = ofKind(definitionAt(describeDefinitions(evaluation), "#recipe").type, "struct");
  assert.deepEqual(described.fields.find(({ name }) => name === "serves")!.annotations, {
    name: { full: { en: "Serves", es: "Raciones" } },
  });
});

test("a locale names a shape's field that reads a name, or a definition, as it names any other", () => {
  const evaluation = assertClean(
    loadOf(
      [
        [
          "schema",
          "#size: #int | { across: #int }\n#recipe: { serves?: #int, portions?: { count: serves }, tin?: #size }",
        ],
        ["locale/en", '#recipe: { portions?: { @name: { full: "Portions" } }, tin?: { @name: { full: "Tin" } } }'],
      ],
      { standardLibrary: true },
    ),
  );
  const recipe = field(evaluation, "#recipe");
  assert.deepEqual(inspect(field(annotationsOf(recipe, "portions"), "name")), { full: { en: "Portions" } });
  assert.deepEqual(inspect(field(annotationsOf(recipe, "tin"), "name")), { full: { en: "Tin" } });
});

test("a field of any type is described, and a named shape's field keeps that shape", () => {
  const evaluation = loadedClean(ROLES);
  assert.deepEqual(toHost(evaluation.root), {
    r: { source: { who: "Ada" }, prep: { value: 30, unit: "min" }, diet: "vegan" },
    n: 5,
  });
  const recipe = field(evaluation, "#recipe");
  assert.equal(full(annotationsOf(recipe, "source")), "From");
  assert.equal(full(annotationsOf(recipe, "prep")), "Preparation");
  assert.equal(full(annotationsOf(recipe, "diet")), "Suitable for");
  assert.equal(full(annotationsOf(evaluation.root, "n")), "Five", "parentheses are no bar");
  const source = ofKind(definitionAt(describeDefinitions(evaluation), "#recipe").type, "struct").fields.find(
    ({ name }) => name === "source",
  )!;
  const [reference, described] = ofKind(source.type, "all").parts;
  assert.deepEqual(reference, { kind: "reference", path: "#author" });
  assert.deepEqual(
    [Object.keys(ofKind(described!, "struct").annotations), Object.keys(source.annotations)],
    [["name"], ["name"]],
    "what the field's value says of itself is beside the reference, and the field's",
  );
  assert.equal(full(annotationsOf(field(evaluation, "#author"))), "Author", "and #author keeps its own name");
  assert.equal(annotationsOf(field(evaluation, "r"), "source"), undefined);
  assert.equal(annotationsOf(field(evaluation, "r"), "prep"), undefined);
});

test("a struct-valued field's annotations are its value's own", () => {
  const recipe = field(loadedClean(ROLES), "#recipe");
  assert.equal(full(annotationsOf(field(recipe, "source"))), "From", "not #author's name: the field's");
});

test("a reference brings its shape, not its name, a derived definition names itself, and one that names nothing inherits nothing", () => {
  const evaluation = loadedClean(`
#info:   { a?: #int & { @name: { full: "A" } }, @name: { full: "Info" } }
#author: #info & { @name: { full: "Author" } }
#plain:  #info & { b?: #int }
#dish:   { serves: #int, @name: { full: "Dish" } }
#entree: #dish & { @name: { full: "Entrée" } }
#menu:   { main?: #dish, sweet?: #entree }
e: #entree & { serves: 4 }
`);
  const named = (name: string) => full(annotationsOf(field(evaluation, `#${name}`)));
  assert.deepEqual(["info", "author", "dish", "entree"].map(named), ["Info", "Author", "Dish", "Entrée"]);
  assert.equal(
    annotationsOf(field(evaluation, "#plain")),
    undefined,
    "a definition that says nothing about itself inherits nothing",
  );
  assert.equal(full(annotationsOf(field(evaluation, "#plain"), "a")), "A", "what describes a field is the shape's");
  const described = describeDefinitions(evaluation);
  assert.deepEqual(definitionAt(described, "#author").annotations, { name: { full: "Author" } });
  assert.deepEqual(definitionAt(described, "#plain").annotations, {});
  const menu = ofKind(definitionAt(described, "#menu").type, "struct").fields;
  assert.deepEqual(
    menu.map(({ name, type }) => [name, type]),
    [
      ["main", { kind: "reference", path: "#dish" }],
      ["sweet", { kind: "reference", path: "#entree" }],
    ],
    "the same fields as #dish, and still #entree",
  );
  // The base's name is one step away, through provenance (SPEC §4.5).
  assert.deepEqual(provenanceOf(field(evaluation, "e")), ["#entree"]);
  assert.deepEqual(provenanceOf(field(evaluation, "#entree")), ["#dish"]);
  assert.equal(annotationsOf(field(evaluation, "e")), undefined);
});

test("a definition of annotations alone names itself, and its name stays off the value", () => {
  const evaluation = loadedClean(`
#dish:  { serves?: #int, @name: { full: "Dish" } }
#vegan: { @name: { full: "Vegan" } }
tofu: #dish & #vegan & { serves: 2 }
five: 5 & #vegan
`);
  assert.deepEqual(toHost(evaluation.root), { tofu: { serves: 2 }, five: 5 });
  assert.deepEqual(provenanceOf(field(evaluation, "tofu")), ["#dish", "#vegan"]);
  const vegan = definitionAt(describeDefinitions(evaluation), "#vegan");
  assert.deepEqual(vegan.annotations, { name: { full: "Vegan" } });
  assert.deepEqual(vegan.type, { kind: "any" }, "a mixin that only names: `_`, worn where it is met");
  assert.equal(full(annotationsOf(evaluation, "#vegan")), "Vegan");
  assert.equal(
    annotationsOf(field(evaluation, "tofu")),
    undefined,
    "neither name lands on the value written against both",
  );
});

test("a container names itself wherever its annotation is written in it, and a locale translates it", () => {
  for (const source of ['steps: [ @name: { full: "Steps" }, mix: 1 ]', 'steps: [ mix: 1, @name: { full: "Steps" } ]']) {
    const evaluation = assertClean(loadOne(source, { standardLibrary: true }));
    assert.deepEqual(toHost(evaluation.root), { steps: { mix: 1 } }, source);
    assert.deepEqual(inspect(field(annotationsOf(field(evaluation, "steps")), "name")), { full: "Steps" }, source);
  }
  // A sequence names itself in brackets or is described by braces; a struct, by braces.
  for (const [main, locale] of [
    ["steps: [ mix: 1, fry: 2 ]", (full: string) => `steps: [ @name: { full: "${full}" } ]`],
    ["steps: [ mix: 1, fry: 2 ]", (full: string) => `steps: { @name: { full: "${full}" } }`],
    ["steps: { mix: 1, fry: 2 }", (full: string) => `steps: { @name: { full: "${full}" } }`],
  ] as const) {
    const evaluation = assertClean(
      loadOf(
        [
          ["main", main],
          ["locale/en", locale("Steps")],
          ["locale/es", locale("Pasos")],
        ],
        { standardLibrary: true },
      ),
    );
    const translated = { full: { en: "Steps", es: "Pasos" } };
    assert.deepEqual(inspect(field(annotationsOf(field(evaluation, "steps")), "name")), translated, locale("…"));
    assert.deepEqual(inspect(field(annotationsOf(evaluation.root, "steps"), "name")), translated, locale("…"));
  }
});

test("a shape that writes no annotation has none, and a refused edit in it is no annotation", () => {
  const evaluation = loadOne("#d: { a: 1, b = 2 }", { standardLibrary: true });
  assert.deepEqual(codes(evaluation), ["syntax"]);
  assert.equal(annotationsOf(field(evaluation, "#d")), undefined);
});

test("what a derived shape says of a field it inherits holds where a definition meets it, whichever is read first", () => {
  const node = `#tier: "a" | "b" | "c"\n#n: { h?: #bool & { @p: *"a" | #tier }, e?: { x?: #int } & { @p: *"a" | #tier } }\n`;
  const sky = `#s: #n & { h?: { @p: "c" }, e?: { @p: "c" } }\n`;
  // `#s` read before `#p`, and `#p` before `#s`, which a later fragment writes beside it.
  for (const fragments of [
    [`${node}${sky}#p: #n`, "#p: #s & {}"],
    [`${node}#p: #n`, `${sky}#p: #s & {}`],
  ]) {
    const evaluation = assertClean(loadOf(fragments, { standardLibrary: true }));
    const p = field(evaluation, "#p");
    const said = [annotationsOf(p, "h"), annotationsOf(field(p, "e"))].map((each) => toHost(field(each, "p")));
    assert.deepEqual(said, ["c", "c"], fragments.join(" ⁞ "));
    const described = ofKind(definitionAt(describeDefinitions(evaluation), "#p").type, "struct").fields;
    assert.deepEqual(
      described.map(({ name, annotations }) => [name, annotations]),
      [
        ["h", { p: "c" }],
        ["e", { p: "c" }],
      ],
    );
  }
});
