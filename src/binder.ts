import {
  type ComputedField,
  type ContainerLiteral,
  type Entry,
  type Expr,
  type ExprOf,
  type Field,
  type GeneratorEntry,
  isAnnotationEntry,
  isAnyField,
  isContainerLiteral,
  isDirective,
  isGenerator,
  isPlainField,
  isShapeOnly,
  ungrouped,
} from "./ast.ts";
import { foldName } from "./characters.ts";
import { getOrCreate, ownEntry, pushAll } from "./collections.ts";
import type { Gives } from "./comprehensions.ts";
import type { Evaluator } from "./evaluator.ts";
import { type FacetStamp, facetKeys, noAxisMessage, stampOf } from "./facets.ts";
import {
  ANNOTATIONS,
  BaseClash,
  type Binding,
  type ContainerReader,
  definitionStep,
  type Earlier,
  type FieldGenerator,
  fieldPath,
  fixesPlace,
  joinChain,
  type Operand,
  type Path,
  pathOf,
  pathTo,
  type Requirement,
  reorderFields,
  type WrittenOperand,
  writtenOperand,
} from "./fields.ts";
import { withoutMeetsBeforeOtherKinds } from "./fold.ts";
import { keyText, quoted } from "./message-text.ts";
import { ShortCircuit } from "./operators.ts";
import { type ComputedNames, containerAt, Place } from "./place.ts";
import {
  bindingInto,
  bindsAnyOf,
  definitionReferenced,
  isInsideShape,
  type Scope,
  whereWritten,
  writtenIn,
} from "./scope.ts";
import type { Span } from "./source.ts";
import {
  decidesFieldsWhereWhole,
  holdsOnlyAnnotations,
  isLiteralConstant,
  namedKeys,
  namesRead,
  readsNameAnywhere,
  readsNameOutsideLiterals,
} from "./syntax.ts";
import { measureDimension } from "./units.ts";
import {
  BOTTOM,
  type KeyedFields,
  type KeyedValue,
  type KeyPredicate,
  type KeyRule,
  type Lazy,
  type ShapeMark,
  type Value,
} from "./value.ts";
import { valueText } from "./value-text.ts";

/** How what a field reads is read anew: a shape's in each container it is met into, a claim's at its place. */
type ReadsAnew = "shape" | "claim";

/** A container's entries as bound: its scope, the entries that bind, the key rules its computed keys turned out to be, and what decides the rest. */
interface BoundFields {
  scope: Scope;
  entries: readonly Entry[];
  discoveredRules: Map<Entry, KeyRule>;
  generators?: FieldGenerator[];
}

/** What binding a container's entries carries down to each one. */
interface BindingContext {
  /** Where the container is in the bundle (SPEC §3.5). */
  place?: Place;
  readsAnew?: ReadsAnew;
  /** Computed keys that turned out to test names: key rules of the container. */
  discoveredRules: Map<Entry, KeyRule>;
  /** Hears each key placed while a container is bound in passes, and whether it takes the place of what fixed none for it. */
  placing?: (key: string, how?: { takesPlace: boolean }) => void;
  /** The keys refused as written twice while generating: what joins them in says nothing more of them (SPEC §7.2). */
  writtenTwice?: Set<string>;
  /** Inside a template's body, where what binds is generated. */
  generating: boolean;
  /** The shape the container is written in, which its fields' values are (SPEC §3.2). */
  shape?: ShapeMark;
  /** Another container's annotations, whose values only a `?` writes in its shape. */
  annotations?: boolean;
  /** The bundle's root, each of whose entries is read in the fragment it comes from. */
  atRoot?: boolean;
  /** The stamps that wrote the container, whose keys add no step to a path (SPEC §6.3). */
  stamps?: readonly FacetStamp[];
}

/** An entry and the scope it is bound in. */
export interface PlacedEntry {
  entry: Entry;
  scope: Scope;
  /** The fragment a root entry comes from, which it is read in. */
  fragmentIndex?: number;
}

/** An entry run where its container is whole, and the written field it follows. */
interface DeferredEntry extends PlacedEntry {
  after?: string;
}

/** How what generators made joins their container: the written field each key follows in its own literal, what the operands before it named, and what is said where. */
interface Joining {
  follows: (key: string) => string | undefined;
  earlier: Earlier;
  /** The container is a shape: what a template generates there is demanded. */
  shape: boolean;
  report: { spanFor: (written: Span) => Span; path: Path };
  writtenTwice: ReadonlySet<string>;
}

interface ContainerOptions {
  /** A shape's container, which closes where a definition writes it: its unmarked fields are demands. */
  shape?: ShapeMark;
  place?: Place;
  /** A claim's literal at a place, or written as an arm. */
  placed?: boolean;
  /** Another container's annotations. */
  annotations?: boolean;
  /** No meet reads its fields: what decides them waits, as where it is placed (SPEC §7.4). */
  undecided?: boolean;
  /** The stamp that wrote it. */
  stamp?: FacetStamp;
  /** Where the literal is written. */
  at?: Span;
}

/** How a container's fields read names anew: a shape's where met, a claim's at its place, annotations' never. */
function readsAnewIn({ shape, placed, annotations }: ContainerOptions): ReadsAnew | undefined {
  if (annotations) return undefined;
  if (shape !== undefined) return "shape";
  return placed ? "claim" : undefined;
}

/** What decides `container`, read from `scope`: its written fields, a definition's where it wrote them (SPEC §7.3). */
function decidingIn(scope: Scope, container: Scope): Scope {
  const written = writtenIn(scope, container);
  return container.place?.origin ? whereWritten(written) : written;
}

/** The fields a shape's entries demand, each marked where it is required: none optional, malformed or only described (SPEC §4.3, §4.4, §12.2). */
function requiredFields(entries: readonly Entry[], fields: ReadonlyMap<string, Binding>): Set<string> {
  const required = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "field" || entry.definition || entry.optional) continue;
    if (!entry.malformed && entry.value.kind !== "error" && !holdsOnlyAnnotations(entry.value)) {
      required.add(entry.name);
    }
  }
  for (const [key, binding] of fields) if (binding.demanded) required.add(key);
  for (const key of required) {
    const binding = fields.get(key);
    if (binding) binding.requiredAt = binding.span;
  }
  return required;
}

