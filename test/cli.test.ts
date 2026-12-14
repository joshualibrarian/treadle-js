/** The `treadle` command: `check`, `export` and `fmt` over files and directories. */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { main } from "../src/cli.ts";
import { VERSION } from "../src/index.ts";
import { EDIT_HINT } from "./support.ts";

const FILES = mkdtempSync(join(tmpdir(), "treadle-cli-"));
after(() => rmSync(FILES, { recursive: true, force: true }));

function file(path: string, source: string): string {
  const at = join(FILES, path);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, source);
  return at;
}

const kitchen = dirname(file("kitchen/recipe.treadle", "#recipe: { name: #text, serves: #int }"));
file("kitchen/pancakes.treadle", "pancakes: #recipe & { serves: 4 }");
file("kitchen/locale/es.treadle", 'pancakes: { name: "Tortitas" }');
file("kitchen/notes.TREADLE", "not a fragment, so never read");
file("kitchen/README.md", "nor this");
const first = file("loose/first.treadle", "x: 1");
const second = file("loose/second.treadle", "x: 2");
const typo = file("loose/typo.treadle", "#info: { name: #string }\nada: #info & { nmae: 1 }");
const ordered = file("loose/ordered.treadle", '"2": "two"\n"1": "one"\nwait: 90s\ntags: []');
const site = file(
  "loose/site.treadle",
  "$site: { port: #int, opened: #instant }\nport: $site.port\nopened: $site.opened",
);
const answers = file("loose/answers.json", JSON.stringify({ site: { port: 8080, opened: 1767225600000 } }));
const timed = file("loose/timed.treadle", "started: $device.now\nlater: $device.now + 1s\nkept: 1");

/** The command run on `argv`, its stdout a terminal where `terminal` says so. */
function invoke(
  argv: readonly string[],
  { terminal = false } = {},
): { status: number; stdout: string; stderr: string } {
  let stdout = "";
  let stderr = "";
  const status = main(argv, {
    stdout: { write: (text: string) => (stdout += text), isTTY: terminal },
    stderr: { write: (text: string) => (stderr += text) },
  });
  return { status, stdout, stderr };
}

const treadle = (...argv: string[]) => invoke(argv);

const onTerminal = (...argv: string[]): string => invoke(argv, { terminal: true }).stdout;

test("check prints each error as formatError writes it, code first, and exits 1", () => {
  assert.deepEqual(treadle("check", typo), {
    status: 1,
    stdout: [
      "missing-required: typo:2:1: ada.name: has no value — its shape requires #string",
      "field-not-allowed: typo:2:16: ada.nmae: its shape has no such field — it admits only `name`",
      "",
    ].join("\n"),
    stderr: "",
  });
});

test("check of a bundle with no errors prints nothing, and exits 0", () => {
  assert.deepEqual(treadle("check", kitchen), { status: 0, stdout: "", stderr: "" });
});

test("on a terminal, check shows each error in its code frame, and says so when there are none", () => {
  assert.equal(
    onTerminal("check", typo),
    [
      "error[missing-required]: ada.name: has no value — its shape requires #string",
      "  --> typo:2:1",
      "  |",
      "2 | ada: #info & { nmae: 1 }",
      "  | ^^^^^^^^^^^^^^^^^^^^^^^^",
      "  note: the demand (typo:1:10)",
      "",
      "error[field-not-allowed]: ada.nmae: its shape has no such field — it admits only `name`",
      "  --> typo:2:16",
      "  |",
      "2 | ada: #info & { nmae: 1 }",
      "  |                ^^^^^^^",
      "  note: the shape (typo:1:8)",
      "",
    ].join("\n"),
  );
  assert.equal(onTerminal("check", kitchen), "no errors\n");
});

test("export prints the value as JSON, a struct's keys in its own order", () => {
  const { status, stdout, stderr } = treadle("export", ordered);
  assert.equal(stderr, "");
  assert.equal(status, 0);
  assert.deepEqual(stdout.split("\n"), [
    "{",
    '  "2": "two",',
    '  "1": "one",',
    '  "wait": {',
    '    "value": 90,',
    '    "unit": "s"',
    "  },",
    '  "tags": []',
    "}",
    "",
  ]);
});

