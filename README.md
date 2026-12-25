# treadle-js

The JavaScript and TypeScript implementation of [treadle](https://github.com/joshualibrarian/treadle), a data format like JSON, in which any value can also compute, constrain, or refer to another. treadle-js has no dependencies, and runs wherever JavaScript does: Node, a browser, React Native.

treadle is four repositories:

- [treadle](https://github.com/joshualibrarian/treadle): the language, with its specification, tutorial and conformance suite.
- [treadle-js](https://github.com/joshualibrarian/treadle-js): the TypeScript implementation, on npm as `treadle-js`, with the [playground](https://joshualibrarian.github.io/treadle-js/).
- [treadle-jvm](https://github.com/joshualibrarian/treadle-jvm): the Kotlin implementation for the JVM, on Maven Central as `dev.everydaythings:treadle`.
- [heddle](https://github.com/joshualibrarian/heddle): the plugin for IntelliJ-based IDEs, listed in the IDE as **Treadle**.

The language itself — what it is for, how a document is written, what one means — lives in the treadle repository: its README introduces it, its TUTORIAL.md teaches it, and its SPEC.md specifies it. A § below is a section of that specification. treadle-js is versioned with the language to the minor: treadle-js 0.11 implements treadle 0.11, and for every case in that version's conformance suite gives the value and the errors the case expects, as treadle-jvm does. Its patch number is its own.

## Try it

With Node 22.12 or later, `npm install --global treadle-js` installs the `treadle` command: `treadle check <path>` prints what is wrong with a document, and `treadle export <path>` its value, as JSON ([Command line](#command-line)). With nothing to install, the [playground](https://joshualibrarian.github.io/treadle-js/) runs treadle-js in the browser: write a bundle there and see what it means.

## Quick start

```sh
npm install treadle-js
```

Here is a document, `kitchen.treadle`: a shape for a recipe, and a recipe written against it.

```treadle
#recipe: {
  name:   #text
  serves: #int & 1..12
  prep:   ~duration
  cook:   ~duration
  total:  prep + cook
}

pancakes: #recipe & {
  name:   "Pancakes"
  serves: 4
  prep:   10min
  cook:   15min
}
```

Load it, report what it says is wrong, and read its value:

```js
import { readFileSync } from "node:fs";
import { formatError, load, toHost, verify } from "treadle-js";

const evaluation = load([{ name: "kitchen", source: readFileSync("kitchen.treadle", "utf8") }]);
for (const error of verify(evaluation)) console.error(formatError(error));

const { pancakes } = toHost(evaluation.root);
console.log(pancakes.total);   // { value: 25, unit: 'min' }
```

`#int` is built into the language, and `#text` and `~duration` come from treadle's standard library, which `load` puts in front of the document. A mistake in a document is an error, never an exception: misspell `serves` as `srves`, and the loop prints

```
missing-required: kitchen:9:1: pancakes.serves: has no value — its shape requires #int & 1..12
field-not-allowed: kitchen:11:3: pancakes.srves: its shape has no such field — it admits only `name`, `serves`, `prep`, `cook`, `total`
```

In TypeScript, `toHost` returns `unknown`; `emitTypeScript` (under [Reflection](#reflection)) writes the types a schema describes.

## Command line

The package installs a `treadle` command:

```sh
treadle check kitchen/                                  # print the bundle's errors
treadle export kitchen/ > kitchen.json                  # print its value as JSON
treadle export --constants site.json kitchen/           # with oracles answered at load
treadle fmt kitchen/                                    # rewrite its files in treadle's layout
treadle fmt --check kitchen/                            # name the files not in it, changing none
```

The paths make one bundle, in the order given. A file is one fragment, named by its stem; a directory is a bundle in the directory form (§2.7), its `*.treadle` files named by their stem and the directory that holds them, in the order of their names, but for those under a directory in it that is a bundle's own, where a fragment writes `@schema`. An error prints on stdout for `check`, and on stderr for `export`: in its code frame, as `renderError` writes it, where that stream is a terminal, and else on one line, as `formatError` writes it, its code first. On a terminal, `check` of a bundle with no errors says so. `export` prints a value only for a bundle with no errors, and says on stderr how many formulas it left out, since it makes no run, and which oracles they wait on. `--constants` answers oracles at load from a JSON object, each name read by the contract that names it and each object's members in the order the file writes them, as the conformance suite hands constants over (§13). The command resolves no `use`: a bundle that imports another is `unresolved-import` (§2.8). The exit status is 0 for a bundle with no errors, 1 for one with some, and 2 for a command it cannot run, among them a flag it does not take or one given twice, and paths that hold no `*.treadle` file.

`fmt` takes each file on its own, a directory's `*.treadle` files among them, and rewrites it in treadle's one layout, as `format` writes it: two spaces a level; a container on one line, or on the rows its author wrote; the values of consecutive one-line entries aligned after the longest key, and their trailing comments after the longest line, by the columns each takes in a monospace font; comments kept with their entries, and every literal exactly as written, but for a string's JSON escapes, `\u00E9`, which it writes as treadle's, `\u{E9}` (§2.5). It never changes what a file means, and prints the path of each file it changed. `--check` changes nothing: it prints each file not in that layout, and exits 1 if there is one. A file with a syntax error, or a pattern written whole that is refused, is left as it is, its errors printed on stderr, and the exit status is 1.

## Embedding

SPEC §12 says what an implementation owes the program that embeds it, the host; this is how treadle-js provides it.

### Loading

**`load(fragments, options)`** loads a bundle as one value, with the standard library in front, unless its fragments are, by name, exactly the library's four. Each fragment is `{ name, source }`, or `{ name, document }` for one already parsed with `parse(source)`; one with both is read as its document, and its source is what a code frame shows. Its `name` is what an error names it by, and a name such as `locale/es` selects a facet key (§6.3); fragments load in the order given (§2.7) — for a directory, the order of their names, as `orderFragments` gives it.

For a directory of files, `bundlesIn(files)` takes each file's `path` in the directory and its `source`, and gives the bundles the directory holds (§2.7), by their directories, `""` the directory's own. A directory one of whose fragments writes `@schema` at its root is a bundle's own, wherever it lies, and a file is a fragment of the nearest such directory above it, else of the top. Each bundle's fragments are named by their stem and the directory that holds them, and in load order: by name, two of one name by their `path`. The paths may as well be an archive's, the container form (§12.4):

```js
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundlesIn, load } from "treadle-js";

// kitchen/ holds recipe.treadle, locale/es.treadle, and pantry/stock.treadle, which writes @schema
const files = readdirSync("kitchen", { recursive: true, encoding: "utf8" }).map((path) => ({
  path,
  source: readFileSync(join("kitchen", path), "utf8"),
}));
const bundles = bundlesIn(files.filter(({ path }) => path.endsWith(".treadle")));
const kitchen = load(bundles.get(""));        // locale/es and recipe
const pantry = load(bundles.get("pantry"));   // stock
```

`fragmentName(path, root)`, `orderFragments(fragments)` and `writesSchema(source)` are the same rules one at a time. `fragmentName` names the file at `path` as a load names it, under the bundle's directory `root`, or in the directory where no `root` is given: `locale/es.treadle` is `locale/es`. `orderFragments` puts fragments in load order, and `writesSchema` says whether a fragment's root writes `@schema`, which makes its directory a bundle's own.

`load` returns an `Evaluation`, read whole, its values settled (§12.2); **`verify(evaluation)`** gives every error it finds, reading what only reports too — a demand nothing answers, a shape nothing uses — once, the same every time it is asked, and is the only word that a load is clean. Verify a document where you take it in, from its author or from anywhere else; its values read the same before and after. A host's question of it — `meet`, `unansweredDemands`, reflection, `checkSchema` — verifies it first, so it answers alike whether or not you called `verify`. Its fields:

| field | what it holds |
|---|---|
| `root` | the bundle's value, or ⊥ where a budget stopped the load, or its verification from then on (§11) |
| `found` | what the load found reading the bundle: the parser's errors, the imports' and the evaluation's; `verify` gives these and every other error |
| `declarations` | the bundle's measures, facets and oracle contracts, with the host's; none where a budget stopped the load |
| `fragments` | every fragment the load read, in load order, the standard library's first, each the very object you gave: a span's `fragmentIndex` is its place here |
| `budget` | what the load spent of its budgets, and why it stopped where one ran out |

and takes these options:

- `budgets` — the budgets of §11, each defaulting to `DEFAULT_BUDGETS`. Raise them for a document you wrote; leave them alone for one that arrived. They judge your documents: the standard library — its source, its literals, its patterns, its own definitions and axes — is read and checked under the defaults, spending none of yours, and what a document evaluates of it spends the document's budgets.
- `constants` — the oracles answered at load (§10.2, and [Formulas and oracles](#formulas-and-oracles) below).
- `imports` — the shelf: given a bundle's name, its fragments, or `null` where there is no such bundle, which is how `use` finds them (§2.8).
- `bundleName` — this bundle's own name, so that a `use` of itself is refused.
- `declarations` — declarations the host adds to the bundle's own, and among them its own tags, `tags` (§8.1): each by its name, with its parser, which gives a payload's canonical text, or `undefined` where the text is no payload of the tag. The load's runs read them too, so `{ tags: { sku: (payload) => … } }` makes `` sku`ab-12` `` a `#sku`.
- `standardLibrary` — `false` to load the fragments alone.
- `base` — a load made before, of fragments this one lays first: it gives the load of both, its value, errors and reflection alike, the base's work done once, at its own load. A root field these fragments write is read again from the base's text, and so is each root field that reads it, at any remove; every other root field is the base's own value, and so is a field inside one read again that the base writes alike and that reads no name from outside its text. A bundle the base imported is added once (§2.8): a `use` of it here adds nothing. A load over a base is a base in turn. A host that lays one grammar ahead of many bundles works the grammar out once; one that loads `use "b"` over the grammar, and lays each bundle that uses `b` over that load, reads `b` once for all of them. A load is a base where it verifies with no error, writes no root annotation, and was handed the same constants as this one, or none and read no oracle; where it is none, where this load reads its fragments otherwise — with another standard library, other host declarations, or imports that give a bundle it imported other fragments — or where these fragments write an axis, a contract, a fragment's name it writes, or a key rule or requirement at the root, or where what they write reaches a root field the base's comprehensions write or read, the load is the load of both. What a step is, §11 leaves to each implementation: a load over a base spends what its own fragments cost.

A host's own mistake throws, though nothing a document says does: a budget, or a version given to `checkSchema`, that is no whole number 0 or more is a `RangeError`, and so is a tag with a name no definition may have, or a primitive type's, and a parse tree of another format is a `ParseTreeFormatError`.

### Reading the value

**`toHost(value, options)`** is export (§12.1): the value as plain JavaScript data, with what describes left behind, defaults taken, and exact numbers kept exact: an integer outside ±(2^53 − 1), or a fraction, crosses as its text, `"1/3"`. A quantity crosses as `{ value, unit }`, an instant as its POSIX milliseconds, and a colour as its canonical text, `"#ff8800"`; no value at all, `undefined`, exports to `undefined`. To take any of these through a function of your own, pass `exact`, which receives the numerator and the denominator, `quantity`, which receives the quantity and the power of each of its units, `{ km: 1, h: -1 }`, or `instant`; `struct` and `sequence` receive a container's entries in order, which a JavaScript object does not keep for keys that look like integers; `formula` decides what a formula exports as. With `annotationsUnder: "@"` each container's own annotations cross under that key, in place of a field of that name. **`fromHost(data, { budgets })`** goes the other way: plain data, read as treadle reads a constant or a run's answer (§12.6), within the budgets given or the defaults; data with no treadle meaning — `NaN`, a `Set`, a lone surrogate, a number past `numberBits` — is ⊥, and its `error` says why.

What the `locale/` fragments write is stamped with their locales (§6.3), and crosses as its variants side by side — `name: { en: "Pancakes", es: "Tortitas" }`. A host reads the one for its reader with **`resolveText(value, tag)`**, or `resolveLocalized` for a value that is not text, by the lookup §6.4 requires: `zh-Hant-TW`, then `zh-Hant`, then `zh`, then the tag of a third argument, `lastResort`, where one is given; where none of a value's locales fits, `undefined`. Text is what `#text` says it is: a string, which serves every reader; a value `~locale` stamped; or a struct written by hand with a string for each `#localeTag`, `{ en: "Pancakes", es: "Tortitas" }`. Any other value, `{ w: 1, h: 2 }` among them, `resolveLocalized` gives as it is. Both read a treadle `Value`, which knows what `~locale` stamped, so a host resolves before it exports; a struct holds its fields in a `Map`, `fields`, each with its `value`, and its definitions apart in another, `definitions`, by name without the `#`:

```js
const pancakes = evaluation.root.fields.get("pancakes").value;
resolveText(pancakes.fields.get("name").value, "es-MX");   // "Tortitas"
```

### Errors

A **`TreadleError`** is a record, never thrown:

| field | what it holds |
|---|---|
| `code` | one of SPEC Appendix C's codes, all listed in `ERROR_CODES`; treadle-jvm gives the same code for every case of the conformance suite, so a host can act on a kind of problem without reading the message |
| `path` | the field it is about, as a reference writes it, `pancakes.serves`, `#recipe.tags[0]`, `x.@label`, and `""` for the root; absent for an error in a source text — a character, a literal, the grammar — which its span's fragment stands in for, and for an exhausted budget, a schema check and what is wrong with a call the host makes (§12.2); treadle-jvm gives the same path for every case of the conformance suite |
| `message` | what is wrong; one about a field starts with the field's path, `pancakes.serves: …` |
| `span` | where: `line` and `column`, the column counting code points; `start` and `end`, offsets in UTF-16 units; `fragment`, the name of the fragment it is in; and `fragmentIndex`, its fragment's place in `evaluation.fragments`, which tells apart fragments that share a name or have none, `HOST_FRAGMENT_INDEX` for a fragment another load read, in a value handed over from it |
| `related` | where there are any, notes on the other places it involves, each a `message` and a `span`: a conflict's other value, the shape that refuses a field, the demand left unanswered |

**`formatError(error)`** writes one on one line, its code first: `code: fragment:line:column: message`, or `code: line:column: message` for one in a fragment with no name, or `code: message` for one with no place. The code and the path are the normative part, or for an error in a source text the code and the fragment (§12.2). A fragment a `use` brought is named after the bundle it came from, `B:main`, so its place prints as `B:main:2:8`. A load's errors come in the order of their places: those said of another load's fragment first, then by fragment in load order, then by line and column, two at one place in the order of their fields, and those with no place last. **`renderError(error, evaluation.fragments)`** writes one for a terminal, with the line it points at, a tab shown as four spaces and a character no one can see by its code point, `\u{202E}`, a caret under it, measured on that line, and its notes.

`parse(source, { budgets })` leaves a fragment's syntax errors on the document's `errors`, with what each pattern written whole refuses (§8.2), in the order of their places, for an editor that checks a fragment without loading it; `load` and `verify` report them with the rest.

### Formulas and oracles

An **oracle** is a name the host answers, read with `$` (§10). One answered at load is a constant, handed to `load` in `constants`, and a field its contract requires that the constant leaves out waits for a run. A value that reads an oracle answered only at a run — the time, a reader's choice — is a **formula**, which stays in the value until the host runs it. A **`new Run(evaluation, answers)`** is one run (§10.4): `run.evaluate(formula)` evaluates each formula the host asks for, as often as it likes, with what that run's oracles answer. Either way, an answer is checked against the `$` contract that names it, where the document reads it:

```treadle
// app.treadle
$site: { host: #string, port: #int & 1..65535 }
url:   "http://${$site.host}:${$site.port}/"
```

```js
const evaluation = load([{ name: "app", source: readFileSync("app.treadle", "utf8") }], {
  constants: { site: { host: "localhost", port: 8080 } },
});
toHost(evaluation.root);   // { url: 'http://localhost:8080/' } — a port of 80800 is out-of-range
```

The device is built in (§10.5): `load` answers `$device`'s settings from the platform — `zone` the IANA name of its zone, or `UTC` where the platform names its zone by no IANA name; `locale` its BCP 47 tag, less any extension; and `region`, its `code` the locale's region, and its `firstDay`, `weekend` and `hours` that region's, from CLDR — and a run answers `now` from the platform's clock. A host answers any part itself, a setting in `constants: { device: { zone: "Europe/Paris" } }`, the time in a run's `{ device: { now } }`; the region's code follows the locale it answers, and the region's conventions its code. With `ready: $device.now + pancakes.total` in the kitchen bundle, export can run each formula it meets:

```js
const run = new Run(evaluation);
toHost(evaluation.root, {
  formula: (formula) => toHost(run.evaluate(formula).value, { instant: (ms) => new Date(ms) }),
});
// { pancakes: { … }, ready: <a Date twenty-five minutes from now> }
```

`run.evaluate` returns the formula's `value` and the `errors` it raised, and a value that is no formula as it is; a run has one budget for everything it evaluates — the load's budgets, unless `new Run(…, { budgets })` gives others (§11) — and says each fault once however many formulas reach it. A run computes each formula once, and each call once for the same arguments; a call that reads nothing a run answers may be kept for every run of its evaluation, and so may each field of what it gives, so that the next run reads them without computing them again. What a run's answers hold is plain data, read as §12.6 says, each field of a struct judged only when it is read (§10.3), or a value the host builds: **`quantity(90, "km/h")`** a quantity, its number read as an answer's is — `90` exact, `1.5` a float, `90n` exact past a safe integer; **`instant(ms)`** an instant; and **`exact(numerator, denominator)`** an exact number in lowest terms, such as `exact(1n, 3n)`, which no host number writes. Each is ⊥ holding its error where what it is given has no treadle meaning: a number that is not finite, or past the number budget (`budget-number-bits`), a unit that is no unit's spelling, milliseconds that are no whole number within treadle's instants, and a zero denominator (`out-of-range`). A host's own object with a field called `kind` is plain data, never taken for a value treadle made. Each name of the answers is read only when the document reads it, a getter's too.

An answer may hold a function, which the document calls and the host answers (§10.2):

```js
// $fx: { rate(from, to): #number }
// total: 40 * $fx.rate("EUR", "USD")
const total = evaluation.root.fields.get("total").value;
toHost(new Run(evaluation, { fx: { rate: (from, to) => rates[from][to] } }).evaluate(total).value);   // 43.2, where EUR to USD is 1.08
```

The function takes its arguments as data, as `toHost` gives them but with an instant as a `Date` and an integer outside ±(2^53 − 1) as a `bigint`, and answers as any answer does; the contract's function says how many arguments it takes and the shape of each answer (§10.3). A run asks it once for each set of arguments, told apart as treadle tells them — an instant from its text, an integer from a float — and one that throws is `host-failure` at the call, its message the reason, as a field whose getter throws is.

The host may call a function the document holds, too (§10.4): **`run.call(fn, args)`** is what the call written in the document would be, its arguments read as answers are, and gives back a `value` and `errors` as `evaluate` does. A call that reads nothing a run answers, with arguments that are scalars, may be kept for every run, as a call the document makes may. A host's answer cannot ask the run it answers: `call` or `evaluate` from inside it throws, and the answer fails.

```js
// later(t, minutes): t + minutes * 1min
toHost(run.call(evaluation.root.fields.get("later").value, [instant(0), 90]).value);   // 5400000, instant`1970-01-01T01:30:00Z`
```

A value one load gave — a table, a function — may be handed to other loads and runs as a constant or an answer, and is read as it is: never copied or evaluated again (§12.6). So one evaluation of a large table serves every bundle that reads it:

```js
const nutrition = load(nutritionFragments);
const field = (name) => nutrition.root.fields.get(name).value;
load(fragments, { constants: { food: { table: field("table"), caloriesOf: field("caloriesOf") } } });
// $food: { _: _ }   eggs: $food.caloriesOf("egg")
```

What in it reads an oracle reads the run that evaluates it, and an error in it names its own fragment. A document that writes such a value into a field of its own, `table: $food.table`, makes it part of its export, and its load walks it as its own; one that reads through the name reads only what it reads.

### Reflection

- **`describeDefinitions(evaluation)`** — the bundle's definitions as data (§12.3), the root's and each one written inside a container, a map by path (§12.2), `#recipe` or `menu.#course`, in the order the tree holds them: each one's `scope`, the path of the container it is written in, and its `name`; each field, whether it is `required`, what it admits, its `docs` and `annotations`, and the shape's key rules in written order, each its `pattern` or the `axis` whose keys it passes, and `conditionals`. A type is tagged by `kind`: `struct`, `sequence`, `list` (its `items` and `tail`), `union`, `all`, `scalar`, `literal`, `quantity`, `range`, `pattern`, `measure`, `key` (an axis's key, `~pressure.mmHg`: its `axis` and `key`), `keys` (any key of an `axis`, `~pressure._`), `formula`, `reference` (a definition, by its `path`), `any` and `unknown`, whose `note` says why: a shape met again inside itself, a range of quantities or instants, a function, or ⊥. A value that is a definition but for what annotations say is an `all` of the `reference` and an open struct of the fields they describe, each optional and `any`, carrying what they say; a union holds each definition it is written with as one `reference` arm, a union one too. The standard library's definitions are among them, `#bool`, `#number`, `#text`, `#image`, `#label` and `#localeTag`. A schema-driven form or editor reads it at run time. `describeType(value, evaluation)` describes one value's shape the same way.
- **`annotationsOf(value, field?)`** — a struct's own annotations, or those at one of its fields, `annotationsOf(evaluation.root, "pancakes")`; **`annotationsOf(evaluation, "#recipe")`** — what a definition says of itself, by its path (§4.4); **`provenanceOf(value)`** — the paths of the definitions a struct was written against (§4.5); **`writtenSpans(binding)`** — each place that wrote a field, in load order (§2.7).
- **`emitTypeScript(definitions, options)`** — TypeScript types from `describeDefinitions`, every definition's, the standard library's too, or with `only` the definitions it names by path and every one they refer to; **`compareShapes(definitions, mirror)`** — whether a hand-written mirror of them, each definition by its path and each field `"required"` or `"optional"`, has drifted.
- **`bindingNamed(binding, name, { definition? })`** — the binding a reference to `name` reads where `binding` is written, as the evaluator finds it (§3.5): the innermost field in scope, a parameter of the call that wrote it among them, or with `definition` the definition `#name`; none where nothing in scope declares it. A host follows a field's references with it, `oven.value.temp` from `oven`, without a second copy of the scoping rules.
- **`namesRead(binding)`** — each name the entries that write a field read, found where each entry is written (§3.5): its `binding` as `bindingNamed` finds it, the `members` it selects of it, `oven.value.temp` reading `oven` and selecting `value` and `temp`, and its `span`. The field's own entries and every one it meets as written, so a field a shape's template gives reads what a document writes into it; outside the literals and functions an entry holds, whose fields read their own.
- **`describeAxes(evaluation)`** — every axis as data (§12.3, §6.1), in declaration order, which for facets is nesting order (§6.4): a measure with its units, each unit's kind and its size in the measure's base — and an offset unit's zero, a logarithmic unit's decade — which is what a host converts with (§6.2); a facet with its keys, or the pattern they match.
- **`describeContracts(evaluation)`** — every oracle's contract as a shape, a map by name, the standard library's `device` among them (§12.3, §10.3), for a host that generates a contract from the oracles it provides or checks an answer before a load refuses it.

A load a budget stopped reflects nothing: no definition, contract, axis or annotation.

### Everything else

- **`checkSchema(evaluation, { id, version })`** — the schema check (§12.4): one `schema-mismatch` error, or none; for a load a budget stopped, one that names no fragment.
- **`format(source)`** — the fragment in treadle's one layout, as `treadle fmt` writes it: `{ text, errors }`, with `text` only where it parses cleanly and every pattern it writes whole compiles, and otherwise its errors.
- **`bareColors(source)`**, **`taggedColors(text)`** — a colour field's text, for a host whose field shows a colour by its hex (§8.4): `bareColors` writes each colour literal whose payload is `#` and hex digits bare, `` color`#f28c00` `` as `#f28c00`, and `taggedColors` writes each `#` and hex digits where code is written as that literal, with a `color-syntax` error, where its payload is written, for each that is no colour, `#f28c0`. Strings, comments and the rest of the text stay as written, so the two take a field's text there and back, but for a definition whose name is only hex digits, `#face`, which bare text reads as a colour.
- **`compilePattern(source, { budgets })`** — treadle's pattern engine on its own (§8.2): a `Pattern`, whose `matches(text)` says whether the whole text matches, or `undefined` past the `patternSteps` it was compiled within, or a thrown `PatternError` saying what the portable subset refuses, with its `code` and its `offset` into the source, `undefined` where the whole pattern is at fault.
- **`STANDARD_LIBRARY`** — the standard library's fragments in load order, each with its `source` and its `document`, parsed when first read, `math`'s built-ins in place, ready for a host that loads them itself ahead of a bundle with `standardLibrary: false` (§12.5).
- **`meet(evaluation, left, right)`** — `left & right` as a document of that load would write it (§3.3, §12.6), read in the load: a `MeetResult`, its `value` and its `errors`, each fault once and none the load said. It takes no options. A value met with a shape it was written against is that value, unchanged; the meet spends the load's budgets on counters of its own, so `evaluation.budget` does not move, and a meet a budget stops is ⊥, its `errors` saying once which budget stopped it; and an error is said where the value it judges was written, or at no place beside a value the host built, and offers no edit. **`unansweredDemands(evaluation, value)`** — the demands a value leaves unanswered (§4.3), as the load says them, each where the claim that writes its container was written, and none the load said; where a budget stops the walk, the error that says why. **`inUnit(evaluation, quantity, unit)`** — the quantity in a unit of its dimension the load declares, `inUnit(evaluation, quantity(90, "min"), "h")` being `3/2h`, converted as `+` converts (§6.2): exact where its number and the units' sizes are, a point to a point and a level to a level; `undefined` where it is no quantity, the unit is no unit of its dimension, or it has no value there, as a level of a quantity not positive.
- **`takeDefaults(value)`** — the value with every default taken, at every depth of what is read; **`isAnswer(value)`** — whether a value answers a demand (§4.3): a value, rather than a shape still waiting for one; **`isUnfilled(binding)`** — whether a claim's field is unfilled: only its shapes wrote it, a value one gives included (§4.3); **`localeTags(value)`** — the locales a localized value is written in, none for any other value; **`inspect(value)`** — a view for tests and logs.
- **`DEFAULT_BUDGETS`** — the budgets of §11 a load or a run takes unless given others; `evaluation.budget` and `run.budget` say what one spent: its `budgets`, `stepsTaken` and `stepsLeft`, and its `exhaustion`, the `TreadleError` of the budget that stopped it, with no place, where one did. A load's is a frozen snapshot; a run's says what the run has spent so far.
- **`VERSION`** — this implementation's version; **`LANGUAGE_VERSION`** — the version of the treadle language it implements.
- **`PARSE_TREE_FORMAT`** — the format of a parse tree, which is treadle-js's own representation: `parse` stamps each tree with it, and `load` throws a `ParseTreeFormatError` for a tree of another format, or of none. It moves only when the tree does, so a host that keeps parse trees keys them by `PARSE_TREE_FORMAT`, and parses again when it moves.
- The types: `Value` (a union tagged by `kind` — `"number"`, `"quantity"`, `"struct"`, …), `Binding` (a struct's or a sequence's field, or a struct's definition: a host reads its `value`, `docs`, `annotations` and `span`), `Definition` (a `Binding` that is a definition, its `key` the name without the `#`), `Arm` (a disjunction's alternative: its `value`, and `isDefault`), `ValueOf<K>` (the `Value` of one kind), `Role` (`"claim"` or `"vocabulary"`, §3.2), `TypeName`, `StructValue`, `NumberValue`, `QuantityValue` and `HostFunction`; the parse tree's `Document`, `Expr`, `ExprOf<K>`, `Entry` and each kind of entry (`Field`, `ComputedField`, `GeneratorEntry`, which is a `ForEntry` or an `IfEntry`, `AxisEntry`, which is an `AxisDeclaration` or an `AxisSelection`, `ContractEntry`, `UseEntry`, `RequirementEntry`, and `KeyRuleEntry` with its `KeyRulePredicate`), `IntegerLiteral`, `UnaryOperator`, `BinaryOperator` and `PrimitiveType`; `TreadleError`, `RelatedNote`, `ErrorCode`, `Span`, `Fragment` and `FileFragment`, which `bundlesIn` gives; `Declarations`, `FacetDeclaration`, `ContractDeclaration`, `UnitDeclaration` (a unit by its `kind`: `"linear"`, `"offset"` with its `zero`, or `"logarithmic"` with its `decade`), `UnitKind`, `UnitTerm`, `Dimension` and `Ratio`; `Evaluation`, `Budgets`, `BudgetSpent`, `Formula`, `RunResult` and `MeetResult`; `NameRead`, which `namesRead` gives; the `Schema…` types reflection describes a shape and an axis as, with `UnknownNote`; `HostShapes`, `Presence` and `DriftFinding`, which `compareShapes` reads and gives; `Formatted`, which `format` gives; and each call's options: `LoadOptions`, `ParseOptions`, `ExportOptions`, `FromHostOptions`, `RunOptions`, `PatternOptions`, `EmitOptions` and `DriftOptions`.

### treadle-jvm's names

Some things have other names or shapes in SPEC or in treadle-jvm, and each implementation has some the other has not:

| treadle-js | SPEC | treadle-jvm |
|---|---|---|
| `toHost(value, options)` | export (§12.1) | `value.toHost(options)`, `evaluation.toHost()` |
| `undefined`, where nothing crosses | — | `ExportOptions.OMIT`, since a Kotlin `null` crosses as JSON's `null` |
| `toHost`'s `struct` hook | — | none: a struct crosses as a `Map` that keeps its keys' order |
| `fromHost(data, { budgets })`, a ⊥ holding its `error` where the data has no value | what the host hands in (§12.6) | `fromHost(data, budgets)`, a `Bottom` holding its `error` |
| a JavaScript number exact where it is whole, `-0` as 0 and `2 ** 53` among them, unless its contract asks for `#float`, and a float where it has a fraction; a `bigint` exact | what the host hands in (§12.6) | by its type: an `Int`, a `Long`, a `BigInteger` or a `BigDecimal` exact, a `Double` or a `Float` a float |
| a getter, read only where the document reads its name | an answer (§10.2) | a `Lazy` or a `Supplier`, read only if the document reads it |
| `quantity(value, unit)`, which needs no evaluation | a quantity the host makes (§12.6) | `evaluation.quantity(value, unit)` |
| `color(text)` | a colour the host makes (§8.4, §12.6) | `color(text)` |
| `declarations.tags`, each parser a function | the host's own tags (§8.1) | `LoadOptions.tags`, each a `TagParser` |
| `tagged(tag, text)` | a value of its own tag the host makes, from its canonical text (§8.1, §12.6) | `tagged(tag, text)` |
| `DEFAULT_BUDGETS` | the default budgets (§11) | `Budgets.DEFAULT` |
| none: raise the budgets you need | — | `Budgets.GENEROUS` |
| none: a JavaScript host stops a load by ending the worker it runs in | — | `LoadOptions.cancellation` |
| none: the package reads no files, so it runs in a browser; a host reads them and `bundlesIn` sorts them into bundles | the directory form (§2.7) | `readBundle(directory)`, `isFragment(path)` |
| `bundlesIn(files)`, a list of `{ path, source }` | the bundles a tree of files holds (§2.7) | `bundlesIn(files)`, a `Map` of each path to its text |
| `compilePattern(source, { budgets })` | the pattern engine (§8.2) | `Pattern.compile(source, PatternOptions(budgets))` |
| `PatternError`, with `code` and `offset` | — | `PatternException`, with `code` and `offset` |
| `ERROR_CODES`, each code a string | the codes (Appendix C) | `ErrorCode`, an enum: its `text`, `ErrorCode.fromText`, `isBudget` |
| `formatError(error)`, `renderError(error, fragments)` | — | `error.format()`, `error.render()` |
| none: `formatError` of an error with no place | — | `error.formatWithoutPlace()` |
| `HOST_FRAGMENT_INDEX` | a fragment another load read (§12.6) | `Span.HOST_FRAGMENT_INDEX` |
| none: a span carries its line and column | — | `fragment.positionOf(offset)` |
| none: a message names a field by its path | — | `pathText(path)` |
| the root struct's `definitions` map | — | `evaluation.definitions` |
| `checkSchema(evaluation, { id, version })` | the schema check (§12.4) | `checkSchema(evaluation, SchemaVersion(id, version))` |
| `verify(evaluation)` | verification (§12.2) | `evaluation.verify()` |
| `meet(evaluation, left, right)`, which gives a `MeetResult` | the meet (§3.3) | `evaluation.meet(left, right)`, which gives a `MeetResult` |
| `LoadOptions.base`, a load built over one made before | — | none |
| `unansweredDemands(evaluation, value)` | the demands (§4.3) | `evaluation.unansweredDemands(value)` |
| `isUnfilled(binding)`, `isAnswer(value)` | the demands (§4.3) | `binding.isUnfilled`, `value.isAnswer` |
| `writtenSpans(binding)` | load order (§2.7) | `binding.writtenSpans` |
| `bindingNamed(binding, name, { definition })` | scope (§3.5) | none |
| `namesRead(binding)` | scope (§3.5) | none |
| none: `toHost`'s `formula` hook reaches each formula where export does | — | `evaluation.formulas()` |
| `inUnit(evaluation, quantity, unit)` | a quantity in a unit of its choosing (§6.2) | `evaluation.inUnit(quantity, unit)` |
| none: a quantity's exact number and the sizes `describeAxes` gives | — | `evaluation.inBaseUnits(quantity)` |
| `run.evaluate(value)`, which gives a value that is no formula as it is | a run (§10.4) | `run.evaluate(formula)`, which takes a `FormulaValue` |
| none: each `RunResult` carries the errors of what it evaluated | — | `run.errors` |
| `parse(source, { budgets })`, `PARSE_TREE_FORMAT`, `ParseTreeFormatError`: a tree a host may hand back to `load` | — | `parse(fragment, ParseOptions(budgets))` and `lex(fragment)`, marked `@UnstableTreadleApi`: the tree is treadle-jvm's own |
| `inspect(value)` | — | none: each value's `toString()` |
| `emitTypeScript(definitions, options)`, `compareShapes(definitions, mirror)` | — | none: they write and check a JavaScript host's TypeScript |
| `bareColors(source)`, `taggedColors(text)` | a colour (§8.4) | none |
| `format(source)` and the `treadle` command | — | none: one command line serves both implementations |

## What it guarantees

- **Nothing a document says throws or hangs.** Malformed, hostile or merely expensive input is an error, never an exception: every resource a document could exhaust has its budget (§11), and the parser reads on past a malformed entry (§12.2). What a load's or a run's value exports to, each container's annotations as `annotationsUnder` writes them included, is charged to its steps, so a value within its budgets exports in bounded size, its annotations too; a load or a run a budget stops is ⊥.
- **Its own patterns.** A `` pattern`…` `` runs on treadle's own matcher, in time linear in the text it matches, never on the host's regex engine (§8.2): a document brings both the pattern and the text.
- **The same answers as treadle-jvm**: for every case of the conformance suite, the same value — exact numbers exact, and every float the same double — and the same errors, by code and path.
- **No runtime dependencies.** A host evaluates a stranger's source, and every dependency would be another party to trust with it. treadle's standard library ships inside the package.
- **An API the tests pin.** `test/api.test.ts` pins what the package exports; from 1.0, it changes only compatibly within a major version, but for the parse tree, which is treadle-js's own and moves with `PARSE_TREE_FORMAT`.

## Building and testing

```sh
git clone --recurse-submodules https://github.com/joshualibrarian/treadle-js.git
cd treadle-js
npm ci
npm test             # the tests, the conformance suite with them
npm run typecheck
npm run lint         # Biome: formatting, imports and lint
npm run playground   # the playground from this working tree, at http://localhost:4173/
```

[CONTRIBUTING.md](CONTRIBUTING.md) says how to build, test and change treadle-js, how it moves to a new language version, and how it is released; [ARCHITECTURE.md](ARCHITECTURE.md) how it is built; [SECURITY.md](SECURITY.md) how to report a way to break its guarantees.

## Licence

MIT — see [LICENSE](LICENSE).
