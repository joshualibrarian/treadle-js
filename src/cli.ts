import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Expr } from "./ast.ts";
import { BYTE_ORDER_MARK } from "./characters.ts";
import { DEVICE } from "./device.ts";
import { formatError, placedAt, renderError, type TreadleError } from "./errors.ts";
import type { Evaluation } from "./evaluation.ts";
import { toHost } from "./export.ts";
import { format } from "./format.ts";
import { JSONAnswersProblem, loadWithJSONConstants } from "./json-answers.ts";
import { counted } from "./message-text.ts";
import { IN_ORDER, orderedJSON, orderedJSONText } from "./ordered-json.ts";
import type { Formula } from "./run.ts";
import { lookup, type Scope } from "./scope.ts";
import { type Fragment, inFragment } from "./source.ts";
import { memberPathsRead, oraclesRead } from "./syntax.ts";
import { bundlesIn, type FileFragment, fragmentName, verify } from "./treadle.ts";
import { isKeyed, writtenBodyOf } from "./value.ts";
import { VERSION } from "./version.ts";

/** A stream the command writes to; one that is a terminal is shown code frames. */
interface Stream {
  write(text: string): unknown;
  isTTY?: boolean;
}

/** Where the command writes: `process`, or a test's stand-in. */
interface Output {
  stdout: Stream;
  stderr: Stream;
}

const USAGE = `usage: treadle check|export [--constants <file.json>] <path>…
       treadle fmt [--check] <path>…

  check <path>…     print the bundle's errors, each with its code
  export <path>…    print the bundle's value as JSON, or, where it has errors, only those, on stderr
  fmt <path>…       rewrite each file in treadle's layout, and print the path of each it changed

The paths of check and export make one bundle, in the order given. A file is one fragment, named by
its stem; a directory is a bundle in the directory form (SPEC §2.7): its *.treadle files, named by
their stem and the directory that holds them, in the order of their names. fmt takes each file on
its own, a directory's *.treadle files among them, and leaves a file with a syntax error, or a
pattern it refuses, as it is, its errors printed on stderr.

  --constants <file.json>   answer oracles at load: each of the file's names, read by the contract
                            that names it (SPEC §10.2, §13)
  --check                   with fmt: write nothing, and print the path of each file it would change
  --help                    print this, before or after a command
  --version                 print treadle-js's version

Exit status: 0 when the bundle has no errors, 1 when it has, and 2 for a command it cannot run.
fmt exits 1 when a file has a syntax error or a refused pattern, or, with --check, when a file is not
in treadle's layout.
`;

type Command = "check" | "export" | "fmt";

const isCommand = (word: string): word is Command => word === "check" || word === "export" || word === "fmt";

interface Arguments {
  paths: string[];
  constants?: string;
  check: boolean;
  help: boolean;
}

/** Runs the `treadle` command on its arguments, and returns its exit status. */
export function main(argv: readonly string[], output: Output): number {
  const [command, ...rest] = argv;
  if (command === "--help") return written(output.stdout, USAGE, 0);
  if (command === "--version") return written(output.stdout, `treadle-js ${VERSION}\n`, 0);
  if (command === undefined) return written(output.stderr, USAGE, 2);
  try {
    if (!isCommand(command)) {
      throw new CommandProblem(`unknown command "${command}" — the commands are check, export and fmt`);
    }
    const given = argumentsOf(command, rest);
    if (given.help) return written(output.stdout, USAGE, 0);
    if (given.paths.length === 0) throw new CommandProblem(`${command} needs a path: a file, or a directory of them`);
    const missing = [...given.paths, ...(given.constants ? [given.constants] : [])].find((path) => !existsSync(path));
    if (missing !== undefined) throw new CommandProblem(`no such file or directory: ${missing}`);
    return command === "fmt" ? formatPaths(given, output) : loadPaths(command, given, output);
  } catch (problem) {
    if (problem instanceof CommandProblem) return written(output.stderr, `treadle: ${problem.message}\n`, 2);
    throw problem;
  }
}

/** A command it cannot run, and why, which exits 2. */
class CommandProblem extends Error {}

