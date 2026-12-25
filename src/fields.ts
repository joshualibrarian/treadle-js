import { type Expr, ungrouped } from "./ast.ts";
import { exactly, getOrCreate } from "./collections.ts";
import type { ContractCheck } from "./declarations.ts";
import type { Evaluator } from "./evaluator.ts";
import type { FacetStamp } from "./facets.ts";
import type { Place } from "./place.ts";
import type { Scope } from "./scope.ts";
import { HOST_FRAGMENT_INDEX, noPlace, type Span } from "./source.ts";
import { holdsOnlyAnnotations } from "./syntax.ts";
import {
  isKeyed,
  type KeyedFields,
  type KeyedValue,
  type KeyRule,
  type Lazy,
  type ShapeMark,
  type Value,
} from "./value.ts";

/** A field or a definition of a struct or a sequence. A host reads `value`, `docs`, `annotations` and `span`. */
export interface Binding {
  /** What the field holds; none where nothing gave it a value. */
  value?: Value;
  /** Its doc comments (SPEC §2.1). */
  docs?: readonly string[];
  /** What was said about the field itself (SPEC §4.4). */
  annotations?: Value;
  /** Where it is written. */
  span: Span;
  /** @internal Whether its value is still to be read, being read, or read. */
  state: "pending" | "forcing" | "done";
  /** @internal Reads its value where it is still to be read, handed the field it computes. */
  compute?: (field: Binding) => Value;
  /** @internal Reads the host's datum it holds (SPEC §10.2). */
  hostGetter?: () => unknown;
  /** @internal The part of a contract its value answers to (SPEC §10.3). */
  contractCheck?: ContractCheck;
  /** @internal Its key in its container. */
  key?: string;
  /** @internal Where it is, from the root. */
  path?: Path;
  /** @internal The container whose fields were being decided where it was written, in a condition, a source or a computed key: what it says is said of that container (SPEC §12.2). */
  decidingAt?: Path;
  /** @internal Where the shapes a gather composed came together, which the gathers its fold makes compose at (SPEC §3.2). */
  site?: string;
  /** @internal What its entry writes. */
  expr: Expr;
  /** @internal Where its entry reads names. */
  scope: Scope;
  /** @internal The shape `expr` is written in; its fragment is the span's. */
  shape?: ShapeMark;
  /** @internal Written `#name`: a definition, held in its container's `definitions`. */
  definition?: boolean;
  /** @internal Written with `=`: an edit (SPEC §9). */
  edit?: boolean;
  /** @internal Written by a malformed entry: ⊥ (SPEC §12.2). */
  malformed?: boolean;
  /** @internal Written by a comprehension or a conditional entry, or under a computed key (SPEC §3.5). */
  generated?: boolean;
  /** @internal A shape's slot no value has answered. */
  slot?: boolean;
  /** @internal Required by the shape that writes it (SPEC §4.3). */
  demanded?: boolean;
  /** @internal Where the first declaration that requires it writes it (SPEC §4.3). */
  requiredAt?: Span;
  /** @internal Written only by braces of annotations, which declare no field (SPEC §4.4). */
  annotationsOnly?: boolean;
  /** @internal What braces a shape writes for it declare of what is said of it, an annotation shape (SPEC §4.4). */
  declares?: Value;
  /** @internal Every operand that writes it, in chain order, its own entry first (SPEC §2.7, §3.3). */
  chain: Operand[];
  /** @internal The names of the fields beside it that its entry reads (SPEC §3.5). */
  siblingsRead?: ReadonlySet<string>;
  /** @internal Reads it in a container it is met into (SPEC §3.5). */
  readInContainer?: ContainerReader;
  /** @internal The field before its claim's requirements were applied, as its operands give it (SPEC §4.3). */
  beforeSettling?: Binding;
  /** @internal Where the literal that writes it is (SPEC §3.5). */
  place?: Place;
  /** @internal A constant the host handed in (SPEC §10.2). */
  hostConstant?: boolean;
}

