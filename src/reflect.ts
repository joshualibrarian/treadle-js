import { isPrimitiveType, isScalarType } from "./ast.ts";
import { DEFAULT_BUDGETS } from "./budgets.ts";
import { defineOwnField, getOrCreate, PathMemo } from "./collections.ts";
import type { Evaluation } from "./evaluation.ts";
import { exportNumber, type Measured, measuredExports } from "./export.ts";
import { type Binding, definitionStep, writtenOperands } from "./fields.ts";
import { withinHostStack } from "./host-stack.ts";
import { definitionNamed, fieldNamed } from "./names.ts";
import { numberValueOf } from "./numbers.ts";
import { rangeKind } from "./scalar-meet.ts";
import type {
  SchemaAnnotations,
  SchemaAxis,
  SchemaConditional,
  SchemaDefinition,
  SchemaField,
  SchemaKeyRule,
  SchemaType,
  SchemaUnit,
} from "./schema.ts";
import type { Span } from "./source.ts";
import { referencesRead } from "./syntax.ts";
import { verify } from "./treadle.ts";
import { unitText } from "./unit-text.ts";
import { isBaseUnit, measureDimension, type UnitDeclaration, unitSize } from "./units.ts";
import { BOTTOM, definitionReadAs, isKeyed, itemsOf, type KeyedValue, type Value, type ValueOf } from "./value.ts";
import { pathText } from "./value-text.ts";

/** Each `#definition` the bundle holds, the root's and each one written inside a container, once, by its path, as data (SPEC §12.3); none for a load a budget stopped, or past this host's stack. */
export function describeDefinitions(evaluation: Evaluation): ReadonlyMap<string, SchemaDefinition> {
  return withinHostStack(
    () => {
      const definitions = definitionsOf(evaluation);
      const described = new Map<string, SchemaDefinition>();
      const reflector = new Reflector(definitionNames(definitions), stepsOf(evaluation));
      for (const [path, binding] of definitions) {
        if (!binding.value) continue;
        described.set(path, {
          path,
          scope: pathText(binding.path!.slice(0, -1), { whole: true }),
          name: binding.key!,
          docs: docsOf(binding),
          annotations: reflector.annotationData(annotationsAt(binding)),
          type: reflector.type(binding.value, { top: true }),
        });
      }
      return described;
    },
    () => new Map(),
  );
}

/** One value's shape as a host-neutral type, a definition of `evaluation` named where the value is one; `unknown`, as ⊥ is, past this host's stack. */
export function describeType(value: Value, evaluation?: Evaluation): SchemaType {
  return withinHostStack(
    () =>
      new Reflector(definitionNames(evaluation && definitionsOf(evaluation)), stepsOf(evaluation)).type(value, {
        top: true,
      }),
    () => ({ kind: "unknown", note: "error" }),
  );
}

/** Each oracle's contract, by the name it declares, as a host-neutral type: one that names a definition is a reference to it (SPEC §12.3, §10.3); none for a load a budget stopped, which declares none, or past this host's stack. */
export function describeContracts(evaluation: Evaluation): ReadonlyMap<string, SchemaType> {
  return withinHostStack(
    () => {
      const names = definitionNames(definitionsOf(evaluation));
      // A definition a contract names is read apart from the bundle's reading of it, and named as the same (SPEC §10.3).
      const readApart = new Set(
        Object.values(evaluation.declarations.contracts).flatMap((contract) => contract.definitions ?? []),
      );
      for (const definitions of readApart) {
        const apart = definitionNames(pathsOf(definitions));
        for (const [value, path] of apart.byValue) if (!names.byValue.has(value)) names.byValue.set(value, path);
        for (const [binding, path] of apart.byBinding)
          if (!names.byBinding.has(binding)) names.byBinding.set(binding, path);
      }
      const reflector = new Reflector(names, stepsOf(evaluation));
      const described = new Map<string, SchemaType>();
      for (const [name, contract] of Object.entries(evaluation.declarations.contracts)) {
        described.set(name, reflector.type(contract.shape));
      }
      return described;
    },
    () => new Map(),
  );
}

