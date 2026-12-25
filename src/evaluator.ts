import {
  answers,
  answersAsBuilt,
  asData,
  awaitsAnswer,
  heldByClaim,
  holdsBottom,
  isGiven,
  type Saying,
  suppliesItself,
  Taken,
  takeDefault,
} from "./answers.ts";
import { Arithmetic } from "./arithmetic.ts";
import {
  type Document,
  type Entry,
  type Expr,
  type ExprOf,
  type FunctionExpr,
  type Ungrouped,
  ungrouped,
} from "./ast.ts";
import { awaiting } from "./awaiting.ts";
import { Axes } from "./axes.ts";
import { Binder, DESCRIBES_NO_FIELD } from "./binder.ts";
import { Budget } from "./budgets.ts";
import { type CallCycle, callCycles } from "./call-graph.ts";
import { foldName } from "./characters.ts";
import { getOrCreate, ownEntry } from "./collections.ts";
import { Comprehensions } from "./comprehensions.ts";
import { Containment } from "./containment.ts";
import { type ContractCheck, type DeclarationTable, declarationTableOf } from "./declarations.ts";
import { disjunctionOf } from "./defaults.ts";
import {
  type ErrorCode,
  Errors,
  faultFacts,
  IN_SOURCE_TEXT,
  identified,
  ledBy,
  notesBeside,
  placedAt,
  type RelatedNote,
  type TemplateAt,
  type Term,
  type TreadleError,
  withFault,
} from "./errors.ts";
import { facetHasKey, noAxisMessage, stampOf } from "./facets.ts";
import {
  type Binding,
  type Definition,
  HOST_EXPRESSION,
  isBuilding,
  isDefinition,
  isUnfilled,
  type Path,
  pathOf,
  pathTo,
  readyBinding,
  writtenByHost,
  writtenOperands,
} from "./fields.ts";
import { Fold } from "./fold.ts";
import { Folds } from "./folds.ts";
import { Formulas } from "./formulas.ts";
import type { FunctionDeclared } from "./function-paths.ts";
import { contractCheckFor, HostCheck } from "./host-check.ts";
import { HostFunctions } from "./host-functions.ts";
import { refusedByShapes } from "./key-rules.ts";
import { nativeOf } from "./library-natives.ts";
import { Literals } from "./literals.ts";
import { type BuiltInOutcome, mathBuiltIn } from "./math-built-in.ts";
import { Meets } from "./meets.ts";
import { counted, keyText, linksText, quoted, resemblance, stringText } from "./message-text.ts";
import { definitionNamed, fieldNamed } from "./names.ts";
import { wholeValueOf } from "./numbers.ts";
import { Operators, ShortCircuit } from "./operators.ts";
import { parseUnit } from "./parser.ts";
import { isWrittenElsewhere, type Place, Places } from "./place.ts";
import { termOf } from "./placement.ts";
import { LoadMemory, RunMemory } from "./run-memory.ts";
import { isInsideShape, lookup, readAsClaim, readByContract, type Scope, visibleFields } from "./scope.ts";
import { Settling } from "./settling.ts";
import { HOST_FRAGMENT_INDEX, isPlaced, noPlace, placedIn, type Span } from "./source.ts";
import { writtenInLibrary } from "./standard-library.ts";
import { judgeClaimRead, SetAside } from "./sweep.ts";
import { builtInPlace, heldByNoField, holdsOnlyAnnotations, readBase } from "./syntax.ts";
import { Thunks } from "./thunk.ts";
import { UnitTable } from "./unit-table.ts";
import { unitText } from "./unit-text.ts";
import { dimensionOf, dimensionsMessage, measureDimension, sameDimension, unknownUnitMessage } from "./units.ts";
import {
  BOTTOM,
  defaultsOf,
  inRole,
  isClaim,
  isConstraint,
  isHostFunction,
  isKeyed,
  isOpen,
  isTop,
  type KeyedValue,
  listDefinedAs,
  type Role,
  readAs,
  roleOf,
  type ShapeMark,
  type Syntax,
  type Value,
  type ValueOf,
  type WrittenBody,
  writtenBodyOf,
} from "./value.ts";
import { keysText, pathText, valueText } from "./value-text.ts";

/** The kinds of value an error may point to where it is written. */
const PLACED_KINDS: ReadonlySet<Value["kind"]> = new Set([
  "number",
  "quantity",
  "string",
  "boolean",
  "null",
  "instant",
  "tagged",
  "pattern",
  "type",
  "range",
  "measure",
  "conjunction",
  "formula",
]);

/** Each definition's value as a reference reads it, with the value it was made from: one reading, whichever load reads it. */
const DEFINITION_READINGS = new WeakMap<Binding, { of: Value; reference: Value }>();

const lookupCycle = (key: string): string => {
  const named = quoted(key);
  return `${named} could come from an entry still being decided, and deciding that entry reads ${named}`;
};

const generatedOnly = (key: string): string =>
  `${quoted(key)} is not in scope here — what decides a container's fields sees only those written under a literal name`;

const namedFunction = (fn: ValueOf<"function">): string => (fn.name ? quoted(fn.name) : "this function");

/** A host's function no contract declares, which takes as many arguments as a call passes (SPEC §10.2). */
const takesAnyNumber = (fn: ValueOf<"function">): boolean => fn.host !== undefined && fn.answersTo === undefined;

const declaredAt = (fn: ValueOf<"function">): RelatedNote[] | undefined =>
  fn.at ? [{ message: `${namedFunction(fn)} is declared here`, span: fn.at }] : undefined;

/** What the evaluator is reading: where the text is written, the shapes it is in, and the field it is read for. */
export interface ReadingContext {
  /** The fragment whose text is being read: a span it writes is placed there. */
  readonly fragmentIndex: number | undefined;
  /** The fragments of the text being read: this load's, or another's whose value the host handed over. */
  readonly fragmentNames: readonly (string | undefined)[];
  /** The shape the text being read is written in, every operand of an expression in it included (SPEC §3.2). */
  readonly shape: ShapeMark | undefined;
  /** Where the field being evaluated is, which what it binds and what it says are placed at. */
  readonly path: Path;
  /** The contract being read, for which a definition it names is read (SPEC §10.3). */
  readonly contract?: Span;
  /** A field its shapes refuse, read by itself: what it reads of its container is as written, apart from the shapes (SPEC §12.2). */
  readonly apartFromShapes?: boolean;
  /** Where a read of a list's item lands, which names what reading the item finds (SPEC §3.5). */
  readonly landing?: Path;
  /** The container a condition or a source being read decides, which a claim no field holds read there is judged under, and what is said there is said of (SPEC §3.5, §12.2). */
  readonly decidingAt?: Path;
}

/** How an expression is evaluated: as a source a comprehension iterates, or as a literal reading names at `place`. */
interface Evaluating {
  /** A range is iterated, never read as a constraint (SPEC §7.2). */
  iterating?: boolean;
  /** Where the literal is: it reads names in the whole container there (SPEC §3.5). */
  place?: Place | undefined;
  /** A literal no meet reads the fields of: what decides them is not run (SPEC §7.4). */
  undecided?: boolean;
}

const AS_WRITTEN: Evaluating = {};

/** Where a function is applied: at `span`, by `by`, each argument as `written`; `call`, a document's call of it. */
export interface Applying {
  span: Span;
  by: string;
  written: readonly Expr[];
  /** The call written in the document, and the shape it is written in, which its body is read in (SPEC §3.5). */
  call?: { expr: ExprOf<"call">; scope: Scope; shape: ShapeMark | undefined };
  /** The shape the body is read in, where not the call's: a contract function's is the contract's (SPEC §10.3). */
  shape?: ShapeMark;
}

/** The text of a load: each fragment's name and source, by its place in the load, and where each function is declared. */
export interface LoadText {
  fragmentNames: readonly (string | undefined)[];
  /** Where the load has a fragment's source. */
  sources: readonly (string | undefined)[];
  functionDeclared: (fn: FunctionExpr) => FunctionDeclared | undefined;
  /** The innermost template whose text holds a span, which a load reads again in each place that meets it. */
  templateAt: TemplateAt;
}