/** Whether deciding `entry` could give a field `name`: a computed key, or an `if` or `for` writing it (SPEC §3.5). */
function mayGive(entry: Entry, name: string, computedNames: ComputedNames): boolean {
  // A computed key a generator repeats may give any name; one written once gives what its read gave.
  if (isGenerator(entry)) {
    return entry.body.entries.some((inner) => inner.kind === "computedField" || mayGive(inner, name, computedNames));
  }
  return entry.kind === "computedField" ? computedNames.mayGive(entry, name) : writesName(entry, name);
}

/** Whether `entry`, or what an `if` or `for` it is generates, writes the field `name` under a literal name. */
function writesName(entry: Entry, name: string): boolean {
  if (isGenerator(entry)) return entry.body.entries.some((inner) => writesName(inner, name));
  return entry.kind === "field" && !entry.annotation && !entry.definition && entry.name === name;
}

/** Each deferred entry with the written field it follows; a malformed entry fixes no place, so none follows it (SPEC §3.7, §12.2). */
function withWrittenFieldBefore(
  entries: readonly Entry[],
  deferred: ReadonlySet<Entry>,
): { entry: Entry; after?: string }[] {
  const out: { entry: Entry; after?: string }[] = [];
  let after: string | undefined;
  for (const entry of entries) {
    if (deferred.has(entry)) out.push({ entry, ...(after !== undefined ? { after } : {}) });
    else if (entry.kind === "field" && !entry.definition && !entry.malformed) after = entry.name;
  }
  return out;
}

/** The scope a field's value is read in: a definition's value is a shape however written (SPEC §3.2, §3.5); an annotation's, a claim (SPEC §4.4). */
function scopeOfValue(
  entry: Field | ComputedField,
  scope: Scope,
  context: BindingContext,
  { definition }: { definition: boolean },
): Scope {
  if (definition && !isInsideShape(scope)) return { fields: new Map(), parent: scope, isShape: true };
  if (context.annotations && !entry.optional && isInsideShape(scope)) {
    return { fields: new Map(), parent: scope, isShape: false, annotatesShape: true };
  }
  return scope;
}

/** The shape a field's value is written in: a definition's, else its container's, but an annotation's (SPEC §3.2). */
function valueShape(field: Field | ComputedField, context: BindingContext): ShapeMark | undefined {
  if (field.kind === "field" && field.definition) return "closed";
  return context.annotations && !field.optional ? undefined : context.shape;
}

/** A name a literal writes twice, as `duplicate-name` says it (SPEC §2.2). */
export const duplicateFieldMessage = (name: string, { sigil = "" } = {}): string =>
  `${quoted(`${sigil}${keyText(name)}`)} is written twice in one literal — write its fields in the first`;

/** A computed key as a fix-it spells it: as written, whatever it yields. */
const COMPUTED_KEY = "(…)";

/** A field's key as written, with a function's parameters. */
const headSpelled = (field: Field): string => {
  const key = `${field.definition ? "#" : ""}${keyText(field.name)}`;
  return field.value.kind === "function" ? `${key}(${field.value.parameters.join(", ")})` : key;
};

/** Why braces of only annotations are written where they describe no field: an item's or an annotation's value (SPEC §4.4). */
export const DESCRIBES_NO_FIELD =
  "braces holding only annotations describe no field here — write them in a field's value, as `name: … & { @name: … }`";

/** A load's binding: each literal's entries bound into one map of lazy fields, written ones, computed keys, then generated; its root's entries and annotations (SPEC §3.5, §7.2). */
export class Binder {
  private readonly refusedEdits = new Set<Entry>();
  /** Edits a shape refuses, bound as malformed entries that still declare their names (SPEC §2.2, §9). */
  private readonly declaringRefusals = new WeakSet<Entry>();
  /** The entries such an edit binds. */
  private readonly declaredByRefusals = new WeakSet<Operand>();
  /** The shapes its literals hold that are not yet read whole: what a base reads before any load over it (`lazyIn`). */
  readonly unread = new Set<Lazy>();

  constructor(private readonly evaluator: Evaluator) {}

  /** A container literal bound where it is written: as an arm, at a place, in a shape. */
  literal(
    literal: ContainerLiteral,
    parent: Scope,
    options: { arm?: boolean; place?: Place; shape?: ShapeMark; undecided?: boolean } = {},
  ): KeyedValue {
    return this.container(literal.kind, literal.entries, parent, {
      shape: options.shape,
      placed: options.arm === true || options.place !== undefined,
      place: options.place,
      ...(options.undecided ? { undecided: true } : {}),
      stamp: stampOf(literal),
      at: this.evaluator.placed(literal.span),
    });
  }

  /** The bundle's root entries, every fragment's, each read in the fragment it comes from. */
  bindRoot(fields: Map<string, Binding>, entries: readonly PlacedEntry[], place: Place): void {
    this.bindInPasses(fields, entries, { place, discoveredRules: new Map(), generating: false, atRoot: true });
  }

  /** What each fragment says of the bundle at its root, met (SPEC §4.4). */
  rootAnnotations(entries: readonly { entry: Entry; fragmentIndex: number }[], scope: Scope): Value | undefined {
    const said: { annotations: Value; span: Span; fragmentIndex: number }[] = [];
    for (const fragmentIndex of new Set(entries.map((placed) => placed.fragmentIndex))) {
      const own = entries.filter((placed) => placed.fragmentIndex === fragmentIndex).map((placed) => placed.entry);
      const [first] = own;
      if (!first) continue;
      this.evaluator.within(this.evaluator.textOf({ fragmentIndex }), () => {
        const { annotations } = this.annotationsOf(own, scope, undefined);
        if (!annotations) return;
        this.evaluator.thunks.forceWhole(annotations);
        said.push({ annotations, span: first.span, fragmentIndex });
      });
    }
    let out: Value | undefined;
    for (const { annotations, span, fragmentIndex } of withoutMeetsBeforeOtherKinds(said)) {
      this.evaluator.within(this.evaluator.textOf({ fragmentIndex }), () => {
        out = this.evaluator.meets.addAnnotations(out, annotations, span);
      });
    }
    return out;
  }

