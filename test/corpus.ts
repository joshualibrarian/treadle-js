/** Reads a document conformance case, loads it as a host would, and reports where treadle-js disagrees. */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { directoryBundles, directoryFragments } from "../src/cli.ts";
import {
  type Budgets,
  checkSchema,
  DEFAULT_BUDGETS,
  describeAxes,
  describeContracts,
  describeDefinitions,
  type Evaluation,
  Run,
  type SchemaAxis,
  type SchemaDefinition,
  type SchemaType,
  type SchemaUnit,
  type SchemaVersion,
  type TreadleError,
  toHost,
  type Value,
  verify,
} from "../src/index.ts";
import { answersFromJSON, argumentsFromJSON, type JSONMembers, loadWithJSONConstants } from "../src/json-answers.ts";
import { IN_ORDER, type JSONObject, orderedJSON, orderedJSONText } from "../src/ordered-json.ts";
import type { TagParser } from "../src/tags.ts";
import { isKeyed } from "../src/value.ts";

/** An error as the conformance suite states it, by its normative part: its code and the path of its field, or for an error in a source text its fragment, or neither (SPEC §12.2). */
interface ExpectedError {
  code: string;
  path?: string;
  fragment?: string;
}

/** What a case comes to: its value, normative beside errors only where the case states it (SPEC §13), and its errors. */
interface Expected {
  value?: unknown;
  errors: ExpectedError[];
  reflect?: unknown;
}

interface Case {
  name: string;
  directory: string;
  /** In the directory form's order (SPEC §2.7). */
  fragments: { name: string; source: string }[];
  /** `options.json`: lowered budgets, the bundle's name, the bundles it imports, the host's tags, constants, runs, a schema and reflection. */
  options: {
    budgets?: Partial<Budgets>;
    self?: string;
    /** Each bundle a `use` may bring in, by name, and the directory in the case that holds it (SPEC §2.8). */
    imports?: Record<string, string>;
    /** Each of the host's tags, its parser as a table of the payloads it reads, each beside the canonical text it gives (SPEC §8.1). */
    tags?: Record<string, Record<string, string>>;
    /** In the order `options.json` writes them, keys that look like integers among them (SPEC §12.6). */
    constants?: JSONMembers;
    runs?: RunCase[];
    schema?: SchemaVersion;
    reflect?: ReflectRequest;
  };
}

/** The axes, contracts and definitions a case asks reflection about, by name. */
interface ReflectRequest {
  axes?: string[];
  contracts?: string[];
  definitions?: string[];
  /** The annotations those definitions carry, as values (SPEC §4.4). */
  annotations?: string[];
}

/** A run as the conformance suite states it: the answers the oracles give, and what the bundle comes to then, or a call the host makes. */
interface RunCase {
  /** In the order `options.json` writes them. */
  answers?: JSONMembers;
  /** The path from the root to the function the host calls, `with` its arguments. */
  call?: string[];
  with?: unknown[];
  value?: unknown;
  errors?: ExpectedError[];
}

/** What --write makes of a case: its errors as treadle-js reports them, or why it cannot. */
type Written = { expected: string; options?: string } | { disagreement: string };

/** Every case under `root`, named by its path from there, or `root` itself where it is a case. */
export function cases(root: string): Case[] {
  return caseDirectories(root).map((directory) =>
    readCase(relative(root, directory).split(sep).join("/") || basename(root), directory),
  );
}

/** A case is a directory holding `expected.json` or a fragment; inside it, only a bundle's own directory is another case (SPEC §2.7). */
function caseDirectories(directory: string): string[] {
  const entries = readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => entry.isFile() && (entry.name === "expected.json" || entry.name.endsWith(".treadle")))) {
    const nested = [...directoryBundles(directory).keys()].filter((bundle) => bundle !== "");
    return [directory, ...nested.map((bundle) => join(directory, bundle))];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .flatMap((name) => caseDirectories(join(directory, name)));
}

function readCase(name: string, directory: string): Case {
  const optionsFile = join(directory, "options.json");
  const read = existsSync(optionsFile)
    ? (orderedJSON(readFileSync(optionsFile, "utf8"), { writtenFloats: true }) as JSONObject)
    : new Map();
  const constants = read.get("constants") as JSONObject | undefined;
  const options = { ...(plain(read) as Case["options"]), ...(constants ? { constants } : {}) };
  if (options.reflect && Object.keys(options.reflect).length === 0) {
    throw new Error("options.json: reflect asks for nothing");
  }
  const runs = readRuns(read);
  return { name, directory, fragments: directoryFragments(directory), options: runs ? { ...options, runs } : options };
}