/** What every operand of a field's chain carries: where it is in the chain, where it is written, and whether an edit after it cuts it (SPEC §2.7, §9). */
interface OperandBase {
  /** Its fragment's place in load order, the host's constants first: operands of one place keep the order they are bound in (SPEC §2.7). */
  readonly order: number;
  readonly span: Span;
  /** The field whose chain its text is written in. */
  readonly origin: Path;
  /** Before the chain's last edit: a claim's gives nothing, a shape's its constraints (SPEC §9). */
  readonly beneath?: true;
  /** A field of a key rule's shape: it judges the data the rest of the chain gives (SPEC §4.2). */
  readonly judges?: true;
  readonly contribution?: Contribution;
}

/** The literal an operand is written in, as one of the entries of its name there: a literal's entries meet in no order (SPEC §2.2, §9). */
export interface Contribution {
  /** One for every entry of the name in the literal, whichever block of the literal writes it. */
  readonly literal: object;
  readonly entry: object;
}

const NAMED_IN = new WeakMap<object, Map<string, object>>();

/** The literal of the entries named `key` that `literal`'s entries write, one for all its blocks (SPEC §2.2). */
export const literalWithin = (literal: object, key: string): object =>
  getOrCreate(
    getOrCreate(NAMED_IN, literal, () => new Map()),
    key,
    () => ({}),
  );

/** An entry written in the chain's own text, read where it is written (SPEC §3.3, §9). */
export interface WrittenOperand extends OperandBase {
  readonly kind: "written";
  readonly expr: Expr;
  readonly scope: Scope;
  readonly shape?: ShapeMark;
  readonly edit?: true;
  readonly malformed?: true;
}

/** A field of a container met in: a claim's handed over as it is built, a shape's read again in the container it lands in (SPEC §3.5). */
export interface FieldOperand extends OperandBase {
  readonly kind: "handed" | "template";
  readonly field: Binding;
  /** The container the field is written in. */
  readonly home: Container;
  /** The container the field lands in; none in a composition of shapes, which reads each as written until it lands (SPEC §3.5). */
  readonly landed?: Container;
}

/** A key rule's shape claiming the field, read in the container it lands in: it judges what the field holds as data (SPEC §4.2). */
export interface RuleOperand extends OperandBase {
  readonly kind: "rule";
  readonly rule: KeyRule & { shape: Lazy };
  readonly landed: Container;
}

/** An operand of a field's chain, met with the others when the field is read (SPEC §2.7, §3.3, §4.2, §9). */
export type Operand = WrittenOperand | FieldOperand | RuleOperand;

/** What an entry writes, where it is written and reads names, and how. */
interface Written {
  expr: Expr;
  scope: Scope;
  span: Span;
  shape?: ShapeMark;
  edit?: boolean;
  malformed?: boolean;
}

/** What an entry at `span` writes for the field at `origin`, as an operand of its chain. */
export function writtenOperand(
  { expr, scope, span, shape, edit, malformed }: Written,
  origin: Path,
  contribution?: Contribution,
): WrittenOperand {
  return {
    kind: "written",
    order: loadOrder(span.fragmentIndex),
    span,
    origin,
    expr,
    scope,
    ...(shape ? { shape } : {}),
    ...(edit ? { edit: true } : {}),
    ...(malformed ? { malformed: true } : {}),
    ...(contribution ? { contribution } : {}),
  };
}

/** Whether `operand` is its definition's own name, `#a: #a`, which adds nothing to the others (SPEC §3.2). */
function namesItself(field: Binding, operand: Operand): boolean {
  const written = operand.kind === "written" ? ungrouped(operand.expr) : undefined;
  return field.definition === true && written?.kind === "reference" && written.definition && written.name === field.key;
}

