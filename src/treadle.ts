import { assertCurrentTreeFormat, type Document, isAnnotationEntry, type UseEntry } from "./ast.ts";
import { Budget, type Budgets, budgetsOf, spentOf } from "./budgets.ts";
import { getOrCreate, pushAll } from "./collections.ts";
import type { Declarations } from "./declarations.ts";
import { Errors, inPlaceOrder, placedAt, type TreadleError } from "./errors.ts";
import type { Evaluation } from "./evaluation.ts";
import { Evaluator, type LoadText } from "./evaluator.ts";
import { BaseClash, type Binding, isDefinitionStep, type Path } from "./fields.ts";
import { type BaseRead, type BundleEvaluation, evaluateFragments, rootKey } from "./loader.ts";
import { clipped, quoted } from "./message-text.ts";
import { readDocument } from "./parser.ts";
import { LoadMemory } from "./run-memory.ts";
import { type Fragment, inFragment, sourceStart } from "./source.ts";
import { isStandardLibrary, libraryTreeOf, STANDARD_LIBRARY_DOCUMENTS } from "./standard-library.ts";
import { namesReadFromOutside } from "./syntax.ts";
import { isKeyed, type Role, type StructValue, type Value } from "./value.ts";

/** How `load` reads a bundle: what the host hands over, adds and resolves, and the budgets it judges by. */
export interface LoadOptions {
  /** Declarations the host adds to the bundle's own. */
  readonly declarations?: Partial<Declarations>;
  /** Oracles answered at load (SPEC §10.2). */
  readonly constants?: Readonly<Record<string, unknown>>;
  /** Resolves `use name` to that bundle's fragments, or `null` where there is no such bundle (SPEC §2.8). */
  readonly imports?: (bundle: string) => readonly Fragment[] | null;
  /** This bundle's own name, so that its `use` of itself is refused. */
  readonly bundleName?: string;
  /** The budgets of SPEC §11, each defaulting to `DEFAULT_BUDGETS`. */
  readonly budgets?: Partial<Budgets>;
  /** Whether the standard library loads ahead of the fragments; true by default, though fragments that are the library itself have nothing ahead of them (SPEC §12.5). */
  readonly standardLibrary?: boolean;
  /** A load to build this one over, treadle-js's own: the load of both, its value and errors alike, the base's fragments first. What these fragments write at the root is read again from the base's text, with what reads it; the rest is the base's value, read, bound and judged at its load, which spent what that cost (what a step is, SPEC §11 leaves to each implementation). A bundle the base imported is added once. Where this load reads its fragments otherwise — another standard library, other host declarations, or imports that give a bundle the base imported other fragments — where these fragments write an axis, a contract, a fragment's name, a root key rule or requirement, or what the base's comprehensions write or read, or where it is no base — it said an error, wrote root annotations, or was handed constants other than this load's, unless it was handed none and read no oracle — it is the load of both, made so. */
  readonly base?: Evaluation;
}

interface NamedDocument {
  name: string | undefined;
  document: Document;
  given: Fragment;
  /** The bundle a `use` named, for a fragment it brought. */
  bundle?: string;
}

/** A fragment's name as its places name it: an imported one's with the bundle's, `B:main` (SPEC §2.8). */
const placeName = ({ name, bundle }: NamedDocument): string | undefined =>
  bundle === undefined ? name : name === undefined ? bundle : `${bundle}:${name}`;

/** Load a bundle (SPEC §3.6): parse what is not parsed, splice its imports in, and evaluate it whole — over its base, or
 *  over the standard library's own load, where it can be built over it. */
export function load(fragments: readonly Fragment[], options: LoadOptions = {}): Evaluation {
  const base = options.base ?? libraryLoad(options);
  const over = base && loadOver(base, fragments, options);
  if (over) return over;
  if (options.base)
    return load([...givenOf(options.base), ...fragments], { ...options, base: BASES.get(options.base)?.base });
  return loadWhole(fragments, options);
}

/** The standard library loaded alone, once for each host's declarations: what a load with it ahead is built over. */
const LIBRARY_LOADS = new WeakMap<object, Evaluation>();
const NO_DECLARATIONS = {};