/** A command's flags and paths: `--help` anywhere, and each command's own flag. */
function argumentsOf(command: Command, argv: readonly string[]): Arguments {
  const flag = command === "fmt" ? "--check" : "--constants";
  const given: Arguments = { paths: [], check: false, help: false };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    if (argument === "--help") {
      given.help = true;
    } else if (argument === "--check" && flag === "--check") {
      given.check = true;
    } else if (argument === "--constants" && flag === "--constants") {
      const file = argv[++index];
      if (file === undefined || file.startsWith("--")) throw new CommandProblem("--constants needs a JSON file");
      if (given.constants !== undefined) throw new CommandProblem("--constants is given twice — name one JSON file");
      given.constants = file;
    } else if (argument.startsWith("--")) {
      throw new CommandProblem(`${command} takes ${flag} and paths, not ${argument}`);
    } else {
      given.paths.push(argument);
    }
  }
  return given;
}

/** Why `paths` give a command nothing to read. */
const holdingNone = (paths: readonly string[]): CommandProblem =>
  new CommandProblem(`${andListed(paths)} ${paths.length > 1 ? "hold" : "holds"} no *.treadle file`);

/** `treadle check` and `treadle export`: the paths loaded as one bundle. */
function loadPaths(command: "check" | "export", given: Arguments, output: Output): number {
  const constants = given.constants === undefined ? undefined : readConstants(given.constants);
  const fragments = given.paths.flatMap(fragmentsAt);
  if (!fragments.length) throw holdingNone(given.paths);
  let evaluation: Evaluation;
  try {
    evaluation = loadWithJSONConstants(fragments, constants ? { constants } : {});
  } catch (problem) {
    if (problem instanceof JSONAnswersProblem) throw new CommandProblem(`${given.constants}: ${problem.message}`);
    throw problem;
  }
  const errors = verify(evaluation);
  const { root, declarations } = evaluation;
  const said = { errors, fragments: evaluation.fragments };
  if (command === "check") return written(output.stdout, report(said, output.stdout), errors.length ? 1 : 0);
  if (errors.length) return written(output.stderr, report(said, output.stderr), 1);
  const formulas: Formula[] = [];
  const value = toHost(root, {
    ...IN_ORDER,
    formula: (formula) => {
      formulas.push(formula);
      return undefined;
    },
  });
  if (formulas.length) {
    const atRun = Object.keys(declarations.contracts).filter(
      (name) => name === DEVICE || !Object.hasOwn(constants ?? {}, name),
    );
    output.stderr.write(`treadle: ${formulasLeftOut(formulas, atRun)}\n`);
  }
  return written(output.stdout, `${orderedJSONText(value)}\n`, 0);
}

/** What export left out, the oracles it waits on, and which of those the host could answer at load (SPEC §10.4, §10.5). */
function formulasLeftOut(formulas: readonly Formula[], oracles: readonly string[]): string {
  const awaited = [...new Set(formulas.flatMap((formula) => awaitedOracles(formula, oracles)))];
  const hostAnswers = awaited.filter((name) => name !== DEVICE);
  const what = counted(formulas.length, "formula");
  const answer = hostAnswers.length ? `; answer ${andListed(hostAnswers.map(sigiled))} at load with --constants` : "";
  return `${what} left out, waiting on ${awaited.length ? `${andListed(awaited.map(sigiled))} at a run` : "a run"}${answer}`;
}

const sigiled = (oracle: string): string => `$${oracle}`;

const andListed = (names: readonly string[]): string =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");

/** Text to read for the names it reads: a body, in the scope it is read in, its parameters apart. */
interface Reading {
  readonly expression: Expr;
  readonly scope: Scope;
  readonly parameters: readonly string[];
}

/** The oracles a formula waits on: those it reads, and those the formulas it reads and the functions it calls wait on (SPEC §10.4). */
function awaitedOracles(formula: Formula, oracles: readonly string[]): string[] {
  const awaited = new Set<string>();
  const read = new Set<Expr>([formula.body]);
  const unread: Reading[] = [{ expression: formula.body, scope: formula.scope, parameters: [] }];
  for (let reading = unread.pop(); reading; reading = unread.pop()) {
    const { scope, parameters } = reading;
    for (const name of oraclesRead(reading.expression)) if (oracles.includes(name)) awaited.add(name);
    for (const { name, members } of memberPathsRead(reading.expression)) {
      if (parameters.includes(name)) continue;
      const binding = lookup(scope, name);
      if (!binding) continue;
      let value = binding.value;
      for (const member of members) value = isKeyed(value) ? value.fields.get(member)?.value : undefined;
      const written = value?.kind === "formula" ? value : value?.kind === "function" ? writtenBodyOf(value) : undefined;
      if (!written || read.has(written.body)) continue;
      read.add(written.body);
      unread.push({
        expression: written.body,
        scope: written.scope,
        parameters: value?.kind === "function" ? value.parameters : [],
      });
    }
  }
  return [...awaited];
}

