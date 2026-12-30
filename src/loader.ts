import { type ContractEntry, type Document, type Entry, isAnnotationEntry, isDirective, isPlainField } from "./ast.ts";
import { Budget, type Budgets } from "./budgets.ts";
import { defineOwnField, ownEntry } from "./collections.ts";
import { type Declarations, declarationTableOf } from "./declarations.ts";
import { DEVICE, deviceAtLoad } from "./device.ts";
import { Errors } from "./errors.ts";
import { type BaseHeld, Evaluator, type LoadText } from "./evaluator.ts";
import { exportSize } from "./export.ts";
import { FacetSelector, stamped, wrapAnnotations, wrapClaims } from "./facets.ts";
import { type Binding, declarationStep, fixesPlace, unreadCopy, type WrittenOperand } from "./fields.ts";
import { writtenText } from "./function-paths.ts";
import { contractCheckFor } from "./host-check.ts";
import { nestedTooDeep, withinHostStack } from "./host-stack.ts";
import { handedOver, hostAnswerBinding, oracleStep } from "./import.ts";
import { hostTagTypes } from "./names.ts";
import { type FragmentEntries, Place, WrittenContainer } from "./place.ts";
import { LoadMemory } from "./run-memory.ts";
import { relocated, type Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import { writtenInLibrary } from "./standard-library.ts";
import {
  applyRequirements,
  checkClosedness,
  checkShapes,
  refuseSelfContainingClaims,
  refuseStrayAnnotations,
  reportAmbiguousReads,
  reportUnansweredDemands,
  settleUndecidedDisjunctions,
} from "./sweep.ts";
import { BOTTOM, notedAt, type StructValue, TOP, type Value, type ValueOf } from "./value.ts";

export interface BundleOptions {
  declarations?: Partial<Declarations>;
  budgets?: Partial<Budgets>;
  constants?: Record<string, unknown>;
  /** Each fragment's source text, where the load has it, which an error may quote as written. */
  sources?: readonly (string | undefined)[];
  /** Each fragment's name as its places name it, an imported one's `B:main`, where not its own name (SPEC §2.8). */
  placeNames?: readonly (string | undefined)[];
  /** Each fragment a `use` brought: its root annotations are its bundle's, which this one's root does not meet (SPEC §2.8). */
  imported?: readonly boolean[];
  /** What the load keeps for its runs. */
  loadMemory?: LoadMemory;
  /** The load this one is built over: its fragments are the first of `documents`. */
  base?: BaseRead;
  /** The base's root names this load reads again from the base's fragments, each by `rootKey`. */
  rereads?: ReadonlySet<string>;
}

/** A root name, its namespace marked: `#name` for a definition, `.name` for a field. */
export const rootKey = (name: string, definition: boolean): string => (definition ? "#" : ".") + name;

/** Whether `entry` writes a root name of `rereads`, by its own key. */
const rereading = (entry: Entry, rereads: ReadonlySet<string>): boolean =>
  entry.kind === "field" && !entry.annotation && rereads.has(rootKey(entry.name, entry.definition));

/** A base as a load over it reads it: its root, read whole and judged; how many of the documents are its; which root
 *  bindings are its and what it read whole; and its root's claims as written. */
export interface BaseRead extends BaseHeld {
  root: StructValue;
  declarations: Declarations;
  fragments: number;
  /** How many of its fragments are the standard library's, the first. */
  library: number;
  written: FragmentEntries[];
}

export interface BundleEvaluation {
  /** The bundle's value: ⊥ once a budget stopped the load or its verification (SPEC §11). */
  readonly root: StructValue | ValueOf<"bottom">;
  /** What the load said, and its verification once it is verified, each fault once (SPEC §12.2). */
  readonly errors: Errors;
  declarations: Declarations;
  budget: Budget;
  text: LoadText;
  /** What read the bundle, which a host's meet reads in (SPEC §12.6). */
  evaluator: Evaluator;
  /** The root's claims as their fragments write them, a base's among them, which a load built over this one holds as written. */
  written: FragmentEntries[];
  /** Verifies the load, once: what only reports, read whole (SPEC §12.2). */
  verify(): void;
}

interface RootEntry {
  entry: Entry;
  fragmentIndex: number;
}

/** The phases of a load (SPEC §3.6), over the documents of its fragments, in load order. */
export function evaluateFragments(
  documents: readonly Document[],
  fragmentNames: readonly (string | undefined)[],
  options: BundleOptions = {},
): BundleEvaluation {
  const loadMemory = options.loadMemory ?? new LoadMemory();
  const budget = new Budget(options.budgets);
  budget.answers = loadMemory.patternAnswers;
  const text: LoadText = {
    fragmentNames: options.placeNames ?? fragmentNames,
    sources: options.sources ?? [],
    ...writtenText(documents),
  };
  const namesOutsideSizes = new Set(
    documents.flatMap((d) => d.entries.flatMap((e) => (isPlainField(e) ? [e.name] : []))),
  );
  const { base, rereads = NO_REREADS } = options;
  const declarations = base
    ? declarationTableOf(base.declarations, { ofBase: true })
    : declarationTableOf(options.declarations ?? {});
  // A base's root bindings are this root's, as they are, but those it reads again.
  const scope: Scope = {
    fields: new Map(base?.root.fields),
    definitions: new Map(base?.root.definitions),
    parent: hostTagTypes(declarations.tags),
  };
  const baseOrder = { fields: [...scope.fields.keys()], definitions: [...scope.definitions!.keys()] };
  for (const key of rereads) (key[0] === "#" ? scope.definitions! : scope.fields).delete(key.slice(1));
  const bundle: StructValue = { kind: "struct", fields: scope.fields, definitions: scope.definitions, role: "claim" };
  const evaluator = new Evaluator({
    declarations,
    budget,
    text,
    namesOutsideSizes,
    loadMemory,
    bundle,
    ...(base ? { base } : {}),
  });
  let written: FragmentEntries[] = [];
  let parts: Parts | undefined;
  const root = withinHostStack<StructValue | undefined>(
    () => {
      const read = readBundle(evaluator, documents, fragmentNames, {
        scope,
        bundle,
        constants: options.constants ?? {},
        imported: options.imported ?? [],
        base,
        rereads,
        baseOrder,
        written: (claims) => {
          written = claims;
        },
      });
      parts = read.parts;
      return read.root;
    },
    () => {
      budget.exhaust("budget-depth", nestedTooDeep("the load"));
      return undefined;
    },
  );
  const registry = evaluator.errors;
  // A load a budget stopped is ⊥, so a host that exports it anyway expands nothing (SPEC §11); so is one its verification
  // stopped, from then on.
  const stopped = (): void => {
    if (budget.exhaustion) registry.say(budget.exhaustion);
  };
  stopped();
  // What a host's reflection or meet says after the load is not the load's (SPEC §12.2, §12.6).
  evaluator.errors = new Errors({ errors: registry });
  let verified = false;
  return {
    get root() {
      return root && !budget.exhausted ? root : BOTTOM;
    },
    errors: registry,
    declarations,
    budget,
    text,
    evaluator,
    written,
    verify: () => {
      if (verified) return;
      verified = true;
      if (root && parts && !budget.exhausted) {
        const read = parts;
        // Verifying counts what it spends afresh, so a load spends the same verified or not (SPEC §11, §12.2).
        const { exhaustion } = budget.afresh(() =>
          evaluator.saying(registry, () =>
            withinHostStack(
              () => verifyParts(evaluator, read),
              () => budget.exhaust("budget-depth", nestedTooDeep("the verification")),
            ),
          ),
        );
        if (exhaustion) budget.exhaust(exhaustion.code, exhaustion.message);
      }
      stopped();
    },
  };
}

/** Every phase of a load but its evaluator's making; past this host's stack, it throws, which the load says (SPEC §11). */
function readBundle(
  evaluator: Evaluator,
  documents: readonly Document[],
  fragmentNames: readonly (string | undefined)[],
  {
    scope,
    bundle,
    constants: given,
    imported,
    base,
    rereads,
    baseOrder,
    written,
  }: {
    scope: Scope;
    bundle: StructValue;
    constants: Record<string, unknown>;
    imported: readonly boolean[];
    base: BaseRead | undefined;
    rereads: ReadonlySet<string>;
    baseOrder: { fields: readonly string[]; definitions: readonly string[] };
    written: (claims: FragmentEntries[]) => void;
  },
): { root: StructValue; parts: Parts } {
  // A base's fragments are bound, read and judged already: what follows reads this load's own, and what it reads again.
  const first = base?.fragments ?? 0;
  const again = (entry: Entry): boolean => rereading(entry, rereads);
  const own = documents.map((document, index) =>
    index < first ? { ...document, entries: rereads.size ? document.entries.filter(again) : [] } : document,
  );
  const baseWritten = (base?.written ?? []).map(({ entries, fragmentIndex }) => ({
    entries: rereads.size ? entries.filter((entry) => !again(entry)) : entries,
    fragmentIndex,
  }));
  const { declarations } = evaluator;
  const place = new Place(() => bundle);
  scope.place = place;
  const reading = {
    placedIn: (span: Span, fragmentIndex: number): Span => evaluator.placedInFragment(span, fragmentIndex),
    computedNames: evaluator.loadMemory.computedNames,
  };
  const definitionsWritten = documents.map((document, fragmentIndex) => ({
    entries: document.entries.filter((entry) => entry.kind === "field" && entry.definition),
    fragmentIndex,
  }));
  // What each definition's container holds as written is known before any claim is bound.
  place.written = new WrittenContainer(definitionsWritten, reading);

  const constants = bindConstants(given, evaluator.loadMemory.constants);
  bindDefinitions(evaluator, own, scope, place);
  if (base && rereads.size) inBaseOrder(scope.definitions!, base.root.definitions!, baseOrder.definitions);
  evaluator.axes.declareAll(
    own.flatMap((document, fragmentIndex) =>
      document.entries.flatMap((entry) =>
        entry.kind === "axis" && !entry.selection ? [{ entry, fragmentIndex }] : [],
      ),
    ),
    definitionsApart(scope),
  );
  // A faceted fragment's definitions are stamped before a contract reads them (SPEC §6.3, §10.3).
  const { claims, annotations, faceted } = rootEntries(evaluator, own, fragmentNames, scope, imported);
  const libraryContracts = declareContracts(evaluator, own, scope, constants);
  evaluator.refuseCallCycles(faceted);
  written([...baseWritten, ...claimsWritten(claims)]);
  place.written = new WrittenContainer([...definitionsWritten, ...baseWritten, ...claimsWritten(claims)], reading);
  evaluator.binder.bindRoot(
    scope.fields,
    claims.map(({ entry, fragmentIndex }) => ({ entry, scope, fragmentIndex })),
    place,
  );
  if (base && rereads.size) inBaseOrder(scope.fields, base.root.fields, baseOrder.fields);
  const root = rootValue(scope, evaluator.binder.rootAnnotations(annotations, scope));

  const parts = base ? ownPart(root, base, declarations) : partsOf(root, declarations, libraryContracts);
  readWhole(evaluator, parts, root);
  if (base) {
    // What a bundle imports comes ahead of its own fragments, a base's among them: its fields and definitions are placed
    // so, after the standard library's (SPEC §2.7, §3.7).
    const of = (binding: Binding): number => binding.span.fragmentIndex ?? 0;
    for (const bindings of [root.fields, root.definitions]) {
      if (bindings)
        importsFirst(
          bindings,
          (b) => imported[of(b)] === true,
          (b) => of(b) < base.library,
        );
    }
  }
  return { root, parts };
}

const NO_REREADS: ReadonlySet<string> = new Set();

/** `bindings` with the base's names in the base's places, `order`: a name read again keeps its place but where the base's
 *  entries fixed none and this load's fix one, as the entry that fixes it places it (SPEC §3.7); the rest in their order. */
function inBaseOrder(
  bindings: Map<string, Binding>,
  based: ReadonlyMap<string, Binding>,
  order: readonly string[],
): void {
  const all = new Map(bindings);
  bindings.clear();
  for (const key of order) {
    const binding = all.get(key);
    if (!binding || (binding !== based.get(key) && fixesPlace(binding) && !fixesPlace(based.get(key)!))) continue;
    bindings.set(key, binding);
    all.delete(key);
  }
  for (const [key, binding] of all) bindings.set(key, binding);
}

/** `bindings` with those `imported` writes moved ahead of all but the standard library's, the rest in their order. */
function importsFirst(
  bindings: Map<string, Binding>,
  imported: (binding: Binding) => boolean,
  library: (binding: Binding) => boolean,
): void {
  const all = [...bindings];
  const moved = all.filter(([, binding]) => imported(binding));
  if (!moved.length) return;
  const rest = all.filter(([, binding]) => !imported(binding));
  const at = rest.findIndex(([, binding]) => !library(binding));
  bindings.clear();
  for (const [key, binding] of at < 0 ? [...rest, ...moved] : [...rest.slice(0, at), ...moved, ...rest.slice(at)])
    bindings.set(key, binding);
}

/** The root's fields, definitions and contracts the base does not hold, read and judged as the bundle's. */
function ownPart(root: StructValue, base: BaseRead, declarations: Declarations): { bundle: RootPart } {
  const keeps = (binding: Binding): boolean => !base.owns(binding);
  const definitions = only(root.definitions ?? new Map(), keeps);
  const contracts = Object.entries(declarations.contracts).filter(
    ([name]) => !ownEntry(base.declarations.contracts, name),
  );
  return {
    bundle: {
      root: { ...root, fields: only(root.fields, keeps), definitions: definitions.size ? definitions : undefined },
      contracts,
    },
  };
}

/** Reads the load whole, the standard library's part first, and judges it: each step that can change a value, in the
 *  order a load takes them, its undecided disjunctions settled among them, and the size of what it exports (SPEC §3.4,
 *  §11). What only reports is its verification's (`verifyParts`). */
function readWhole(evaluator: Evaluator, parts: Parts, root: StructValue): void {
  // What only the standard library writes is read and judged first, as its own (SPEC §11). A base read its own, and
  // whatever of it the root reaches is read whole already.
  const { library } = parts;
  if (library) {
    evaluator.asLibrary(() => {
      evaluator.thunks.forceWhole(library.root);
      judge(evaluator, library);
    });
  }
  evaluator.thunks.forceWhole(root);
  evaluator.setAside.judge(root);
  judge(evaluator, parts.bundle);
  // What it exports is bounded by its budgets: a load past them is ⊥, and its export, nothing (SPEC §11).
  if (!evaluator.budget.exhausted) evaluator.budget.spendExport(exportSize(parts.bundle.root));
}

/** A load's verification, the standard library's part first: what only reports — reads no one can tell apart, demands
 *  unanswered, shapes nothing uses and fields a read found missing (SPEC §12.2). */
function verifyParts(evaluator: Evaluator, parts: Parts): void {
  const { library } = parts;
  if (library) evaluator.asLibrary(() => report(evaluator, library));
  report(evaluator, parts.bundle);
}

/** The parts of a load: the standard library's, but in a load over a base, and the bundle's own. */
interface Parts {
  library?: RootPart;
  bundle: RootPart;
}

/** What a part of the bundle holds at its root, swept on its own. */
interface RootPart {
  root: StructValue;
  contracts: [string, { shape: Value }][];
}

/** The root's fields, definitions and contracts only the standard library writes, and the rest (SPEC §11). */
function partsOf(
  root: StructValue,
  declarations: Declarations,
  libraryContracts: ReadonlySet<string>,
): { library: RootPart; bundle: RootPart } {
  const part = (inLibrary: boolean): RootPart => {
    const keeps = (binding: Binding): boolean => writtenOnlyInLibrary(binding) === inLibrary;
    const definitions = only(root.definitions ?? new Map(), keeps);
    return {
      root: {
        ...root,
        fields: only(root.fields, keeps),
        definitions: definitions.size ? definitions : undefined,
        annotations: inLibrary ? undefined : root.annotations,
      },
      contracts: Object.entries(declarations.contracts).filter(([name]) => libraryContracts.has(name) === inLibrary),
    };
  };
  return { library: part(true), bundle: part(false) };
}

/** Whether only the standard library writes a field of the root. */
const writtenOnlyInLibrary = (binding: Binding): boolean =>
  writtenInLibrary(binding.expr) && binding.chain.length === 1;

const only = (bindings: Map<string, Binding>, keeps: (binding: Binding) => boolean): Map<string, Binding> =>
  new Map([...bindings].filter(([, binding]) => keeps(binding)));

/** Judges a part of the bundle, read whole: what can change a value — claims on a ring, stray annotations, requirements,
 *  closed shapes' refusals and undecided disjunctions. */
function judge(evaluator: Evaluator, { root }: RootPart): void {
  refuseSelfContainingClaims(evaluator, root);
  refuseStrayAnnotations(evaluator, root);
  applyRequirements(evaluator, root);
  checkClosedness(evaluator, root);
  settleUndecidedDisjunctions(evaluator, root);
}

/** Reports what is wrong in a part of the bundle and changes nothing: ambiguous reads, demands and shapes. */
function report(evaluator: Evaluator, { root, contracts }: RootPart): void {
  const { budget } = evaluator;
  reportAmbiguousReads(evaluator, root);
  if (budget.exhausted) return;
  reportUnansweredDemands(root, (error) => evaluator.say([error]), budget);
  checkShapes(evaluator, root, contracts);
}

/** The host's constants, which `$name` reads and no claim writes, and the device's settings under them (SPEC §10.2, §10.5). */
function bindConstants(constants: Record<string, unknown>, bound: Map<string, Binding>): ReadonlyMap<string, Binding> {
  const handed = new Map(handedOver(constants));
  const hostDevice = handed.get(DEVICE);
  handed.set(DEVICE, () => deviceAtLoad(hostDevice?.()));
  for (const [name, read] of handed) {
    bound.set(name, hostAnswerBinding(name, read, { fields: bound }, { hostConstant: true, path: oracleStep(name) }));
  }
  return bound;
}

function bindDefinitions(evaluator: Evaluator, documents: readonly Document[], scope: Scope, place: Place): void {
  const definitions = documents.flatMap((document, fragmentIndex) =>
    document.entries.flatMap((entry) =>
      entry.kind === "field" && entry.definition ? [{ entry, scope, fragmentIndex }] : [],
    ),
  );
  evaluator.binder.bindRoot(scope.fields, definitions, place);
}

/** The definitions as a unit's size or a contract reads them, apart from the bundle's reading, reading no claim (SPEC §6.2, §10.3). */
function definitionsApart(scope: Scope, { readByContract }: Pick<Scope, "readByContract"> = {}): Scope {
  const fields = new Map<string, Binding>();
  const definitions = new Map<string, Binding>();
  const container = { fields, definitions, parent: scope.parent, ...(readByContract ? { readByContract } : {}) };
  const apart = (s: Scope): Scope => relocated(s, scope.fields, container, { atPlace: false });
  for (const [name, binding] of scope.definitions ?? []) {
    const { place: _place, ...unplaced } = binding;
    const chain = (binding.chain as WrittenOperand[]).map((operand) => ({ ...operand, scope: apart(operand.scope) }));
    definitions.set(name, unreadCopy(unplaced, { scope: chain[0]!.scope, chain }));
  }
  return container;
}

/** `$name: shape`: `name` is an oracle, its contracts across fragments composed and each of `constants` held to its; the library's apart (SPEC §10.3). */
function declareContracts(
  evaluator: Evaluator,
  documents: readonly Document[],
  scope: Scope,
  constants: ReadonlyMap<string, Binding>,
): Set<string> {
  const libraryOwn = new Set<string>();
  // A contract reads definitions, axes and oracles, never a claim, a definition apart from its own value (SPEC §10.3).
  const contractScope = definitionsApart(scope, { readByContract: true });
  const entries = contractEntries(documents);
  const parts = namedContracts(evaluator, entries);
  const written = entries.flatMap((contract) => {
    const { entry, fragmentIndex } = contract;
    const shape = readingContract(evaluator, contract, () => evaluator.evaluate(entry.shape, contractScope));
    if (shape.kind === "bottom") return [];
    const own = parts.get(entry.name) ?? [];
    if (writtenInLibrary(entry) && !own.length) libraryOwn.add(entry.name);
    else libraryOwn.delete(entry.name);
    own.push({ shape, span: evaluator.placedInFragment(entry.span, fragmentIndex) });
    return [{ ...contract, shape }];
  });
  composeContracts(evaluator, parts, contractScope);
  const { contracts } = evaluator.declarations;
  // A constant is held to its contract before any contract reads it whole: one it refuses is ⊥ wherever it is read (SPEC §10.2, §10.3).
  for (const [name, binding] of constants) {
    const contract = ownEntry(contracts, name);
    if (contract) binding.contractCheck = { ...contractCheckFor(name, contract), constant: true };
  }
  for (const { shape, ...contract } of written) {
    readingContract(evaluator, contract, () => evaluator.thunks.forceWhole(shape));
  }
  // What several fragments' contracts compose to is read whole too, as reflection describes it (SPEC §12.3).
  for (const contract of written) {
    const composed = contracts[contract.entry.name];
    if (composed && (composed.parts?.length ?? 0) > 1) {
      readingContract(evaluator, contract, () => evaluator.thunks.forceWhole(composed.shape));
    }
  }
  return libraryOwn;
}

/** A contract as a fragment writes it. */
interface WrittenContract {
  entry: ContractEntry;
  fragmentIndex: number;
}

/** Each oracle `entries` name, with the parts the host declared of it: every contract names its oracle before any is read, so one may read an oracle declared after it (SPEC §3.5). */
function namedContracts(
  evaluator: Evaluator,
  entries: readonly WrittenContract[],
): Map<string, { shape: Value; span: Span }[]> {
  const { contracts } = evaluator.declarations;
  const parts = new Map<string, { shape: Value; span: Span }[]>();
  for (const { entry, fragmentIndex } of entries) {
    if (parts.has(entry.name)) continue;
    const given = ownEntry(contracts, entry.name);
    parts.set(entry.name, given ? [...(given.parts ?? [given])] : []);
    const span = evaluator.placedInFragment(entry.span, fragmentIndex);
    if (!given) defineOwnField(contracts, entry.name, { shape: TOP, span });
  }
  return parts;
}

/** `read`, of `contract`'s text: a contract's shape is a shape, which leaves its literals open (SPEC §10.3). */
function readingContract<T>(evaluator: Evaluator, { entry, fragmentIndex }: WrittenContract, read: () => T): T {
  return evaluator.within(
    {
      ...evaluator.textOf({ fragmentIndex, shape: "open" }),
      path: [declarationStep("$", entry.name)],
      contract: evaluator.placedInFragment(entry.span, fragmentIndex),
    },
    () => evaluator.withinBudgetsOf(entry, read),
  );
}

/** Each fragment's contracts, in load order, each of a name composing with the others (SPEC §2.2, §10.3). */
function contractEntries(documents: readonly Document[]): WrittenContract[] {
  return documents.flatMap((document, fragmentIndex) =>
    document.entries.flatMap((entry) => (entry.kind === "contract" ? [{ entry, fragmentIndex }] : [])),
  );
}

/** Each oracle's contracts, composed into the one its name declares; a name whose every contract is ⊥ is no oracle (SPEC §10.3). */
function composeContracts(
  evaluator: Evaluator,
  parts: ReadonlyMap<string, { shape: Value; span: Span }[]>,
  contractScope: Scope,
): void {
  const { contracts } = evaluator.declarations;
  for (const [name, own] of parts) {
    const [first, ...rest] = own;
    if (!first) {
      delete contracts[name];
      continue;
    }
    const path = [declarationStep("$", name)];
    const shape = rest.reduce((composed, part) => {
      // A conflict between two fragments' contracts is said at the value that introduces it, the later's (SPEC §12.2).
      const later = { span: notedAt(part.shape) ?? part.span, betweenFragments: true };
      return evaluator.meets.meet(composed, part.shape, part.span, { path, later, strict: true });
    }, first.shape);
    defineOwnField(contracts, name, { shape, span: first.span, parts: own, definitions: contractScope.definitions });
  }
}

/** Each fragment's root claims, wrapped under the facet keys it selects, apart from them the root's annotations, and the documents so wrapped. */
function rootEntries(
  evaluator: Evaluator,
  documents: readonly Document[],
  fragmentNames: readonly (string | undefined)[],
  scope: Scope,
  imported: readonly boolean[],
): { claims: RootEntry[]; annotations: RootEntry[]; faceted: Document[] } {
  const facets = new FacetSelector(evaluator);
  const claims: RootEntry[] = [];
  const annotations: RootEntry[] = [];
  // An imported bundle's root annotations describe it, not this bundle (SPEC §2.8).
  const ownAnnotation = (entry: Entry, fragmentIndex: number): boolean =>
    !imported[fragmentIndex] || !isAnnotationEntry(entry);
  const faceted = documents.map((document, fragmentIndex) =>
    evaluator.within(evaluator.textOf({ fragmentIndex }), (): Document => {
      const stamps = facets.stampsSelectedBy(document, fragmentNames[fragmentIndex], fragmentIndex);
      if (!stamps.length) {
        for (const entry of document.entries) {
          if (isDirective(entry) || (entry.kind === "field" && entry.definition)) continue;
          evaluator.binder.refuseShapeMarksOnClaim([entry]);
          if (ownAnnotation(entry, fragmentIndex))
            (isAnnotationEntry(entry) ? annotations : claims).push({ entry, fragmentIndex });
        }
        return document;
      }
      const entries = document.entries.map((entry) => {
        if (isDirective(entry)) return entry;
        if (entry.kind === "field" && entry.definition) {
          evaluator.binder.rewriteDefinition(scope, entry, stamped(entry.value, stamps, wrapAnnotations));
          return entry;
        }
        evaluator.binder.refuseShapeMarksOnClaim([entry]);
        const wrapped = stamped(entry, stamps, wrapClaims);
        if (ownAnnotation(entry, fragmentIndex))
          (isAnnotationEntry(entry) ? annotations : claims).push({ entry: wrapped, fragmentIndex });
        return wrapped;
      });
      return { ...document, entries };
    }),
  );
  return { claims, annotations, faceted };
}

/** The root's claims as their fragments write them, each fragment's in one run. */
function claimsWritten(claims: readonly RootEntry[]): FragmentEntries[] {
  const claimed: { entries: Entry[]; fragmentIndex: number }[] = [];
  for (const { entry, fragmentIndex } of claims) {
    const last = claimed.at(-1);
    if (last?.fragmentIndex === fragmentIndex) last.entries.push(entry);
    else claimed.push({ entries: [entry], fragmentIndex });
  }
  return claimed;
}

function rootValue(scope: Scope, annotations: StructValue["annotations"]): StructValue {
  const { definitions } = scope;
  return {
    kind: "struct",
    fields: scope.fields,
    ...(definitions?.size ? { definitions } : {}),
    role: "claim",
    ...(annotations ? { annotations } : {}),
  };
}