function libraryLoad({ declarations, standardLibrary }: LoadOptions): Evaluation | undefined {
  if (standardLibrary === false) return undefined;
  return getOrCreate(LIBRARY_LOADS, declarations ?? NO_DECLARATIONS, () =>
    loadWhole([], declarations ? { declarations } : {}),
  );
}

/** A bundle's load of every fragment, the standard library's ahead of them where it loads. */
function loadWhole(fragments: readonly Fragment[], options: LoadOptions): Evaluation {
  const read = reader(options);
  const named = fragments.map(read);
  const isLibrary = isStandardLibrary(named.map(({ name }) => name));
  const own = withoutRepeatedNames(named);
  const { bundle, problems, repeated: repeatedInImports, imported } = spliceImports(own.kept, read, options);
  const libraryAhead = options.standardLibrary !== false && !isLibrary;
  const all = [...(libraryAhead ? STANDARD_LIBRARY_DOCUMENTS : []), ...bundle];
  const { loaded, evaluation } = evaluated(all, problems, [...own.repeated, ...repeatedInImports], {
    ...options,
    base: undefined,
  });
  const library = libraryAhead ? STANDARD_LIBRARY_DOCUMENTS.length : 0;
  BASES.set(loaded, { all, library, given: fragments, options, evaluation, imported });
  return loaded;
}

/** How a load reads a fragment: the library's as its own tree, a parsed one as given, any other parsed under its budgets. */
const reader = (options: LoadOptions): ((fragment: Fragment) => NamedDocument) => {
  const budgets = budgetsOf(options.budgets);
  return (fragment) => {
    const name = fragment.name?.normalize("NFC");
    // A fragment whose name and text are the library's is read as the library's own tree, `math`'s built-ins in place (SPEC §11, §12.5).
    const library = libraryTreeOf(name, fragment);
    if (library) return { name, document: library, given: fragment };
    if (!("document" in fragment)) return { name, document: readDocument(fragment.source, budgets), given: fragment };
    assertCurrentTreeFormat(fragment.document);
    return { name, document: fragment.document, given: fragment };
  };
};

/** The documents of a load evaluated, `first` of them a base's, and what the load gives. */
function evaluated(
  all: readonly NamedDocument[],
  problems: readonly { error: TreadleError; in: NamedDocument }[],
  repeated: readonly { name: string; kept: NamedDocument }[],
  options: Omit<LoadOptions, "base"> & { base?: BaseRead; rereads?: ReadonlySet<string> },
): { loaded: Evaluation; evaluation: BundleEvaluation } {
  const documents = all.map((f) => f.document);
  const fragmentNames = all.map((f) => f.name);
  const placeNames = all.map(placeName);
  const sources = all.map((f) => ("source" in f.given ? f.given.source : undefined));
  const loadMemory = new LoadMemory();
  const imported = all.map((f) => "bundle" in f && f.bundle !== undefined);
  const evaluation = evaluateFragments(documents, fragmentNames, {
    ...options,
    loadMemory,
    sources,
    placeNames,
    imported,
  });
  const parseErrors = all.flatMap((fragment, index) =>
    index < (options.base?.fragments ?? 0)
      ? []
      : fragment.document.errors.map((error) => placedAt(error, inFragment(error.span, index, placeNames[index]))),
  );
  const importErrors = problems.map(({ error, in: fragment }) => {
    const index = all.indexOf(fragment);
    return placedAt(error, inFragment(error.span, index, placeNames[index]));
  });
  const repeatedNameErrors = repeated.map(({ name, kept: first }): TreadleError => {
    const index = all.indexOf(first);
    return {
      code: "duplicate-name",
      message: `two fragments are named ${quoted(name)} — a bundle holds one fragment of each name`,
      span: inFragment(sourceStart(), index, placeNames[index]),
    };
  });
  const read = [...parseErrors, ...importErrors, ...repeatedNameErrors];
  let found = inPlaceOrder([...read, ...evaluation.errors.list]);
  const fragments = all.map((f) => f.given);
  const loaded: Evaluation = {
    get root() {
      return evaluation.root;
    },
    get found() {
      return found;
    },
    get declarations() {
      return evaluation.root.kind === "bottom" ? NOTHING_DECLARED : evaluation.declarations;
    },
    fragments,
    get budget() {
      return spentOf(evaluation.budget);
    },
  };
  LOADS.set(loaded, {
    text: evaluation.text,
    memory: loadMemory,
    evaluator: evaluation.evaluator,
    errors: evaluation.errors,
  });
  VERIFIES.set(loaded, () => {
    evaluation.verify();
    found = inPlaceOrder([...read, ...evaluation.errors.list]);
    return found;
  });
  return { loaded, evaluation };
}

