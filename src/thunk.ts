import { fieldRead } from "./answers.ts";
import { getOrCreate, pushAll } from "./collections.ts";
import type { ContractCheck } from "./declarations.ts";
import type { TreadleError } from "./errors.ts";
import type { Evaluator } from "./evaluator.ts";
import {
  type Binding,
  bindingAt,
  isDeclarationStep,
  isDefinitionStep,
  type PathSegment,
  pathOf,
  textBeingBuilt,
  type WrittenOperand,
  writtenBefore,
  writtenByHost,
  writtenOperands,
} from "./fields.ts";
import { takeContractCheck } from "./host-check.ts";
import { refusedByShapes } from "./key-rules.ts";
import type { Landing } from "./meet-context.ts";
import { linksText, quoted } from "./message-text.ts";
import type { Giver, RunMemory } from "./run-memory.ts";
import { type Span, sameSpan } from "./source.ts";
import {
  BOTTOM,
  isClaim,
  isKeyed,
  itemReadSoFar,
  type KeyedValue,
  madeByTreadle,
  peeked,
  TOP,
  type Value,
  type ValueOf,
} from "./value.ts";
import { pathText } from "./value-text.ts";

/** A guarded read reached a field still being built since the guard began, whose depth `since` was. */
class StillBuilding {
  constructor(readonly since: number) {}
}

/** What a probe read: the fields that said something while it read them, and the values it read whole, to take back. */
export interface Probe {
  reported: { field: Binding; check?: ContractCheck }[];
  forced: Value[];
  /** The paths a value it read is held at, each with the path it was first held at. */
  alike: [string, string][];
}

/** A field's value, computed when first read and kept; read again while it is computed, a cycle (SPEC §3.5, §11). */
export class Thunks {
  /** The fields being computed, outermost first: one read again among them is a cycle. */
  private readonly fieldsBuilding: Binding[] = [];
  /** Where each field being computed reads the operand it is reading: a cycle through it is said there (SPEC §12.2). */
  private readonly readingAt = new Map<Binding, Span>();
  /** How many fields were being computed where each guarded read began. */
  private readonly guardDepths: number[] = [];
  /** For each field being computed, the lowest depth of a field whose container it read before that was built: it is read anew once that is. */
  private readonly readBefore: number[] = [];
  /** The lowest depth of a field still being built that a read found so: read short, as decided so far, or before it was built. */
  private reachedBuilding = Number.POSITIVE_INFINITY;
  private readonly probes: Probe[] = [];
  /** What a shape's own text said while a probe read it, said once the outermost probe is done. */
  private readonly saidOutsideProbes: TreadleError[] = [];
  /** The values being read whole, outermost first: one reached again among them closes a ring. */
  private readonly wholeReading: Value[] = [];
  /** The values this load or run read whole: a load's, kept where its runs read them. */
  private readonly valuesReadWhole: WeakSet<Value>;
  /** Whether a host wrote a field of each arm read so far, told once per arm. */
  private readonly hostWritten = new WeakMap<Value, boolean>();

  constructor(
    private readonly evaluator: Evaluator,
    /** The bundle's root container, whose fields and definitions are in the bundle's order. */
    private readonly bundle: KeyedValue | undefined,
  ) {
    this.valuesReadWhole = evaluator.memory ? new WeakSet() : evaluator.loadMemory.readWhole;
  }

  /** `field`'s value, as a document reads it at `readAt`; what it says in a probe is the probe's to take back. */
  force(field: Binding, readAt?: Span): Value {
    if (field.state === "done" && !field.contractCheck) {
      return this.readInOwnText(this.computeValue(field, readAt), readAt);
    }
    const probe = this.probes.at(-1);
    const { errors } = this.evaluator;
    const offeredBefore = errors.offered;
    const check = field.contractCheck;
    try {
      return this.readInOwnText(this.computeValue(field, readAt), readAt);
    } finally {
      if (field.state === "done") {
        fieldRead(field);
        if (probe && errors.offered > offeredBefore) probe.reported.push(check ? { field, check } : { field });
      }
    }
  }

