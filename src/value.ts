import type { Expr, PrimitiveType } from "./ast.ts";
import type { NumberBudget } from "./budgets.ts";
import type { ContractCheck } from "./declarations.ts";
import type { Marks } from "./defaults.ts";
import type { TreadleError } from "./errors.ts";
import type { FacetStamp } from "./facets.ts";
import type { Binding, ContainerReader, Definition, FieldGenerator, Path, Requirement } from "./fields.ts";
import type { Native } from "./library-natives.ts";
import type { BuiltInOutcome, Iterating } from "./math-built-in.ts";
import { numbersEqual, numberValueOf } from "./numbers.ts";
import type { Pattern } from "./pattern.ts";
import type { Ratio } from "./ratio.ts";
import type { Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import type { UnitTerm } from "./unit-text.ts";
import type { Dimension, UnitDeclaration } from "./units.ts";
import { VERSION } from "./version.ts";

/** Who is speaking (SPEC §3.2): a shape offered for claims to satisfy, or what a document asserts. */
export type Role = "vocabulary" | "claim";

/** The shape an expression is written in (SPEC §3.2): a contract's, whose literals are open, or a definition's. */
export type ShapeMark = "open" | "closed";

/** What a tree does not say of an expression it holds: the fragment it was read in, and the shape it is written in. */
export interface Syntax {
  fragmentIndex?: number;
  /** The fragments of the load the text belongs to, which may be another load's, its value handed over. */
  fragmentNames?: readonly (string | undefined)[];
  shape?: ShapeMark;
  /** The container whose fields the text decides, where it is a condition's, a source's or a computed key's. */
  decidingAt?: Path;
}

/** Where the text a binding or a contribution holds is written: its span's fragment, in its shape. */
export const syntaxOf = (written: { span: Span; shape?: ShapeMark }): Syntax => ({
  fragmentIndex: written.span.fragmentIndex,
  ...(written.shape ? { shape: written.shape } : {}),
});

/** A scalar written in a shape is vocabulary; absent, a claim. */
interface WithRole {
  role?: "vocabulary";
}

/** Where a value is written, which an error about it points to, or names in a note. */
interface Written {
  /** Where it is written; none for a value no source wrote. */
  at?: Span;
  /** @internal Where what it was met from is written, which an error notes where it has no place of its own (SPEC §12.2). */
  metAt?: Span;
}

/** A type value's name: a primitive type's, a host's tag, whose type it names (SPEC §8.1), or `top` for `_`. */
export type TypeName = "top" | PrimitiveType | (string & {});

/** An evaluated treadle value. */
export type Value = (
  | ({
      kind: "number";
      value: number;
      exact?: Ratio;
      /** @internal */
      fromHostNumber?: true;
    } & WithRole)
  | ({ kind: "quantity"; value: number; exact?: Ratio; unit: string; terms?: readonly UnitTerm[] } & WithRole)
  | ({ kind: "string"; value: string } & WithRole)
  | ({ kind: "boolean"; value: boolean } & WithRole)
  | ({ kind: "null" } & WithRole)
  | { kind: "range"; low?: Value; high?: Value }
  | ({
      kind: "struct";
      /** The definitions it was written against, in the meet's order (SPEC §4.5). */
      provenance?: readonly Definition[];
      /** @internal */ requirements?: readonly Requirement[];
    } & KeyedFields)
  | ({
      kind: "sequence";
      /** @internal */ declaredOrders?: readonly (readonly string[])[];
    } & KeyedFields)
  | ({
      kind: "list";
      items: Value[];
      tail?: Value;
      /** @internal */
      contractCheck?: ContractCheck;
    } & WithRole)
  | {
      kind: "function";
      name: string;
      parameters: readonly string[];
      /** The host's own function, where the host answers it (SPEC §10.2), applied to its arguments as data. */
      host?: HostFunction;
      /** @internal What a call does where the host does not answer it. */ applies?: Applies;
      /** @internal The contract a host's function answers to, whose own function gives the shape of each answer. */
      answersTo?: ContractCheck;
      /** @internal Each declaration a contract's parts write of it, every one holding each answer (SPEC §10.3). */
      declarations?: readonly ValueOf<"function">[];
      /** @internal Written in a shape: the shape's, which no edit replaces. */ shaped?: true;
    }
  | {
      kind: "formula";
      body: Expr;
      /** @internal */ scope: Scope;
      /** @internal */ constraints?: readonly FormulaConstraint[];
      /** @internal */ knownValue?: Value;
      /** @internal */ syntax?: Syntax;
      /** @internal Where the field it is read for is. */ path?: Path;
      /** @internal The part of a contract its value answers to, which judges what is read of it (SPEC §10.3). */
      answersTo?: ContractCheck;
      /** @internal A constant's field settled at a run: the check of its struct, its key, and the load's field, where the constant gives it (SPEC §10.2, §10.3). */
      answeredAtRun?: { within: ContractCheck; key: string; kept?: Binding };
      /** @internal Written in a shape: the shape's, which no edit replaces. */ shaped?: true;
      /** @internal Of a range a run bounds, what the load knows: its written bounds, and the kind a contract gives a bound that waits (SPEC §10.4). */
      bounded?: KnownRange;
    }
  | {
      kind: "type";
      name: TypeName;
      /** The definition it was read as, a definition of `_`, which a struct it meets records (SPEC §4.5). */
      provenance?: readonly Definition[];
      /** @internal What a definition of annotations alone declares, which `_` brings where it is written as one (SPEC §4.4). */
      declares?: StructValue;
    }
  | {
      kind: "disjunction";
      /** Its alternatives, each marked where it is the default (SPEC §3.4). */
      arms: Arm[];
      /** @internal Said where the defaults a meet left, more than one, are read (SPEC §3.4, §12.2). */
      ambiguity?: TreadleError;
    }
  | { kind: "conjunction"; parts: Value[] }
  | ({ kind: "pattern"; pattern: Pattern; datum?: boolean } & WithRole)
  | ({ kind: "instant"; ms: number } & WithRole)
  /** A value a tag writes and holds by its canonical text: a colour, or a value of a host's tag (SPEC §8.1, §8.4). */
  | ({ kind: "tagged"; tag: string; text: string } & WithRole)
  | ({ kind: "measure"; name: string } & WithRole)
  /** An axis's key, `~pressure.mmHg`: a unit's text with its terms, or a facet's key (SPEC §6.1). */
  | ({ kind: "key"; axis: string; key: string; terms?: readonly UnitTerm[] } & WithRole)
  /** Any key of an axis, `~pressure._` (SPEC §6.1). */
  | { kind: "keys"; axis: string }
  | {
      /** What a shape's field computes from `names` the shape leaves open: no value yet (SPEC §3.5). */
      kind: "awaiting";
      names: readonly string[];
      /** What the value, once there is one, must meet. */
      constraint?: Value;
    }
  | {
      kind: "deferred";
      get: () => Value;
      /** @internal */ definition?: () => Binding | undefined;
      /** @internal A list's item, read when first asked for (SPEC §7.4). */ item?: Binding;
    }
  | {
      kind: "bottom";
      /** Why, where the ⊥ is made apart from a load: host data `fromHost` refuses (SPEC §12.6). */
      error?: TreadleError;
    }
) &
  Written;

/** An alternative of a disjunction: its value, and whether `*` makes it the default (SPEC §3.4). */
export interface Arm {
  readonly value: Value;
  readonly isDefault: boolean;
  /** @internal What it carries of the `*`s it was met from, from which the default is decided (SPEC §3.4). */
  readonly marks?: Marks;
  /** @internal The disjunction a written disjunction brought it in, which reflection names it by (SPEC §12.3). */
  readonly via?: Value;
}

/** @internal What a function the host does not answer does when it is called: the body a document writes, or a built-in's work. */
export type Applies =
  | WrittenBody
  | {
      /** `math.ln`, `math.log10`, `math.exp` or `math.exact` (SPEC §5.3, §5.4). */
      builtIn: BuiltIn;
    }
  | {
      /** `math.sum` or `math.fold`, which apply a function of their own (SPEC §7.5). */
      iterates: Iterating;
    };

/** @internal The body a document writes for a function, and the container it closes over. */
export interface WrittenBody {
  body: Expr;
  scope: Scope;
  syntax?: Syntax;
  /** The standard library's function computed natively, as its text computes it. */
  native?: Native;
}

/** @internal A built-in of one argument, which spends `budget` on an exact number. */
export type BuiltIn = (arg: Value, budget: NumberBudget) => BuiltInOutcome;

/** The `Value` of one kind, or of each of several. */
export type ValueOf<K extends Value["kind"]> = Extract<Value, { kind: K }>;

/** A function the host answers. */
export type HostFunctionValue = ValueOf<"function"> & { host: HostFunction };

/** @internal Whether the host answers `fn`. */
export const isHostFunction = (fn: ValueOf<"function">): fn is HostFunctionValue => fn.host !== undefined;

/** @internal The body a document writes for `fn`, where it writes one. */
export const writtenBodyOf = (fn: ValueOf<"function">): WrittenBody | undefined =>
  fn.applies && "body" in fn.applies ? fn.applies : undefined;

/** A number: a float, or exact where `exact` holds its ratio (SPEC §5.1). */
export type NumberValue = ValueOf<"number">;

/** A number in a unit (SPEC §6.2). */
export type QuantityValue = ValueOf<"quantity">;

/** A struct: its fields, and its definitions apart. */
export type StructValue = ValueOf<"struct">;

/** A sequence: its fields in order (SPEC §2.4). */
export type SequenceValue = ValueOf<"sequence">;

/** A container of named fields: a struct or a sequence. */
export type KeyedValue = ValueOf<"struct" | "sequence">;

/** What a struct and a sequence hold: their fields, definitions, rules and what describes them. */
export interface KeyedFields {
  /** Its fields, by name: the data a host reads. */
  fields: Map<string, Binding>;
  /** Its definitions, `#name`, by name without the `#`: vocabulary, apart from its fields (SPEC §4.1). */
  definitions?: Map<string, Binding>;
  role: Role;
  /** No fields beyond those named or admitted by a key rule. */
  closed?: boolean;
  /** @internal The names a shape demands; whether each is answered is judged at the end of the load. */
  required?: Set<string>;
  /** @internal */ keyRules?: readonly KeyRule[];
  /** A shape wrote it empty, `{}` or a sequence's `[]`: the empty value, even with optional fields added; a claim holds it as data (SPEC §4.3). */
  writtenEmpty?: true;
  /** @internal What decides the container's fields, still to run where the container is whole (SPEC §3.5). */
  generators?: readonly FieldGenerator[];
  annotations?: Value;
  /** @internal Of a shape a claim holds, the annotations the claim says of it: the claim's, which a claim it meets keeps (SPEC §4.4). */
  saidByClaim?: ReadonlySet<string>;
  /** @internal The shapes a claim was conformed to, in the meet's order. */
  shapesMet?: readonly Value[];
  /** @internal What it declares of its annotations, a shape's own and those of the shapes it is or met, which judge each annotation it comes to hold (SPEC §4.4). */
  declares?: Value;
  /** @internal The stamps of the facets that placed fields here (SPEC §3.7, §6.3). */
  stamps?: readonly FacetStamp[];
}

/** A value read on first use. A shape may name itself, so what one is written as is told without reading it. */
export interface Lazy {
  get(): Value;
  peek?(): Value;
  /** Its value once read, or now where it names nothing a document binds. */
  known?(): Value | undefined;
  /** The definition it is written as, where it is one reference `#name`. */
  definition?(): Binding | undefined;
}

/** What `lazy` holds as far as it is built, without reading it where it can tell, else read. */
export const peeked = (lazy: Lazy): Value => lazy.peek?.() ?? lazy.get();

/** Which keys a key rule claims: any, those a pattern matches or does not, a facet's keys, or the names of a measure's units (SPEC §4.2, §6.3). */
export type KeyPredicate =
  | { kind: "any" }
  | { kind: "matching"; pattern: Lazy }
  | { kind: "excluding"; pattern: Lazy }
  | { kind: "facet"; facet: string; keys?: readonly string[]; pattern?: Pattern }
  | { kind: "units"; measure: string; dimension: Dimension; units: Readonly<Record<string, UnitDeclaration>> };

/** `_: T`, `` pattern`p`: T ``, `` !pattern`p`: T `` and `(~f): T`, as one ordered list (SPEC §4.2). */
export interface KeyRule {
  predicate: KeyPredicate;
  shape?: Lazy;
  /** @internal Where it is written. */ span: Span;
  /** @internal The literal that wrote it, whose first rule a name passes decides (SPEC §4.2). */
  sourceLiteral?: object;
  /** @internal */ readInContainer?: ContainerReader;
}

interface FormulaConstraint {
  shape: Value;
  span: Span;
  /** Where the field it constrains is. */
  path: Path;
}

/** What a host hands in as a function: it takes its arguments as exported data and answers as host data. */
export type HostFunction = (...args: unknown[]) => unknown;

export const BOTTOM: ValueOf<"bottom"> = { kind: "bottom" };

export const TOP: Value = { kind: "type", name: "top" };

export const isKeyed = (value: Value | undefined): value is KeyedValue =>
  value?.kind === "struct" || value?.kind === "sequence";

export const isShape = (value: Value | undefined): value is KeyedValue & { role: "vocabulary" } =>
  isKeyed(value) && value.role === "vocabulary";

export const isClaim = (value: Value | undefined): value is KeyedValue & { role: "claim" } =>
  isKeyed(value) && value.role === "claim";

/** The keys of what `annotations` say. */
export const annotationKeys = (annotations: Value | undefined): string[] =>
  isKeyed(annotations) ? [...annotations.fields.keys()] : [];

/** `container` described by `annotations`, of which a claim says those under `said`: of a shape the claim holds, they stay the claim's (SPEC §4.4). */
export function describedAs(container: KeyedValue, annotations: Value | undefined, said: Iterable<string>): KeyedValue {
  if (container.role === "claim") return { ...container, annotations };
  const saidByClaim = new Set([...(container.saidByClaim ?? []), ...said]);
  return { ...container, annotations, ...(saidByClaim.size ? { saidByClaim } : {}) };
}

/** What a claim says, each annotation its shapes declare as `meet` holds it to the declaration (SPEC §4.4). */
export function heldToDeclarations(
  claim: Value | undefined,
  declared: Value | undefined,
  meet: (declared: KeyedValue, claim: KeyedValue) => Value | undefined,
): Value | undefined {
  if (!isKeyed(claim) || !isKeyed(declared)) return claim;
  const met = meet(declared, claim);
  if (!isKeyed(met)) return met;
  const fields = new Map(
    [...claim.fields].map(([key, field]) => [key, declared.fields.has(key) ? (met.fields.get(key) ?? field) : field]),
  );
  return { ...claim, fields };
}

/** What a claim says of the shape `container`, where a claim holds it (SPEC §4.4). */
export function claimSays(container: KeyedValue): Value | undefined {
  const { annotations, saidByClaim } = container;
  if (!saidByClaim || !isKeyed(annotations)) return undefined;
  const fields = new Map([...annotations.fields].filter(([key]) => saidByClaim.has(key)));
  return fields.size ? { ...annotations, fields, required: undefined } : undefined;
}

export const isTop = (value: Value): value is ValueOf<"type"> & { name: "top" } =>
  value.kind === "type" && value.name === "top";

/** Whether `value` holds nothing yet: `_`, or what a shape leaves open (SPEC §3.5). */
export const isOpen = (value: Value): boolean => isTop(value) || value.kind === "awaiting";

export const SCALAR_KINDS: ReadonlySet<Value["kind"]> = new Set([
  "number",
  "string",
  "boolean",
  "null",
  "instant",
  "tagged",
  "quantity",
  "key",
]);

/** What the load knows of a range a run bounds: a range of its written bounds, and what a contract says the bound that waits is. */
export interface KnownRange {
  readonly range?: ValueOf<"range">;
  readonly kind?: "number" | "quantity" | "instant";
}

/** A disjunction among a chain's shapes: each arm a shape, or naming no field, as a scalar does (SPEC §3.3, §3.4). */
const isDisjunctionOfShapes = (disjunction: ValueOf<"disjunction">): boolean =>
  disjunction.arms.every(
    ({ value }) => roleOf(value) === "vocabulary" || SCALAR_KINDS.has(value.kind) || isOpen(value),
  );

/** A disjunction a claim wrote, or a meet with a claim made: a claim among its arms, as every arm a claim writes is but `_` and a shape (SPEC §3.2, §9). */
export const isClaimsDisjunction = (disjunction: ValueOf<"disjunction">): boolean =>
  disjunction.arms.some(({ value }) => roleOf(value) === "claim");

/** A term a chain of `&` counts among its shapes, which compose: a constraint wherever it is written, a disjunction by its arms (SPEC §3.3, §12.2). */
export const isShapeTerm = (value: Value): boolean =>
  value.kind === "disjunction" ? isDisjunctionOfShapes(value) : isConstraint(value) || roleOf(value) === "vocabulary";

/** Whether a value states something, which an edit of its entry could replace: no shape term (SPEC §3.3). */
export const statesData = (value: Value): boolean => !isShapeTerm(value);

/** The arms of `disjunction` marked its default: one, or more where meets left it none (SPEC §3.4). */
export const defaultsOf = (disjunction: ValueOf<"disjunction">): Arm[] =>
  disjunction.arms.filter((arm) => arm.isDefault);

/** The values of `disjunction`'s arms. */
export const armValues = (disjunction: ValueOf<"disjunction">): Value[] => disjunction.arms.map((arm) => arm.value);

/** What describes values rather than being one. */
export function isConstraint(value: Value): boolean {
  switch (value.kind) {
    case "type":
    case "awaiting":
    case "range":
    case "measure":
    case "keys":
    case "disjunction":
    case "conjunction":
      return true;
    case "pattern":
      return value.datum !== true;
    default:
      return false;
  }
}

const SPEAKS_IN_A_ROLE: ReadonlySet<Value["kind"]> = new Set([
  "number",
  "quantity",
  "string",
  "boolean",
  "null",
  "instant",
  "tagged",
  "list",
  "pattern",
  "measure",
  "key",
]);

/** Who speaks a value (SPEC §3.2): a function or a formula is the side's that writes it, as a datum is. */
export function roleOf(value: Value): Role {
  if (isKeyed(value)) return value.role;
  if (value.kind === "function" || value.kind === "formula") return value.shaped ? "vocabulary" : "claim";
  if (SPEAKS_IN_A_ROLE.has(value.kind)) return (value as WithRole).role ?? "claim";
  if (value.kind === "conjunction") {
    return value.parts.every((part) => roleOf(part) === "vocabulary") ? "vocabulary" : "claim";
  }
  return "vocabulary";
}

export function inRole(value: Value, role: Role): Value {
  if (!SPEAKS_IN_A_ROLE.has(value.kind) || roleOf(value) === role) return value;
  if (role === "vocabulary") return { ...value, role } as Value;
  const { role: _vocabulary, ...claim } = value as Value & WithRole;
  return claim as Value;
}

/** The shapes a claim met, which judge its fields (SPEC §4.2). */
export const claimShapes = (claim: KeyedValue): KeyedValue[] =>
  claim.role === "vocabulary" ? [] : (claim.shapesMet ?? []).filter(isKeyed);

/** The shapes `value` holds: itself, a claim's those it met, each arm's of a disjunction. */
export const shapesIn = (value: Value): KeyedValue[] =>
  value.kind === "disjunction"
    ? value.arms.flatMap((arm) => shapesIn(arm.value))
    : !isKeyed(value)
      ? []
      : value.role === "vocabulary"
        ? [value]
        : claimShapes(value);

/** One answer for `==`, for the meet of two scalars, and for equal arms; undefined across kinds or units. */
export function sameScalar(a: Value, b: Value): boolean | undefined {
  if (a.kind === "number" && b.kind === "number") return numbersEqual(a, b);
  if (a.kind === "string" && b.kind === "string") return a.value === b.value;
  if (a.kind === "boolean" && b.kind === "boolean") return a.value === b.value;
  if (a.kind === "null" && b.kind === "null") return true;
  if (a.kind === "instant" && b.kind === "instant") return a.ms === b.ms;
  if (a.kind === "tagged" && b.kind === "tagged") return a.tag === b.tag && a.text === b.text;
  if (a.kind === "key" && b.kind === "key") return a.key === b.key && (a.terms ? !!b.terms : a.axis === b.axis);
  if (a.kind === "quantity" && b.kind === "quantity") {
    return a.unit === b.unit ? numbersEqual(numberValueOf(a), numberValueOf(b)) : undefined;
  }
  return undefined;
}

/** Whether two functions are one: one declaration, written in one fragment, closing over one container; one built-in; or one of the host's (SPEC §7.1). */
export function sameFunction(a: ValueOf<"function">, b: ValueOf<"function">): boolean {
  if (workOf(a) !== workOf(b)) return false;
  const written = writtenBodyOf(a);
  if (written === undefined) return true;
  return written.scope.fields === writtenBodyOf(b)?.scope.fields && a.at?.fragmentIndex === b.at?.fragmentIndex;
}

/** Each declaration a contract writes of `fn`, every one holding each answer (SPEC §10.3). */
export const declarationsOf = (fn: ValueOf<"function">): readonly ValueOf<"function">[] => fn.declarations ?? [fn];

/** What a call of `fn` does: its body, its built-in, its fold, or the host's function. */
function workOf(fn: ValueOf<"function">): unknown {
  const { applies } = fn;
  if (applies === undefined) return fn.host;
  return "body" in applies ? applies.body : "builtIn" in applies ? applies.builtIn : applies.iterates;
}

/** @internal Whether a facet's stamp marks `value`: a struct it made, or one a faceted fragment's claim is written against (SPEC §6.3). */
export const stamped = (value: Value): boolean => isKeyed(value) && (value.stamps?.length ?? 0) > 0;

/** @internal Where an error notes `value`: where it is written, else where what it was met from is. */
export const notedAt = (value: Value): Span | undefined => value.at ?? value.metAt;

/** A list's item, read where it is still to be read (SPEC §7.4). */
export const readItem = (item: Value): Value => (item.kind === "deferred" && item.item ? item.get() : item);

/** A list's item at `index`, read. */
export function itemAt(list: ValueOf<"list">, index: number): Value | undefined {
  const item = list.items[index];
  return item && readItem(item);
}

/** A list's items, each read. */
export const itemsOf = (list: ValueOf<"list">): Value[] => list.items.map(readItem);

/** A list's item as far as it is read: an item not read yet is none. */
export function itemReadSoFar(item: Value): Value | undefined {
  if (item.kind !== "deferred" || !item.item) return item;
  return item.item.state === "done" ? item.item.value : undefined;
}

/** Each value treadle made and handed out, by every copy of this version the realm loads, so one copy reads what another made. */
const realm = globalThis as { [key: symbol]: WeakSet<object> | undefined };
const MADE_KEY = Symbol.for(`treadle-js ${VERSION} values`);
const MADE_BY_TREADLE = realm[MADE_KEY] ?? new WeakSet<object>();
realm[MADE_KEY] = MADE_BY_TREADLE;

/** Marks a value as one treadle made, which a host may hand back and have read as it is (SPEC §12.6). */
export function madeByTreadle<T extends Value>(value: T): T {
  MADE_BY_TREADLE.add(value);
  return value;
}

/** Whether treadle made `raw`: plain host data with a field called `kind` is no value. */
export const isMadeByTreadle = (raw: object): boolean => MADE_BY_TREADLE.has(raw);

const LISTS_DEFINED = new WeakMap<Value, string>();

/** @internal Remembers that the definition `name` gives `list`, which names it as a struct's provenance names a struct (SPEC §4.5). */
export function listDefinedAs(list: ValueOf<"list">, name: string): void {
  if (!LISTS_DEFINED.has(list)) LISTS_DEFINED.set(list, name);
}

/** @internal The definition that gives `list`, where one does. */
export const definitionOfList = (list: ValueOf<"list">): string | undefined => LISTS_DEFINED.get(list);

const READ_AS = new WeakMap<Value, Definition>();

/** @internal Remembers that `value` is `definition`'s value as a reference to it reads it, placed where the reference is written: its provenance, as a struct's names the definition it was written against (SPEC §4.5). */
export function readAs<T extends Value>(value: T, definition: Definition): T {
  READ_AS.set(value, definition);
  return value;
}

/** @internal The definition `value` is as a reference to it reads it, where it is one. */
export const definitionReadAs = (value: Value): Definition | undefined => READ_AS.get(value);
