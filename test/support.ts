/** The suite's shared helpers, by treadle-jvm's names (TestSupport.kt): fixtures, loaders, then readers of what a load gives. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  describeDefinitions,
  ERROR_CODES,
  type Evaluation,
  type Formula,
  type Fragment,
  formatError,
  fragmentName,
  type LoadOptions,
  load,
  orderFragments,
  parse,
  Run,
  type RunOptions,
  type RunResult,
  type SchemaDefinition,
  STANDARD_LIBRARY,
  type TreadleError,
  type Value,
  verify,
} from "../src/index.ts";

/** The treadle-js checkout. */
export const PACKAGE_ROOT: string = fileURLToPath(new URL("../", import.meta.url));

/** What a conflict between two separate entries offers: an edit of one of them (SPEC §9). */
export const EDIT_HINT = " — to replace the other value, write `=` instead of `:`";

/** What a conflict says at an `=` entry a value handed over brings: it is no edit there (SPEC §9). */
export const ONLY_WRITTEN_EDITS = " — only an `=` the field's own chain writes is an edit";

/** A contract the host's tests answer with an order: `order.guests`, `order.kitchen`, `order.oven.temp`. */
export const ORDER = "$order: { guests: #int, kitchen: #string, oven?: { temp: #float } }\n";

/** A contract the run tests answer: `site.n`. */
export const SITE = "$site: { n: #int }\n";

/** The standard library's `~duration`, cut to three units. */
export const DURATION = "~duration: { s: 1, min: 60s, h: 60min }";

/** The standard library's `types` fragment, for `#bool`, `#text` and the like without the rest. */
export const STANDARD_TYPES: string = STANDARD_LIBRARY.find((fragment) => fragment.name === "types")!.source;

/** `l1` to `l<count>` above an `l0`, each holding the one below twice: 2^count paths through count + 1 values. */
export const sharedLevels = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `l${index + 1}: { a: l${index}, b: l${index} }`);

/** A definition of `count` levels above `l0`, each holding the one below twice: 2^count paths through as many values. */
export function sharedShape(count: number): string {
  return `#d: {\n  k: #int\n  l0: { a: k * 1, b: k * 2 }\n  ${sharedLevels(count).join("\n  ")}\n}\nx: #d & {}`;
}

/** `a: b + b` down a page, `count` lines: a document that stays small while its string doubles. */
export function doubling(count: number): string {
  let source = 'a0: "xxxxxxxxxxxxxxxx"\n';
  for (let line = 1; line <= count; line++) source += `a${line}: a${line - 1} + a${line - 1}\n`;
  return source;
}

/** A fragment's source, or its name and source. */
type Source = string | readonly [name: string, source: string];

/** Fragments loaded as one bundle, the standard library left out unless `options` ask for it; every code is a known one. */
export function loadOf(sources: readonly Source[], options: LoadOptions = {}): Evaluation {
  const fragments = sources.map(
    (source): Fragment => (typeof source === "string" ? { source } : { name: source[0], source: source[1] }),
  );
  const evaluation = load(fragments, { standardLibrary: false, ...options });
  knownErrors(evaluation);
  return evaluation;
}

/** One fragment, loaded as `loadOf` loads. */
export const loadOne = (source: string, options: LoadOptions = {}): Evaluation => loadOf([source], options);

/** Several fragments, in order, without the standard library. */
export const loadMany = (...sources: string[]): Evaluation => loadOf(sources);

/** One fragment, `main`, behind the standard library, which loads clean. */
export const loadedClean = (source: string): Evaluation =>
  assertClean(loadOf([["main", source]], { standardLibrary: true }));

/** A playground example's files as the fragments of a bundle, in load order. */
export const exampleFragments = ({
  files,
}: {
  files: readonly { path: string; source: string }[];
}): { name: string; source: string; path: string }[] =>
  orderFragments(files.map(({ path, source }) => ({ name: fragmentName(path), source, path })));

/** Runs the formula at a dotted path, its oracles answered by `answers`. */
export const runField = (
  evaluation: Evaluation,
  path: string,
  answers: Record<string, unknown> = {},
  options: RunOptions = {},
): RunResult => new Run(evaluation, answers, options).evaluate(formula(evaluation, path));

/** The definitions of a bundle of `sources`, reflected (SPEC §12.3). */
export const reflect = (...sources: string[]): ReturnType<typeof describeDefinitions> =>
  describeDefinitions(assertClean(loadMany(...sources)));

/** Errors as something reported them: a parse, a run, or a load, verified (SPEC §12.2). */
type Reported = { errors: readonly TreadleError[] } | Evaluation;
const errorsOf = (reported: Reported): readonly TreadleError[] =>
  "errors" in reported ? reported.errors : verify(reported);

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);