/** How each load is verified, and what it said then. */
const VERIFIES = new WeakMap<Evaluation, () => readonly TreadleError[]>();
const VERIFIED = new WeakMap<Evaluation, readonly TreadleError[]>();

/**
 * A load verified (SPEC §12.2): read whole, what only reports read too — demands, shapes nothing uses, reads no one can
 * tell apart — and every error it finds said, as far as its budgets reach (SPEC §11). The only word that a load is clean:
 * what it `found` is what reading found. Verified once; asked again, the same errors.
 */
export function verify(evaluation: Evaluation): readonly TreadleError[] {
  let said = VERIFIED.get(evaluation);
  if (!said) {
    said = Object.freeze([...(VERIFIES.get(evaluation)?.() ?? evaluation.found)]);
    VERIFIED.set(evaluation, said);
  }
  return said;
}

/** What a load a later one may be built over keeps of itself: its documents, the standard library's among them, the
 *  fragments the host gave, how it read them, what read it, the load it was built over, and each bundle it imported, as
 *  the host resolved it. */
interface BaseKept {
  all: readonly NamedDocument[];
  library: number;
  given: readonly Fragment[];
  options: LoadOptions;
  evaluation: BundleEvaluation;
  /** The base the host built it over. */
  base?: Evaluation;
  imported: ReadonlyMap<string, readonly Fragment[]>;
  /** How a load over it reads it, once worked out; `null` where it is no base after all. */
  read?: BaseRead | null;
  /** What its root names read at the root, once worked out. */
  reads?: RootReads;
}

const BASES = new WeakMap<Evaluation, BaseKept>();

/** The fragments the host gave a base, which a load over it that cannot be built over it loads ahead of its own. */
const givenOf = (base: Evaluation): readonly Fragment[] => BASES.get(base)?.given ?? base.fragments;

/** A load of `fragments` over `base`, where it can be one: none where the base is no base — it said an error, or wrote
 *  root annotations — where this load reads the base's fragments otherwise than its own load did, or answers an oracle
 *  the base read otherwise, or where the fragments write what `clashes` and `rereadsOf` find. A bundle the base imported
 *  is added once. */
function loadOver(base: Evaluation, fragments: readonly Fragment[], options: LoadOptions): Evaluation | undefined {
  const kept = BASES.get(base);
  const root = kept?.evaluation.root;
  if (!kept || root?.kind !== "struct" || root.annotations) return undefined;
  if (!readsAlike(kept, options) || !answersAlike(kept, options) || verify(base).length) return undefined;
  const read = reader(options);
  const own = withoutRepeatedNames(fragments.map(read));
  const { bundle, problems, repeated, imported } = spliceImports(own.kept, read, options, kept.imported);
  if (clashes(kept, bundle)) return undefined;
  const rereads = rereadsOf(kept, root, bundle);
  if (!rereads) return undefined;
  if (kept.read === undefined) kept.read = baseRead(kept, root);
  const held = kept.read;
  if (!held) return undefined;
  try {
    const all = [...kept.all, ...bundle];
    const { loaded, evaluation } = evaluated(all, problems, [...own.repeated, ...repeated], {
      ...options,
      base: held,
      rereads,
    });
    BASES.set(loaded, {
      all,
      library: kept.library,
      given: fragments,
      options,
      evaluation,
      base: options.base,
      imported: new Map([...kept.imported, ...imported]),
    });
    return loaded;
  } catch (thrown) {
    if (thrown instanceof BaseClash) return undefined;
    throw thrown;
  }
}