export interface EvaluatorOptions {
  /** What the load declares: the table its load fills in, or a load's own, which a run or a host's meet reads as it is. */
  declarations?: DeclarationTable;
  budget?: Budget;
  text?: LoadText;
  /** Names a bundle binds that a unit's size may not read: its claims, its oracles and the host's constants (SPEC §6.2). */
  namesOutsideSizes?: ReadonlySet<string>;
  /** What a load and its runs keep in common. */
  loadMemory?: LoadMemory;
  /** A run's oracle answers; a load has none. */
  run?: { answers: Scope };
  /** The bundle's root container, whose fields and definitions are in the bundle's order. */
  bundle?: KeyedValue;
  /** The load this one is built over, whose root bindings it holds as they are. */
  base?: BaseHeld;
  /** Where what it says is said: a run's answers to its load's. */
  errors?: Errors;
}

/** A base as a load built over it holds it: which root bindings are the base's, what the base, or a base under it, read
 *  whole, whether text is the base's, whose fragments are the first of the load's, so what it says is the load's own,
 *  its fields by their paths, and the shapes each composition it made holds. */
export interface BaseHeld {
  owns(binding: Binding): boolean;
  readWhole(value: Value): boolean;
  writes(fragmentNames: readonly (string | undefined)[]): boolean;
  /** The base's field at `path`, in a container of `role`. */
  fieldAt(path: Path, role: Role): Binding | undefined;
  /** The fields of the shapes a composition the base made holds, by its fields. */
  shapesHeldBy(fields: ReadonlyMap<string, Binding>): readonly ReadonlyMap<string, Binding>[] | undefined;
}

/** Whether `expression` selects from a value it writes, `{ … }.name` or `(#d & { … }).name`, landing where it is read. */
function selectsFromLiteral(expression: Expr): boolean {
  const read = ungrouped(expression);
  if (read.kind !== "member" && read.kind !== "index") return false;
  const base = readBase(read);
  return base.kind === "struct" || base.kind === "sequence" || base.kind === "meet";
}

/** The expressions that make vocabulary where they are written in a shape (SPEC §3.2). */
const VOCABULARY_KINDS: ReadonlySet<Expr["kind"]> = new Set([
  "struct",
  "sequence",
  "list",
  "binary",
  "unary",
  "defaultMark",
  "string",
  "number",
  "quantity",
  "boolean",
  "null",
  "interpolation",
  "tagged",
  "axisType",
]);

/** The lazy evaluator: fields forced as they are read, and every kind of expression, each with its collaborator. */
export class Evaluator {
  readonly declarations: DeclarationTable;
  readonly budget: Budget;
  /** Where what it reads says what is wrong, each fault once: the load's, a run's, or a host's question's (SPEC §12.2). */
  errors: Errors;
  /** What a run keeps of what it computes; a load keeps nothing. */
  readonly memory?: RunMemory;
  /** What the load and its runs keep in common. */
  readonly loadMemory: LoadMemory;
  /** The load this one is built over, where it is built over one. */
  readonly base: BaseHeld | undefined;

  readonly arithmetic: Arithmetic;
  readonly places: Places;
  readonly thunks: Thunks;
  readonly containment: Containment;
  readonly formulas: Formulas;
  /** Whether it has read an oracle, answered or not. */
  readsOracles = false;
  readonly comprehensions: Comprehensions;
  readonly binder: Binder;
  readonly contracts: HostCheck;
  readonly units: UnitTable;
  readonly axes: Axes;
  readonly fold: Fold;
  readonly settling: Settling;
  readonly meets: Meets;
  readonly setAside: SetAside;
  readonly literals: Literals;
  readonly operators: Operators;
  readonly folds: Folds;
  readonly hostFunctions: HostFunctions;

  private readonly runAnswers?: Scope;
  readonly fragmentNames: readonly (string | undefined)[];
  private readonly fragmentSources: readonly (string | undefined)[];
  private readonly functionDeclared?: (fn: FunctionExpr) => FunctionDeclared | undefined;
  private readonly templateAt?: TemplateAt;
  private readonly namesOutsideSizes?: ReadonlySet<string>;
  /** Each span of a tree as placed, so that what reads one text twice holds one span: a run's, its load's. */
  private readonly placedSpans: WeakMap<Span, Span>;
  private context: ReadingContext;
  private depth = 0;
  /** The bodies of the functions being applied: a function is its declaration, wherever it is read (SPEC §7.1). */
  private readonly bodiesApplying = new Set<Expr>();
  private readonly unknownNames = new WeakMap<Expr, string>();
  /** The errors that refuse a read a contract does not name, which a call's body is judged by at load. */
  private readonly unnamedReads = new WeakSet<TreadleError>();
  private unnamedReadsMade = 0;
  /** The claims no field holds, each judged once, where it is first read. */
  private readonly judgedAtRead = new WeakSet<KeyedValue>();
  /** The claims a call's body builds where it is written: no field holds one until a field takes it. */
  private readonly builtByCalls = new WeakSet<KeyedValue>();
  /** What claims took of what their shapes give, by the value given (SPEC §3.4). */
  private readonly taken = new Taken();

  constructor(options: EvaluatorOptions = {}) {
    this.declarations = options.declarations ?? declarationTableOf({});
    this.budget = options.budget ?? new Budget();
    this.fragmentNames = options.text?.fragmentNames ?? [];
    this.fragmentSources = options.text?.sources ?? [];
    this.functionDeclared = options.text?.functionDeclared;
    this.namesOutsideSizes = options.namesOutsideSizes;
    this.templateAt = options.text?.templateAt;
    this.errors = options.errors ?? new Errors();
    // Every key a reading may come to say, from the start: each context entered has one form.
    this.context = {
      fragmentIndex: undefined,
      fragmentNames: this.fragmentNames,
      shape: undefined,
      path: [],
      contract: undefined,
      apartFromShapes: undefined,
      landing: undefined,
      decidingAt: undefined,
    };
    this.loadMemory = options.loadMemory ?? new LoadMemory();
    this.base = options.base;
    this.placedSpans = this.loadMemory.placedSpans;
    if (options.run) {
      this.runAnswers = options.run.answers;
      this.memory = new RunMemory(this.loadMemory, () => this.errors.offered, this.budget);
    }
    this.arithmetic = new Arithmetic(this.declarations, this.budget, (code, message, span, values) =>
      this.fail(code, message, span, undefined, values),
    );
    this.places = new Places(this);
    this.thunks = new Thunks(this, options.bundle);
    this.containment = new Containment(this);
    this.formulas = new Formulas(this);
    this.comprehensions = new Comprehensions(this);
    this.binder = new Binder(this);
    this.contracts = new HostCheck(this);
    this.units = new UnitTable(this);
    this.axes = new Axes(this);
    this.fold = new Fold(this);
    this.settling = new Settling(this);
    this.meets = new Meets(this);
    this.setAside = new SetAside(this);
    this.literals = new Literals(this);
    this.operators = new Operators(this);
    this.folds = new Folds(this);
    this.hostFunctions = new HostFunctions(this);
  }

  /** Says `message` at `span`, of the field being read or the container being decided, and is ⊥; nothing once a budget is spent. One in a source text, or at no place, is of no field; `values`, what disagrees, are its terms beside where it is said, or `terms` where given (SPEC §12.2). */
  fail(
    code: ErrorCode,
    message: string,
    span: Span,
    related?: readonly RelatedNote[],
    values?: readonly Value[],
    terms?: readonly Term[],
  ): Value {
    const error = this.errorOf(code, message, span, related, values);
    if (error && terms) withFault(error, { terms });
    if (error) this.say([error]);
    return BOTTOM;
  }

