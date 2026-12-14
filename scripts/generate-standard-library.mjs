#!/usr/bin/env node
// Inlines spec/core/*.treadle into src/standard-library.generated.ts, which is committed; `--check` fails when it is stale.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = new URL("../", import.meta.url);
// TREADLE_SPEC names another checkout of the language, as it does for the tests.
const SPEC = process.env.TREADLE_SPEC ? pathToFileURL(`${process.env.TREADLE_SPEC}/`) : new URL("spec/", ROOT);
// In the order SPEC Appendix B gives them.
const FRAGMENTS = ["types", "math", "measures", "device"];

/** The script's exit status: 1 where the language's core/ is missing or holds a fragment `FRAGMENTS` does not name, or `--check` finds the generated file stale. */
function main() {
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
  const read = (name) => readFileSync(new URL(`core/${name}.treadle`, SPEC), "utf8");
  const generated = [
    "// Generated from spec/core/*.treadle by scripts/generate-standard-library.mjs — do not edit. Run `npm run generate`.",
    "// The .treadle fragments in the pinned spec are the source of truth; these are their inlined, bundler-safe view.",
    "",
    ...FRAGMENTS.map((name) => `const ${name}: string = ${JSON.stringify(read(name))};`),
    "",
    "/** The standard library's fragments as its text writes them, in load order; `STANDARD_LIBRARY` holds them ready to load. */",
    "export const LIBRARY_SOURCES: ReadonlyArray<{ name: string; source: string }> = [",
    ...FRAGMENTS.map((name) => `  { name: ${JSON.stringify(name)}, source: ${name} },`),
    "];",
    "",
  ].join("\n");
  const target = new URL("src/standard-library.generated.ts", ROOT);
  if (!process.argv.includes("--check")) {
    writeFileSync(target, generated);
    console.log(`wrote src/standard-library.generated.ts (${FRAGMENTS.join(", ")})`);
    return 0;
  }
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current === generated) return 0;
  console.error(`${fileURLToPath(target)} is stale against ${directory}core/ — run \`npm run generate\``);
  return 1;
}

process.exitCode = main();