  /** `value`, read by a document at `readAt`: read while a text a facet's stamp writes in it is built, that text, a cycle (SPEC §3.5, §6.3). */
  private readInOwnText(value: Value, readAt: Span | undefined): Value {
    const text = readAt && textBeingBuilt(value);
    return text ? this.force(text) : value;
  }

  private computeValue(field: Binding, readAt: Span | undefined): Value {
    if (field.state === "pending" && field.compute) return this.computed(field, field.compute);
    if (field.state === "done") return this.readAgain(field);
    if (field.state === "forcing") return this.readWhileForcing(field);
    if (field.hostGetter) return this.hostField(field, field.hostGetter, readAt);
    const { memory } = this.evaluator;
    const giver = memory?.giverOf(field);
    return memory && giver ? this.fieldAtRun(field, giver, memory) : this.fromSource(field);
  }

  /** `compute`, while `field` is built: a read of it meanwhile is a cycle, or one read anew after; a ⊥ it lands as is said there; read before a container around it was built, it is read anew once that is (SPEC §3.5, §12.2). */
  private whileBuilding(field: Binding, compute: () => Value): Value {
    field.state = "forcing";
    this.fieldsBuilding.push(field);
    this.readBefore.push(Number.POSITIVE_INFINITY);
    try {
      return this.keptUnlessReadBefore(field, compute());
    } catch (thrown) {
      if (thrown instanceof StillBuilding) this.resetToPending(field);
      throw thrown;
    } finally {
      this.fieldsBuilding.pop();
      this.leftBuilding();
    }
  }

  /** `value`, `field`'s, kept unless it read a container around it before that was built. */
  private keptUnlessReadBefore(field: Binding, value: Value): Value {
    if (this.readBefore.at(-1)! < this.readBefore.length - 1) this.resetToPending(field);
    return value;
  }

  /** The field computed last is done: a container it read before that was built, further out than the field around it, that field read too. */
  private leftBuilding(): void {
    const reached = this.readBefore.pop()!;
    const outer = this.readBefore.length - 1;
    if (reached < outer) this.readBefore[outer] = Math.min(this.readBefore[outer]!, reached);
  }

  /** How a name read before the field being built now has its container reads: ⊥, and what reads it is read anew once the field is built; none where no field is being built (SPEC §3.5). */
  readingBeforeBuilt(): (() => Value) | undefined {
    const depth = this.fieldsBuilding.length - 1;
    if (depth < 0) return undefined;
    return () => {
      const reading = this.readBefore.length - 1;
      this.readBefore[reading] = Math.min(this.readBefore[reading]!, depth);
      this.reachedBuilding = Math.min(this.reachedBuilding, depth);
      return BOTTOM;
    };
  }

  /** A field whose value `compute` gives: read in another container, folded by a meet now, or under its claim's requirements. */
  private computed(field: Binding, compute: (field: Binding) => Value): Value {
    return this.whileBuilding(field, () => {
      const value = this.evaluator.comprehensions.runGenerators(field, compute(field));
      if (field.state === "forcing") {
        field.state = "done";
        field.value = value;
        // Braces of only annotations its written field holds describe it alone, however it is read (SPEC §4.4).
        if (field.beforeSettling?.annotationsOnly) field.annotationsOnly = true;
      }
      return field.value!;
    });
  }

  /** A field read again: its value, held to the contract a read of it still checks (SPEC §10.3). */
  private readAgain(field: Binding): Value {
    const { evaluator } = this;
    const check = takeContractCheck(field);
    if (check) {
      field.value = evaluator.contracts.hold(field.value!, check);
      evaluator.places.changed();
    }
    evaluator.memory?.readAgain(field);
    return field.value!;
  }