  /** What `fail` says; none once a budget is spent. */
  private errorOf(
    code: ErrorCode,
    message: string,
    span: Span,
    related?: readonly RelatedNote[],
    values?: readonly Value[],
  ): TreadleError | undefined {
    if (this.budget.exhausted) return undefined;
    const at = this.placed(span);
    const notes = related?.map((n) => ({ ...n, span: this.placed(n.span) }));
    const field = isPlaced(at) && !IN_SOURCE_TEXT.has(code) ? { path: pathText(this.readFor, { whole: true }) } : {};
    const error = { code, ...field, message, span: at, ...notesBeside(at, notes) };
    const places = [at, ...(notes ?? []).map((note) => note.span)].map((place) => ({ at: place }));
    if (values) withFault(error, { terms: [...places, ...values.map(termOf)] });
    return error;
  }

  /** Says what a computation found, each fault once, fixed as it is made (SPEC §12.2). */
  say(errors: readonly TreadleError[]): void {
    for (const error of errors) this.errors.say(this.identified(error));
  }

  /** `error` as the fault it is, where the field being computed reads another's text (SPEC §3.5, §12.2). */
  private identified(error: TreadleError): TreadleError {
    if (error.path !== undefined && !faultFacts(error).identity) {
      const read = this.thunks.readFrom(error.path);
      if (read) withFault(error, read);
    }
    return identified(error, this.templateAt);
  }

  /** What `body` gives, what it says said to `errors` instead. */
  saying<T>(errors: Errors, body: () => T): T {
    const outer = this.errors;
    this.errors = errors;
    try {
      return body();
    } finally {
      this.errors = outer;
    }
  }

  /** Whether this evaluator reads a run, whose oracles are answered. */
  get atRun(): boolean {
    return this.runAnswers !== undefined;
  }

  /** `span`, from the text being read, placed in its fragment: another load's, by its name alone. */
  placed(span: Span): Span {
    const { fragmentIndex: at, fragmentNames } = this.context;
    if (at === undefined) return span;
    if (this.readingAnotherLoad) return placedIn(span, HOST_FRAGMENT_INDEX, fragmentNames[at]);
    const known = this.placedSpans.get(span);
    if (known?.fragmentIndex === at) return known;
    const placed = placedIn(span, at, this.fragmentNames[at]);
    if (placed !== span) this.placedSpans.set(span, placed);
    return placed;
  }

  /** The text an expression of the fragment being read is written as, where the load has its source. */
  sourceOf(expression: Expr): string | undefined {
    const at = this.context.fragmentIndex;
    if (this.readingAnotherLoad || at === undefined) return undefined;
    return this.fragmentSources[at]?.slice(expression.span.start, expression.span.end);
  }

  /** `span`, from the text of the fragment at `fragmentIndex`, placed there. */
  placedInFragment(span: Span, fragmentIndex: number): Span {
    return placedIn(span, fragmentIndex, this.fragmentNames[fragmentIndex]);
  }

  /** Where the text being read is written, in `shape`, for what reads it later. */
  syntax(shape?: ShapeMark): Syntax {
    const { fragmentIndex, fragmentNames, decidingAt } = this.context;
    return { fragmentIndex, fragmentNames, ...(shape ? { shape } : {}), ...(decidingAt ? { decidingAt } : {}) };
  }

  /** Whether the text being read is another load's, whose value the host handed over (SPEC §12.6): a base's is this load's. */
  private get readingAnotherLoad(): boolean {
    const { fragmentNames } = this.context;
    return fragmentNames !== this.fragmentNames && this.base?.writes(fragmentNames) !== true;
  }

  /** What is being read: where its text is written, and the field it is read for. */
  get reading(): ReadingContext {
    return this.context;
  }

  /** The field what is read now is read for, or the container whose fields it decides: what is said now is about it (SPEC §12.2). */
  private get readFor(): Path {
    return this.context.decidingAt ?? this.context.path;
  }

  /** `body`, reading as `where` says and otherwise as before: the one place the reading context is entered and left. */
  within<T>(where: Partial<ReadingContext>, body: () => T): T {
    const outer = this.context;
    this.context = { ...outer, ...where };
    try {
      return body();
    } finally {
      this.context = outer;
    }
  }

  /** The reading context of a field's own text: where it is written, the field's path, and the container deciding it. */
  fieldText(field: Binding): Partial<ReadingContext> {
    const { span, shape, decidingAt } = field;
    return {
      fragmentIndex: span.fragmentIndex,
      fragmentNames: this.fragmentNames,
      shape,
      path: pathOf(field),
      decidingAt,
    };
  }

  /** The reading context of text written where `syntax` says: this load's, unless it names another's fragments. */
  textOf(syntax: Syntax): Partial<ReadingContext> {
    return {
      fragmentIndex: syntax.fragmentIndex,
      fragmentNames: syntax.fragmentNames ?? this.fragmentNames,
      shape: syntax.shape,
      ...(syntax.decidingAt ? { decidingAt: syntax.decidingAt } : {}),
    };
  }

  /** `read`, the load's own reading of `text`: as the standard library's, where it wrote it (SPEC §11). */
  withinBudgetsOf<T>(text: Expr | Entry, read: () => T): T {
    return writtenInLibrary(text) ? this.asLibrary(read) : read();
  }

  /** `read`, the load's own reading of the standard library: under the default budgets, from no depth (SPEC §11). */
  asLibrary<T>(read: () => T): T {
    const depth = this.depth;
    this.depth = 0;
    try {
      return this.budget.asLibrary(read);
    } finally {
      this.depth = depth;
    }
  }

  /** `body`, at the cost of a step and a level; past either budget, `tooDeep` (SPEC §11). */
  charged<T>(tooDeep: T, body: () => T): T {
    if (!this.charge()) return tooDeep;
    try {
      return body();
    } finally {
      this.depth--;
    }
  }

  /** Spends a step and a level; past either budget, false, and no level spent (SPEC §11). */
  private charge(): boolean {
    return this.budget.spendStep() && this.deeper();
  }

  /** Goes a level deeper; past the depth budget, false, and no level spent (SPEC §11). */
  private deeper(): boolean {
    if (this.budget.allowsDepth(++this.depth)) return true;
    this.depth--;
    return false;
  }

  /** `body`, a level deeper; past the depth budget, `tooDeep` (SPEC §11). */
  withinDepth<T>(tooDeep: T, body: () => T): T {
    if (!this.deeper()) return tooDeep;
    try {
      return body();
    } finally {
      this.depth--;
    }
  }

  /** `expression`'s value in `scope`. */
  evaluate(written: Expr, scope: Scope, how: Evaluating = AS_WRITTEN): Value {
    if (!this.charge()) return BOTTOM;
    const expression = ungrouped(written);
    try {
      const value = this.writtenAt(this.evaluateExpression(expression, scope, how), expression);
      return this.context.shape !== undefined && VOCABULARY_KINDS.has(expression.kind)
        ? inRole(value, "vocabulary")
        : value;
    } finally {
      this.depth--;
    }
  }

  /** `expression` as an operand reads it: its default taken, and read at a run where that is a formula (SPEC §3.4, §10.4). */
  operand(expression: Expr, scope: Scope, how: Evaluating = AS_WRITTEN): Value {
    const value = this.evaluate(expression, scope, how);
    const taken = this.defaultOf(value);
    return taken === value ? taken : this.formulas.read(taken, "default", expression.span);
  }

  /** `value` read for a value: a disjunction's default, its arms read first, ⊥ where one holds a ⊥ (SPEC §3.4, §12.2). */
  defaultOf(value: Value): Value {
    if (value.kind === "disjunction") this.thunks.readArms(value, () => false);
    return takeDefault(value, (error) => this.say([error]));
  }

  /** `value`, placed where `expression` is written, where it is no container and has no place of its own; a container a meet makes, noted there. */
  private writtenAt(value: Value, expression: Ungrouped): Value {
    const stamp = expression.kind === "reference" ? stampOf(expression) : undefined;
    // The definition a faceted fragment's described claim is written against is that fragment's text (SPEC §6.3).
    if (stamp && isKeyed(value)) {
      return { ...value, stamps: [...(value.stamps ?? []), stamp], at: this.placed(expression.span) };
    }
    if (value.at !== undefined) return value;
    if (PLACED_KINDS.has(value.kind)) return { ...value, at: this.placed(expression.span) };
    const made = expression.kind === "meet" && (isKeyed(value) || value.kind === "list");
    return made ? { ...value, metAt: this.placed(expression.span) } : value;
  }