/** `operand` put in `field`'s chain after every operand it does not come before; first, it is the field's own entry. A declaration that names its own definition adds nothing to others (SPEC §2.7, §3.2). */
export function joinChain(field: Binding, operand: WrittenOperand): void {
  const { chain } = field;
  if (namesItself(field, operand) && !chain.every((other) => namesItself(field, other))) return;
  if (!namesItself(field, operand) && chain.every((other) => namesItself(field, other))) chain.length = 0;
  let at = chain.length;
  while (at > 0 && operand.order < chain[at - 1]!.order) at--;
  chain.splice(at, 0, operand);
  if (at === 0) {
    const { expr, scope, span, shape, edit, malformed } = operand;
    Object.assign(field, { expr, scope, span, shape, edit, malformed });
  }
}

/** The entries that write `binding`, in chain order: its written operands, and those of each field met in, a key rule's none (SPEC §2.7). */
export function writtenOperands(binding: { readonly chain: readonly Operand[] }): readonly WrittenOperand[] {
  const { chain } = binding;
  if (chain.every((operand) => operand.kind === "written")) return chain as readonly WrittenOperand[];
  return getOrCreate(WRITTEN, chain, () => {
    // Each entry once, as a shape that describes itself meets its own fields again (SPEC §3.2).
    const seen = new Set<Expr>();
    const visited = new Set<Binding>();
    const written: WrittenOperand[] = [];
    const toVisit = [...chain].reverse();
    for (let operand = toVisit.pop(); operand; operand = toVisit.pop()) {
      if (operand.kind === "written") {
        if (!seen.has(operand.expr)) written.push(operand);
        seen.add(operand.expr);
      } else if (operand.kind !== "rule" && !visited.has(operand.field)) {
        visited.add(operand.field);
        for (let at = operand.field.chain.length - 1; at >= 0; at--) toVisit.push(operand.field.chain[at]!);
      }
    }
    return exactly(written);
  });
}

/** The first entry that writes a field whose operands are `chain`: its first written operand, or that of the first field met in. */
export function firstWritten(chain: readonly Operand[]): WrittenOperand | undefined {
  for (const operand of chain) {
    if (operand.kind === "written") return operand;
    if (operand.kind !== "rule") return firstWritten(operand.field.chain);
  }
  return undefined;
}

const WRITTEN = new WeakMap<readonly Operand[], readonly WrittenOperand[]>();

/** Whether every entry that writes `binding` passes `test`: its first decides where it fails. */
function everyWritten(binding: Binding, test: (written: WrittenOperand) => boolean): boolean {
  const first = firstWritten(binding.chain);
  return (first === undefined || test(first)) && writtenOperands(binding).every(test);
}

/** What a name is found among in a container: its fields and its definitions (SPEC §3.5). */
export type Container = Pick<KeyedFields, "fields" | "definitions">;

/** What a shape writes, read in a container it is met into (SPEC §3.5), by the evaluator reading there: never the one that
 *  bound it, which may be another load's, a base's. */
export type ContainerReader = (container: Container, evaluator: Evaluator) => Value;

/** `?name: { … }`: its shape applies when `name` holds an answer (SPEC §4.3). */
export interface Requirement {
  whenPresent: string;
  shape: Lazy;
  span: Span;
  /** @internal */ readInContainer: ContainerReader;
}

/** The orders a meet's operands give two sequences: what shapes declare, and the entries each holds. */
export interface FieldOrders {
  declared: readonly (readonly string[])[];
  held: readonly (readonly string[])[];
  /** The shapes the operands there are or met: a key a closed one refuses orders nothing (SPEC §3.7). */
  shapes: readonly KeyedValue[];
  /** The claims' sequences there, whose keys a closed shape refuses before any question of order (SPEC §3.7, §4.2). */
  claims: readonly KeyedValue[];
}