  /** Points a definition not read yet at its annotations wrapped under its fragment's facet keys. */
  rewriteDefinition(scope: Scope, definition: Field, rewritten: Expr): void {
    if (rewritten === definition.value) return;
    const binding = scope.definitions?.get(definition.name);
    if (binding?.state !== "pending") return;
    const chain = binding.chain as WrittenOperand[];
    const at = chain.findIndex((operand) => operand.expr === definition.value);
    if (at < 0) return;
    chain[at] = { ...chain[at]!, expr: rewritten };
    if (at === 0) binding.expr = rewritten;
  }

  /** `?`, a key rule and a conditional requirement say nothing in a literal that asserts values (SPEC §4.3). */
  refuseShapeMarksOnClaim(entries: readonly Entry[], { annotations = false } = {}): void {
    for (const entry of entries) {
      if (isPlainField(entry) && entry.optional && !entry.malformed) {
        const steps: Path = annotations ? [ANNOTATIONS, entry.name] : [entry.name];
        this.refuseOptionalMark(`${annotations ? "@" : ""}${keyText(entry.name)}`, entry.span, steps);
      } else if (entry.kind === "keyRule") {
        this.refuseKeyRuleOnClaim(entry.span);
      } else if (entry.kind === "requirement") {
        this.evaluator.fail(
          "vocabulary-in-claim",
          "a claim holds no conditional requirement — write it in a definition",
          entry.span,
        );
      }
    }
  }

  /** A container literal's entries, bound as `options` says. */
  private container(
    kind: "struct" | "sequence",
    written: readonly Entry[],
    parent: Scope,
    options: ContainerOptions,
  ): KeyedValue {
    return this.describedContainer(kind, written, this.boundFields(kind, written, parent, options), options);
  }

  /** A container's entries bound in its scope: its fields now, and what decides the rest once it is whole (SPEC §3.5). */
  private boundFields(
    kind: "struct" | "sequence",
    written: readonly Entry[],
    parent: Scope,
    options: ContainerOptions,
  ): BoundFields {
    const mark = options.shape;
    const shape = mark !== undefined;
    const fields = new Map<string, Binding>();
    const scope: Scope = {
      fields,
      parent,
      ...(shape ? { isShape: true } : {}),
      ...(options.place ? { place: options.place } : {}),
    };
    const entries = this.entriesThatBind(written, shape && !options.annotations);
    const deferred = new Set(
      kind === "struct" && (options.place !== undefined || options.undecided === true) && !options.annotations
        ? entries.filter(decidesFieldsWhereWhole)
        : [],
    );
    const readsAnew = readsAnewIn(options);
    const context: BindingContext = {
      place: options.place,
      readsAnew,
      discoveredRules: new Map(),
      generating: false,
      shape: mark,
      annotations: options.annotations,
      ...(options.stamp ? { stamps: [options.stamp] } : {}),
    };
    if (!shape) this.refuseShapeMarksOnClaim(entries, { annotations: options.annotations });
    this.bindEntries(
      fields,
      entries.filter((entry) => !deferred.has(entry)),
      scope,
      context,
    );
    const generators = deferred.size
      ? [
          this.generator(
            fields,
            withWrittenFieldBefore(entries, deferred).map((d) => ({ ...d, scope })),
            { readsAnew, mark, written: options.place?.written, origin: options.place?.origin },
          ),
        ]
      : undefined;
    return { scope, entries, discoveredRules: context.discoveredRules, ...(generators ? { generators } : {}) };
  }

  /** A container of bound fields with what its literal says of them: its key rules, demands, annotations, requirements and closedness (SPEC §4). */
  private describedContainer(
    kind: "struct" | "sequence",
    written: readonly Entry[],
    { scope, entries, discoveredRules, generators }: BoundFields,
    options: ContainerOptions,
  ): KeyedValue {
    const mark = options.shape;
    const shape = mark !== undefined;
    const { fields } = scope;
    const keyRules = shape ? this.keyRulesOf(written, scope, discoveredRules, mark) : [];
    const sourceLiteral = { names: new Set(namedKeys(written, { annotations: false })) };
    for (const rule of keyRules) rule.sourceLiteral = sourceLiteral;
    // What annotations hold is a claim, even in a definition: they demand nothing, and close nothing (SPEC §4.4).
    const describes = shape && !options.annotations;
    const required = describes ? requiredFields(entries, fields) : new Set<string>();
    const { annotations, declares } = this.annotationsOf(written, scope, mark, { declaring: describes });
    const keyed: KeyedFields = {
      fields,
      ...(scope.definitions ? { definitions: scope.definitions } : {}),
      role: describes ? "vocabulary" : "claim",
      ...(mark === "closed" && describes ? { closed: true } : {}),
      ...(required.size ? { required } : {}),
      ...(annotations ? { annotations } : {}),
      ...(declares ? { declares } : {}),
      ...(keyRules.length ? { keyRules } : {}),
      ...(generators ? { generators } : {}),
      ...(options.stamp ? { stamps: [options.stamp] } : {}),
      ...(options.at ? { at: options.at } : {}),
    };
    if (kind === "sequence") return { kind: "sequence", ...keyed };
    const requirements = shape ? this.requirementsOf(written, scope, mark) : [];
    return {
      kind: "struct",
      ...keyed,
      ...(requirements.length ? { requirements } : {}),
      ...(shape && written.length === 0 ? { writtenEmpty: true as const } : {}),
    };
  }