  private evaluateExpression(
    expression: Ungrouped,
    scope: Scope,
    { iterating = false, place, undecided }: Evaluating,
  ): Value {
    switch (expression.kind) {
      case "number":
        return this.literals.number(expression);
      case "quantity":
        return this.literals.quantity(expression);
      case "string":
        return { kind: "string", value: expression.value };
      case "boolean":
        return { kind: "boolean", value: expression.value };
      case "null":
        return { kind: "null" };
      case "error":
        return BOTTOM;

      case "reference":
        return this.reference(expression, scope);
      case "oracle":
        return this.oracle(expression, scope);
      case "builtIn": {
        const builtIn = mathBuiltIn(expression.name);
        if (!builtIn) {
          return this.fail("unknown-name", `${quoted(expression.name)} is not a built-in function`, expression.span);
        }
        return { ...builtIn, at: this.placed(expression.span) };
      }
      case "interpolation":
        return this.literals.interpolation(expression, scope);
      case "struct":
      case "sequence": {
        if (holdsOnlyAnnotations(expression)) return this.fail("type-mismatch", DESCRIBES_NO_FIELD, expression.span);
        return this.binder.literal(expression, scope, { place, shape: this.context.shape, undecided });
      }
      case "tagged":
        return this.literals.tagged(expression, scope);
      case "list":
        return this.literals.list(expression, scope, place);
      case "each":
        return BOTTOM;
      case "axisType": {
        if (ownEntry(this.declarations.facets, expression.name) !== undefined) {
          return this.fail(
            "type-mismatch",
            `${quoted(`~${expression.name}`)} is a facet, and no type — map its keys instead, as ${quoted(`{ (~${expression.name}): T }`)}`,
            expression.span,
          );
        }
        if (!this.axes.isMeasure(expression.name)) {
          return this.fail("unknown-axis", noAxisMessage(expression.name), expression.span);
        }
        return { kind: "measure", name: expression.name };
      }

      case "function":
        return this.functionValue(expression, scope);
      case "member":
        return this.member(expression, scope);
      case "index":
        return this.index(expression, scope);
      case "call":
        return this.call(expression, scope);
      case "conditional":
        return this.operators.conditional(expression, scope);
      case "range":
        return this.operators.range(expression, scope, { iterating });
      case "unary":
        return this.operators.unary(expression, scope);
      case "defaultMark":
        // `*` marks a disjunction's arm; elsewhere it marks nothing (SPEC §3.4).
        return this.evaluate(expression.operand, scope);
      case "binary":
        return this.operators.binary(expression, scope);
      case "meet":
        return this.fold.conjunction(expression, scope, place, { undecided });
      case "disjunction":
        return this.meets.disjunction(expression, scope, place);
    }
  }

  private reference(reference: ExprOf<"reference">, scope: Scope): Value {
    if (reference.definition) return this.definitionReference(reference, scope);
    const key = reference.name;
    const field = fieldNamed(scope, key);
    // A name the reading's own container may still give is its own, whatever another contribution writes (SPEC §3.5).
    if (!field || (isWrittenElsewhere(field) && this.comprehensions.closesCycle(scope, key))) {
      return this.unresolved(reference, scope);
    }
    const frame = frameHolding(scope, key, field);
    if (this.undecidedCouldGive(scope, key, frame)) return BOTTOM;
    const replaced = frame && this.replacedRead(frame, key, field, reference.span);
    if (replaced) return replaced;
    // A field its claim's shapes refuse is ⊥ where it is read, said where it is written; read in its own value, it is its own (SPEC §3.3, §12.2).
    if (
      !isBuilding(field) &&
      !this.context.apartFromShapes &&
      this.settling.refuses(frame ? visibleFields(frame) : NO_FIELDS, key)
    ) {
      return BOTTOM;
    }
    const forced = this.thunks.force(field, reference.span);
    const read = this.foundInClaim(scope, key, field) ? this.readInClaim(field, forced) : forced;
    const value = this.formulas.read(this.containment.readPast(read), { via: key }, reference.span);
    if (this.formulas.waits(value)) return value;
    const container = frame && (frame.place?.read() ?? this.settling.claimOf(visibleFields(frame)));
    return this.fieldRead(container, key, value, scope);
  }

  /** `field`, found at `key` in `frame`, a claim's container an edit replaced, as the claim's own text reads it: in the replacement; where that is no container, the claim read by itself, a name only a shape gives ⊥ with nothing said; none where no edit replaced it, or where a shape's text reads it, which reads the claim it lands in (SPEC §9, §12.2). */
  private replacedRead(frame: Scope, key: string, field: Binding, span: Span): Value | undefined {
    const { fields, writtenAs } = frame;
    const editedBy = !writtenAs && this.settling.claimOf(fields) && this.places.replacedBy(fields);
    if (!editedBy || isBuilding(editedBy)) return undefined;
    const replacement = this.thunks.force(editedBy);
    if (!isKeyed(replacement))
      return writtenOperands(field).some(({ shape }) => shape === undefined) ? undefined : BOTTOM;
    const replaced = replacement.fields.get(key);
    if (replaced === field) return undefined;
    return replaced ? this.thunks.force(replaced, span) : BOTTOM;
  }

  /** `$name`: what the host answers, at load or at this run; at load, a formula where only a contract declares it (SPEC §10.2). */
  private oracle(read: ExprOf<"oracle">, scope: Scope): Value {
    const { name, span } = read;
    this.readsOracles = true;
    const written = quoted(`$${name}`);
    if (this.axes.declaring) {
      return this.fail(
        "unknown-name",
        `${written} is not in scope in a unit's size — a size reads units and definitions only`,
        span,
      );
    }
    const field = this.loadMemory.constants.get(name) ?? this.answerFor(name);
    if (field) {
      const value = this.containment.readPast(this.thunks.force(field, span));
      return this.formulas.read(value, { via: `$${name}` }, span);
    }
    const contract = ownEntry(this.declarations.contracts, name);
    if (contract && !this.runAnswers) return this.formulas.of(read, scope, contractCheckFor(name, contract));
    const message = contract
      ? `${written} is an oracle, and this run did not answer it`
      : `${written} is not answered — no contract declares it, and the host hands nothing over for it`;
    return this.fail(
      "unknown-name",
      getOrCreate(this.unknownNames, read, () => message),
      span,
    );
  }

  /** `#name`: the definition's shape with its name, the same at every reference (SPEC §4.4, §4.5). */
  private definitionReference(written: ExprOf<"reference">, scope: Scope): Value {
    return this.readDefinition(written.name, scope, written.span) ?? this.unresolved(written, scope);
  }

  /** The definition `name` names in `scope`, read at `span` as `#name` reads it; none where none is in scope (SPEC §4.4, §4.5). */
  readDefinition(name: string, scope: Scope, span: Span): Value | undefined {
    const field = definitionNamed(scope, name);
    return field && this.referenceTo(field, name, span);
  }

  /** `field`, the definition `name` names, read at `span` as `#name` reads it: its shape, a value of its own with the definition as its provenance, so an alias's reading is not its target's (SPEC §4.4, §4.5, §12.3). */
  referenceTo(field: Binding, name: string, span: Span): Value {
    const value = this.formulas.read(this.thunks.force(field), { via: name }, span);
    if (field.definition && value.kind === "list") listDefinedAs(value, name);
    if (this.formulas.waits(value) || !isDefinition(field)) return value;
    if (!isTop(value) && value.at === undefined && PLACED_KINDS.has(value.kind)) {
      return this.placedRead(value, field, span);
    }
    const known = DEFINITION_READINGS.get(field);
    if (known?.of === value) return known.reference;
    const declares = value.kind === "type" && field.declares?.kind === "struct" ? field.declares : undefined;
    const reference = readAs(
      isTop(value)
        ? { kind: "type", name: "top", provenance: [field], ...(declares ? { declares } : {}) }
        : isKeyed(value)
          ? named(value, field)
          : ({ ...value } as Value),
      field,
    );
    if (reference.kind === "list") listDefinedAs(reference, name);
    DEFINITION_READINGS.set(field, { of: value, reference });
    return reference;
  }