test("export of a bundle with errors prints them on stderr and no value, and exits 1", () => {
  const { status, stdout, stderr } = treadle("export", typo);
  assert.deepEqual(
    { status, stdout, stderr },
    {
      status: 1,
      stdout: "",
      stderr: [
        "missing-required: typo:2:1: ada.name: has no value — its shape requires #string",
        "field-not-allowed: typo:2:16: ada.nmae: its shape has no such field — it admits only `name`",
        "",
      ].join("\n"),
    },
  );
});

test("export says on stderr, in one line, which oracles the formulas it left out wait on", () => {
  const { status, stdout, stderr } = treadle("export", timed);
  assert.deepEqual({ status, value: JSON.parse(stdout) }, { status: 0, value: { kept: 1 } });
  assert.equal(stderr, "treadle: 2 formulas left out, waiting on $device at a run\n");
  assert.equal(treadle("export", first).stderr, "", "and nothing where it left none out");
});

test("export suggests --constants for the oracles a host answers, and never for the device", () => {
  const both = file(
    "loose/both.treadle",
    "$site: { port: #int }\nport: $site.port\nready: $device.now\nlater: ready + 1s",
  );
  assert.equal(
    treadle("export", both).stderr,
    "treadle: 3 formulas left out, waiting on $site and $device at a run; answer $site at load with --constants\n",
  );
});

test("export names the oracles a formula waits on through the functions it calls", () => {
  const called = file(
    "loose/called.treadle",
    "$site: { port: #int }\nportOf(offset): $site.port + offset\nready: portOf(1)\nlater(n): $device.now + n * 1s\nsoon: later(2)",
  );
  assert.equal(
    treadle("export", called).stderr,
    "treadle: 2 formulas left out, waiting on $site and $device at a run; answer $site at load with --constants\n",
  );
});

test("--constants answers oracles at load, each read by the contract that names it", () => {
  const { status, stdout, stderr } = treadle("export", "--constants", answers, site);
  assert.deepEqual(
    { status, stderr, value: JSON.parse(stdout) },
    {
      status: 0,
      stderr: "",
      value: { port: 8080, opened: 1767225600000 },
    },
  );
  assert.equal(treadle("check", site).stdout, "", "unanswered, the oracle waits for a run");
});

test("--constants keeps each object's members in the order the file writes them, keys that look like integers among them", () => {
  const sizes = file("loose/sizes.json", '{ "sizes": { "small": 1, "10": 2, "large": 3 } }');
  const menu = file("loose/menu.treadle", "$sizes: _\nx: $sizes");
  const { status, stdout } = treadle("export", "--constants", sizes, menu);
  assert.deepEqual(
    { status, stdout },
    { status: 0, stdout: '{\n  "x": {\n    "small": 1,\n    "10": 2,\n    "large": 3\n  }\n}\n' },
  );
});

test("--constants refuses a function's answer that is no call, as it refuses a file that is no JSON", () => {
  const rates = file("loose/rates.treadle", '$fx: { rate(from, to): #number }\ntotal: 40 * $fx.rate("EUR", "USD")');
  const rows = file("loose/rows.json", JSON.stringify({ fx: { rate: [null] } }));
  const { status, stdout, stderr } = treadle("export", "--constants", rows, rates);
  assert.deepEqual(
    { status, stdout, stderr },
    { status: 2, stdout: "", stderr: `treadle: ${rows}: null is no call — write { "with": [ … ], "answer": … }\n` },
  );
});

test("--constants hands JSON nested past the depth budget, or a number past a double, to the load, which refuses it", () => {
  let nested: unknown = 1;
  for (let level = 0; level < 3_000; level++) nested = [nested];
  const deep = file("loose/deep.json", JSON.stringify({ site: nested }));
  const ports = file("loose/ports.treadle", "$site: { host: #string, port: #int & 1..65535 }\nport: $site.port");
  assert.deepEqual(treadle("export", "--constants", deep, ports), {
    status: 1,
    stdout: "",
    stderr: "budget-depth: evaluation nests deeper than 400 levels\n",
  });
  const huge = file("loose/huge.json", '{"t": {"at": 1e400}}');
  const at = file("loose/at.treadle", "$t: { at: #instant }\nat: $t.at");
  assert.deepEqual(treadle("export", "--constants", huge, at), {
    status: 1,
    stdout: "",
    stderr:
      "type-mismatch: at:1:1: $t.at: the host's answer Infinity is not finite, and treadle has no infinity or NaN\n",
  });
});