/** What the definition at `path`, `#recipe` or `menu.#course`, says of itself (SPEC §4.4); undefined where it says nothing, or a budget stopped the load. */
export function annotationsOf(evaluation: Evaluation, path: string): Value | undefined;
/** A struct's or a sequence's own annotations, or, given `field`, what describes that field of it (SPEC §4.4); undefined where none. */
export function annotationsOf(value: Value | undefined, field?: string): Value | undefined;
export function annotationsOf(target: Evaluation | Value | undefined, step?: string): Value | undefined {
  return withinHostStack(
    () => {
      if (target !== undefined && "root" in target) {
        const binding = step === undefined ? undefined : definitionsOf(target).get(step);
        return binding && annotationsAt(binding);
      }
      if (!isKeyed(target)) return undefined;
      if (step === undefined) return target.annotations;
      const binding = target.fields.get(step);
      return binding && annotationsAt(binding);
    },
    () => undefined,
  );
}

/** The paths of the definitions a struct was written against, in the meet's order (SPEC §4.5). */
export function provenanceOf(value: Value | undefined): readonly string[] {
  return value?.kind === "struct"
    ? (value.provenance ?? []).map((definition) =>
        pathText(definition.path ?? [definitionStep(definition.key)], { whole: true }),
      )
    : [];
}

/** The binding a reference to `name` reads where `binding` is written, as the evaluator finds it (SPEC §3.5): the innermost
 *  field in scope, a parameter of the call that wrote it among them; with `definition`, the definition `#name` (SPEC §4.4).
 *  None where nothing in scope declares it. */
export function bindingNamed(
  binding: Binding,
  name: string,
  { definition = false }: { definition?: boolean } = {},
): Binding | undefined {
  return withinHostStack(
    () => (definition ? definitionNamed : fieldNamed)(binding.scope, name),
    () => undefined,
  );
}

/** A name a field's text reads: the binding it reads, as `bindingNamed` finds it where the entry reading it is written, the
 *  members it selects of it in order, and where the name is written. */
export interface NameRead {
  readonly name: string;
  readonly definition: boolean;
  readonly members: readonly string[];
  readonly binding: Binding | undefined;
  readonly span: Span;
}

/** Each name the entries that write a field read, each found where its entry is written (SPEC §3.5): the field's own and
 *  every one it meets as written, so a field a shape's template gives reads what a document writes into it; outside the
 *  literals and functions an entry holds, whose fields read their own. */
export function namesRead(binding: Binding): readonly NameRead[] {
  return withinHostStack(
    () =>
      writtenOperands(binding).flatMap((operand) =>
        referencesRead(operand.expr).map(({ name, definition, members, span }) => ({
          name,
          definition,
          members,
          span,
          binding: (definition ? definitionNamed : fieldNamed)(operand.scope, name),
        })),
      ),
    () => [],
  );
}

/** What describes a field or a definition: what was said of it, else what its own value says of itself (SPEC §4.4). */
const annotationsAt = ({ annotations, value }: Binding): Value | undefined =>
  annotations ?? (isKeyed(value) ? value.annotations : undefined);

/** A field's or a definition's `///` comments. */
const docsOf = (binding: Binding): readonly string[] => binding.docs ?? [];

const NO_ANNOTATIONS: SchemaAnnotations = Object.freeze({});

/** The most values reflection exports annotations to: the load's steps budget, as its export is held to (SPEC §11). */
const stepsOf = (evaluation: Evaluation | undefined): number => (evaluation?.budget.budgets ?? DEFAULT_BUDGETS).steps;