  /** A definition's value with no place of its own, placed where a reference reads it as any value written there is, and that definition, as its provenance (SPEC §4.5): met from more than one entry, it is no value any one of them wrote. */
  private placedRead(value: Value, definition: Definition, span: Span): Value {
    return readAs({ ...value, at: this.placed(span) } as Value, definition);
  }

  /** The run's answer an oracle's name reads, if a run answers it. */
  answerFor(name: string): Binding | undefined {
    const answer = this.runAnswers ? lookup(this.runAnswers, name) : undefined;
    if (answer) this.memory?.readsTheRun();
    return answer;
  }

  /** A claim's field, read as `value`, as the read sees it: what the shapes of a field it leaves out give is the claim's, unless it would hold itself (SPEC §3.2, §3.4). */
  private readInClaim(field: Binding, value: Value): Value {
    if (!isUnfilled(field)) return value;
    this.thunks.forceWhole(value);
    const taken = this.takenByClaim(value);
    const read = (unread: Binding): Value => this.thunks.force(unread);
    return isGiven(taken) && !suppliesItself(taken, read) ? heldByClaim(taken) : value;
  }

  /** What a claim takes of `given`, what its shapes give it, saying what it finds where `saying` says (SPEC §3.4). */
  takenByClaim(given: Value, saying?: Saying): Value {
    return this.taken.of(given, { ...(saying ? { saying } : {}), agree: this.agreeing, budget: this.budget });
  }

  /** Whether a claim's arms agree on its data, as a claim takes what its shapes give. */
  private readonly agreeing = (data: readonly Value[]): boolean => this.agreeOnData(data);

  /** Whether a claim's arms agree on its data, which leaves nothing to choose (SPEC §3.4). */
  agreeOnData(arms: readonly Value[]): boolean {
    const read = this.atRun ? (formula: ValueOf<"formula">) => this.formulas.valueAtRun(formula) : undefined;
    const data = disjunctionOf(arms.map((arm) => ({ value: asData(arm, read) })));
    return this.meets.mergedAgain(data).kind !== "disjunction";
  }

  /** Whether a lookup of `key` found `field` in a claim's container, as what the claim writes reads it. */
  private foundInClaim(scope: Scope, key: string, field: Binding): boolean {
    const container = frameHolding(scope, key, field)?.place?.read();
    return isKeyed(container) && container.role === "claim";
  }

  /** `value`, the field `key` of `container` as a read takes it: a claim's choice its arms leave nothing to choose in is the
   *  first of them, as the load settles it; ⊥ where the claim leaves the field missing (SPEC §3.4, §3.5). */
  private fieldRead(container: Value | undefined, key: string, value: Value, scope: Scope): Value {
    const read = this.chosenAsRead(value);
    return this.leavesMissing(container, key, read, scope) ? BOTTOM : read;
  }

  /** `value`, or where it is a disjunction with no default whose arms are claims, built whole and answering every demand,
   *  that agree on their data, the first of them (SPEC §3.4). */
  private chosenAsRead(value: Value): Value {
    if (value.kind !== "disjunction" || defaultsOf(value).length || holdsBottom(value)) return value;
    const arms = value.arms.map((arm) => arm.value);
    if (!arms.every((arm) => isClaim(arm) && answersAsBuilt(arm))) return value;
    return this.agreeOnData(arms) ? arms[0]! : value;
  }

  /** Whether `value`, read outside a shape, is the field `key` the claim `container` leaves missing (SPEC §3.5). */
  private leavesMissing(
    container: Value | undefined,
    key: string,
    value: Value,
    scope: Scope,
  ): container is KeyedValue {
    return (
      isKeyed(container) &&
      container.role === "claim" &&
      container.required?.has(key) === true &&
      awaitsAnswer(value) &&
      !isInsideShape(scope)
    );
  }

  /** Whether a generator a ⊥ source or guard left undecided could give `key` in a container `scope` reads inside `holding`: a name read there is ⊥, with nothing more said (SPEC §12.2). */
  private undecidedCouldGive(scope: Scope, key: string, holding: Scope | undefined): boolean {
    for (let frame: Scope | undefined = scope; frame && frame !== holding; frame = frame.parent) {
      if (!frame.writtenOnly && this.comprehensions.undecidableGives(visibleFields(frame), key)) return true;
    }
    return false;
  }

  private unresolved(written: ExprOf<"reference">, scope: Scope): Value {
    if (written.definition) {
      const named = quoted(`#${written.name}`);
      return this.fail(
        "unknown-name",
        getOrCreate(this.unknownNames, written, () => `${named} is not in scope`),
        written.span,
      );
    }
    const key = written.name;
    const comprehensions = this.comprehensions;
    if (comprehensions.closesCycle(scope, key)) return this.fail("reference-cycle", lookupCycle(key), written.span);
    if (this.undecidedCouldGive(scope, key, undefined)) return BOTTOM;
    for (let frame: Scope | undefined = scope; frame; frame = frame.parent) {
      if (frame.writtenOnly && (visibleFields(frame).get(key) ?? frame.fields.get(key))?.generated) {
        return this.fail("unknown-name", generatedOnly(key), written.span);
      }
    }
    // One fault at its reference, said in the words of the first reading however many readings reach it (SPEC §12.2).
    const message = getOrCreate(this.unknownNames, written, () => {
      const name = quoted(key);
      if (this.axes.declaring && this.namesOutsideSizes?.has(key)) {
        return `${name} is not in scope in a unit's size — a size reads units and definitions only`;
      }
      // A contract's text, its functions' bodies and the definitions it reads too, reads no claim (SPEC §10.3).
      if ((this.context.shape === "open" || readByContract(scope)) && this.namesOutsideSizes?.has(key)) {
        return `${name} is not in scope — a contract reads definitions, axes and oracles only`;
      }
      if (comprehensions.givesLater(scope, key)) return generatedOnly(key);
      return `${name} is not in scope${resemblance(key)}`;
    });
    // A definition's read refused for the contract that reads it points at the contract (SPEC §10.3, §12.2).
    const { contract: reader, shape } = this.context;
    const notes =
      reader && shape !== "open" && readByContract(scope) ? [{ message: "the contract", span: reader }] : [];
    return this.fail("unknown-name", message, written.span, notes);
  }

  private functionValue(declared: ExprOf<"function">, scope: Scope): Value {
    const native = nativeOf(declared);
    const fn: Value = {
      kind: "function",
      name: this.functionPath(declared),
      parameters: declared.parameters,
      applies: { body: declared.body, scope, syntax: this.syntax(), ...(native ? { native } : {}) },
      at: this.placed(declared.span),
      ...(this.context.shape !== undefined ? { shaped: true as const } : {}),
    };
    this.memory?.madeAtRun(fn);
    return fn;
  }

  /** The path that declares `fn`, as a message names it: `math.abs`, `#d.g`; its own name in another load's text. */
  private functionPath(fn: FunctionExpr): string {
    const declared = this.functionDeclared?.(fn);
    return declared ? pathText(declared.path) : fn.name;
  }

  /** Each cycle of calls by name the documents write, refused whether or not anything calls it (SPEC §7.1). */
  refuseCallCycles(documents: readonly Document[]): void {
    const declared = this.functionDeclared ?? (() => undefined);
    for (const cycle of callCycles(documents, { declared, budget: this.budget })) this.refuseRecursion(cycle);
  }