  /** What decides a container's fields, run once it is whole: entries bound apart, then joined in (SPEC §3.5). */
  private generator(
    home: Map<string, Binding>,
    entries: readonly DeferredEntry[],
    {
      readsAnew,
      mark,
      written,
      origin,
    }: { readsAnew?: ReadsAnew; mark?: ShapeMark; written?: Place["written"]; origin?: Place },
  ): FieldGenerator {
    const shape = mark !== undefined;
    const syntax = this.evaluator.syntax();
    return {
      mayGive: (name) => entries.some(({ entry }) => mayGive(entry, name, this.evaluator.loadMemory.computedNames)),
      names: (name) => entries.some(({ entry }) => isGenerator(entry) && writesName(entry, name)),
      generate: (whole, earlier, report, landed = whole) => {
        const made = new Map<string, Binding>();
        // Read where the literal lands, as it is written where the literal is.
        const place = new Place(() => landed, { ...(written ? { written } : {}), ...(origin ? { origin } : {}) });
        const writtenTwice = new Set<string>();
        const context: BindingContext = {
          place,
          readsAnew,
          discoveredRules: new Map(),
          generating: false,
          shape: mark,
          writtenTwice,
        };
        const placedAt = this.evaluator.within({ ...this.evaluator.textOf(syntax), path: report.path }, () =>
          this.bindInPasses(
            made,
            entries.map((deferred) => ({ ...deferred, scope: bindingInto(deferred.scope, home, made, place) })),
            context,
            whole.fields,
          ),
        );
        if (context.discoveredRules.size) {
          const sourceLiteral = { names: new Set(home.keys()) };
          const discovered = [...context.discoveredRules.values()].map((rule) => ({ ...rule, sourceLiteral }));
          whole.keyRules = [...(whole.keyRules ?? []), ...discovered];
        }
        const follows = (key: string): string | undefined => {
          const placed = placedAt.get(key);
          return placed === undefined ? undefined : entries[placed]?.after;
        };
        this.joinGenerated(whole, made, home, { follows, earlier, shape, report, writtenTwice });
        return made.keys();
      },
    };
  }

  /** What generators made, met in after the field each followed in its own literal and every field the operands before it named (SPEC §3.3, §3.7). */
  private joinGenerated(
    whole: KeyedValue,
    made: Map<string, Binding>,
    home: Map<string, Binding>,
    { follows, earlier: { before, given }, shape, report, writtenTwice }: Joining,
  ): void {
    const keys = [...whole.fields.keys()];
    const position = new Map(keys.map((key, i) => [key, i] as const));
    const written = new Map([...home.keys()].map((key, i) => [key, i] as const));
    /** Whether an operand before the generator's own names `key`, or a generator before it gave it. */
    const namedBefore = (key: string): boolean => before?.fields.has(key) === true || given.has(key);
    /** The last field an operand before the generator's own names, or its own literal writes up to `own`. */
    const anchorOf = (own: string | undefined): string | undefined => {
      const upTo = own === undefined ? -1 : (written.get(own) ?? -1);
      const precedes = (key: string): boolean => {
        const writtenAt = written.get(key);
        return namedBefore(key) || (writtenAt !== undefined && writtenAt <= upTo);
      };
      for (let i = keys.length - 1; i >= 0; i--) if (precedes(keys[i]!)) return keys[i];
      return undefined;
    };
    const anchors = new Map<string | undefined, string | undefined>();
    const after = new Map(
      [...made.keys()].map((key) => {
        const own = follows(key);
        if (!anchors.has(own)) anchors.set(own, anchorOf(own));
        return [key, anchors.get(own)] as const;
      }),
    );
    const moved = new Set<string>();
    let required: Set<string> | undefined;
    // An edit a shape refuses still declares its name, so it is written twice as a field is (SPEC §2.2, §9).
    const declares = (bound: Binding): boolean => !bound.malformed || this.declaredByRefusals.has(bound.chain[0]!);
    for (const [key, binding] of made) {
      const held = whole.fields.get(key);
      const writtenHere = home.get(key);
      if (held && writtenHere && declares(writtenHere) && declares(binding)) {
        if (!writtenTwice.has(key)) {
          this.evaluator.within({ path: pathOf(binding) }, () =>
            this.evaluator.fail("duplicate-name", duplicateFieldMessage(key), binding.span),
          );
        }
        continue;
      }
      // A malformed entry that repeats a name the container holds binds nothing (SPEC §12.2).
      if (held && binding.malformed) continue;
      // A malformed entry, or braces holding only annotations, fix no place for the field they write (SPEC §3.7, §12.2).
      const replacesMalformed = writtenHere?.malformed === true;
      const takesPlace = held !== undefined && !fixesPlace(held) && fixesPlace(binding);
      const anchor = after.get(key);
      const anchorAt = (anchor === undefined ? undefined : position.get(anchor)) ?? -1;
      const first = !held || replacesMalformed || takesPlace || anchorAt < (position.get(key) ?? -1);
      const { fold } = this.evaluator;
      if (!held || replacesMalformed) {
        whole.fields.set(key, fold.joined(whole, key, { held: undefined, made: binding, after: true }, report.path));
      } else {
        const joined = fold.joined(whole, key, { held, made: binding, after: namedBefore(key) }, report.path);
        // What a claim's generator gives a shape's slot is the claim's data (SPEC §4.3, §7.2).
        whole.fields.set(key, shape ? joined : { ...joined, slot: undefined });
      }
      if (first) moved.add(key);
      if (shape && binding.demanded) {
        required ??= new Set(whole.required);
        required.add(key);
      }
    }
    if (required) whole.required = required;
    const following = new Map<string, string[]>();
    const order: string[] = [];
    for (const key of moved) {
      const anchor = after.get(key);
      if (anchor === undefined) order.push(key);
      else getOrCreate(following, anchor, () => []).push(key);
    }
    for (const key of whole.fields.keys()) {
      if (moved.has(key)) continue;
      order.push(key);
      pushAll(order, following.get(key) ?? []);
    }
    reorderFields(whole.fields, order);
  }