/** Every definition the bundle holds, each once, by its path, in the order the tree reaches them: a container's definitions, each with those it holds, before its fields; none for a load a budget stopped, which reflects nothing (SPEC §12.3). */
function definitionsOf(evaluation: Evaluation): ReadonlyMap<string, Binding> {
  return getOrCreate(heldDefinitions, evaluation, () => {
    verify(evaluation);
    const found = new Map<string, Binding>();
    const reached = new Set<Value | Binding>();
    const unread: ({ value: Value } | { declared: Binding })[] =
      evaluation.root.kind === "struct" ? [{ value: evaluation.root }] : [];
    for (let next = unread.pop(); next; next = unread.pop()) {
      if ("declared" in next) {
        found.set(pathText(next.declared.path!, { whole: true }), next.declared);
        if (next.declared.value) unread.push({ value: next.declared.value });
        continue;
      }
      const { value } = next;
      if (reached.has(value)) continue;
      reached.add(value);
      const parts: ({ value: Value } | { declared: Binding })[] = [];
      if (value.kind === "deferred") parts.push({ value: value.get() });
      else if (isKeyed(value)) {
        for (const declared of value.definitions?.values() ?? []) {
          // A definition a container is met with is the one written where it was written (SPEC §4.1).
          if (reached.has(declared) || !declared.path) continue;
          reached.add(declared);
          parts.push({ declared });
        }
        for (const field of value.fields.values()) if (field.value) parts.push({ value: field.value });
      } else if (value.kind === "list") {
        for (const item of [...itemsOf(value), ...(value.tail ? [value.tail] : [])]) parts.push({ value: item });
      } else if (value.kind === "disjunction") {
        for (const arm of value.arms) parts.push({ value: arm.value });
      } else if (value.kind === "conjunction") {
        for (const part of value.parts) parts.push({ value: part });
      }
      unread.push(...parts.reverse());
    }
    return found;
  });
}

const heldDefinitions = new WeakMap<Evaluation, ReadonlyMap<string, Binding>>();

/** The root's definitions, by name, by their paths instead. */
const pathsOf = (definitions: ReadonlyMap<string, Binding>): Map<string, Binding> =>
  new Map([...definitions].map(([name, binding]) => [pathText([definitionStep(name)], { whole: true }), binding]));

/** Each definition's path by its value and by the definition; an alias's, `#b: #a`, the path of the definition it names (SPEC §4.1). */
interface DefinitionNames {
  readonly byValue: Map<Value, string>;
  readonly byBinding: Map<Binding, string>;
}

function definitionNames(definitions: ReadonlyMap<string, Binding> = new Map()): DefinitionNames {
  const byValue = new Map<Value, string>();
  const byBinding = new Map<Binding, string>();
  for (const [path, binding] of definitions) {
    // A definition that is ⊥ names no other ⊥ (SPEC §12.3).
    if (!binding.value || binding.value.kind === "bottom") continue;
    byBinding.set(binding, path);
    if (!byValue.has(binding.value)) byValue.set(binding.value, path);
  }
  return { byValue, byBinding };
}

type Composite = ValueOf<"disjunction" | "conjunction" | "list" | "struct" | "sequence">;

const isComposite = (value: Value): value is Composite =>
  value.kind === "disjunction" || value.kind === "conjunction" || value.kind === "list" || isKeyed(value);

/** One reflection: each value's type worked out once and equal types one object, so a value many paths share is walked once (SPEC §11). */
class Reflector {
  /** Each composite's type, where no walk below it met a composite on its path again. */
  private readonly reflected = new Map<Value, SchemaType>();
  private readonly walk = new PathMemo<Value>();
  private readonly types = new InternedTypes();
  /** Each set of annotations as data, by identity; what they hold exported in one walk held to `most` values. */
  private readonly annotationSets = new Map<Value, SchemaAnnotations>();
  private readonly measured: (value: Value) => Measured | undefined;

  /** The definitions each path names. */
  private readonly named = new Map<string, Value[]>();