/** What was reported, each error's code asserted to be one `ERROR_CODES` lists. */
function knownErrors(reported: Reported): readonly TreadleError[] {
  const errors = errorsOf(reported);
  for (const error of errors) {
    assert.ok(KNOWN_CODES.has(error.code), `no known code on: ${error.message} (${String(error.code)})`);
  }
  return errors;
}

/** What was reported, asserted to hold no error. */
export function assertClean<R extends Reported>(reported: R): R {
  assert.deepEqual(knownErrors(reported).map(formatError), []);
  return reported;
}

/** The one error reported, asserting there is exactly one. */
export function single(errors: readonly TreadleError[]): TreadleError {
  assert.equal(errors.length, 1, `one error, not: ${errors.map(formatError).join("; ")}`);
  return knownErrors({ errors })[0]!;
}

/** Each error's message, in order. */
export const messages = (reported: Reported): string[] => knownErrors(reported).map((error) => error.message);

/** Each error's code, in order. */
export const codes = (reported: Reported): string[] => knownErrors(reported).map((error) => error.code);

/** Each error's place and message, `fragment:line:column: message`. */
export const placedOf = (reported: Reported): string[] =>
  knownErrors(reported).map(
    ({ span, message }) =>
      `${span.fragment === undefined ? "" : `${span.fragment}:`}${span.line}:${span.column}: ${message}`,
  );

/** What a parse of a source says. */
export const messagesOf = (source: string): string[] => messages(parse(source));

/** The value at a dotted path through structs and sequences, `#name` a definition, asserting each step is there. */
export function field(from: Value | { root: Value } | undefined, path: string): Value {
  let value = rootOf(from);
  for (const step of path.split(".")) {
    const next = stepInto(value, step);
    assert.ok(next, `no field ${step} in ${value?.kind ?? "nothing"} (looking for ${path})`);
    value = next;
  }
  return value!;
}

/** The value at a dotted path through structs and sequences, `#name` a definition, if there is one. */
export function find(from: Value | { root: Value } | undefined, path: string): Value | undefined {
  let value = rootOf(from);
  for (const step of path.split(".")) value = stepInto(value, step);
  return value;
}

const rootOf = (from: Value | { root: Value } | undefined): Value | undefined =>
  from !== undefined && "root" in from ? from.root : from;

/** The field, or `#name` the definition, that `step` names in a struct or sequence. */
const stepInto = (value: Value | undefined, step: string): Value | undefined => {
  if (value?.kind !== "struct" && value?.kind !== "sequence") return undefined;
  return (step.startsWith("#") ? value.definitions?.get(step.slice(1)) : value.fields.get(step))?.value;
};

/** The members of a union that a value of kind `K` may be. */
type OfKind<T extends { kind: string }, K extends string> = T extends unknown
  ? K extends T["kind"]
    ? T
    : never
  : never;

type Kinded<T> = Extract<T, { kind: string }>;

/** Narrows a value, an expression, a token, a reflected type or an outcome that may be a failure to one kind, asserting it is that kind. */
export function ofKind<T, K extends Kinded<T>["kind"]>(value: T | undefined, kind: K): OfKind<Kinded<T>, K> {
  assert.equal((value as { kind?: unknown } | undefined)?.kind, kind);
  return value as OfKind<Kinded<T>, K>;
}

/** The formula at a dotted path. */
export const formula = (from: Value | { root: Value }, path: string): Formula => ofKind(field(from, path), "formula");

/** The reflected definition at `path`, asserting it is there. */
export function definitionAt(definitions: ReturnType<typeof describeDefinitions>, path: string): SchemaDefinition {
  const definition = definitions.get(path);
  assert.ok(definition, `a definition at ${path}`);
  return definition;
}

/** A quantity as `toHost` hands it to a host. */
export const exportedQuantity = (value: unknown, unit: string): { value: unknown; unit: string } => ({ value, unit });

/** What `body` gives, asserted to come back within `withinMs` milliseconds. */
export function promptly<T>(what: string, withinMs: number, body: () => T): T {
  const started = performance.now();
  const result = body();
  const ms = performance.now() - started;
  assert.ok(ms < withinMs, `${what} took ${Math.round(ms)}ms`);
  return result;
}

const TSC = createRequire(import.meta.url).resolve("typescript/bin/tsc");

/** What tsc says, run with `args` in `directory`: nothing where it finds nothing wrong. */
export function typecheck(args: readonly string[], directory: string = PACKAGE_ROOT): string {
  try {
    return execFileSync(process.execPath, [TSC, ...args], { encoding: "utf8", cwd: directory });
  } catch (failure) {
    const { stdout, stderr } = failure as { stdout?: string; stderr?: string };
    return `${stdout ?? ""}${stderr ?? ""}` || String(failure);
  }
}