  /** A literal's entries but its annotations; in a shape, an edit is refused, a malformed entry (SPEC §9, §12.2). */
  private entriesThatBind(written: readonly Entry[], refusingEdits: boolean): Entry[] {
    const isRefusedEdit = (entry: Entry): entry is Field =>
      refusingEdits && entry.kind === "field" && entry.edit === true && !entry.annotation && !entry.malformed;
    const binding: Entry[] = [];
    for (const entry of written) {
      if (isRefusedEdit(entry)) {
        this.refuseShapeEdit(headSpelled(entry), entry.span);
        binding.push(this.declaringRefusal(entry));
      } else if (!isAnnotationEntry(entry)) {
        binding.push(entry);
      }
    }
    return binding;
  }

  private bindEntries(
    fields: Map<string, Binding>,
    entries: readonly Entry[],
    scope: Scope,
    context: BindingContext,
  ): void {
    const allNamed = entries.every((e) => !isGenerator(e) && e.kind !== "computedField");
    if (allNamed) {
      for (const entry of entries) this.bindEntry(scope, entry, context);
    } else {
      this.bindInPasses(
        fields,
        entries.map((entry) => ({ entry, scope })),
        context,
      );
    }
  }

  /** Written fields, computed keys, then what generators make, each reading the written fields (SPEC §3.5). */
  private bindInPasses(
    fields: Map<string, Binding>,
    entries: readonly PlacedEntry[],
    context: BindingContext,
    deciding = fields,
  ): ReadonlyMap<string, number> {
    const placedBy = new Map<string, number>();
    const placedOrder = new Map<string, number>();
    let current = 0;
    let placements = 0;
    const passContext: BindingContext = {
      ...context,
      placing: (key, how) => {
        const earlier = placedBy.get(key);
        if (earlier === undefined || current < earlier || how?.takesPlace) {
          placedBy.set(key, current);
          placedOrder.set(key, placements++);
        }
      },
    };
    /** Binds the entries `selects` picks, and gives those that decided nothing. */
    const pass = (selects: (entry: Entry) => boolean): Entry[] => {
      const undecided: Entry[] = [];
      entries.forEach(({ entry, scope, fragmentIndex }, i) => {
        if (!selects(entry)) return;
        current = i;
        const decided = context.atRoot
          ? this.evaluator.within(this.evaluator.textOf({ fragmentIndex }), () =>
              this.evaluator.withinBudgetsOf(entry, () => this.bindEntry(scope, entry, passContext)),
            )
          : this.bindEntry(scope, entry, passContext);
        if (!decided) undecided.push(entry);
      });
      return undecided;
    };
    pass((e) => e.kind === "field");
    pass((e) => e.kind === "computedField");
    const generators = entries.flatMap(({ entry }) => (isGenerator(entry) ? [entry] : []));
    this.evaluator.comprehensions.deciding({ fields: deciding, ...this.giving(generators) }, () => {
      const undecided = pass(isGenerator);
      return undecided.length ? [this.giving(undecided)] : [];
    });
    const reordered = entries.some(({ entry }) => entry.kind !== "field");
    if (!reordered) return placedBy;
    const keys = [...fields.keys()];
    const byPlacement = (one: string, other: string): number =>
      placedBy.get(one)! - placedBy.get(other)! || placedOrder.get(one)! - placedOrder.get(other)!;
    reorderFields(fields, [
      ...keys.filter((k) => !placedBy.has(k)),
      ...keys.filter((k) => placedBy.has(k)).sort(byPlacement),
    ]);
    return placedBy;
  }

  /** What `generators` could give: the names they write, and any a computed key in one may yield. */
  private giving(generators: readonly Entry[]): Gives {
    const { computedNames } = this.evaluator.loadMemory;
    return {
      mayGive: (name) => generators.some((generator) => mayGive(generator, name, computedNames)),
      names: (name) => generators.some((generator) => writesName(generator, name)),
    };
  }

  /** Binds `entry` into `scope`; false where it is a generator a ⊥ source or guard left deciding nothing (SPEC §12.2). */
  private bindEntry(scope: Scope, entry: Entry, context: BindingContext): boolean {
    if (isDirective(entry) || isShapeOnly(entry)) return true;
    if (isGenerator(entry)) return this.generate(scope, entry, scope, context);
    this.bind(scope, entry, scope, context);
    return true;
  }

  /** `for` and `if`: fields generated into `container` from a source and guard read in `scope`; false where a ⊥ source or guard, its own or a generator's in its template, decided nothing (SPEC §7.2, §7.3, §12.2). */
  private generate(container: Scope, generator: GeneratorEntry, scope: Scope, context: BindingContext): boolean {
    if (container.isShape && !context.generating) this.refuseTemplateEdits(generator.body);
    const written = decidingIn(scope, container);
    const comprehensions = this.evaluator.comprehensions;
    if (generator.kind === "if") {
      const admitted = comprehensions.admits(generator.condition, written, { atLoad: true });
      if (admitted instanceof ShortCircuit) return false;
      return !admitted || this.spliceBody(container, generator.body, scope, context);
    }
    const how = { readIn: written, bodyIn: scope, iterator: "a comprehension", atLoad: true };
    let decided = true;
    const stopped = comprehensions.forEachRound(generator, how, (frame) => {
      decided = this.spliceBody(container, generator.body, frame, context) && decided;
    });
    return stopped === undefined && decided;
  }

  /** A template's fields, read first in `frame`'s round, then its variables, then the container; false where a generator in it decided nothing (SPEC §3.5). */
  private spliceBody(container: Scope, body: ExprOf<"struct">, frame: Scope, context: BindingContext): boolean {
    const round: Scope = { fields: new Map(), parent: frame };
    const inTemplate: BindingContext = { ...context, generating: true };
    let decided = true;
    for (const entry of body.entries) {
      if (isDirective(entry) || isShapeOnly(entry) || this.refusedEdits.has(entry)) continue;
      if (isGenerator(entry)) {
        decided = this.generate(container, entry, frame, inTemplate) && decided;
        continue;
      }
      if (!container.isShape) this.refuseShapeMarksOnClaim([entry]);
      const key = this.bind(container, entry, round, inTemplate);
      const binding = key === undefined ? undefined : container.fields.get(key);
      if (key !== undefined && binding) round.fields.set(key, binding);
    }
    return decided;
  }