  /** Each definition's path, by its value. */
  private readonly names: ReadonlyMap<Value, string>;
  /** Each definition's path, by the definition, which a reference's reading of it names (SPEC §4.5). */
  private readonly paths: ReadonlyMap<Binding, string>;

  constructor(
    { byValue, byBinding }: DefinitionNames,
    private readonly most: number,
  ) {
    this.names = byValue;
    this.paths = byBinding;
    for (const [definition, path] of byValue) getOrCreate(this.named, path, () => []).push(definition);
    this.measured = measuredExports(most);
  }

  /** Annotations as data, as export writes them: one that holds a ⊥, or exports to nothing, is left out; a set that would export past `most` values, all of it (SPEC §4.4, §11, §12.1). */
  annotationData(annotations: Value | undefined): SchemaAnnotations {
    if (!isKeyed(annotations)) return NO_ANNOTATIONS;
    return getOrCreate(this.annotationSets, annotations, () => {
      const data: Record<string, unknown> = {};
      let size = 1;
      for (const [key, annotation] of annotations.fields) {
        const measured = annotation.value && this.measured(annotation.value);
        if (!measured || measured.holdsBottom || measured.data === undefined) continue;
        size += measured.size;
        defineOwnField(data, key, measured.data);
      }
      return size > this.most || Object.keys(data).length === 0 ? NO_ANNOTATIONS : data;
    });
  }

  /** `value`'s type; `top` describes a definition's own shape, rather than a reference to it, without its own annotations. */
  type(value: Value, { top = false } = {}): SchemaType {
    if (value.kind === "deferred") return this.type(value.get(), { top });
    // What a shape computes from what it leaves open is what it must meet (SPEC §3.5).
    if (value.kind === "awaiting") {
      return value.constraint ? this.type(value.constraint, { top }) : this.types.one({ kind: "any" });
    }
    const named = top ? undefined : this.nameOf(value);
    if (named !== undefined) return this.types.one({ kind: "reference", path: named });
    if (!isComposite(value)) return this.types.one(scalarType(value));
    return this.walk.once(
      value,
      top ? new Map() : this.reflected,
      () => this.types.one({ kind: "unknown", note: "cyclic" }),
      () => this.types.one((top ? undefined : this.referenced(value)) ?? this.composite(value, { top })),
    );
  }

  /** The path of the definition `value` is: a reference's reading of it, its provenance where another fragment met it, or its own value (SPEC §4.5, §12.3). */
  private nameOf(value: Value): string | undefined {
    const read = definitionReadAs(value);
    return (read && this.paths.get(read)) ?? this.names.get(value);
  }

  /** The definition a struct is, where it was written against one alone and admits what it admits, with what it says beside it (SPEC §4.4, §12.3). */
  private referenced(value: Composite): SchemaType | undefined {
    if (value.kind !== "struct" || value.provenance?.length !== 1) return undefined;
    const path = pathText(value.provenance[0]!.path ?? [], { whole: true });
    const definition = this.named
      .get(path)
      ?.find(
        (named): named is ValueOf<"struct"> =>
          named.kind === "struct" && (named.fields === value.fields || this.sameShape(value, named)),
      );
    if (!definition) return undefined;
    const reference = this.types.one({ kind: "reference", path });
    const described = this.described(value, definition);
    return described ? { kind: "all", parts: [reference, this.types.one(described)] } : reference;
  }