  /** A field read while it is computed: the container its generators are deciding, or a cycle (SPEC §3.5). */
  private readWhileForcing(field: Binding): Value {
    const { evaluator } = this;
    const deciding = evaluator.comprehensions.containerOf(field);
    if (deciding) {
      this.reachedBuilding = Math.min(this.reachedBuilding, this.fieldsBuilding.lastIndexOf(field));
      return deciding;
    }
    const since = this.fieldsBuilding.lastIndexOf(field);
    if (since < (this.guardDepths.at(-1) ?? -1)) throw new StillBuilding(since);
    field.state = "done";
    const loop = this.fieldsBuilding.slice(Math.max(since, 0));
    const members = (since >= 0 && this.definitionsOwn(loop)) || loop;
    // A cycle is said at its member first in the bundle's order, wherever the walk entered it (SPEC §3.5).
    // A cycle through what an edit writes is the edit's, said at its field on the ring (SPEC §9, §12.2).
    const edited = members.findIndex((member) => evaluator.loadMemory.edits.holds(this.whereRead(member)));
    const first = since < 0 ? 0 : edited >= 0 ? edited : this.firstInBundle(members);
    const ring = since >= 0 ? [...members.slice(first), ...members.slice(0, first)] : [field, ...loop];
    const own = pathText(pathOf(ring[0]!));
    // A field met in layers, each composing operands, closes at its innermost: the operand that needs itself (SPEC §3.5).
    const closing = ring.filter((member) => pathText(pathOf(member)) === own).at(-1)!;
    const through = [...new Set(ring.map((member) => pathText(pathOf(member))))]
      .filter((label) => label && label !== own)
      .map(quoted);
    // The places on this walk are the cycle's terms; a field forcing elsewhere, cut short, lists none.
    const terms = since >= 0 ? loop.map((member) => ({ at: this.whereRead(member) })) : undefined;
    field.value = evaluator.within({ path: pathOf(ring[0]!) }, () =>
      evaluator.fail(
        "reference-cycle",
        `${own || "this field"}: depends on itself${through.length ? ` through ${linksText(through)}` : ""}`,
        this.whereRead(closing),
        undefined,
        undefined,
        terms,
      ),
    );
    return field.value;
  }

  /** A cycle's fields as one definition writes them, where it runs through that text alone: its own (SPEC §3.5). */
  private definitionsOwn(loop: readonly Binding[]): Binding[] | undefined {
    const written = new Map<string, Binding>();
    for (const field of loop) {
      const asWritten = this.evaluator.places.writtenAs(field);
      if (asWritten?.shape === "closed") written.set(pathText(pathOf(field)), asWritten);
    }
    const fields = [...written.values()];
    const spans = fields.map((field) => field.span);
    const containers = new Set(fields.map((field) => pathText(pathOf(field).slice(0, -1))));
    const own =
      containers.size === 1 &&
      loop.every(
        (field) => written.has(pathText(pathOf(field))) && spans.some((span) => sameSpan(span, this.whereRead(field))),
      );
    return own ? fields : undefined;
  }

  /** Which of `fields` comes first in the bundle: by each container they share, else where each is written. */
  private firstInBundle(fields: readonly Binding[]): number {
    let first = 0;
    for (const [index, field] of fields.entries()) {
      if (pathOf(field).length && this.beforeInBundle(field, fields[first]!)) first = index;
    }
    return first;
  }

  private beforeInBundle(field: Binding, other: Binding): boolean {
    const [path, otherPath] = [pathOf(field), pathOf(other)];
    if (!otherPath.length) return true;
    let container: Value | undefined = this.bundle;
    for (const [depth, step] of path.entries()) {
      const otherStep = otherPath[depth];
      if (otherStep === undefined) return false;
      if (sameStep(step, otherStep)) {
        container = stepInto(container, step);
        continue;
      }
      return (
        stepsInOrder(container, step, otherStep) ??
        this.inReadingOrder(step, otherStep) ??
        writtenBefore(field.span, other.span)
      );
    }
    return path.length < otherPath.length;
  }