/** The runs `options.json` states, each one's `value`, `answers` and call arguments with their keys in order, as `expected.json`'s are. */
function readRuns(options: JSONObject): RunCase[] | undefined {
  return (options.get("runs") as JSONObject[] | undefined)?.map((run) => {
    const value = run.get("value");
    const answers = run.get("answers") as JSONObject | undefined;
    const args = run.get("with") as unknown[] | undefined;
    return {
      ...(plain(run) as RunCase),
      errors: errorsOf(run.get("errors")),
      ...(value === undefined ? {} : { value }),
      ...(answers ? { answers } : {}),
      ...(args ? { with: args } : {}),
    };
  });
}

/** JSON read in order as plain objects, arrays and scalars. */
function plain(value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, part]) => [key, plain(part)]));
  return Array.isArray(value) ? value.map(plain) : value;
}

/** A case's expectation, its objects' keys in order. */
export const expectedOf = (testCase: Case): Expected => {
  const expected = orderedJSON(readFileSync(join(testCase.directory, "expected.json"), "utf8")) as JSONObject;
  const value = expected.get("value");
  const reflect = expected.get("reflect");
  return {
    ...(value !== undefined ? { value } : {}),
    errors: errorsOf(expected.get("errors")),
    ...(reflect !== undefined ? { reflect } : {}),
  };
};

/** A run's expectation, in the shape `runOutcomes` reports. */
const expectedRun = ({ value, errors = [] }: RunCase): Expected =>
  value === undefined ? { errors } : { value, errors };

/** The errors a case records, which it lists in the conformance suite's order (conformance/README.md). */
function errorsOf(errors: unknown): ExpectedError[] {
  const recorded = ((errors ?? []) as JSONObject[]).map((error): ExpectedError => {
    const unknown = [...error.keys()].find((key) => key !== "code" && key !== "path" && key !== "fragment");
    if (unknown !== undefined) throw new Error(`an error states its code and its path or fragment, not ${unknown}`);
    if (error.has("path") && error.has("fragment")) throw new Error("an error states a path or a fragment, not both");
    return Object.fromEntries(error) as unknown as ExpectedError;
  });
  if (recorded.some((error, index) => index > 0 && inCorpusOrder(recorded[index - 1]!, error) > 0)) {
    throw new Error(`the case lists its errors out of the conformance suite's order: ${JSON.stringify(recorded)}`);
  }
  return recorded;
}

/** Loads a case as a host would, its constants read by their contracts. */
export function loadCase(testCase: Case): Evaluation {
  const { budgets, self, imports, tags, constants } = testCase.options;
  for (const budget of Object.keys(budgets ?? {})) {
    if (!Object.hasOwn(DEFAULT_BUDGETS, budget)) throw new Error(`options.json: no budget named ${budget}`);
  }
  const resolve =
    imports &&
    ((bundle: string) =>
      Object.hasOwn(imports, bundle) ? directoryFragments(join(testCase.directory, imports[bundle]!)) : null);
  return loadWithJSONConstants(testCase.fragments, {
    budgets,
    bundleName: self,
    ...(resolve ? { imports: resolve } : {}),
    ...(tags ? { declarations: { tags: parsersOf(tags) } } : {}),
    ...(constants ? { constants } : {}),
  });
}

/** A case's tags, each parser reading the payloads its table lists, and none other. */
function parsersOf(tags: Record<string, Record<string, string>>): Record<string, TagParser> {
  return Object.fromEntries(
    Object.entries(tags).map(([tag, table]) => [
      tag,
      (payload: string) => (Object.hasOwn(table, payload) ? table[payload] : undefined),
    ]),
  );
}

/** A case's load in the conformance suite's terms, with the schema check, which has no path or fragment, and the reflection it asks for. */
function loadOutcome(testCase: Case, evaluation: Evaluation): Expected {
  const schema = testCase.options.schema ? checkSchema(evaluation, testCase.options.schema) : [];
  const errors = [...verify(evaluation).map(stated), ...schema.map(({ code }) => ({ code }))];
  const asked = testCase.options.reflect;
  const reflect = asked ? { reflect: reflected(asked, evaluation) } : {};
  return { ...outcome(errors, toHost(evaluation.root, IN_ORDER)), ...reflect };
}