  /** What a struct's annotations and its fields' say where they are not the definition's, as a struct whose fields admit anything (SPEC §4.4). */
  private described(value: ValueOf<"struct">, definition: ValueOf<"struct">): SchemaType | undefined {
    const said = (annotations: Value | undefined, theirs: Value | undefined): SchemaAnnotations =>
      annotations === theirs ? NO_ANNOTATIONS : this.annotationData(annotations);
    const fields = [...value.fields].flatMap(([key, field]): SchemaField[] => {
      const theirs = definition.fields.get(key);
      const annotations = said(annotationsAt(field), theirs && annotationsAt(theirs));
      const docs = field.docs === theirs?.docs ? [] : docsOf(field);
      if (annotations === NO_ANNOTATIONS && !docs.length) return [];
      return [{ name: key, required: false, type: this.types.one({ kind: "any" }), docs, annotations }];
    });
    const annotations = said(value.annotations, definition.annotations);
    if (!fields.length && annotations === NO_ANNOTATIONS) return undefined;
    return { kind: "struct", fields, closed: false, keyRules: [], conditionals: [], annotations };
  }

  /** The definition `value` was written with from `index` on, a disjunction whose arms it holds there, in its order and with its defaults, and its path (SPEC §12.3). */
  private heldAt(value: ValueOf<"disjunction">, index: number): { arms: number; path: string } | undefined {
    const union = value.arms[index]!.via;
    const path = union?.kind === "disjunction" ? this.nameOf(union) : undefined;
    const holds =
      union?.kind === "disjunction" &&
      union.arms.every((arm, offset) => {
        const held = value.arms[index + offset];
        return held?.via === union && held.value === arm.value && held.isDefault === arm.isDefault;
      });
    return path !== undefined && holds ? { arms: union.arms.length, path } : undefined;
  }

  /** A disjunction's arms, each run of them that is a definition's arms as that definition (SPEC §12.3). */
  private union(value: ValueOf<"disjunction">): SchemaType {
    const arms: SchemaType[] = [];
    const oneDefault = value.arms.filter((arm) => arm.isDefault).length === 1;
    let defaultIndex: number | undefined;
    for (let index = 0; index < value.arms.length; ) {
      const held = this.heldAt(value, index);
      const length = held?.arms ?? 1;
      if (oneDefault && value.arms.slice(index, index + length).some((arm) => arm.isDefault))
        defaultIndex = arms.length;
      arms.push(held ? this.types.one({ kind: "reference", path: held.path }) : this.type(value.arms[index]!.value));
      index += length;
    }
    return { kind: "union", arms, ...(defaultIndex === undefined ? {} : { defaultIndex }) };
  }

  private sameShape(value: ValueOf<"struct">, definition: ValueOf<"struct">): boolean {
    if (Boolean(value.closed) !== Boolean(definition.closed)) return false;
    if (value.fields.size !== definition.fields.size) return false;
    for (const key of value.fields.keys()) if (!definition.fields.has(key)) return false;
    if ((value.keyRules?.length ?? 0) !== (definition.keyRules?.length ?? 0)) return false;
    const presentOn = (struct: ValueOf<"struct">) =>
      (struct.requirements ?? []).map((requirement) => requirement.whenPresent).join(" ");
    if (presentOn(value) !== presentOn(definition)) return false;
    const required = (struct: ValueOf<"struct">) => [...(struct.required ?? [])].sort().join(" ");
    if (required(value) !== required(definition)) return false;
    const typeOf = (field: Binding | undefined) => (field?.value ? this.type(field.value) : undefined);
    return [...value.fields].every(([key, field]) => typeOf(field) === typeOf(definition.fields.get(key)));
  }

  private composite(value: Composite, { top }: { top: boolean }): SchemaType {
    switch (value.kind) {
      case "disjunction":
        return this.union(value);
      case "conjunction":
        return { kind: "all", parts: value.parts.map((part) => this.type(part)) };
      case "list": {
        const items = itemsOf(value).map(readDeferred);
        const tail = value.tail && readDeferred(value.tail);
        // A list that holds a ⊥, as an item or as its tail, is ⊥ (SPEC §12.2, §12.3).
        if ([...items, tail].some((part) => part?.kind === "bottom")) return { kind: "unknown", note: "error" };
        return {
          kind: "list",
          items: items.map((item) => this.type(item)),
          ...(tail ? { tail: this.type(tail) } : {}),
        };
      }
      case "struct":
      case "sequence":
        return this.shape(value, { top });
    }
  }