  /** An edit a shape refuses: it binds ⊥ as a malformed entry does, and still declares its name (SPEC §2.2, §9). */
  private declaringRefusal<T extends Field | ComputedField>(entry: T): T {
    const refused = { ...entry, edit: false, malformed: true };
    this.declaringRefusals.add(refused);
    return refused;
  }

  /** Binds one field into `container`, its value read in `scope`. Returns its key, where it binds one. */
  private bind(
    container: Scope,
    written: Field | ComputedField,
    scope: Scope,
    context: BindingContext,
  ): string | undefined {
    const computed = written.kind === "computedField";
    if (written.malformed && computed) return undefined;
    const key = computed ? this.computedKey(container, written, scope, context) : written.name;
    if (key === undefined) return undefined;
    // A computed key's edit a shape refuses is refused once its key is known, which it still declares.
    const entry = computed && written.edit && container.isShape ? this.declaringRefusal(written) : written;
    const definition = entry.kind === "field" && entry.definition;
    if (definition) container.definitions ??= new Map();
    const home = (definition ? container.definitions : undefined) ?? container.fields;
    const step = definition ? definitionStep(key) : key;
    const path: Path = context.annotations
      ? pathTo(this.evaluator.reading.path, ANNOTATIONS, step)
      : fieldPath(this.evaluator.reading.path, step, context);
    const before = this.heldBefore(home, key, entry, context, { definition, path });
    if (before === undefined) return undefined;
    const { existing, tookMalformedPlace, chainBefore = [] } = before;
    if (!existing && !tookMalformedPlace && !this.evaluator.budget.spendField()) return undefined;
    const valueScope = scopeOfValue(entry, scope, context, { definition });
    const shape = valueShape(entry, context);
    const span = this.evaluator.placed(entry.span);
    if (entry.edit) this.evaluator.loadMemory.edits.add(span);
    const own = {
      expr: entry.malformed ? { kind: "error" as const, span: entry.span } : entry.value,
      scope: valueScope,
      span,
      shape,
      edit: entry.edit,
      malformed: entry.malformed,
    };
    const operand = writtenOperand(own, path);
    if (this.declaringRefusals.has(entry)) this.declaredByRefusals.add(operand);
    if (existing) {
      const placed = fixesPlace(existing);
      this.contribute(existing, entry, operand);
      // A field only braces holding annotations named takes its place from the entry that places it (SPEC §3.7).
      const takesPlace = !placed && fixesPlace(existing);
      if (takesPlace) {
        home.delete(key);
        home.set(key, existing);
      }
      if (!definition) context.placing?.(key, { takesPlace });
    } else {
      const bound: Binding = {
        ...(entry.malformed ? { malformed: true } : {}),
        state: entry.malformed ? "done" : "pending",
        value: entry.malformed ? BOTTOM : undefined,
        key,
        path,
        ...(this.evaluator.reading.decidingAt ? { decidingAt: this.evaluator.reading.decidingAt } : {}),
        expr: own.expr,
        scope: valueScope,
        ...(entry.docs ? { docs: entry.docs } : {}),
        ...(definition ? { definition: true } : {}),
        edit: entry.edit,
        span,
        ...(shape ? { shape } : {}),
        chain: [operand, ...chainBefore],
        ...(context.generating || computed ? { generated: true } : {}),
        ...((context.generating || computed) && container.isShape && !entry.optional && !entry.malformed && !definition
          ? { demanded: true, requiredAt: span }
          : {}),
        ...(context.place ? { place: this.evaluator.places.child(context.place, step) } : {}),
      };
      home.set(key, bound);
      if (!definition) context.placing?.(key, { takesPlace: tookMalformedPlace });
    }
    if (definition) return undefined;
    if (!entry.malformed) this.readInEachContainer(container, key, entry, context);
    return key;
  }

  /** What `home` holds at `key` before `entry` binds it: another fragment's field, a malformed entry of its own fragment whose place it takes, and none where it writes the name twice (SPEC §2.2, §12.2). */
  private heldBefore(
    home: Map<string, Binding>,
    key: string,
    entry: Field | ComputedField,
    context: BindingContext,
    { definition, path }: { definition: boolean; path: Path },
  ): { existing?: Binding; tookMalformedPlace: boolean; chainBefore?: Operand[] } | undefined {
    const existing = home.get(key);
    if (existing && this.evaluator.base?.owns(existing)) throw new BaseClash(key);
    const fragment = this.evaluator.placed(entry.span).fragmentIndex;
    const chain = existing?.chain as WrittenOperand[] | undefined;
    const taken = chain?.findIndex((operand) => operand.span.fragmentIndex === fragment) ?? -1;
    if (!existing || !chain || taken < 0) return { existing, tookMalformedPlace: false };
    if (entry.malformed && !this.declaringRefusals.has(entry)) return undefined;
    const sameFragment = chain[taken]!;
    if (!sameFragment.malformed || this.declaredByRefusals.has(sameFragment)) {
      const sigil = context.annotations === true ? "@" : definition ? "#" : "";
      this.evaluator.within({ path }, () =>
        this.evaluator.fail("duplicate-name", duplicateFieldMessage(key, { sigil }), entry.keySpan),
      );
      if (!definition) context.writtenTwice?.add(key);
      return undefined;
    }
    if (taken > 0) {
      existing.chain.splice(taken, 1);
      return { existing, tookMalformedPlace: true };
    }
    home.delete(key);
    return { tookMalformedPlace: true, chainBefore: existing.chain.slice(1) };
  }

  /** A field that reads a name is read anew in each container it lands in (SPEC §3.5, `Binding.readInContainer`). */
  private readInEachContainer(home: Scope, key: string, field: Field | ComputedField, context: BindingContext): void {
    const binding = home.fields.get(key);
    if (!context.readsAnew || !binding || !readsNameAnywhere(field.value)) return;
    const { place } = context;
    binding.readInContainer ??=
      context.readsAnew === "claim"
        ? (landed, evaluator) =>
            evaluator.places.readRelocated(binding, home, containerAt(place) ?? landed, { atPlace: true })
        : (landed, evaluator) => evaluator.places.readRelocated(binding, home, landed, { atPlace: false });
    if (readsNameOutsideLiterals(field.value)) {
      binding.siblingsRead = new Set([...(binding.siblingsRead ?? []), ...namesRead(field.value).fields]);
    }
  }