/** Whether `options` read a base's fragments as its own load read them: with the same standard library and host
 *  declarations, and each bundle it imported resolved to the same fragments, none of them this bundle (SPEC §2.8, §12.5). */
function readsAlike({ options: own, imported }: BaseKept, options: LoadOptions): boolean {
  if ((own.standardLibrary !== false) !== (options.standardLibrary !== false)) return false;
  if (own.declarations !== options.declarations) return false;
  if (options.bundleName !== undefined && imported.has(options.bundleName)) return false;
  for (const [bundle, fragments] of imported) {
    if (!sameFragments(options.imports?.(bundle), fragments)) return false;
  }
  return true;
}

/** Whether two bundles' fragments are the same, in the same order. */
const sameFragments = (some: readonly Fragment[] | null | undefined, others: readonly Fragment[]): boolean =>
  some?.length === others.length && some.every((fragment, index) => sameFragment(fragment, others[index]!));

/** Whether two fragments are one, or have the same name and the same text or document. */
const sameFragment = (one: Fragment, other: Fragment): boolean =>
  one === other ||
  (one.name === other.name &&
    ("source" in one && "source" in other
      ? one.source === other.source
      : "document" in one && "document" in other && one.document === other.document));

/** Whether a load handed `options` answers every oracle the base read as the base's load answered it: with the same
 *  constants, or, where the base read none, with any (SPEC §10.2). */
function answersAlike({ options: own, evaluation }: BaseKept, options: LoadOptions): boolean {
  const { evaluator } = evaluation;
  const readsNone = !evaluator.readsOracles && !evaluator.formulas.made;
  return sameConstants(own.constants, options.constants) || (readsNone && isEmpty(own.constants));
}

const isEmpty = (constants: LoadOptions["constants"]): boolean => !constants || Object.keys(constants).length === 0;

/** Whether two hosts' constants are the same: each the same value, or read by the same getter. */
function sameConstants(one: LoadOptions["constants"], other: LoadOptions["constants"]): boolean {
  if (one === other || (isEmpty(one) && isEmpty(other))) return true;
  if (!one || !other) return false;
  const these = Object.getOwnPropertyDescriptors(one);
  const those = Object.getOwnPropertyDescriptors(other);
  const keys = Object.keys(these);
  return (
    keys.length === Object.keys(those).length &&
    keys.every((key) => {
      const a = these[key]!;
      const b = those[key];
      return b !== undefined && Object.is(a.value, b.value) && a.get === b.get;
    })
  );
}

/** Whether a load's fragments write what its base writes but a root field or definition: a fragment's name, an
 *  oracle's contract or an axis; or claim its root fields, by a key rule or a requirement. */
function clashes(kept: BaseKept, bundle: readonly NamedDocument[]): boolean {
  const names = new Set(kept.all.map(placeName));
  const { contracts, axes } = kept.evaluation.declarations;
  return bundle.some(
    (fragment) =>
      (fragment.name !== undefined && names.has(placeName(fragment))) ||
      fragment.document.entries.some((entry) =>
        entry.kind === "contract"
          ? Object.hasOwn(contracts, entry.name)
          : entry.kind === "axis"
            ? axes.includes(entry.name)
            : entry.kind === "keyRule" || entry.kind === "requirement",
      ),
  );
}

/** What a base's root names read at the root: each name's readers, by `rootKey`, and what the root entries that write
 *  no name of their own read — a comprehension, a conditional, a computed key, a key rule, a requirement, an axis or a contract. */
interface RootReads {
  readers: Map<string, Set<string>>;
  loose: Set<string>;
}