  private shape(value: KeyedValue, { top }: { top: boolean }): SchemaType {
    return {
      kind: value.kind,
      // An annotation describes a field, and declares none (SPEC §4.4).
      fields: [...value.fields]
        .filter(([, field]) => field.annotationsOnly !== true)
        .map(([key, field]) => this.field(value, key, field)),
      closed: value.closed === true,
      keyRules: this.keyRulesOf(value),
      conditionals: value.kind === "struct" ? this.conditionalsOf(value) : [],
      annotations: top ? NO_ANNOTATIONS : this.annotationData(value.annotations),
    };
  }

  private field(container: KeyedValue, key: string, field: Binding): SchemaField {
    return {
      name: key,
      required: container.required?.has(key) === true,
      // A load reads whole what it declares; a field it left unread is one a budget stopped it before (SPEC §11).
      type: this.type(field.value ?? BOTTOM),
      docs: docsOf(field),
      annotations: this.annotationData(annotationsAt(field)),
    };
  }

  /** Each `?name: { … }` with the fields it requires (SPEC §4.3). */
  private conditionalsOf(value: ValueOf<"struct">): SchemaConditional[] {
    return (value.requirements ?? []).flatMap((requirement) => {
      const shape = requirement.shape.get();
      if (shape.kind !== "struct") return [];
      const requires = [...shape.fields]
        .filter(([key]) => shape.required?.has(key))
        .map(([key, field]) => this.field(shape, key, field));
      return [{ whenPresent: requirement.whenPresent, requires }];
    });
  }

  private keyRulesOf(value: KeyedValue): SchemaKeyRule[] {
    return (value.keyRules ?? []).flatMap((rule): SchemaKeyRule[] => {
      const type = rule.shape ? this.type(rule.shape.get()) : this.types.one({ kind: "any" });
      if (rule.predicate.kind === "any") return [{ negated: false, type }];
      if (rule.predicate.kind === "facet") return [{ axis: rule.predicate.facet, negated: false, type }];
      if (rule.predicate.kind === "units") return [{ axis: rule.predicate.measure, negated: false, type }];
      const pattern = rule.predicate.pattern.get();
      if (pattern.kind !== "pattern") return [];
      return [{ pattern: pattern.pattern.source, negated: rule.predicate.kind === "excluding", type }];
    });
  }
}

/** `value`, read where it is deferred. */
const readDeferred = (value: Value): Value => (value.kind === "deferred" ? readDeferred(value.get()) : value);

function scalarType(value: Exclude<Value, Composite | ValueOf<"deferred" | "awaiting">>): SchemaType {
  switch (value.kind) {
    case "type":
      if (value.name === "top") return { kind: "any" };
      if (isScalarType(value.name)) return { kind: "scalar", name: value.name };
      return isPrimitiveType(value.name) ? { kind: "function" } : { kind: "tag", name: value.name };
    case "string":
    case "boolean":
      return { kind: "literal", value: value.value };
    case "number":
      return { kind: "literal", value: exportNumber(value) };
    case "null":
      return { kind: "literal", value: null };
    case "quantity":
      return { kind: "quantity", value: exportNumber(numberValueOf(value)), unit: value.unit };
    case "measure":
      return { kind: "measure", name: value.name };
    case "key":
      return { kind: "key", axis: value.axis, key: value.key };
    case "keys":
      return { kind: "keys", axis: value.axis };
    case "pattern":
      return value.datum === true
        ? { kind: "literal", value: value.pattern.source }
        : { kind: "pattern", source: value.pattern.source };
    case "instant":
      return { kind: "literal", value: value.ms };
    case "tagged":
      return { kind: "literal", value: value.text };
    case "range": {
      const { low, high } = value;
      if (rangeKind(value) !== "number") return { kind: "unknown", note: "range" };
      return {
        kind: "range",
        ...(low?.kind === "number" ? { low: exportNumber(low) } : {}),
        ...(high?.kind === "number" ? { high: exportNumber(high) } : {}),
      };
    }
    case "formula":
      return { kind: "formula" };
    case "function":
      return { kind: "function" };
    case "bottom":
      return { kind: "unknown", note: "error" };
  }
}