  /** `(expr):` — a string names one field; a pattern or an axis makes the entry a key rule (SPEC §2.3, §4.2). */
  private computedKey(
    container: Scope,
    field: ComputedField,
    scope: Scope,
    context: BindingContext,
  ): string | undefined {
    const name = this.computedName(container, field, scope, context);
    this.evaluator.loadMemory.computedNames.read(field, name);
    return name;
  }

  /** The name a computed key gives its field, or none, where it gives a key rule or nothing (SPEC §4.2, §12.2). */
  private computedName(
    container: Scope,
    field: ComputedField,
    scope: Scope,
    context: BindingContext,
  ): string | undefined {
    const written = ungrouped(field.key);
    if (written.kind === "axisType") {
      const test = this.axisKeys(written);
      if (test) this.computedKeyRule(container, field, scope, context, test);
      return undefined;
    }
    // A container written as the key is refused by its kind, none of its fields read; what reading any other key says is said, whatever it yields (SPEC §7.4, §12.2).
    const key: Value | ShortCircuit = isContainerLiteral(written)
      ? { kind: written.kind, fields: new Map(), role: "claim" }
      : this.evaluator.comprehensions.read(field.key, decidingIn(scope, container), {
          atLoad: true,
          what: "a computed key",
          at: field.keySpan,
        });
    if (key instanceof ShortCircuit) return undefined;
    if (key.kind !== "string" && key.kind !== "pattern") {
      const refused = `a computed key must yield a string or a pattern, not ${valueText(key)}`;
      this.evaluator.fail("type-mismatch", refused, field.keySpan);
      return undefined;
    }
    if (key.kind === "pattern") {
      this.computedKeyRule(container, field, scope, context, {
        kind: "matching",
        pattern: { get: () => key, known: () => key },
      });
      return undefined;
    }
    if (field.optional && !container.isShape) this.refuseOptionalMark(COMPUTED_KEY, field.span, [foldName(key.value)]);
    if (field.edit && container.isShape) this.refuseShapeEdit(COMPUTED_KEY, field.span);
    return foldName(key.value);
  }

  /** A computed key that tests names: a key rule of the shape it is written in, and nothing elsewhere (SPEC §4.2). */
  private computedKeyRule(
    container: Scope,
    field: ComputedField,
    scope: Scope,
    context: BindingContext,
    predicate: KeyPredicate,
  ): void {
    if (field.optional || field.edit) {
      this.evaluator.fail(
        "type-mismatch",
        `a computed key that yields a pattern or an axis makes a key rule — write it \`(k): T\`, without \`${field.optional ? "?" : "="}\``,
        field.keySpan,
      );
    } else if (context.generating) {
      this.evaluator.fail(
        "type-mismatch",
        "a computed key that yields a pattern or an axis makes a key rule, and a template holds no key rule",
        field.keySpan,
      );
    } else if (!container.isShape) {
      this.refuseKeyRuleOnClaim(field.span);
    } else {
      const mark = valueShape(field, context);
      const shape = this.lazyIn(field.value, scope, mark);
      context.discoveredRules.set(field, {
        predicate,
        shape,
        span: this.evaluator.placed(field.span),
        readInContainer: this.readerInContainer(field.value, scope, mark, shape),
      });
    }
  }

  /** `(~f)`: the axis's keys as a key rule's test, a facet's or the names of a measure's units (SPEC §6.3). */
  private axisKeys(test: ExprOf<"axisType">): KeyPredicate | undefined {
    const { facets, units } = this.evaluator.declarations;
    const declared = ownEntry(facets, test.name);
    if (declared) return facetKeys(test.name, declared, this.evaluator.budget);
    if (this.evaluator.axes.isMeasure(test.name)) {
      return { kind: "units", measure: test.name, dimension: measureDimension(units, test.name), units };
    }
    this.evaluator.fail("unknown-axis", noAxisMessage(test.name), test.span);
    return undefined;
  }

  private refuseKeyRuleOnClaim(span: Span): void {
    this.evaluator.fail("vocabulary-in-claim", "a claim holds no key rule — write it in a definition", span);
  }

  /** Another fragment's entry for a name already bound, an operand of its chain: met when the field is read — or now, if it has been. */
  private contribute(existing: Binding, field: Field | ComputedField, operand: WrittenOperand): void {
    if (!field.malformed && existing.malformed && existing.state === "done") {
      // What is written beside a malformed entry's ⊥ is read by itself, and an edit replaces the ⊥ (SPEC §9, §12.2).
      existing.state = "pending";
      existing.value = undefined;
      this.evaluator.places.changed();
    }
    if (field.malformed && existing.state === "done") {
      existing.value = BOTTOM;
      this.evaluator.places.changed();
    } else if (
      !field.malformed &&
      existing.state === "done" &&
      existing.value !== undefined &&
      !existing.hostGetter &&
      !field.edit
    ) {
      existing.value = this.evaluator.thunks.mergeNow(existing, operand);
    } else if (!field.malformed && field.docs) {
      existing.docs ??= field.docs;
    }
    joinChain(existing, operand);
  }

  private requirementsOf(entries: readonly Entry[], scope: Scope, mark: ShapeMark | undefined): Requirement[] {
    const requirements: Requirement[] = [];
    const guarded = new Set<string>();
    for (const entry of entries) {
      if (entry.kind !== "requirement") continue;
      if (guarded.has(entry.whenPresent)) {
        this.evaluator.fail("duplicate-name", duplicateFieldMessage(entry.whenPresent, { sigil: "?" }), entry.span);
        continue;
      }
      guarded.add(entry.whenPresent);
      const requirement: Requirement = {
        whenPresent: entry.whenPresent,
        shape: this.lazyIn(entry.shape, scope, mark),
        span: this.evaluator.placed(entry.span),
        readInContainer: this.readerInContainer(entry.shape, scope, mark),
      };
      requirements.push(requirement);
    }
    return requirements;
  }