  /** A cycle of calls, said of its function declared first, at its call into the cycle; a call of each of its functions is ⊥ (SPEC §7.1). */
  private refuseRecursion({ functions, opening }: CallCycle): void {
    for (const definition of functions) this.loadMemory.recursiveBodies.add(definition.body);
    const [head, ...through] = functions.map((f) => quoted(this.functionPath(f)));
    const first = functions[0]!;
    const declared = this.functionDeclared?.(first);
    const fragment = declared?.fragmentIndex ?? 0;
    this.within({ path: declared?.path ?? [] }, () =>
      this.fail(
        "recursion",
        `${head} calls itself${through.length ? ` through ${linksText(through)}` : ""}`,
        this.placedInFragment(opening.span, fragment),
        [{ message: `${head} is declared here`, span: this.placedInFragment(first.span, fragment) }],
      ),
    );
  }

  /** `~name.key`, the axis's key: a unit of a measure's dimension, or a facet's key; `~name._`, any key of the axis (SPEC §6.1). */
  private axisKey(name: string, key: string, span: Span): Value {
    const facet = ownEntry(this.declarations.facets, name);
    if (facet === undefined && !this.axes.isMeasure(name)) return this.fail("unknown-axis", noAxisMessage(name), span);
    if (key === "_") return { kind: "keys", axis: name };
    const role = this.context.shape !== undefined ? ({ role: "vocabulary" } as const) : {};
    if (facet !== undefined) {
      if (facetHasKey(facet, key, this.budget)) return { kind: "key", axis: name, key, ...role };
      return this.fail("unknown-axis", `${quoted(`~${name}`)} has no key ${quoted(keyText(key))}`, span);
    }
    const { units } = this.declarations;
    const terms = parseUnit(key);
    if (!terms) return this.fail("unknown-unit", unknownUnitMessage(key), span);
    const dimension = dimensionOf(terms, units);
    if (typeof dimension === "string") return this.fail("unknown-unit", unknownUnitMessage(dimension), span);
    const wanted = measureDimension(units, name);
    if (!sameDimension(dimension, wanted)) {
      return this.fail(
        "unit-mismatch",
        dimensionsMessage(quoted(keyText(key)), [dimension, wanted], quoted(`~${name}`)),
        span,
      );
    }
    return { kind: "key", axis: name, key: unitText(terms), terms, ...role };
  }

  private member(member: ExprOf<"member">, scope: Scope): Value {
    const written = ungrouped(member.base);
    if (written.kind === "axisType") return this.axisKey(written.name, member.name, member.span);
    const base = this.readPast(member.base, this.operand(member.base, scope));
    if (base.kind === "bottom") return BOTTOM;
    if (this.formulas.waits(base)) return this.readOfFormula(base, member.name, member, scope);
    if (isConstraint(base) && isInsideShape(scope)) return readOfOpen(member.base, base);
    this.judgeHeldByNoField(base, member.base, member.span);
    if (isKeyed(base)) return this.readKey(base, member.name, `.${keyText(member.name)}`, member, scope);
    const held = base.kind === "disjunction" ? "a disjunction with no default" : valueText(base);
    return this.fail("unknown-name", `${held} has no field ${quoted(keyText(member.name))}`, member.span);
  }

  /** `expression`, reading `key` of a formula: a formula too, under what its contract asks of `key` (SPEC §10.3, §10.4). */
  private readOfFormula(
    base: Value,
    key: string | number | undefined,
    expression: Expr,
    scope: Scope,
    index?: Value,
  ): Value {
    const check = answersToOf(base);
    // A read the contract's shape makes impossible fails at every run: ⊥ at load (SPEC §10.3).
    const part = check && takeDefault(check.shape);
    if (part?.kind === "bottom") return BOTTOM;
    if (part && !admitsRead(part, index ?? key)) {
      return index === undefined
        ? this.fail("unknown-name", `${valueText(part)} has no field ${quoted(keyText(String(key)))}`, expression.span)
        : this.fail("type-mismatch", unreadableBy(part, index), expression.span);
    }
    if (key === undefined || !check) return this.formulas.of(expression, scope);
    const read = this.readUnder(check, key);
    if (read === "unnamed") return this.unnamedRead(check, key, expression.span);
    return this.formulas.of(expression, scope, read);
  }

  /** A read of `key` a contract under `check` does not name: ⊥ at load (SPEC §10.3). */
  private unnamedRead(check: ContractCheck, key: string | number, span: Span): Value {
    const error = this.errorOf("unknown-name", notNamedByContract(check, key), span);
    if (error) {
      this.unnamedReads.add(error);
      this.unnamedReadsMade++;
      this.say([error]);
    }
    return BOTTOM;
  }

  /** What a read of `key` from a value under `check` answers to; `"unnamed"`, where it names no `key` (SPEC §10.3). */
  private readUnder(check: ContractCheck, key: string | number): ContractCheck | "unnamed" | undefined {
    const part = takeDefault(check.shape);
    let asked: Value | undefined;
    if (isKeyed(part)) {
      if (typeof key !== "string") return undefined;
      asked = this.meets.requirementOf(part, key);
      if (asked === undefined) return "unnamed";
    } else if (part.kind === "list" && typeof key === "number") {
      asked = part.items[key] ?? part.tail;
    }
    return asked && { ...check, shape: asked, path: pathTo(check.path, key) };
  }

  /** `value`, which `written` gives, read at `readAt`: a claim no field holds judged there — by key, through a member, passed to a function, or iterated (SPEC §3.5). */
  judgeHeldByNoField(value: Value, written: Expr, readAt: Span): void {
    if (!isClaim(value)) return;
    const called = readBase(written).kind === "call" && this.builtByCalls.has(value);
    if (called || heldByNoField(written)) this.judgeAtRead(value, this.placed(readAt));
  }

  /** A claim no field holds, read where it is made — by a member, an iteration, a sum or a fold — judged there once, under the reading's path (SPEC §3.5, §12.2). */
  judgeAtRead(claim: KeyedValue, readAt: Span): void {
    if (this.judgedAtRead.has(claim)) return;
    this.judgedAtRead.add(claim);
    judgeClaimRead(this, claim, this.readFor, readAt);
  }

  /** `value`, which `written` gives and a read reaches past, or ⊥ where a ring of claims holds it; a container built where it is read holds no other field (SPEC §3.2). */
  readPast(written: Expr, value: Value): Value {
    return builtInPlace(written) ? value : this.containment.readPast(value);
  }

  /** `list`'s item at `index`, read where the read lands: what reading it finds is named there (SPEC §3.5). */
  private itemRead(list: ValueOf<"list">, index: number): Value {
    return this.within({ landing: this.context.path }, () => this.contracts.listItem(list, index));
  }

  /** The field `key` of `base`, read as `shown` is written: `.name`, `["name"]`. */
  private readKey(base: KeyedValue, key: string, shown: string, expression: Expr, scope: Scope): Value {
    if (this.comprehensions.mayGive(base.fields, key)) {
      return this.fail("reference-cycle", lookupCycle(key), expression.span);
    }
    const field = base.fields.get(key);
    const check = this.contracts.checkOf(base);
    // A document reads only what a contract names, whatever the host's answer holds (SPEC §10.3).
    if (check && (!field || writtenByHost(field)) && this.readUnder(check, key) === "unnamed") {
      return this.unnamedRead(check, key, expression.span);
    }
    if (!field) {
      if (this.comprehensions.undecidableGives(base.fields, key)) return BOTTOM;
      return this.fail("unknown-name", `${keysText(base)} has no field ${quoted(keyText(key))}`, expression.span);
    }
    // A field selected from a literal written here is in the bundle where it lands: named by that path (SPEC §3.5).
    if (field.state === "pending" && selectsFromLiteral(expression)) field.path = this.reading.path;
    const value = this.formulas.read(
      this.fieldOf(base, key, field, expression.span) ?? BOTTOM,
      { via: shown },
      expression.span,
    );
    // A field read whole is the formula it holds, one value however often and however it is read (SPEC §10.4).
    if (this.formulas.waits(value)) return value;
    return this.fieldRead(base, key, value, scope);
  }