/** A comprehension or a conditional entry, which decides a container's fields when the container is whole (SPEC §3.5). */
export interface FieldGenerator {
  /** Runs in `container`, its fields placed after what `earlier` names, reading `landed`; what it says is placed by `report`; gives the fields it made. */
  generate: (
    container: KeyedValue,
    earlier: Earlier,
    report: { spanFor: (written: Span) => Span; path: Path },
    landed?: KeyedValue,
  ) => Iterable<string>;
  /** Whether it could give a field `name`: a lookup of any other need not decide it (SPEC §3.5). */
  mayGive: (name: string) => boolean;
  /** Whether an entry it generates writes `name` under a literal name. */
  names: (name: string) => boolean;
  /** What the fragments before its own wrote, met before it: the fields they name come before its own (SPEC §3.3). */
  before?: KeyedValue;
}

/** What a container's operands before a generator's own named: the fields they wrote, and those the generators before it gave (SPEC §3.7). */
export interface Earlier {
  before?: KeyedValue;
  given: ReadonlySet<string>;
}

/** A definition, `#name: …`, as a struct's provenance records it (SPEC §4.1, §4.5). */
export interface Definition extends Binding {
  /** Its name, without the `#`. */
  readonly key: string;
  readonly definition: true;
}

export const isDefinition = (binding: Binding): binding is Definition =>
  binding.definition === true && binding.key !== undefined;

/** A definition's step on a path, `#name`. */
export interface DefinitionStep {
  readonly definition: string;
}

/** A step to a field or a definition of a container. */
export type KeyStep = string | DefinitionStep;

/** A contract's or an axis's step on a path, `$name` or `~name`: where it is declared, no field of the bundle. */
export interface DeclarationStep {
  readonly sigil: "$" | "~";
  readonly declared: string;
}

/** A step of a path: a field's key, a definition's, a contract's or an axis's, a list's item by index, a list's tail, or a field's annotations. */
export type PathSegment = KeyStep | DeclarationStep | number | typeof LIST_TAIL | typeof ANNOTATIONS;

/** Where a value is, step by step from the root. */
export type Path = readonly PathSegment[];

/** The path `steps` on from `path`, built exact: a binding keeps its path, and V8 gives a spread room to grow (240 bytes against 96, five steps). */
export const pathTo = (path: Path, ...steps: PathSegment[]): Path => path.concat(steps);

export const definitionStep = (name: string): DefinitionStep => ({ definition: name });

export const isDefinitionStep = (step: unknown): step is DefinitionStep =>
  typeof step === "object" && step !== null && "definition" in step;

export const declarationStep = (sigil: DeclarationStep["sigil"], declared: string): DeclarationStep => ({
  sigil,
  declared,
});

export const isDeclarationStep = (step: unknown): step is DeclarationStep =>
  typeof step === "object" && step !== null && "declared" in step;

/** What a facet's stamps wrote. */
export interface Stamped {
  stamps?: readonly FacetStamp[];
}

/** The path from `path` to the field `key` of the `containers` met there: a facet's stamp adds no step to what it stamps (SPEC §6.3). */
export const fieldPath = (path: Path, key: PathSegment, ...containers: (Stamped | undefined)[]): Path =>
  typeof key === "string" && containers.some((container) => container?.stamps?.some((stamp) => stamp.key === key))
    ? path
    : pathTo(path, key);

/** The text a facet's stamp writes in `value` while it is built: a stamp adds no step, so a read of `value` then reads that text (SPEC §6.3). */
export function textBeingBuilt(value: Value | undefined): Binding | undefined {
  if (!value || !isKeyed(value)) return undefined;
  for (const stamp of value.stamps ?? []) {
    const text = value.fields.get(stamp.key);
    if (text?.state === "forcing") return text;
  }
  return undefined;
}

/** Whether `field` is being built: it is computed now, or a text its stamp writes is, so a read of it reads itself (SPEC §3.5, §6.3). */
export const isBuilding = (field: Binding): boolean =>
  field.state === "forcing" || (field.state === "done" && textBeingBuilt(field.value) !== undefined);

/** What `container` holds at `step`: a field, or a definition. */
export const bindingAt = (container: KeyedFields, step: KeyStep): Binding | undefined =>
  typeof step === "string" ? container.fields.get(step) : container.definitions?.get(step.definition);