  /** What a literal's `@name` entries say of its container, and where it describes, what its `@name?` entries declare, each a struct (SPEC §4.4). */
  private annotationsOf(
    entries: readonly Entry[],
    scope: Scope,
    mark: ShapeMark | undefined,
    { declaring = false } = {},
  ): { annotations?: Value; declares?: Value } {
    const named = new Set<string>();
    const written = entries
      .filter((entry): entry is Field => isAnnotationEntry(entry))
      .map((entry): Field => {
        const repeated = named.has(entry.name);
        if (!entry.malformed) named.add(entry.name);
        // An annotation's value is no field's: braces of only annotations describe nothing there (SPEC §4.4); a name written twice reads nothing the second time (SPEC §2.2).
        if (entry.malformed || repeated || !holdsOnlyAnnotations(entry.value)) return { ...entry, annotation: false };
        this.evaluator.within({ path: pathTo(this.evaluator.reading.path, ANNOTATIONS, entry.name) }, () =>
          this.evaluator.fail("type-mismatch", DESCRIBES_NO_FIELD, entry.value.span),
        );
        return { ...entry, annotation: false, value: { kind: "error", span: entry.value.span } };
      });
    // A name written again stays with its first, which says it is written twice (SPEC §2.2).
    const declaringNames = new Set<string>();
    const sayingNames = new Set<string>();
    for (const entry of written) {
      if (declaringNames.has(entry.name) || sayingNames.has(entry.name)) continue;
      (declaring && mark && entry.optional ? declaringNames : sayingNames).add(entry.name);
    }
    const declared = written.filter((entry) => declaringNames.has(entry.name));
    const said = written.filter((entry) => !declaringNames.has(entry.name));
    const struct = (part: readonly Field[]): Value | undefined =>
      part.length ? this.container("struct", part, scope, { shape: mark, annotations: true }) : undefined;
    return { annotations: struct(said), declares: struct(declared) };
  }

  private keyRulesOf(
    written: readonly Entry[],
    scope: Scope,
    discovered: ReadonlyMap<Entry, KeyRule>,
    mark: ShapeMark | undefined,
  ): KeyRule[] {
    return written.flatMap((entry): KeyRule[] => {
      const rule = discovered.get(entry);
      if (rule) return [rule];
      if (entry.kind !== "keyRule") return [];
      const test = entry.predicate;
      const predicate: KeyPredicate =
        test.kind === "any"
          ? { kind: "any" }
          : { kind: test.kind, pattern: this.lazyIn(test.pattern, scope, undefined) };
      const span = this.evaluator.placed(entry.span);
      if (!entry.shape) return [{ predicate, span }];
      const shape = this.lazyIn(entry.shape, scope, mark);
      return [{ predicate, shape, span, readInContainer: this.readerInContainer(entry.shape, scope, mark, shape) }];
    });
  }

  /** `expression`, from a shape literal, read where it is met; `written` where it reads nothing there (SPEC §3.5). */
  private readerInContainer(
    expression: Expr,
    scope: Scope,
    mark: ShapeMark | undefined,
    written?: Lazy,
  ): ContainerReader {
    const names = written && namesRead(expression);
    const syntax = this.evaluator.syntax(mark);
    return (landed, evaluator) =>
      written && names && !bindsAnyOf(landed, names) && !bindsAnyOf(scope, names)
        ? written.get()
        : evaluator.within(evaluator.textOf(syntax), () =>
            evaluator.evaluate(expression, {
              fields: landed.fields,
              definitions: landed.definitions,
              parent: scope.parent,
              isShape: true,
            }),
          );
  }

  /** A shape may name itself, so what a lazy read is written as is told without reading it; read for the container it is written in. */
  private lazyIn(expression: Expr, scope: Scope, mark: ShapeMark | undefined): Lazy {
    let cached: Value | undefined;
    let whole = false;
    const syntax = this.evaluator.syntax(mark);
    const { path } = this.evaluator.reading;
    const peek = (): Value =>
      (cached ??= this.evaluator.thunks.outsideProbes(() =>
        this.evaluator.within({ ...this.evaluator.textOf(syntax), path }, () =>
          this.evaluator.evaluate(expression, scope),
        ),
      ));
    const get = (): Value => {
      const value = peek();
      if (!whole) {
        this.evaluator.thunks.forceWhole(value);
        whole = true;
        this.unread.delete(lazy);
      }
      return value;
    };
    const lazy: Lazy = {
      get,
      peek,
      known: () => (whole ? cached : isLiteralConstant(expression) ? get() : undefined),
      definition: () => definitionReferenced(expression, scope),
    };
    this.unread.add(lazy);
    return lazy;
  }

  /** A shape template's edits, each refused once where written, before anything is generated (SPEC §9). */
  private refuseTemplateEdits(body: ExprOf<"struct">): void {
    for (const entry of body.entries) {
      if (isGenerator(entry)) {
        this.refuseTemplateEdits(entry.body);
        continue;
      }
      if (!isAnyField(entry) || entry.edit !== true || this.refusedEdits.has(entry)) continue;
      if (entry.kind === "field" && entry.annotation) continue;
      this.refusedEdits.add(entry);
      this.refuseShapeEdit(entry.kind === "field" ? headSpelled(entry) : COMPUTED_KEY, entry.span);
    }
  }

  private refuseShapeEdit(spelled: string, span: Span): void {
    this.evaluator.fail("syntax", `a shape's field is never edited — write ${quoted(`${spelled}:`)}`, span);
  }

  /** A `?` on the field `steps` lead to from the container being read, which a claim never marks (SPEC §4.2). */
  private refuseOptionalMark(spelled: string, span: Span, steps: Path): void {
    this.evaluator.within({ path: pathTo(this.evaluator.reading.path, ...steps) }, () =>
      this.evaluator.fail(
        "vocabulary-in-claim",
        `a claim's field is never optional — write ${quoted(`${spelled}:`)}`,
        span,
      ),
    );
  }
}