  /** The field `key` of `container` as every reader reads it; none where its shapes refuse it, said where it is written, or a ring holds what it holds (SPEC §3.2, §3.3, §12.2). */
  private fieldOf(container: KeyedValue, key: string, field: Binding, readAt: Span): Value | undefined {
    // Read in its own value, a field its shapes refuse is its own: a cycle (SPEC §3.5, §12.2).
    if (!isBuilding(field) && refusedByShapes(container, key, field, this.budget)) return undefined;
    const forced = this.thunks.force(field, readAt);
    const read = container.role === "claim" ? this.readInClaim(field, forced) : forced;
    return this.containment.ringedOutside(read) ? undefined : read;
  }

  /** The fields of `container` that iterate, each read as a read of it by name reads it: none its contract does not name, nor one nothing fills (SPEC §7.2, §10.3). */
  *fieldsIterated(container: KeyedValue, readAt: Span): Generator<[string, Value]> {
    const check = this.contracts.checkOf(container);
    for (const [key, field] of container.fields) {
      // A document reads only what a contract names, however it reads (SPEC §10.3).
      if (check && writtenByHost(field) && this.readUnder(check, key) === "unnamed") continue;
      const value = this.fieldOf(container, key, field, readAt);
      // An entry a shape declares and nothing fills is no entry of the value (SPEC §3.7, §7.2).
      if (value === undefined || ((container.role === "vocabulary" || isUnfilled(field)) && !answers(value))) continue;
      yield [key, value];
    }
  }

  private index(indexing: ExprOf<"index">, scope: Scope): Value {
    const base = this.readPast(indexing.base, this.operand(indexing.base, scope));
    if (base.kind === "bottom") return BOTTOM;
    const at = this.operand(indexing.index, scope);
    if (at.kind === "bottom") return BOTTOM;
    if (this.formulas.waits(at)) return this.formulas.of(indexing, scope);
    if (this.formulas.waits(base)) return this.readOfFormula(base, keyRead(at), indexing, scope, at);
    if ((isConstraint(base) || isConstraint(at)) && isInsideShape(scope)) {
      return awaiting([indexing.base, base], [indexing.index, at]);
    }
    this.judgeHeldByNoField(base, indexing.base, indexing.span);
    if (isKeyed(base) && at.kind === "string") {
      return this.readKey(base, foldName(at.value), `[${stringText(at.value)}]`, indexing, scope);
    }
    if (base.kind === "list" && at.kind === "number") {
      const index = wholeValueOf(at);
      if (index === undefined) {
        return this.fail("type-mismatch", `a list index is a whole number, not ${valueText(at)}`, indexing.span);
      }
      if (index < 0n || index >= BigInt(base.items.length)) {
        return this.fail("out-of-range", `index ${index} is outside ${valueText(base)}`, indexing.span);
      }
      // An index reads only the item it selects (SPEC §7.4).
      return this.formulas.read(this.itemRead(base, Number(index)), { via: `[${index}]` }, indexing.span);
    }
    return this.fail("type-mismatch", `${valueText(base)} cannot be indexed by ${valueText(at)}`, indexing.span);
  }

  private call(callExpression: ExprOf<"call">, scope: Scope): Value {
    const callee = this.operand(callExpression.base, scope);
    if (callee.kind === "bottom") return BOTTOM;
    const call = { expr: callExpression, scope, shape: this.context.shape };
    const at: Applying = { span: callExpression.span, by: "this call", written: callExpression.arguments, call };
    if (callee.kind === "formula" && this.formulas.waits(callee)) {
      return this.callOfFormula(callee, callExpression, scope, at);
    }
    if (callee.kind !== "function") {
      return this.fail("type-mismatch", `${valueText(callee)} is not a function`, callExpression.span);
    }
    const refused = this.refusedCall(callee, callExpression.arguments.length, at);
    if (refused) return refused;
    const args = this.argumentsOf(callee, callExpression, scope);
    if (args instanceof ShortCircuit) return args.result;
    for (const [index, arg] of args.entries()) {
      const written = callExpression.arguments[index];
      if (written) this.judgeHeldByNoField(arg, written, written.span);
    }
    if (!args.some((arg) => this.formulas.waits(arg))) {
      const out = this.apply(callee, args, at);
      const body = writtenBodyOf(callee)?.body;
      if (isClaim(out) && body && heldByNoField(body)) this.builtByCalls.add(out);
      return this.formulas.waits(out) ? this.formulas.of(callExpression, scope, answersToOf(out)) : out;
    }
    // An argument a run gives makes the call a formula, yet its contract reads and crossings are judged now (SPEC §10.3, §10.4).
    if (callee.host) {
      const notData = this.hostFunctions.refusedArgument(args, callee.answersTo?.path ?? [], at);
      if (notData) return notData;
    }
    if (!writtenBodyOf(callee) || !args.some((arg) => answersToOf(arg))) return this.formulas.of(callExpression, scope);
    const unnamedBefore = this.unnamedReadsMade;
    const { value, said, probe } = this.thunks.probing(() => this.apply(callee, args, at));
    this.thunks.undoProbe(probe);
    this.say(said.filter((error) => this.unnamedReads.has(error)));
    return this.unnamedReadsMade !== unnamedBefore
      ? BOTTOM
      : this.formulas.of(callExpression, scope, answersToOf(value));
  }

  /** A call of what a run gives: its arguments, their number and its answer's shape judged at load (SPEC §10.3, §10.4). */
  private callOfFormula(callee: ValueOf<"formula">, callExpression: ExprOf<"call">, scope: Scope, at: Applying): Value {
    const check = callee.answersTo;
    if (check?.shape.kind === "bottom") return BOTTOM;
    // What the contract makes no function cannot be called at any run (SPEC §10.3).
    if (check && !mayBeFunction(check.shape)) {
      return this.fail("type-mismatch", `${valueText(check.shape)} is not a function`, callExpression.span);
    }
    // Its arity first, then its arguments in order, as any call (SPEC §7.1, §10.3).
    const declared = check?.shape.kind === "function" ? check.shape : undefined;
    const arity = declared && this.refusedCall(declared, callExpression.arguments.length, at);
    if (arity) return arity;
    const args = this.readArguments(callExpression, scope);
    if (args instanceof ShortCircuit) return args.result;
    if (check?.shape.kind !== "function") return this.formulas.of(callExpression, scope);
    const refused = this.hostFunctions.refusedArgument(args, check.path, at);
    if (refused) return refused;
    const shape = this.contracts.answerShape(check.shape, args, at);
    this.thunks.forceWhole(shape);
    return shape.kind === "bottom" ? BOTTOM : this.formulas.of(callExpression, scope, { ...check, shape });
  }

  /** What a call passes `callee`: a built-in's arguments with their defaults taken, a fold's source iterated. */
  private argumentsOf(
    callee: ValueOf<"function">,
    callExpression: ExprOf<"call">,
    scope: Scope,
  ): Value[] | ShortCircuit {
    const args: Value[] = [];
    const { applies } = callee;
    if (applies && !("body" in applies)) {
      const { operators } = this;
      for (const [index, written] of callExpression.arguments.entries()) {
        const arg =
          index === 0 && "iterates" in applies
            ? operators.readSource(written, callExpression, scope)
            : operators.readArgument(written, callExpression, scope);
        if (arg instanceof ShortCircuit) return arg;
        args.push(arg);
      }
      return args;
    }
    return this.readArguments(callExpression, scope);
  }

  /** A call's arguments, read in order, each a claim of what it reads where a claim writes it: the first that is ⊥ makes the call ⊥ (SPEC §3.2, §7.1). */
  private readArguments(callExpression: ExprOf<"call">, scope: Scope): Value[] | ShortCircuit {
    const args: Value[] = [];
    for (const written of callExpression.arguments) {
      const read = this.evaluate(written, scope);
      const claims = roleOf(read) === "vocabulary" && readAsClaim(scope, this.context.shape);
      const arg = claims ? this.fold.claimed(read, { at: written.span }) : read;
      if (arg.kind === "bottom") return new ShortCircuit(BOTTOM);
      args.push(arg);
    }
    return args;
  }