/** What the root entries of `all` read at the root. */
function rootReadsOf(all: readonly NamedDocument[]): RootReads {
  const readers = new Map<string, Set<string>>();
  const loose = new Set<string>();
  for (const { document } of all) {
    for (const entry of document.entries) {
      if (entry.kind === "use" || (entry.kind === "field" && entry.annotation)) continue;
      const reader = entry.kind === "field" ? rootKey(entry.name, entry.definition) : undefined;
      const { fields, definitions } = namesReadFromOutside(
        entry.kind === "field" ? entry.value : { kind: "struct", entries: [entry], span: entry.span },
      );
      for (const [names, definition] of [
        [fields, false],
        [definitions, true],
      ] as const) {
        for (const name of names) {
          const read = rootKey(name, definition);
          if (reader === undefined) loose.add(read);
          else getOrCreate(readers, read, () => new Set()).add(reader);
        }
      }
    }
  }
  return { readers, loose };
}

/** The base's root names a load over it reads again from the base's fragments: each its own fragments write, and each
 *  that reads one of those, at any remove. None where one is read by what writes no name of its own, or is not written
 *  by name in the base's own fragments: by the standard library, a comprehension or a computed key. */
function rereadsOf(
  kept: BaseKept,
  root: StructValue,
  bundle: readonly NamedDocument[],
): ReadonlySet<string> | undefined {
  const again = new Set<string>();
  for (const { document } of bundle) {
    for (const entry of document.entries) {
      if (entry.kind !== "field" || entry.annotation) continue;
      if ((entry.definition ? root.definitions : root.fields)?.has(entry.name))
        again.add(rootKey(entry.name, entry.definition));
    }
  }
  if (!again.size) return again;
  kept.reads ??= rootReadsOf(kept.all);
  const { readers, loose } = kept.reads;
  for (const key of again) for (const reader of readers.get(key) ?? []) again.add(reader);
  for (const key of again) {
    if (loose.has(key)) return undefined;
    const binding = (key[0] === "#" ? root.definitions : root.fields)?.get(key.slice(1));
    if (!binding || binding.generated) return undefined;
    if (binding.chain.some((operand) => operand.kind !== "written" || (operand.span.fragmentIndex ?? 0) < kept.library))
      return undefined;
  }
  return again;
}

/** A base as a load over it reads it. The shapes its literals hold are read whole first, as reflection reads them, so
 *  that no load over it reads one in it, and steps the same whichever load comes first; none where that says anything. */
function baseRead(kept: BaseKept, root: StructValue): BaseRead | null {
  const { evaluator } = kept.evaluation;
  const { errors } = evaluator;
  const offered = errors.offered;
  errors.taken(() => {
    for (const lazy of evaluator.binder.unread) lazy.get();
  });
  if (errors.offered !== offered || evaluator.budget.exhausted) return null;
  const own = new WeakSet<Binding>([...root.fields.values(), ...(root.definitions?.values() ?? [])]);
  const { thunks, base, fragmentNames } = evaluator;
  return {
    root,
    declarations: kept.evaluation.declarations,
    fragments: kept.all.length,
    library: kept.library,
    written: kept.evaluation.written,
    owns: (binding) => own.has(binding),
    readWhole: (value) => thunks.readWhole(value) || base?.readWhole(value) === true,
    writes: (names) => names === fragmentNames || base?.writes(names) === true,
    fieldAt: (path, role) => fieldAt(root, path, role),
    shapesHeldBy: (fields) => evaluator.fold.shapesHeldBy(fields),
  };
}

/** The field at `path` in `root`, its container of `role`: a definition's step reads its container's definitions. */
function fieldAt(root: StructValue, path: Path, role: Role): Binding | undefined {
  let container: Value | undefined = root;
  let field: Binding | undefined;
  for (const [index, step] of path.entries()) {
    if (!isKeyed(container)) return undefined;
    if (index === path.length - 1 && container.role !== role) return undefined;
    field =
      typeof step === "string"
        ? container.fields.get(step)
        : isDefinitionStep(step)
          ? container.definitions?.get(step.definition)
          : undefined;
    container = field?.value;
  }
  return field;
}

/** A stopped load's declarations: it reflects nothing (SPEC §11, §12.3). */
const NOTHING_DECLARED: Declarations = Object.freeze({
  units: Object.freeze({}),
  facets: Object.freeze({}),
  axes: Object.freeze([]),
  contracts: Object.freeze({}),
  tags: Object.freeze({}),
});