  /** Whether `step` comes before `other` in the innermost container being read whole that holds both: one no field holds, as a meet ordered it (SPEC §3.7). */
  private inReadingOrder(step: PathSegment, other: PathSegment): boolean | undefined {
    for (let index = this.wholeReading.length - 1; index >= 0; index--) {
      const order = stepsInOrder(this.wholeReading[index], step, other);
      if (order !== undefined) return order;
    }
    return undefined;
  }

  /** A field the host answers when `read`, held to its contract (SPEC §10.3). */
  private hostField(field: Binding, read: () => unknown, readAt: Span | undefined): Value {
    const { evaluator } = this;
    const check = takeContractCheck(field);
    let value = evaluator.hostFunctions.fieldAnswer(field, read, { check, readAt });
    if (check) value = evaluator.contracts.hold(value, check);
    field.state = "done";
    field.value = value;
    return value;
  }

  /** A field of what a call gave, at a run: what the run or its load's runs kept of it, or its value computed now. */
  private fieldAtRun(field: Binding, giver: Giver, memory: RunMemory): Value {
    const kept = memory.beginField(giver, field);
    if (kept) {
      field.state = "done";
      field.value = kept;
      return kept;
    }
    let value: Value | undefined;
    try {
      value = this.fromSource(field);
      return value;
    } finally {
      memory.end(value);
    }
  }

  /** A field's value from what its entries write, read where they are written. */
  private fromSource(field: Binding): Value {
    const { evaluator } = this;
    return this.whileBuilding(field, () =>
      evaluator.within(evaluator.fieldText(field), () => {
        let value = evaluator.fold.fold(field);
        if (field.value !== undefined) return field.value;
        const check = takeContractCheck(field);
        if (check) value = evaluator.contracts.hold(value, check);
        value = evaluator.comprehensions.runGenerators(field, value);
        if (field.value === undefined) {
          field.state = "done";
          field.value = value;
        }
        return field.value;
      }),
    );
  }

  /** An operand of a field already read, met into its value as its chain would have met it. */
  mergeNow(field: Binding, operand: WrittenOperand): Value {
    this.evaluator.places.changed();
    return this.evaluator.fold.merge(field, field.value ?? TOP, [operand]);
  }

  /** `field`, to be read anew: what it held, and what a place found through it, is gone. */
  private resetToPending(field: Binding, check?: ContractCheck): void {
    field.state = "pending";
    field.value = undefined;
    if (check) field.contractCheck = check;
    this.evaluator.places.changed();
  }

  /** The fields whose text the field being computed is, where none of it is written at `path`, what is said there, each re-rooted at `path`; and whether that text is read as written, apart from the container it is given to (SPEC §3.5, §12.2). */
  readFrom(path: string): { readFrom: string[]; asWritten?: true } | undefined {
    const field = this.fieldsBuilding.at(-1);
    if (!field) return undefined;
    const own = pathText(pathOf(field), { whole: true });
    const below =
      path === own ? "" : path.startsWith(`${own}.`) || path.startsWith(`${own}[`) ? path.slice(own.length) : undefined;
    if (below === undefined) return undefined;
    // A field read anew where it lands is that field's text too.
    const writtenAs = this.evaluator.places.writtenAs(field);
    const origins = new Set(
      [...writtenOperands(field).map((operand) => operand.origin), ...(writtenAs ? [pathOf(writtenAs)] : [])]
        .map((origin) => pathText(origin, { whole: true }))
        .filter((origin) => origin),
    );
    if (!origins.size || origins.has(own)) return undefined;
    const readFrom = [...origins].map((origin) => `${origin}${below}`);
    return writtenAs ? { readFrom } : { readFrom, asWritten: true };
  }