/** Reflection in the conformance suite's terms: what SPEC §12.3 owes a host, not either implementation's spelling. */
function reflected(asked: ReflectRequest, evaluation: Evaluation): JSONObject {
  const stated: [string, unknown][] = [];
  const missing = (name: string): never => {
    throw new Error(`the case asks to reflect ${name}, which the bundle does not declare`);
  };
  if (asked.axes) {
    const axes = describeAxes(evaluation);
    stated.push([
      "axes",
      asked.axes.map((name) => statedAxis(axes.find((axis) => axis.name === name) ?? missing(name))),
    ]);
  }
  if (asked.contracts) {
    const contracts = describeContracts(evaluation);
    stated.push([
      "contracts",
      new Map(asked.contracts.map((name) => [name, statedShape(contracts.get(name) ?? missing(name))])),
    ]);
  }
  const definitions =
    asked.definitions || asked.annotations ? describeDefinitions(evaluation) : new Map<string, SchemaDefinition>();
  const named = (name: string): SchemaDefinition => definitions.get(name) ?? missing(name);
  if (asked.definitions) {
    stated.push(["definitions", new Map(asked.definitions.map((name) => [name, statedShape(named(name).type)]))]);
  }
  if (asked.annotations) {
    stated.push(["annotations", new Map(asked.annotations.map((name) => [name, annotationsStated(named(name))]))]);
  }
  return new Map(stated);
}

/** One axis as the conformance suite states it (SPEC §6.1). */
function statedAxis(axis: SchemaAxis): JSONObject {
  const stated: [string, unknown][] = [
    ["axis", axis.name],
    ["kind", axis.kind],
  ];
  if (axis.kind === "facet") {
    stated.push(axis.keys ? ["keys", axis.keys] : ["pattern", axis.pattern]);
    return new Map(stated);
  }
  stated.push(
    ["dimension", new Map(Object.entries(axis.dimension))],
    ["derived", axis.derived],
    ["base", axis.base ?? null],
    ["units", axis.units.map(statedUnit)],
  );
  return new Map(stated);
}

/** One unit as the conformance suite states it (SPEC §6.2). */
function statedUnit(unit: SchemaUnit): JSONObject {
  const stated: [string, unknown][] = [
    ["unit", unit.name],
    ["kind", unit.kind],
    ["size", unit.size],
  ];
  if (unit.zero !== undefined) stated.push(["zero", unit.zero]);
  if (unit.decade !== undefined) {
    stated.push([
      "decade",
      new Map([
        ["number", unit.decade.number],
        ["unit", unit.decade.unit],
      ]),
    ]);
  }
  return new Map(stated);
}

/** One shape as the conformance suite states it: a definition by path, a container by its fields, a union by its arms, an intersection by its parts, anything else by kind, a quantity a literal. */
function statedShape(type: SchemaType): JSONObject {
  if (type.kind === "reference") return new Map([["names", type.path]]);
  if (type.kind === "union")
    return new Map<string, unknown>([
      ["kind", "union"],
      ["arms", type.arms.map(statedShape)],
    ]);
  if (type.kind === "all")
    return new Map<string, unknown>([
      ["kind", "all"],
      ["parts", type.parts.map(statedShape)],
    ]);
  if (type.kind !== "struct" && type.kind !== "sequence") {
    return new Map([["kind", type.kind === "quantity" ? "literal" : type.kind]]);
  }
  const rules = type.keyRules.map((rule) => {
    if (rule.axis !== undefined) return `(~${rule.axis})`;
    return rule.pattern === undefined ? "_" : `${rule.negated ? "!" : ""}pattern\`${rule.pattern}\``;
  });
  const stated: [string, unknown][] = [
    ["kind", type.kind],
    ["fields", new Map(type.fields.map((field) => [field.name, field.required ? "required" : "optional"]))],
    ["closed", type.closed],
  ];
  if (rules.length) stated.push(["keyRules", rules]);
  if (type.conditionals.length) {
    stated.push([
      "conditionals",
      new Map(type.conditionals.map(({ whenPresent, requires }) => [whenPresent, requires.map(({ name }) => name)])),
    ]);
  }
  const documented = type.fields.filter((field) => field.docs.length);
  if (documented.length) {
    stated.push(["docs", new Map(documented.map((field) => [field.name, field.docs.join("\n")]))]);
  }
  return new Map(stated);
}

/** A definition's annotations as the conformance suite states them: as `describeDefinitions` gives them, or `null` where it has none. */
const annotationsStated = ({ annotations }: SchemaDefinition): unknown =>
  Object.keys(annotations).length ? annotations : null;