/** The items of a list past those it writes. */
export const LIST_TAIL: unique symbol = Symbol("tail");

/** What is said of the field the path has reached; the annotation's name follows. */
export const ANNOTATIONS: unique symbol = Symbol("annotations");

/** A copy of `binding` to be read anew: nothing it read, computed or was checked by carries over. */
export function unreadCopy(binding: Binding, changes: Partial<Binding>): Binding {
  const { value: _value, hostGetter: _hostGetter, contractCheck: _contractCheck, ...rest } = binding;
  return { ...rest, state: "pending", ...changes };
}

/** `binding` as its operands give it, before its claim's requirements were applied. */
export const asWrittenOf = (binding: Binding): Binding => binding.beforeSettling ?? binding;

/** Whether a field reads another field by name: what it gives is data, read where it lands (SPEC §3.5, §9). */
export const readsFields = (binding: Binding): boolean => (binding.siblingsRead?.size ?? 0) > 0;

/** What a host writes: no expression of a document. */
export const HOST_EXPRESSION: Expr = { kind: "null", span: noPlace() };

/** A field that holds `value` already, as the host, the language or a reading gives it: written by `expr` at `span`, or by no document's entry. */
export function readyBinding(
  value: Value,
  scope: Scope,
  key?: string,
  { expr = HOST_EXPRESSION, span = HOST_EXPRESSION.span }: { expr?: Expr; span?: Span } = {},
): Binding {
  const written = { expr, scope, span };
  return { state: "done", key, value, ...written, chain: [writtenOperand(written, key === undefined ? [] : [key])] };
}

/** Whether the host gave the field, not a document's entry. */
export const writtenByHost = (binding: Binding): boolean =>
  binding.expr === HOST_EXPRESSION || binding.hostConstant === true;

/** Where `binding` is, or its key alone where nothing placed it. */
export const pathOf = (binding: Binding): Path => binding.path ?? (binding.key !== undefined ? [binding.key] : []);

/** Whether two paths are one, step by step. */
export const samePath = (one: Path, other: Path | undefined): boolean =>
  other !== undefined && one.length === other.length && one.every((step, index) => step === other[index]);

/** Whether `path` is `outer` or lies below it. */
export const isWithin = (path: Path | undefined, outer: Path): boolean =>
  path !== undefined && path.length >= outer.length && outer.every((step, index) => step === path[index]);

/** Where the last entry that writes `binding` is written. */
export const lastWritten = (binding: Binding): Span => writtenOperands(binding).at(-1)?.span ?? binding.span;

/** Where a fragment is in load order, the host's constants first (SPEC §2.7). */
export const loadOrder = (fragmentIndex: number | undefined): number => fragmentIndex ?? HOST_FRAGMENT_INDEX;

/** Whether `span` is written before `other`: in a fragment earlier in load order, or earlier in the same one. */
export const writtenBefore = (span: Span, other: Span): boolean =>
  loadOrder(span.fragmentIndex) < loadOrder(other.fragmentIndex) ||
  (span.fragmentIndex === other.fragmentIndex && span.start < other.start);

/** Each place that wrote the field, in load order (SPEC §2.7). */
export const writtenSpans = (field: Binding): Span[] =>
  writtenOperands(field)
    .map((operand) => operand.span)
    .sort((first, second) => loadOrder(first.fragmentIndex) - loadOrder(second.fragmentIndex));

/** Where the last edit that writes `binding` is written. */
export const lastEdit = (binding: Binding): Span | undefined => lastEditWritten(binding)?.span;

/** The last edit of the field's own chain: where, and what it writes (SPEC §9). */
export function lastEditWritten(binding: Binding): WrittenOperand | undefined {
  const { chain } = binding;
  for (let at = chain.length - 1; at >= 0; at--) {
    const operand = chain[at]!;
    if (operand.kind === "written" && operand.edit) return operand;
  }
  return undefined;
}