  /** `read`, reading the operand at `span` of `field`, the field being computed: a cycle closes there (SPEC §12.2). */
  readingOperand<T>(span: Span, read: () => T, field = this.fieldsBuilding.at(-1)): T {
    if (!field) return read();
    const outer = this.readingAt.get(field);
    this.readingAt.set(field, span);
    try {
      return read();
    } finally {
      if (outer) this.readingAt.set(field, outer);
      else this.readingAt.delete(field);
    }
  }

  /** Where `field` is being read from: the operand it is reading, else where it is written. */
  private whereRead(field: Binding): Span {
    return this.readingAt.get(field) ?? field.span;
  }

  /** `read`, or undefined where it reaches a field still being built since the guard began. */
  guarded(read: () => Value): Value | undefined {
    this.guardDepths.push(this.fieldsBuilding.length);
    try {
      return read();
    } catch (thrown) {
      const outer = this.guardDepths.at(-2);
      if (!(thrown instanceof StillBuilding) || (outer !== undefined && outer > thrown.since)) throw thrown;
      this.reachedBuilding = Math.min(this.reachedBuilding, thrown.since);
      return undefined;
    } finally {
      this.guardDepths.pop();
    }
  }

  /** `body`, read as a probe reads: what it says, taken back to keep or drop, and what it read, to keep or take back. */
  probing<T>(body: () => T): { value: T; said: TreadleError[]; probe: Probe } {
    const probe: Probe = { reported: [], forced: [], alike: [] };
    this.probes.push(probe);
    try {
      return { ...this.evaluator.errors.taken(body), probe };
    } catch (thrown) {
      this.undoProbe(probe);
      throw thrown;
    } finally {
      this.probes.pop();
      if (!this.probes.length) this.evaluator.say(this.saidOutsideProbes.splice(0));
    }
  }

  /** `read`, a shape's own text read once: what it says is the shape's, said whatever probe reads it first (SPEC §12.2). */
  outsideProbes<T>(read: () => T): T {
    if (!this.probes.length) return read();
    const { value, said } = this.evaluator.errors.taken(read);
    pushAll(this.saidOutsideProbes, said);
    return value;
  }

  /** What `probe` read, kept: the probe around it takes it back, or keeps it, with its own. */
  keepProbe(probe: Probe): void {
    const outer = this.probes.at(-1);
    if (!outer) {
      for (const [holder, path] of probe.alike) this.evaluator.errors.link(holder, path);
      return;
    }
    pushAll(outer.reported, probe.reported);
    pushAll(outer.forced, probe.forced);
    pushAll(outer.alike, probe.alike);
  }

  /** The field at `path` holds the value the field at `holder` holds: what is said in it is said at both, once the probes reading it are kept (SPEC §12.2). */
  heldAlike(holder: string, path: string): void {
    const probe = this.probes.at(-1);
    if (probe) probe.alike.push([holder, path]);
    else this.evaluator.errors.link(holder, path);
  }

  /** What `read` gives, and whether it read a field still being built where it began: what it gives is then of where it is read. */
  readApart<T>(read: () => T): { value: T; reachedOut: boolean } {
    const outer = this.reachedBuilding;
    const depth = this.fieldsBuilding.length;
    this.reachedBuilding = Number.POSITIVE_INFINITY;
    try {
      const value = read();
      return { value, reachedOut: this.reachedBuilding < depth };
    } finally {
      this.reachedBuilding = Math.min(outer, this.reachedBuilding);
    }
  }

  /** What `probe` read, taken back: each field it reported in pending again, each value it read whole unread. */
  undoProbe(probe: Probe): void {
    for (const { field, check } of [...probe.reported].reverse()) this.resetToPending(field, check);
    for (const value of probe.forced) this.valuesReadWhole.delete(value);
  }

