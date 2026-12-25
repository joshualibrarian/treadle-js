/** The published package: its declarations as a consumer reads them, and its bin as plain Node runs it. */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { main } from "../src/cli.ts";
import { PACKAGE_ROOT, typecheck } from "./support.ts";

const SCRATCH = mkdtempSync(join(tmpdir(), "treadle-package-"));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));

test("the declarations a consumer reads typecheck, internals stripped and no library check skipped, and no pattern is built but by compiling", () => {
  const consumer = join(SCRATCH, "consumer");
  const declarations = ["-p", join(PACKAGE_ROOT, "tsconfig.build.json"), "--emitDeclarationOnly"];
  assert.equal(typecheck([...declarations, "--outDir", join(consumer, "dist")]), "");
  const consumerSource = [
    'import * as treadle from "./consumer/dist/index.js";',
    'export const evaluation: treadle.Evaluation = treadle.load([{ source: "a: 1" }]);',
    "// @ts-expect-error a pattern is compiled, never constructed",
    "export const pattern = new treadle.Pattern();",
    "// @ts-expect-error a pattern's refusal is thrown by treadle, never constructed",
    "export const refusal = new treadle.PatternError();",
  ];
  writeFileSync(join(SCRATCH, "main.ts"), `${consumerSource.join("\n")}\n`);
  const compilerOptions = {
    target: "ES2022",
    module: "NodeNext",
    strict: true,
    noEmit: true,
    skipLibCheck: false,
    types: [],
  };
  writeFileSync(join(SCRATCH, "tsconfig.json"), JSON.stringify({ compilerOptions, files: ["main.ts"] }));
  assert.equal(typecheck(["-p", join(SCRATCH, "tsconfig.json")]), "");
});

/** The package npm would publish, built once into the scratch directory. */
let built: string | undefined;
const builtPackage = (): string => {
  if (built) return built;
  built = join(SCRATCH, "built");
  execFileSync(process.execPath, [join(PACKAGE_ROOT, "scripts/build-package.mjs"), built], { stdio: "pipe" });
  return built;
};

test("the built package's bin runs in plain Node as the command does", () => {
  const built = builtPackage();
  const { bin } = JSON.parse(readFileSync(join(built, "package.json"), "utf8")) as { bin: { treadle: string } };
  const typo = join(SCRATCH, "typo.treadle");
  writeFileSync(typo, "#info: { name: #string }\nada: #info & { nmae: 1 }");
  const recipe = join(SCRATCH, "recipe.treadle");
  writeFileSync(recipe, "#recipe: { serves: #int }\npancakes: #recipe & { serves: 4 }");
  const installed = (...argv: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(built, bin.treadle), ...argv], {
      encoding: "utf8",
    });
    return { status, stdout, stderr };
  };
  const command = (...argv: string[]) => {
    let stdout = "";
    let stderr = "";
    const status = main(argv, {
      stdout: { write: (text: string) => (stdout += text), isTTY: false },
      stderr: { write: (text: string) => (stderr += text) },
    });
    return { status, stdout, stderr };
  };
  for (const argv of [["check", typo], ["export", recipe], ["fmt", "--check", typo], ["--version"]]) {
    assert.deepEqual(installed(...argv), command(...argv), argv.join(" "));
  }
});

test("the built package is treadle-js, which plain Node requires and imports by name, its package.json among what it exports", () => {
  const modules = join(SCRATCH, "requiring", "node_modules");
  mkdirSync(modules, { recursive: true });
  symlinkSync(builtPackage(), join(modules, "treadle-js"), "dir");
  const script = [
    'const { name, engines } = require("treadle-js/package.json");',
    'const { load, toHost } = require("treadle-js");',
    'import("treadle-js").then((imported) => console.log(JSON.stringify([name, engines.node, toHost(load([{ source: "a: 1" }]).root), imported.load === load])));',
  ].join("\n");
  const { status, stdout, stderr } = spawnSync(process.execPath, ["-e", script], {
    cwd: join(SCRATCH, "requiring"),
    encoding: "utf8",
  });
  assert.deepEqual({ status, stderr }, { status: 0, stderr: "" });
  assert.deepEqual(JSON.parse(stdout), ["treadle-js", ">=22.12", { a: 1 }, true]);
});

test("two copies of the package read each other's values: a colour one builds is a colour to the other", () => {
  const copies = ["a", "b"].map((name) => {
    const at = join(SCRATCH, "copies", name);
    cpSync(builtPackage(), join(at, "node_modules", "treadle-js"), { recursive: true });
    return at;
  });
  const script = [
    'const { createRequire } = require("node:module");',
    'const [a, b] = process.argv.slice(1).map((at) => createRequire(`${at}/here.js`)("treadle-js"));',
    'const loaded = b.load([{ source: "$c: { x: #color }\\nv: $c.x" }], { constants: { c: { x: a.color("#F80") } } });',
    "console.log(JSON.stringify([a.load === b.load, b.toHost(loaded.root), b.verify(loaded).map((e) => e.code)]));",
  ].join("\n");
  const { status, stdout, stderr } = spawnSync(process.execPath, ["-e", script, ...copies], { encoding: "utf8" });
  assert.deepEqual({ status, stderr }, { status: 0, stderr: "" });
  assert.deepEqual(JSON.parse(stdout), [false, { v: "#ff8800" }, []]);
});

test("the built package loads, and a claim's fields iterate, in an engine with no `Iterator` global", () => {
  const modules = join(SCRATCH, "before-es2025", "node_modules");
  mkdirSync(modules, { recursive: true });
  symlinkSync(builtPackage(), join(modules, "treadle-js"), "dir");
  const script = [
    "delete globalThis.Iterator;",
    'const { load } = await import("treadle-js");',
    'const source = "#recipe: { name?: #int, serves?: #int }\\npancakes: #recipe & { serves: 4 }";',
    "const { root } = load([{ source }], { standardLibrary: false });",
    'const { fields } = root.fields.get("pancakes").value;',
    "const entries = fields.entries();",
    "for (const _ of entries) break;",
    "console.log(JSON.stringify([typeof Iterator, [...fields.keys()], [...entries].map(([key]) => key)]));",
  ].join("\n");
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: join(SCRATCH, "before-es2025"),
    encoding: "utf8",
  });
  assert.deepEqual({ status, stderr }, { status: 0, stderr: "" });
  assert.deepEqual(JSON.parse(stdout), ["undefined", ["name", "serves"], ["serves"]]);
});