/** Types made one object where they are equal: each told by its own parts, its parts' identities and its annotations' content, each object of that told once, so in time linear in its size. */
class InternedTypes {
  private readonly byText = new Map<string, SchemaType>();
  private readonly ids = new Map<object, number>();
  /** Each object of annotation data by identity, and by its text, as the number that tells its content. */
  private readonly dataIds = new Map<object, number>();
  private readonly dataByText = new Map<string, number>();

  one(type: SchemaType): SchemaType {
    const text = JSON.stringify(type, (key, part: unknown) => {
      if (key === "" || typeof part !== "object" || part === null) return part;
      if (key === "annotations") return { "@": this.dataId(part) };
      const id = this.ids.get(part);
      return id === undefined ? part : { "#": id };
    });
    const known = this.byText.get(text);
    if (known) return known;
    this.byText.set(text, type);
    this.ids.set(type, this.ids.size);
    return type;
  }

  private dataId(data: object): number {
    const known = this.dataIds.get(data);
    if (known !== undefined) return known;
    const text = JSON.stringify(data, (key, part: unknown) =>
      key !== "" && typeof part === "object" && part !== null ? { "@": this.dataId(part) } : part,
    );
    const id = getOrCreate(this.dataByText, text, () => this.dataByText.size);
    this.dataIds.set(data, id);
    return id;
  }
}

/** Each axis, in declaration order, which for facets is nesting order (SPEC §12.3, §6.1): a measure with its units and their sizes, a facet with its keys; none for a load a budget stopped, which declares none. */
export function describeAxes(evaluation: Evaluation): readonly SchemaAxis[] {
  verify(evaluation);
  const { units, facets, axes: named } = evaluation.declarations;
  const unitsOf = new Map<string, [string, UnitDeclaration][]>();
  for (const entry of Object.entries(units)) getOrCreate(unitsOf, entry[1].measure, () => []).push(entry);
  const order = new Set([...named, ...unitsOf.keys(), ...Object.keys(facets)]);
  return [...order].map((name): SchemaAxis => {
    if (Object.hasOwn(facets, name)) {
      const { keys, pattern } = facets[name]!;
      return { kind: "facet", name, ...(keys ? { keys } : pattern !== undefined ? { pattern } : {}) };
    }
    const dimension = measureDimension(units, name);
    const measured = unitsOf.get(name) ?? [];
    const base = measured.find(([, unit]) => isBaseUnit(unit))?.[0];
    return {
      kind: "measure",
      name,
      units: measured.map(([unit, declared]) => describeUnit(unit, declared)),
      dimension: { ...dimension },
      derived: !(Object.keys(dimension).length === 1 && dimension[name] === 1),
      ...(base !== undefined ? { base } : {}),
    };
  });
}

function describeUnit(name: string, unit: UnitDeclaration): SchemaUnit {
  // A float size past a double is exact all the same, and written as an exact number past a double is (SPEC §6.2, §12.1).
  const exact = Number.isFinite(unit.size)
    ? unitSize(unit)
    : numberValueOf({ value: unit.size, exact: unit.floatSize });
  const size = exportNumber(exact);
  switch (unit.kind) {
    case "linear":
      return { name, kind: "linear", size };
    case "offset":
      return { name, kind: "offset", size, zero: exportNumber(unit.zero) };
    case "logarithmic":
      return {
        name,
        kind: "logarithmic",
        size,
        decade: { number: exportNumber(unit.decade.number), unit: unitText(unit.decade.unit) },
      };
  }
}