/** Whether braces holding only annotations wrote the field, wherever it is written: it constrains nothing (SPEC §4.4). */
export const describesOnly = (field: Binding): boolean => everyWritten(field, writesOnlyAnnotations);

const writesOnlyAnnotations = (written: WrittenOperand): boolean => holdsOnlyAnnotations(written.expr);

/** Whether a field fixes its place in its container: braces holding only annotations fix none, and what else names the field places it (SPEC §3.7). */
export const fixesPlace = (field: Binding): boolean => !field.annotationsOnly && !describesOnly(field);

/** Whether what `written` says is a claim's: it is no definition, and written in no shape (SPEC §3.2). */
export const writtenInClaim = (written: Binding): boolean => written.shape === undefined && !written.definition;

/** A slot no value answered, or braces holding only annotations: no shape judges it. */
export const judgedByNoShape = (binding: Binding): boolean => binding.annotationsOnly === true || binding.slot === true;

/** `value` in place of what `binding`, the field `key` of `fields`, holds: a slot, which other claims may hold, is replaced there by one of the claim's own (SPEC §4.3). */
export function holdValue(fields: Map<string, Binding>, key: string, binding: Binding, value: Value): void {
  if (binding.slot === true) fields.set(key, { ...binding, value });
  else binding.value = value;
}

/** Whether a field of a claim is unfilled: only its shapes wrote it, a value one gives included (SPEC §4.3). */
export const isUnfilled = (field: Binding): boolean => field.slot === true;

/** A field each entry of which is malformed, or holds braces whose every entry is: no shape judges it (SPEC §12.2). */
export const writtenOnlyByMalformedEntries = (binding: Binding): boolean => everyWritten(binding, isMalformed);

const isMalformed = (operand: WrittenOperand): boolean => operand.malformed === true || operand.expr.kind === "error";

/** A shape's fields as the claims that wear it hold them unanswered: its keys in its order, and the slot each is, once a claim holds one (SPEC §4.3). */
export interface ShapeSlots {
  readonly keys: readonly string[];
  readonly declared: ReadonlySet<string>;
  readonly slots: Map<string, Binding>;
}

/** A claim's fields: those its shape gives it unanswered held as the shape has them, in the shape's order ahead of its own, and an entry of its own for each field it writes or answers (SPEC §4.3). */
export class ClaimFields extends Map<string, Binding> {
  /** The shape whose slots it holds; none where every field is an entry of its own. */
  private shape?: ShapeSlots;
  /** How many of the shape's slots it holds. */
  private slotsHeld = 0;

  /** Holds the shape's slots as the shape has them, where its fields begin with the shape's keys in the shape's order: `isSlot` tells the shape's slot from a field of the claim's. */
  holdSlots(shape: ShapeSlots, isSlot: (key: string, field: Binding) => boolean): void {
    const { keys } = shape;
    if (this.shape || super.size < keys.length) return;
    let at = 0;
    for (const key of super.keys()) {
      if (at === keys.length) break;
      if (key !== keys[at++]) return;
    }
    for (const key of keys) {
      const field = super.get(key)!;
      if (!isSlot(key, field)) continue;
      shape.slots.set(key, field);
      super.delete(key);
      this.slotsHeld++;
    }
    if (this.slotsHeld) this.shape = shape;
  }

  override get(key: string): Binding | undefined {
    return super.get(key) ?? (this.shape?.declared.has(key) ? this.shape.slots.get(key) : undefined);
  }

  override has(key: string): boolean {
    return super.has(key) || this.shape?.declared.has(key) === true;
  }

  override get size(): number {
    return super.size + this.slotsHeld;
  }

  override set(key: string, field: Binding): this {
    if (this.shape?.declared.has(key) && !super.has(key)) this.slotsHeld--;
    return super.set(key, field);
  }

  override delete(key: string): boolean {
    if (this.shape?.declared.has(key)) this.ownEveryField();
    return super.delete(key);
  }

  override clear(): void {
    this.shape = undefined;
    this.slotsHeld = 0;
    super.clear();
  }