  /** `fn`, or the function a formula gives, called by the host with `args` as a written call is (SPEC §10.4). */
  callByHost(fn: Value, args: readonly Value[]): Value {
    const callee = this.defaultOf(fn.kind === "formula" ? this.formulas.valueAtRun(fn, { asked: true }) : fn);
    if (callee.kind === "bottom") return BOTTOM;
    if (callee.kind !== "function") {
      return this.fail("type-mismatch", `the host calls ${valueText(callee)}, which is not a function`, noPlace());
    }
    return this.invoke(callee, args, { span: noPlace(), by: "the host", written: args.map(() => HOST_EXPRESSION) });
  }

  /** `fn` applied to `args` where `at` says, unless it takes another number of them or is applying already. */
  invoke(fn: ValueOf<"function">, args: readonly Value[], at: Applying): Value {
    return this.refusedCall(fn, args.length, at) ?? this.apply(fn, args, at);
  }

  /** Why `fn` cannot be applied to the `count` arguments `at.by` passes: it calls itself, takes another number, or is applying. */
  private refusedCall(fn: ValueOf<"function">, count: number, at: Applying): Value | undefined {
    // A function that calls itself by name is declared, and said once; a call of it says nothing of its own (SPEC §7.1).
    const body = writtenBodyOf(fn)?.body;
    if (body && this.loadMemory.recursiveBodies.has(body)) return BOTTOM;
    if (count !== fn.parameters.length && !takesAnyNumber(fn)) {
      const takes = counted(fn.parameters.length, "argument");
      return this.fail(
        "arity",
        `${namedFunction(fn)} takes ${takes}, and ${at.by} passes ${count}`,
        at.span,
        declaredAt(fn),
      );
    }
    if (body && this.bodiesApplying.has(body)) {
      return this.fail("recursion", `this call re-enters ${namedFunction(fn)}`, at.span, declaredAt(fn));
    }
    return undefined;
  }

  /** `fn` applied to `args` where `at` says: a built-in's work, the host's answer, or a written body (SPEC §7.1). */
  apply(fn: ValueOf<"function">, args: readonly Value[], at: Applying): Value {
    const { applies } = fn;
    if (!applies) return isHostFunction(fn) ? this.hostFunctions.answer(fn, args, at) : BOTTOM;
    if ("builtIn" in applies) return this.builtInAnswer(applies.builtIn(args[0] ?? BOTTOM, this.budget), at.span);
    if ("iterates" in applies) return this.folds.applied({ name: fn.name, iterates: applies.iterates }, args, at);
    return this.applyBody(fn, applies, args, at);
  }

  private builtInAnswer(out: BuiltInOutcome, span: Span): Value {
    if ("value" in out) return out.value;
    return "code" in out ? this.fail(out.code, out.message, span) : BOTTOM;
  }

  /** `fn`'s body read where it is called, its parameters bound to `args`, or what the run kept (SPEC §3.5, §7.1). */
  private applyBody(fn: ValueOf<"function">, written: WrittenBody, args: readonly Value[], at: Applying): Value {
    const { body } = written;
    const inShape = at.shape !== undefined || isInsideShape(at.call?.scope);
    const shape = at.shape ?? at.call?.shape;
    // The library's arithmetic of its parameters alone, outside a shape, at a step (SPEC §11).
    const native =
      inShape || shape !== undefined
        ? undefined
        : written.native?.(args, { arithmetic: this.arithmetic, span: at.span, scope: written.scope });
    if (native) return this.budget.spendStep() ? native : BOTTOM;
    const kept = this.memory?.begin(fn, { args, inShape, shape });
    if (kept) return kept;
    // A body reads in the role of its call, wherever it was written: a claim's call reads a shape's field as a claim reads it (SPEC §3.5, §7.1).
    const frame: Scope = { fields: new Map(), parent: written.scope, isShape: inShape };
    const span = this.placed(at.span);
    for (const [i, name] of fn.parameters.entries()) {
      const value = args[i] ?? BOTTOM;
      frame.fields.set(name, readyBinding(value, frame, undefined, { expr: at.written[i] ?? HOST_EXPRESSION, span }));
    }
    this.bodiesApplying.add(body);
    const saidBefore = this.errors.length;
    let out: Value | undefined;
    try {
      out = this.within({ ...this.textOf(written.syntax ?? {}), shape }, () => this.evaluate(body, frame));
      return out;
    } finally {
      this.bodiesApplying.delete(body);
      this.memory?.end(out);
      // What the standard library's text says of what a document hands it is said at the document's call, of the function called (SPEC §12.2).
      if (at.call && writtenInLibrary(body) && !writtenInLibrary(at.call.expr)) this.saidAt(saidBefore, span, fn);
    }
  }

  /** Each error said since the `saidBefore`th, said at `span` instead, the fault it is there. */
  private saidAt(saidBefore: number, span: Span, of: ValueOf<"function">): void {
    for (const said of this.errors.rollback(saidBefore)) {
      const error = ledBy(said, namedFunction(of));
      this.say([withFault(placedAt(error, span, notesBeside(span, error.related).related), { identity: undefined })]);
    }
  }
}

/** A read into what a shape leaves open: no value yet, awaiting what its receiver awaits (SPEC §3.5). */
const readOfOpen = (receiver: Expr, base: Value): Value =>
  base.kind === "awaiting" ? { kind: "awaiting", names: base.names } : awaiting([receiver, base]);

/** Whether a value a contract asks for may hold what `read` reads at a run: a field by its name, or what an index selects. */
function admitsRead(part: Value, read: string | number | Value | undefined): boolean {
  if (isOpen(part) || part.kind === "formula") return true;
  if (part.kind === "disjunction") return part.arms.some(({ value }) => admitsRead(value, read));
  if (part.kind === "conjunction") return part.parts.every((value) => admitsRead(value, read));
  if (typeof read !== "object") return isKeyed(part);
  if (read.kind === "string") return isKeyed(part);
  return part.kind === "list" && read.kind === "number" && wholeValueOf(read) !== undefined;
}

/** Why `part` cannot be indexed by `index` at any run. */
const unreadableBy = (part: Value, index: Value): string =>
  part.kind === "list" && index.kind === "number"
    ? `a list index is a whole number, not ${valueText(index)}`
    : `${valueText(part)} cannot be indexed by ${valueText(index)}`;

/** Whether a value a contract asks for may be a function at a run. */
function mayBeFunction(shape: Value): boolean {
  if (shape.kind === "function" || isOpen(shape)) return true;
  if (shape.kind === "type") return shape.name === "function";
  if (shape.kind === "disjunction") return shape.arms.some(({ value }) => mayBeFunction(value));
  return shape.kind === "conjunction" && shape.parts.every(mayBeFunction);
}

/** The part of a contract `value` answers to, where it is a formula that does. */
const answersToOf = (value: Value): ContractCheck | undefined =>
  value.kind === "formula" ? value.answersTo : undefined;

/** The key an index reads: a field's name, or an item's position. */
function keyRead(at: Value): string | number | undefined {
  if (at.kind === "string") return foldName(at.value);
  const whole = at.kind === "number" ? wholeValueOf(at) : undefined;
  return whole === undefined ? undefined : Number(whole);
}

const notNamedByContract = (check: ContractCheck, key: string | number): string =>
  `${quoted(`$${check.contractName}`)} names no field ${quoted(String(key))} — a document reads only what a contract names`;

/** A definition's shape as a reference reads it: with the definition as its provenance and what it declares of annotations, none of their values (SPEC §4.4, §4.5). */
function named(definition: KeyedValue, field: Definition): Value {
  const { annotations, ...shape } = definition;
  return shape.kind === "struct" ? { ...shape, provenance: [field] } : shape;
}

/** The frame in which a lookup of `key` in `scope` found `field`. */
function frameHolding(scope: Scope, key: string, field: Binding): Scope | undefined {
  for (let frame: Scope | undefined = scope; frame; frame = frame.parent) {
    if (visibleFields(frame).get(key) === field) return frame;
  }
  return undefined;
}

const NO_FIELDS: ReadonlyMap<string, Binding> = new Map();