test("files are the bundle's fragments in the order given, each named by its stem", () => {
  assert.equal(
    treadle("check", first, second).stdout,
    `conflict: second:1:4: x: 2 and 1 are different values${EDIT_HINT}\n`,
  );
  assert.equal(
    treadle("check", second, first).stdout,
    `conflict: first:1:4: x: 1 and 2 are different values${EDIT_HINT}\n`,
  );
});

test("a directory is a bundle in the directory form: only its .treadle files, named by directory and stem, in name order", () => {
  assert.deepEqual(
    treadle("export", kitchen).stdout.split("\n"),
    ["{", '  "pancakes": {', '    "name": {', '      "es": "Tortitas"', "    },", '    "serves": 4', "  }", "}", ""],
    "locale/es selects its facet key, and the shape orders the fields it names",
  );
});

test("a directory and a file given together join one bundle", () => {
  assert.deepEqual(JSON.parse(treadle("export", kitchen, first).stdout), {
    pancakes: { name: { es: "Tortitas" }, serves: 4 },
    x: 1,
  });
});

test("fmt rewrites each file not in treadle's layout, prints its path, and exits 0", () => {
  const messy = file("fmt/messy.treadle", "a:1\nbb:  2");
  const tidy = file("fmt/tidy.treadle", "a: 1\n");
  assert.deepEqual(treadle("fmt", messy, tidy), { status: 0, stdout: `${messy}\n`, stderr: "" });
  assert.equal(readFileSync(messy, "utf8"), "a:  1\nbb: 2\n");
  assert.deepEqual(treadle("fmt", messy), { status: 0, stdout: "", stderr: "" }, "and the second time, nothing");
});

test("fmt takes a directory's .treadle files, at any depth, and no others", () => {
  const directory = dirname(file("fmt-tree/a.treadle", "a:1"));
  const nested = file("fmt-tree/locale/es.treadle", "b:2");
  const notes = file("fmt-tree/notes.txt", "c:3");
  assert.deepEqual(treadle("fmt", directory).stdout.split("\n"), [join(directory, "a.treadle"), nested, ""]);
  assert.equal(readFileSync(notes, "utf8"), "c:3");
});

test("fmt --check writes nothing, prints each file it would change, and exits 1 where there is one", () => {
  const messy = file("fmt-check/messy.treadle", "a:1");
  assert.deepEqual(treadle("fmt", "--check", messy), { status: 1, stdout: `${messy}\n`, stderr: "" });
  assert.equal(readFileSync(messy, "utf8"), "a:1");
  const tidy = file("fmt-check/tidy.treadle", "a: 1\n");
  assert.deepEqual(treadle("fmt", "--check", tidy), { status: 0, stdout: "", stderr: "" });
});

test("fmt leaves a file with a syntax error as it is, prints its errors on stderr, and exits 1", () => {
  const broken = file("fmt-broken/broken.treadle", "a:  1\nb 2");
  const messy = file("fmt-broken/messy.treadle", "a:1");
  const { status, stdout, stderr } = treadle("fmt", broken, messy);
  assert.deepEqual({ status, stdout }, { status: 1, stdout: `${messy}\n` });
  assert.equal(stderr, `syntax: ${broken}:2:3: a \`:\` is missing between \`b\` and \`2\`\n`);
  assert.equal(readFileSync(broken, "utf8"), "a:  1\nb 2");
});