/** `treadle fmt`: each file in treadle's layout, rewritten in place, or with `--check` only named. */
function formatPaths({ paths, check }: Arguments, output: Output): number {
  let status = 0;
  let reported = false;
  const files = paths.flatMap(treadleFilesAt);
  if (!files.length) throw holdingNone(paths);
  for (const path of files) {
    const source = readText(path);
    const { text, errors } = format(source);
    if (text === undefined) {
      const named = errors.map((error) => placedAt(error, inFragment(error.span, 0, path)));
      if (reported && output.stderr.isTTY) output.stderr.write("\n");
      output.stderr.write(report({ errors: named, fragments: [{ name: path, source }] }, output.stderr));
      reported = true;
      status = 1;
    } else if (text !== source) {
      if (check) status = 1;
      else touching(path, "write", () => writeFileSync(path, text));
      output.stdout.write(`${path}\n`);
    }
  }
  return status;
}

/** The load's errors as `stream` shows them: code frames on a terminal, one line each elsewhere. */
function report(
  { errors, fragments }: { errors: readonly TreadleError[]; fragments: Evaluation["fragments"] },
  stream: Stream,
): string {
  if (!stream.isTTY) return errors.map((error) => `${formatError(error)}\n`).join("");
  if (!errors.length) return "no errors\n";
  return errors.map((error) => `${renderError(error, fragments)}\n`).join("\n");
}

/** The constants a JSON file gives, each object's members in their written order (SPEC §12.6). */
function readConstants(path: string): ReadonlyMap<string, unknown> {
  const text = readText(path);
  // JSON's parser may ignore a byte-order mark (RFC 8259 §8.1).
  const json = text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
  let constants: unknown;
  try {
    constants = orderedJSON(json, { writtenFloats: true });
  } catch (error) {
    throw new CommandProblem(`${path} is not JSON: ${(error as Error).message}`);
  }
  if (constants instanceof Map) return constants;
  throw new CommandProblem(`${path} holds no object of constants — write { "name": value, … }`);
}

function written(stream: Stream, text: string, status: number): number {
  if (text) stream.write(text);
  return status;
}

/** What `action` on the file at `path` gives; a file it cannot read or write is a command it cannot run. */
function touching<T>(path: string, verb: "read" | "write", action: () => T): T {
  try {
    return action();
  } catch (error) {
    const reason =
      error instanceof Error ? (/^[A-Z]+: ([^,]+)/.exec(error.message)?.[1] ?? error.message) : String(error);
    throw new CommandProblem(`cannot ${verb} ${path}: ${reason}`);
  }
}

const UTF_8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A file's text: UTF-8, as a source text is (SPEC §2.1). */
function readText(path: string): string {
  const bytes = touching(path, "read", () => readFileSync(path));
  try {
    return UTF_8.decode(bytes);
  } catch {
    throw new CommandProblem(`${path} is not UTF-8 — save it as UTF-8`);
  }
}

const isDirectory = (path: string): boolean => touching(path, "read", () => statSync(path).isDirectory());

function fragmentsAt(path: string): Fragment[] {
  if (isDirectory(path)) return directoryFragments(path);
  return [{ name: fragmentName(basename(path)), source: readText(path) }];
}

/** The bundles a directory holds in the directory form, by their directories under it, `""` its own (SPEC §2.7). */
export const directoryBundles = (directory: string): Map<string, FileFragment[]> =>
  bundlesIn(treadleFilesIn(directory).map((path) => ({ path, source: readText(join(directory, path)) })));

/** A directory's bundle in the directory form (SPEC §2.7): its `*.treadle` files, named and in order, but those of a bundle of their own. */
export const directoryFragments = (directory: string): FileFragment[] => directoryBundles(directory).get("") ?? [];

/** A file, or each `*.treadle` file under a directory, in the order of their paths. */
function treadleFilesAt(path: string): string[] {
  if (!isDirectory(path)) return [path];
  return treadleFilesIn(path)
    .sort()
    .map((file) => join(path, file));
}

const treadleFilesIn = (directory: string): string[] =>
  touching(directory, "read", () => readdirSync(directory, { recursive: true, encoding: "utf8" })).filter(
    (path) =>
      path.endsWith(".treadle") &&
      touching(join(directory, path), "read", () => statSync(join(directory, path))).isFile(),
  );