  /** Reads `value` whole, as a load's value is read: every field, item and arm in it, once. */
  forceWhole(value: Value): void {
    if (this.evaluator.base?.readWhole(value)) return;
    if (this.valuesReadWhole.has(value)) {
      this.evaluator.containment.closesRing(this.wholeReading, value);
      return;
    }
    this.evaluator.charged(undefined, () => {
      this.valuesReadWhole.add(madeByTreadle(value));
      this.probes.at(-1)?.forced.push(value);
      this.wholeReading.push(value);
      try {
        this.forceParts(value);
      } catch (thrown) {
        if (thrown instanceof StillBuilding) this.valuesReadWhole.delete(value);
        throw thrown;
      } finally {
        this.wholeReading.pop();
      }
    });
  }

  /** Reads each arm of `disjunction` whole, as far as it is built, once whatever reads it first, so what each says of itself is said; a claim's arm that `lands` decides its fields, and reads names, where it lands (SPEC §3.5, §12.2). */
  readArms(disjunction: ValueOf<"disjunction">, lands: Landing): void {
    const readWhole = (read: () => Value): void => {
      this.guarded(() => {
        const value = read();
        this.forceWhole(value);
        return value;
      });
    };
    for (const { value } of disjunction.arms) {
      const landing = isClaim(value) && lands(value);
      // An arm read as written is a container of its own: what decides its fields runs in it, and what is wrong there makes the disjunction ⊥ (SPEC §3.4, §12.2).
      if (!landing && isClaim(value) && value.generators) {
        this.evaluator.comprehensions.generateIn(value, {
          spanFor: (written) => written,
          path: this.evaluator.reading.path,
        });
      }
      // What the host gives is read only where a document reads it (SPEC §10.3).
      if (this.holdsHostFields(value)) continue;
      if (!landing) readWhole(() => value);
      else if (!this.valuesReadWhole.has(value) || this.readingWhole(value)) {
        for (const field of value.fields.values()) if (!field.readInContainer) readWhole(() => this.force(field));
      }
    }
  }

  /** Whether a host wrote a field of `arm`: what the host gives is read only where a document reads it (SPEC §10.3). */
  private holdsHostFields(arm: Value): boolean {
    if (!isKeyed(arm)) return false;
    return getOrCreate(this.hostWritten, arm, () => [...arm.fields.values()].some(writtenByHost));
  }

  /** Whether `value` was read whole: every field, item and arm in it, at any depth. */
  readWhole(value: Value): boolean {
    return this.valuesReadWhole.has(value);
  }

  /** Whether `value` is being read whole: what is read now is inside it. */
  readingWhole(value: Value): boolean {
    return this.wholeReading.includes(value);
  }

  /** Whether a probe is reading, whose reads it may take back. */
  get inProbe(): boolean {
    return this.probes.length > 0;
  }

  /** `read`, on a path of its own: a definition describes, and closes no ring with what holds it. */
  private apartFromRings(read: () => void): void {
    const outer = this.wholeReading.splice(0);
    try {
      read();
    } finally {
      pushAll(this.wholeReading, outer);
    }
  }

  /** `shape`'s conditional requirements, judged where they are written, armed or not: each field of a body read, and read whole where the shape's own field is ⊥, as it is in every container the rule arms in; what it nests otherwise reads the container it arms in (SPEC §4.3, §12.2). */
  private judgeRequirements(shape: ValueOf<"struct">): void {
    for (const rule of shape.requirements ?? []) {
      const body = peeked(rule.shape);
      for (const [name, field] of isKeyed(body) ? body.fields : []) {
        const value = this.force(field);
        const own = shape.fields.get(name);
        if (own && this.force(own).kind === "bottom") this.forceWhole(value);
      }
    }
  }

  /** What is said of `described` and what it declares of that, read whole (SPEC §4.4). */
  private forceSaid({ annotations, declares }: { annotations?: Value; declares?: Value }): void {
    if (annotations) this.forceWhole(annotations);
    if (declares) this.forceWhole(declares);
  }