test("--help prints the usage, which names every command, and --version treadle-js's version", () => {
  const usage = treadle("--help").stdout;
  assert.match(
    usage,
    /^usage: treadle check\|export \[--constants <file\.json>\] <path>…\n {7}treadle fmt \[--check\] <path>…\n/,
  );
  for (const command of ["check", "export", "fmt"]) assert.match(usage, new RegExp(`^  ${command} <path>…`, "m"));
  assert.deepEqual(treadle("--version"), { status: 0, stdout: `treadle-js ${VERSION}\n`, stderr: "" });
});

test("--help after a command prints the usage too, and reads no path", () => {
  for (const command of ["check", "export", "fmt"]) {
    assert.deepEqual(treadle(command, "--help", join(FILES, "absent.treadle")), {
      status: 0,
      stdout: treadle("--help").stdout,
      stderr: "",
    });
  }
});

test("a command it cannot run is a one-line error on stderr, and exits 2", () => {
  for (const [argv, problem] of [
    [["frob", first], 'unknown command "frob"'],
    [["check"], "check needs a path"],
    [["export", first, join(FILES, "absent.treadle")], `no such file or directory: ${join(FILES, "absent.treadle")}`],
    [["export", site, "--constants"], "--constants needs a JSON file"],
    [["export", "--constants", first, site], "is not JSON"],
    [["fmt"], "fmt needs a path"],
    [["fmt", "--write", first], "fmt takes --check and paths, not --write"],
    [["check", "--verbose", first], "check takes --constants and paths, not --verbose"],
    [["export", "--check", first], "export takes --constants and paths, not --check"],
    [["fmt", "--constants", answers, first], "fmt takes --check and paths, not --constants"],
    [["export", "--constants", "--help", site], "--constants needs a JSON file"],
    [["export", "--constants", answers, "--constants", answers, site], "--constants is given twice"],
    [["fmt", join(FILES, "absent.treadle")], "no such file or directory"],
  ] as const) {
    const { status, stdout, stderr } = treadle(...argv);
    assert.deepEqual({ status, stdout }, { status: 2, stdout: "" });
    assert.match(stderr, /^treadle: [^\n]*\n$/);
    assert.ok(stderr.includes(problem), stderr);
  }
  assert.equal(treadle().status, 2, "and with no command at all, the usage on stderr");
});

test("check, export and fmt of paths that hold no .treadle file is a command it cannot run", () => {
  const empty = join(FILES, "empty");
  mkdirSync(empty, { recursive: true });
  for (const command of ["check", "export", "fmt"]) {
    const { status, stdout, stderr } = treadle(command, empty);
    assert.deepEqual(
      { status, stdout, stderr },
      { status: 2, stdout: "", stderr: `treadle: ${empty} holds no *.treadle file\n` },
    );
  }
});

test("a file that is not UTF-8 is a command it cannot run: no character of it is guessed", () => {
  const latin = join(FILES, "latin/latin.treadle");
  mkdirSync(dirname(latin), { recursive: true });
  writeFileSync(latin, Buffer.from([0x61, 0x3a, 0x20, 0x22, 0xff, 0xfe, 0x22, 0x0a]));
  for (const command of ["check", "export", "fmt"]) {
    assert.deepEqual(treadle(command, latin), {
      status: 2,
      stdout: "",
      stderr: `treadle: ${latin} is not UTF-8 — save it as UTF-8\n`,
    });
  }
});

test("a byte-order mark at a file's start is read as the start of its text, and fmt keeps it", () => {
  const marked = file("marked/marked.treadle", "\uFEFFa:1\n");
  assert.deepEqual(JSON.parse(treadle("export", marked).stdout), { a: 1 });
  assert.equal(treadle("fmt", marked).status, 0);
  assert.equal(readFileSync(marked, "utf8"), "\uFEFFa: 1\n");
});

test("a file the command cannot read is a command it cannot run, said in one line", {
  skip: process.getuid?.() === 0,
}, () => {
  const locked = file("locked/locked.treadle", "a: 1");
  chmodSync(locked, 0o000);
  try {
    for (const command of ["check", "export", "fmt"]) {
      assert.deepEqual(treadle(command, locked), {
        status: 2,
        stdout: "",
        stderr: `treadle: cannot read ${locked}: permission denied\n`,
      });
    }
  } finally {
    chmodSync(locked, 0o644);
  }
});
