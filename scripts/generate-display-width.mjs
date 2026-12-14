#!/usr/bin/env node
// Writes src/display-width-tables.generated.ts, which is committed, from a Unicode Character Database directory (https://www.unicode.org/Public/<version>/ucd/); `--check` fails when it is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The code point ranges whose property in `text` is one of `properties`, adjacent ones joined, as [first, last, …]. */
function ranges(text, properties) {
  const picked = text
    .split("\n")
    .flatMap((line) => {
      const match = /^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s*;\s*(\w+)/.exec(line);
      return match && properties.includes(match[3])
        ? [[Number.parseInt(match[1], 16), Number.parseInt(match[2] ?? match[1], 16)]]
        : [];
    })
    .sort((a, b) => a[0] - b[0]);
  const joined = [];
  for (const [first, last] of picked) {
    if (joined.length && joined.at(-1) === first - 1) joined[joined.length - 1] = last;
    else joined.push(first, last);
  }
  return joined;
}

const hex = (point) => `0x${point.toString(16)}`;

/** `numbers` in hex, sixteen to a row. */
function listed(numbers) {
  const rows = [];
  for (let i = 0; i < numbers.length; i += 16) {
    const row = numbers.slice(i, i + 16).map(hex);
    rows.push(`  ${row.join(", ")}`);
  }
  return rows.join(",\n");
}

/** The tables' text, from the Unicode Character Database in `ucd`, and the Unicode version it is. */
function tables(ucd) {
  const read = (file) => readFileSync(join(ucd, file), "utf8");
  const widths = read("EastAsianWidth.txt");
  const version = /^# EastAsianWidth-(\d+\.\d+\.\d+)\.txt/.exec(widths)[1];
  const text = [
    `// Generated from Unicode ${version}'s EastAsianWidth.txt and DerivedGeneralCategory.txt by scripts/generate-display-width.mjs — do not edit.`,
    "// SPDX-License-Identifier: Unicode-3.0",
    "// Unicode's data, under the licence in UNICODE-LICENSE.txt.",
    "",
    "/** The wide and fullwidth characters (East Asian Width W and F), as [first, last, …] ranges in order. */",
    `export const TWO_COLUMNS: readonly number[] = [\n${listed(ranges(widths, ["W", "F"]))},\n];`,
    "",
    "/** The nonspacing and enclosing marks and the format characters (Mn, Me and Cf), as [first, last, …] ranges in order. */",
    `export const NO_COLUMNS: readonly number[] = [\n${listed(ranges(read("extracted/DerivedGeneralCategory.txt"), ["Mn", "Me", "Cf"]))},\n];`,
    "",
  ].join("\n");
  return { text, version };
}

/** The script's exit status: 2 without a database to read, 1 where `--check` finds the generated file stale. */
function main(given) {
  const [ucd] = given.filter((argument) => argument !== "--check");
  if (ucd === undefined) {
    console.error("usage: node scripts/generate-display-width.mjs [--check] <ucd directory>");
    return 2;
  }
  const { text, version } = tables(ucd);
  const target = new URL("../src/display-width-tables.generated.ts", import.meta.url);
  if (!given.includes("--check")) {
    writeFileSync(target, text);
    console.log(`wrote src/display-width-tables.generated.ts (Unicode ${version})`);
    return 0;
  }
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current === text) return 0;
  console.error(
    `${fileURLToPath(target)} is stale against Unicode ${version} in ${ucd} — run the script without --check`,
  );
  return 1;
}

process.exitCode = main(process.argv.slice(2));
