#!/usr/bin/env node
// Builds the npm package into dist/, or the directory given, as compiled JavaScript for plain Node with a package.json of its own: `npm publish dist`.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DIST = resolve(process.argv[2] ?? join(ROOT, "dist"));

rmSync(DIST, { recursive: true, force: true });
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", join(ROOT, "tsconfig.build.json"), "--outDir", DIST], { stdio: "inherit" });
chmodSync(join(DIST, "bin.js"), 0o755);

const packageJson = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const published = {
  name: packageJson.name,
  version: packageJson.version,
  description: packageJson.description,
  keywords: packageJson.keywords,
  author: packageJson.author,
  homepage: packageJson.homepage,
  repository: packageJson.repository,
  bugs: packageJson.bugs,
  license: packageJson.license,
  type: "module",
  main: "./index.js",
  types: "./index.d.ts",
  exports: { ".": { types: "./index.d.ts", default: "./index.js" }, "./package.json": "./package.json" },
  bin: { treadle: "./bin.js" },
  engines: packageJson.engines,
  sideEffects: false,
};
writeFileSync(join(DIST, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
for (const file of ["README.md", "LICENSE", "UNICODE-LICENSE.txt"]) copyFileSync(join(ROOT, file), join(DIST, file));
console.log(`built ${DIST}: publish it with \`npm publish ${DIST}\``);