/** What a load keeps for its runs and its host's meets: its text, as its values know it, what the load and its runs keep in common, what read it, and what it said. */
export interface LoadKept {
  readonly text: LoadText;
  readonly memory: LoadMemory;
  readonly evaluator: Evaluator;
  readonly errors: Errors;
}

const LOADS = new WeakMap<Evaluation, LoadKept>();

/** What `evaluation`'s load keeps; for an evaluation no load made, its fragments' text, a fresh memory and an evaluator of its declarations. */
export const keptBy = (evaluation: Evaluation): LoadKept =>
  getOrCreate(LOADS, evaluation, () => {
    const text: LoadText = {
      fragmentNames: evaluation.fragments.map((f) => f.name),
      sources: evaluation.fragments.map((f) => ("source" in f ? f.source : undefined)),
      functionDeclared: () => undefined,
      templateAt: () => undefined,
    };
    const memory = new LoadMemory();
    const { declarations, root } = evaluation;
    const budget = new Budget(evaluation.budget.budgets);
    const bundle = root.kind === "struct" ? { bundle: root } : {};
    const errors = new Errors();
    const evaluator = new Evaluator({ declarations, budget, text, loadMemory: memory, ...bundle, errors });
    return { text, memory, evaluator, errors };
  });

/** One name, one fragment (SPEC §2.7): a later fragment of a name already taken binds nothing, said at the one kept. */
function withoutRepeatedNames(fragments: readonly NamedDocument[]): {
  kept: NamedDocument[];
  repeated: { name: string; kept: NamedDocument }[];
} {
  const taken = new Map<string, NamedDocument>();
  const kept: NamedDocument[] = [];
  const repeated: { name: string; kept: NamedDocument }[] = [];
  for (const fragment of fragments) {
    const { name } = fragment;
    const first = name === undefined ? undefined : taken.get(name);
    if (name !== undefined && first) {
      repeated.push({ name, kept: first });
      continue;
    }
    if (name !== undefined) taken.set(name, fragment);
    kept.push(fragment);
  }
  return { kept, repeated };
}

/** Each `use B` brings B's fragments, one of each name, its own imports first, before the importer's, each bundle once (SPEC §2.7, §2.8). */
function spliceImports(
  fragments: readonly NamedDocument[],
  read: (fragment: Fragment) => NamedDocument,
  options: LoadOptions,
  reached: ReadonlyMap<string, unknown> = new Map(),
): {
  bundle: NamedDocument[];
  problems: { error: TreadleError; in: NamedDocument }[];
  repeated: { name: string; kept: NamedDocument }[];
  imported: Map<string, readonly Fragment[]>;
} {
  const problems: { error: TreadleError; in: NamedDocument }[] = [];
  const repeated: { name: string; kept: NamedDocument }[] = [];
  const imported = new Map<string, readonly Fragment[]>();
  const arrived = new Set([...reached.keys(), ...(options.bundleName === undefined ? [] : [options.bundleName])]);
  const resolve = options.imports;
  const unresolved = (use: UseEntry): TreadleError => ({
    code: "unresolved-import",
    message: resolve
      ? `this host has no bundle named ${quoted(use.bundle)}`
      : `${quoted(use.bundle)} cannot be imported — this host resolves no imports`,
    span: use.span,
  });
  const expand = (owned: readonly NamedDocument[], owner: string | undefined): NamedDocument[] => {
    const brought: NamedDocument[] = [];
    for (const fragment of owned) {
      for (const use of fragment.document.entries) {
        if (use.kind !== "use") continue;
        if (use.bundle === owner) {
          problems.push({ error: selfImport(use), in: fragment });
          continue;
        }
        if (arrived.has(use.bundle)) continue;
        arrived.add(use.bundle);
        const found = resolve?.(use.bundle);
        if (!found) {
          problems.push({ error: unresolved(use), in: fragment });
        } else {
          imported.set(use.bundle, found);
          const its = withoutRepeatedNames(found.map((given) => ({ ...read(given), bundle: use.bundle })));
          pushAll(repeated, its.repeated);
          pushAll(brought, expand(its.kept, use.bundle));
        }
      }
    }
    return [...brought, ...owned];
  };
  return { bundle: expand(fragments, options.bundleName), problems, repeated, imported };
}

