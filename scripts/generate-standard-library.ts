// Writes src/standard-library.generated.ts from spec/core/*.treadle: each fragment's text and tree, and the measures the
// library's load sizes. It is committed; `--check` fails when it is stale.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "../src/parser.ts";
import type { SizedMeasures } from "../src/unit-table.ts";

const ROOT = new URL("../", import.meta.url);
// TREADLE_SPEC names another checkout of the language, as it does for the tests.
const SPEC = process.env.TREADLE_SPEC ? pathToFileURL(`${process.env.TREADLE_SPEC}/`) : new URL("spec/", ROOT);
// In the order SPEC Appendix B gives them.
const FRAGMENTS = ["types", "math", "measures", "device"];
const TARGET = new URL("src/standard-library.generated.ts", ROOT);

type Sized = SizedMeasures & { key: string };

/** What the script writes ahead of the library's measures being sized, which sizing them reads. */
const NOT_YET_SIZED: Sized = { key: "", steps: 0, units: new Map() };

/** The script's exit status: 1 where the language's core/ is missing or holds a fragment `FRAGMENTS` does not name, or `--check` finds the generated file stale. */
async function main(): Promise<number> {
  const directory = fileURLToPath(SPEC);
  if (!existsSync(new URL("core/types.treadle", SPEC))) {
    console.error(
      process.env.TREADLE_SPEC
        ? `${directory} holds no core/types.treadle — TREADLE_SPEC names a checkout of the treadle language`
        : `${directory} is empty — it is the language's git submodule: run \`git submodule update --init\``,
    );
    return 1;
  }
  const unnamed = readdirSync(new URL("core/", SPEC))
    .filter((file) => file.endsWith(".treadle") && !FRAGMENTS.includes(file.slice(0, -".treadle".length)))
    .sort();
  if (unnamed.length > 0) {
    console.error(`${directory}core/ holds ${unnamed.join(", ")}, which this script's FRAGMENTS does not name`);
    return 1;
  }
  const fragments = FRAGMENTS.map((name) => {
    const source = readFileSync(new URL(`core/${name}.treadle`, SPEC), "utf8");
    return { name, source, tree: treeJson(name, parse(source)) };
  });
  const check = process.argv.includes("--check");
  let current = "";
  try {
    current = readFileSync(TARGET, "utf8");
  } catch {}
  const stale = () => {
    console.error(`${fileURLToPath(TARGET)} is stale against ${directory}core/ — run \`npm run generate\``);
    return 1;
  };
  const texts = generated(fragments, NOT_YET_SIZED).split(SIZED_MARK)[0]!;
  if (check && !current.startsWith(texts)) return stale();
  if (!check) writeFileSync(TARGET, generated(fragments, NOT_YET_SIZED));
  const written = generated(fragments, await sizedAfresh());
  if (check) return current === written ? 0 : stale();
  writeFileSync(TARGET, written);
  console.log(`wrote src/standard-library.generated.ts (${FRAGMENTS.join(", ")})`);
  return 0;
}

/** `tree` as JSON, which reads back as `parse` gave it: plain data, each object held once. */
function treeJson(name: string, tree: object): string {
  const held = new Set<object>();
  const unread: unknown[] = [tree];
  for (let next = unread.pop(); next !== undefined; next = unread.pop()) {
    if (next === null || typeof next !== "object") continue;
    assert(!held.has(next), `${name}'s tree holds an object twice, which JSON would copy`);
    held.add(next);
    unread.push(...Object.values(next));
  }
  const json = JSON.stringify(tree);
  assert.deepStrictEqual(JSON.parse(json), tree, `${name}'s tree reads back from JSON as \`parse\` gives it`);
  return json;
}

/** The measures a load of the library sizes, sized afresh: the library's text as the generated file holds it. */
async function sizedAfresh(): Promise<Sized> {
  const { SIZED_MEASURES } = await import("../src/unit-table.ts");
  const { load, verify } = await import("../src/index.ts");
  SIZED_MEASURES.clear();
  const errors = verify(load([]));
  assert.deepEqual(errors, [], "the standard library loads clean");
  const [sized, ...others] = SIZED_MEASURES;
  assert(sized && others.length === 0, "a load of the standard library sizes its measures once");
  const [key, { units, steps }] = sized;
  return { key, steps, units };
}

const SIZED_MARK = "\n/** The measures the library's load sizes";

function generated(fragments: readonly { name: string; source: string; tree: string }[], sized: Sized): string {
  return [
    "// Generated from spec/core/*.treadle by scripts/generate-standard-library.ts — do not edit. Run `npm run generate`.",
    "// The .treadle fragments in the pinned spec are the source of truth; these are their inlined, bundler-safe view.",
    'import type { SizedMeasures, SizedUnit } from "./unit-table.ts";',
    "",
    ...fragments.map(({ name, source }) => `const ${name}: string = ${JSON.stringify(source)};`),
    "",
    "/** The standard library's fragments in load order, each as its text writes it and with its tree as `parse` gives it, as JSON. */",
    "export const LIBRARY_FRAGMENTS: ReadonlyArray<{ name: string; source: string; tree: string }> = [",
    ...fragments.map(
      ({ name, tree }) => `  { name: ${JSON.stringify(name)}, source: ${name}, tree: ${JSON.stringify(tree)} },`,
    ),
    "];",
    `${SIZED_MARK}, by their key, with the steps that took (SPEC §6.2, §11). */`,
    "export const LIBRARY_SIZED_MEASURES: SizedMeasures & { key: string } = {",
    `  key: ${JSON.stringify(sized.key)},`,
    `  steps: ${sized.steps},`,
    "  units: new Map<string, SizedUnit>([",
    ...[...sized.units].map(([unit, kept]) => `    [${JSON.stringify(unit)}, ${literal(kept)}],`),
    "  ]),",
    "};",
    "",
  ].join("\n");
}

/** `value` as the TypeScript that makes it again: plain data, bigints and `undefined` held. */
function literal(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number") return Object.is(value, -0) || !Number.isFinite(value) ? String(value) : `${value}`;
  if (typeof value === "string" || typeof value === "boolean" || value === null) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  assert(
    typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype,
    `${String(value)} is plain data`,
  );
  const fields = Object.entries(value).map(([key, field]) => `${JSON.stringify(key)}: ${literal(field)}`);
  return `{ ${fields.join(", ")} }`;
}

process.exitCode = await main();