/** Each run a case states (SPEC §10.4), its formulas evaluated in one `Run` that the run's answers alone answer. */
function runOutcomes(testCase: Case, evaluation: Evaluation): Expected[] {
  return (testCase.options.runs ?? []).map((asked) => {
    const run = new Run(evaluation, answersFromJSON(asked.answers ?? {}, evaluation.declarations));
    if (asked.call) {
      const called = run.call(
        valueAt(evaluation.root, asked.call),
        argumentsFromJSON(asked.with ?? [], evaluation.declarations),
      );
      return outcome(called.errors.map(stated), toHost(called.value, IN_ORDER));
    }
    const said: TreadleError[] = [];
    const value = toHost(evaluation.root, {
      ...IN_ORDER,
      formula: (formula) => {
        const result = run.evaluate(formula);
        said.push(...result.errors);
        return toHost(result.value, IN_ORDER);
      },
    });
    return outcome(said.map(stated), value);
  });
}

/** The value at `path` from `root`, a field at each step. */
function valueAt(root: Value, path: readonly string[]): Value {
  let value = root;
  for (const key of path) {
    const field = isKeyed(value) ? value.fields.get(key)?.value : undefined;
    if (!field) throw new Error(`the case calls ${path.join(".")}, and the bundle has no ${key}`);
    value = field;
  }
  return value;
}

/** What a load or a run comes to: its value, if it exports one, and its errors. */
function outcome(errors: readonly ExpectedError[], value: unknown): Expected {
  const sorted = [...errors].sort(inCorpusOrder);
  return value === undefined ? { errors: sorted } : { value, errors: sorted };
}

/** An error by its normative part: its code and its path, else the fragment of the source text it is in, else neither (SPEC §12.2). */
const stated = ({ code, path, span }: TreadleError): ExpectedError => {
  if (path !== undefined) return { code, path };
  return span.fragment === undefined ? { code } : { code, fragment: span.fragment };
};

const compare = (first: string | undefined, second: string | undefined): number =>
  first === second ? 0 : first === undefined ? -1 : second === undefined ? 1 : first < second ? -1 : 1;

/** The conformance suite's order: by path, then fragment, then code, an error with neither first. */
const inCorpusOrder = (first: ExpectedError, second: ExpectedError): number =>
  compare(first.path, second.path) || compare(first.fragment, second.fragment) || compare(first.code, second.code);

/** Where treadle-js disagrees with a case, as expected and actual text; empty when they agree. */
export function disagreements(testCase: Case): [expected: string, actual: string][] {
  const evaluation = loadCase(testCase);
  const found: [expected: string, actual: string][] = [];
  const actual = loadOutcome(testCase, evaluation);
  const expected = existsSync(join(testCase.directory, "expected.json")) ? expectedOf(testCase) : undefined;
  if (!expected) found.push(["(no expected.json)\n", canonical(actual)]);
  else if (!agrees(actual, expected)) found.push([canonical(expected), canonical(asStated(actual, expected))]);
  const outcomes = runOutcomes(testCase, evaluation);
  (testCase.options.runs ?? []).forEach((run, index) => {
    const expectedOutcome = expectedRun(run);
    if (!agrees(outcomes[index]!, expectedOutcome)) {
      found.push([
        `run ${index + 1}: ${canonical(expectedOutcome)}`,
        `run ${index + 1}: ${canonical(asStated(outcomes[index]!, expectedOutcome))}`,
      ]);
    }
  });
  return found;
}

/** Whether treadle-js agrees with a case; one that expects a budget exhausted is judged by that error alone, whatever else is reported (SPEC §11, §13). */
function agrees(actual: Expected, expected: Expected): boolean {
  const exhausted = expected.errors.filter(isExhaustion);
  if (exhausted.length) {
    return exhausted.every((error) => reportedAs(actual, error) !== undefined);
  }
  return canonical(asStated(actual, expected)) === canonical(expected);
}

/** Whether `error` is a budget exhausted during evaluation, which has no path or fragment (SPEC §11, §12.2). */
const isExhaustion = (error: ExpectedError): boolean =>
  error.code.startsWith("budget-") && error.path === undefined && error.fragment === undefined;

/** The error `actual` reports as `error` is stated. */
const reportedAs = (actual: Expected, error: ExpectedError): ExpectedError | undefined =>
  actual.errors.find((reported) => canonical(reported) === canonical(error));

/** An outcome by what `expected` states of it: beside errors, a value only where the case states one (SPEC §13). */
const asStated = (actual: Expected, expected: Expected): Expected =>
  expected.value === undefined && expected.errors.length > 0 ? withoutValue(actual) : actual;

/** An outcome without its value, as a case with errors states none. */
const withoutValue = ({ value: _, ...rest }: Expected): Expected => rest;

/** The text both sides are compared as, key order included (SPEC §12.1). */
const canonical = (expected: Expected | ExpectedError): string => `${orderedJSONText(expected)}\n`;