  override forEach(each: (field: Binding, key: string, fields: Map<string, Binding>) => void, self?: unknown): void {
    for (const [key, field] of this.entries()) each.call(self, field, key, this);
  }

  override entries(): MapIterator<[string, Binding]> {
    return this.inOrder((key, field): [string, Binding] => [key, field]) ?? super.entries();
  }

  override keys(): MapIterator<string> {
    return this.inOrder((key) => key) ?? super.keys();
  }

  override values(): MapIterator<Binding> {
    return this.inOrder((_, field) => field) ?? super.values();
  }

  override [Symbol.iterator](): MapIterator<[string, Binding]> {
    return this.entries();
  }

  /** Each field in order, as `take` gives it: the shape's keys first, held as the shape has them or as the claim answers them, then the claim's own; none where it holds no slot of a shape's. */
  private inOrder<T>(take: (key: string, field: Binding) => T): MapIterator<T> | undefined {
    const { shape } = this;
    return shape && new InOrder(shape, (key) => super.get(key), super.entries(), take);
  }

  /** Every field an entry of its own, in order: what removing one of the shape's needs. */
  private ownEveryField(): void {
    const fields = [...this.entries()];
    this.clear();
    for (const [key, field] of fields) super.set(key, field);
  }
}

/** An iterator as a map's own are, as a class: on the prototype every built-in iterator shares, with whatever helpers the engine gives them, so it needs no `Iterator` global, which an engine before ES2025 lacks. */
const MapStyleIterator = Object.assign(function MapStyleIterator() {}, {
  prototype: Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())) as object,
}) as unknown as abstract new <T>() => MapIterator<T>;

/** A claim's fields in order, the shape's keys first, iterated as a map's own iterator is: a loop that leaves early leaves it where it was. */
class InOrder<T> extends MapStyleIterator<T> {
  private at = 0;

  constructor(
    private readonly shape: ShapeSlots,
    private readonly own: (key: string) => Binding | undefined,
    private readonly rest: Iterator<[string, Binding]>,
    private readonly read: (key: string, field: Binding) => T,
  ) {
    super();
  }

  override next(): IteratorResult<T, undefined> {
    const { keys, declared, slots } = this.shape;
    if (this.at < keys.length) {
      const key = keys[this.at++]!;
      return { done: false, value: this.read(key, this.own(key) ?? slots.get(key)!) };
    }
    for (let entry = this.rest.next(); !entry.done; entry = this.rest.next()) {
      const [key, field] = entry.value;
      if (!declared.has(key)) return { done: false, value: this.read(key, field) };
    }
    return { done: true, value: undefined };
  }
}

/** Whether `fields` begin with `keys` already, each of them it holds in that order. */
function leadsAlready(fields: Map<string, Binding>, keys: Iterable<string>): boolean {
  const order = fields.keys();
  for (const key of keys) {
    if (!fields.has(key)) continue;
    if (order.next().value !== key) return false;
  }
  return true;
}

/** Puts `keys` first, as listed, then the other fields as they stood. */
export function reorderFields(fields: Map<string, Binding>, keys: Iterable<string>): void {
  if (leadsAlready(fields, keys)) return;
  const before = new Map(fields);
  fields.clear();
  for (const key of keys) {
    const binding = before.get(key);
    if (binding && !fields.has(key)) fields.set(key, binding);
  }
  for (const [key, binding] of before) if (!fields.has(key)) fields.set(key, binding);
}

/** A load built over a base writing a root name the base writes: the load is the plain one instead. */
export class BaseClash extends Error {}

/** The field a shape declares that `binding` holds where nothing fills it: what a name read there finds (SPEC §3.5). */
export function unfilledDeclaration(binding: Binding | undefined): Binding | undefined {
  if (binding?.slot !== true) return undefined;
  const declared = binding.chain.find((operand) => operand.kind === "template");
  return declared?.kind === "template" ? declared.field : undefined;
}