  /** Fields a container's generators gave once it was read whole (a disjunction's arm read as far as it was built), each
   *  read whole as the container's own fields were, so what it says is said (SPEC §3.5, §7.3). */
  readGivenWhole(container: KeyedValue, keys: Iterable<string>): void {
    if (!this.valuesReadWhole.has(container)) return;
    for (const key of keys) {
      const field = container.fields.get(key);
      if (field) this.forceField(container, key, field);
    }
  }

  /** One field of a container read whole: refused where its shapes refuse it, else its value read whole. */
  private forceField(container: KeyedValue, key: string, field: Binding): void {
    if (refusedByShapes(container, key, field, this.evaluator.budget)) this.evaluator.setAside.refused(field);
    else this.forceWhole(this.force(field));
    this.forceSaid(field);
  }

  private forceParts(value: Value): void {
    const { evaluator } = this;
    if (isKeyed(value)) {
      this.forceSaid(value);
      for (const definition of value.definitions?.values() ?? []) {
        this.apartFromRings(() => this.forceWhole(this.force(definition)));
        this.forceSaid(definition);
      }
      for (const [key, field] of value.fields) this.forceField(value, key, field);
      if (value.kind === "struct" && value.role === "vocabulary") this.judgeRequirements(value);
    } else if (value.kind === "list") {
      if (value.contractCheck) {
        for (const index of value.items.keys()) evaluator.contracts.listItem(value, index);
        value.contractCheck = undefined;
      }
      for (const [index, item] of value.items.entries()) {
        const read = item.kind === "deferred" && item.item ? this.guarded(() => item.get()) : item;
        if (read === undefined) continue;
        // Read whole outside a probe, an item is in its list as its value.
        if (read !== item && !this.probes.length) value.items[index] = read;
        this.forceWhole(read);
      }
      if (value.tail) this.forceWhole(value.tail);
    } else if (value.kind === "disjunction") {
      for (const arm of value.arms) this.forceWhole(arm.value);
    } else if (value.kind === "conjunction") {
      for (const part of value.parts) this.forceWhole(part);
    } else if (value.kind === "deferred" && value.item) {
      const read = this.guarded(() => value.get());
      if (read) this.forceWhole(read);
      else this.valuesReadWhole.delete(value);
    }
  }
}

const sameStep = (step: PathSegment, other: PathSegment): boolean => {
  if (isDefinitionStep(step)) return isDefinitionStep(other) && step.definition === other.definition;
  if (isDeclarationStep(step)) {
    return isDeclarationStep(other) && step.sigil === other.sigil && step.declared === other.declared;
  }
  return step === other;
};

/** What `container` holds at `step`, where it is read already. */
function stepInto(container: Value | undefined, step: PathSegment): Value | undefined {
  if (isKeyed(container) && (typeof step === "string" || isDefinitionStep(step))) {
    const field = bindingAt(container, step);
    return field?.state === "done" ? field.value : undefined;
  }
  if (container?.kind === "list" && typeof step === "number") {
    const item = container.items[step];
    return item && itemReadSoFar(item);
  }
  return undefined;
}

/** Whether `step` comes before `other` in `container`, definitions before fields; undefined where it does not say. */
function stepsInOrder(container: Value | undefined, step: PathSegment, other: PathSegment): boolean | undefined {
  if (typeof step === "number" && typeof other === "number") return step < other;
  if (!isKeyed(container)) return undefined;
  if (isDefinitionStep(step) !== isDefinitionStep(other)) return isDefinitionStep(step);
  const keys = [...(isDefinitionStep(step) ? (container.definitions?.keys() ?? []) : container.fields.keys())];
  const [at, otherAt] = [keys.indexOf(stepKey(step)), keys.indexOf(stepKey(other))];
  return at < 0 || otherAt < 0 ? undefined : at < otherAt;
}

function stepKey(step: PathSegment): string {
  if (isDefinitionStep(step)) return step.definition;
  if (isDeclarationStep(step)) return step.declared;
  return String(step);
}