/** The load of a case and each of its runs, in the conformance suite's terms. */
export function outcomesOf(testCase: Case): Expected[] {
  const evaluation = loadCase(testCase);
  return [loadOutcome(testCase, evaluation), ...runOutcomes(testCase, evaluation)];
}

/** The load and each run of a case, by what is normative in them. */
export const reading = (testCase: Case): string => outcomesOf(testCase).map(canonical).join("");

/** What a bundle comes to, loaded with no options, by what is normative in it. */
export const readingOf = (fragments: Case["fragments"]): string =>
  reading({ name: "", directory: "", fragments, options: {} });

/** A case's errors and its runs' as treadle-js reports them, and a new case's whole expectation; never a value or a reflection a case states, nor a case where treadle-js disagrees on one. */
export function written(testCase: Case): Written {
  const evaluation = loadCase(testCase);
  const actual = loadOutcome(testCase, evaluation);
  const expectedFile = join(testCase.directory, "expected.json");
  const fresh = !existsSync(expectedFile);
  const wanted = fresh ? asFirstWritten(actual) : expectedOf(testCase);
  if (!agreesBesideErrors(actual, wanted)) {
    return { disagreement: `expected ${canonical(wanted)}treadle-js ${canonical(asStated(actual, wanted))}` };
  }
  const errors = judgedAs(actual, wanted).errors;
  const expected = fresh
    ? canonical({ ...wanted, errors })
    : withErrorLists(readFileSync(expectedFile, "utf8"), (root) => [[root.get("errors"), errors]]);
  if (!testCase.options.runs?.length) return { expected };
  const outcomes = runOutcomes(testCase, evaluation);
  const runErrors = testCase.options.runs.map((asked, index) => {
    const actualRun = outcomes[index]!;
    const wantedRun = fresh ? asFirstWritten(actualRun) : expectedRun(asked);
    return agreesBesideErrors(actualRun, wantedRun) ? judgedAs(actualRun, wantedRun).errors : undefined;
  });
  const failed = runErrors.indexOf(undefined);
  if (failed >= 0) {
    const actualRun = asStated(outcomes[failed]!, expectedRun(testCase.options.runs[failed]!));
    return { disagreement: `run ${failed + 1}: treadle-js ${canonical(actualRun)}` };
  }
  const options = withErrorLists(readFileSync(join(testCase.directory, "options.json"), "utf8"), (root) =>
    (root.get("runs") as JSONObject[]).map((run, index): [unknown, ExpectedError[]] => [
      run.get("errors"),
      runErrors[index]!,
    ]),
  );
  return { expected, options };
}

/** JSON text with the error lists `pick` names written anew, at their own indentation; an unchanged list is left as it was. */
function withErrorLists(text: string, pick: (root: JSONObject) => [list: unknown, errors: ExpectedError[]][]): string {
  const spans = new Map<unknown, [number, number]>();
  const edits = pick(orderedJSON(text, { spans }) as JSONObject)
    .filter(([list]) => spans.has(list))
    .map(([list, errors]) => [...spans.get(list)!, errors] as const)
    .sort((first, second) => second[0] - first[0]);
  let rewritten = text;
  for (const [start, end, errors] of edits) {
    if (JSON.stringify(JSON.parse(text.slice(start, end))) === JSON.stringify(errors)) continue;
    const indent = /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", start - 1) + 1))![0];
    rewritten =
      rewritten.slice(0, start) +
      JSON.stringify(errors, null, 2).replaceAll("\n", `\n${indent}`) +
      rewritten.slice(end);
  }
  return rewritten;
}

/** Whether treadle-js agrees with a case on its value and its reflection, or, where it expects a budget exhausted, on that error. */
function agreesBesideErrors(actual: Expected, expected: Expected): boolean {
  if (expected.errors.some(isExhaustion)) return agrees(actual, expected);
  return canonical({ ...asStated(actual, expected), errors: [] }) === canonical({ ...expected, errors: [] });
}

/** What treadle-js reports, as `expected` states it; where a budget is expected exhausted, its errors as treadle-js says them and the rest as written. */
function judgedAs(actual: Expected, expected: Expected): Expected {
  if (!expected.errors.some(isExhaustion)) return asStated(actual, expected);
  return {
    ...expected,
    errors: expected.errors.map((error) => (isExhaustion(error) ? (reportedAs(actual, error) ?? error) : error)),
  };
}

/** An outcome as a case first written from it states it: its value only where there are no errors. */
const asFirstWritten = (actual: Expected): Expected => (actual.errors.length > 0 ? withoutValue(actual) : actual);