function selfImport(use: UseEntry): TreadleError {
  return {
    code: "self-import",
    message: `${quoted(`use ${clipped(use.bundle)}`)} names the bundle it is in — delete it: its names are already in scope`,
    span: use.span,
  };
}

/** Fragments in the order a bundle loads them: by name, as UTF-16 code units compare, two of one name by their paths (SPEC §2.7). */
export function orderFragments<F extends Fragment>(fragments: readonly F[]): F[] {
  // Two files of one name are told apart by their paths, `\` read as `/`, so the same one binds on every host (SPEC §2.7).
  return [...fragments].sort(
    (first, second) =>
      byCodeUnits(first.name, second.name) || byCodeUnits(slashed(first.path ?? ""), slashed(second.path ?? "")),
  );
}

/** Strings as UTF-16 code units compare them, the one order the language has (SPEC §7.4). */
const byCodeUnits = (first = "", second = ""): number => (first < second ? -1 : first > second ? 1 : 0);

/** A path with its separators written `/`, as every host's are read. */
const slashed = (path: string): string => path.replace(/\\/g, "/");

/** The fragment name of the file at `path` under `root`: `locale/es.treadle` is `locale/es` (SPEC §2.7). */
export function fragmentName(path: string, root = ""): string {
  const parts = pathParts(within(slashed(path), slashed(root).replace(/\/+$/, "")));
  const stem = (parts.pop() ?? "").replace(/\.treadle$/, "");
  const directory = parts.pop();
  return (directory === undefined ? stem : `${directory}/${stem}`).normalize("NFC");
}

/** `path` from `root` on, where it lies under it; any path under no root. */
function within(path: string, root: string): string {
  if (!root) return path;
  if (path === root) return "";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** A fragment read from a file: its name, its text, and its path within its bundle's directory, which orders two of one name (SPEC §2.7). */
export type FileFragment = { readonly name: string; readonly source: string; readonly path: string };

/** Whether a fragment's root writes `@schema`, malformed or not, which makes its directory a bundle's own (SPEC §2.7). */
export const writesSchema = (source: string): boolean =>
  readDocument(source, budgetsOf({})).entries.some((entry) => isAnnotationEntry(entry) && entry.name === "schema");

/** The bundles a tree of files holds, each by its directory from the tree's top, `""`, its `*.treadle` files named and in load order: a file is a fragment of the nearest bundle's own directory above it, else of the top (SPEC §2.7). */
export function bundlesIn(files: readonly { path: string; source: string }[]): Map<string, FileFragment[]> {
  const fragments = files
    .map(({ path, source }) => ({ path: pathParts(path).join("/"), source }))
    .filter(({ path }) => path.endsWith(".treadle"));
  const bundleDirectories = new Set(
    fragments.filter(({ source }) => writesSchema(source)).map(({ path }) => directoryOf(path)),
  );
  const bundles = new Map<string, FileFragment[]>();
  for (const { path, source } of fragments) {
    const directory = nearestOf(bundleDirectories, directoryOf(path));
    const inBundle = within(path, directory);
    getOrCreate(bundles, directory, () => []).push({ name: fragmentName(inBundle), source, path: inBundle });
  }
  return new Map(
    [...bundles]
      .sort(([one], [other]) => byCodeUnits(one, other))
      .map(([directory, bundle]) => [directory, orderFragments(bundle)]),
  );
}

/** The steps of a path, `\` read as `/`, with no empty step and no `.`. */
const pathParts = (path: string): string[] =>
  slashed(path)
    .split("/")
    .filter((part) => part.length && part !== ".");

/** The directory that holds the file at `path`, `""` at the top. */
const directoryOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0));

/** The nearest of `directories` from `directory` up, `directory` included; the top where none is. */
function nearestOf(directories: ReadonlySet<string>, directory: string): string {
  for (let at = directory; at; at = directoryOf(at)) if (directories.has(at)) return at;
  return "";
}
