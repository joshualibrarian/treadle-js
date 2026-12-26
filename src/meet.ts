import { answers, type FieldReader, isGiven } from "./answers.ts";
import { Budget } from "./budgets.ts";
import { getOrCreate, PairCache, pushAll } from "./collections.ts";
import { ContainerMeet, emptySequence, isEmptyList, meetRoles, unionProvenance } from "./container-meet.ts";
import { DisjunctionMeet } from "./disjunction-meet.ts";
import { type ErrorCode, type TreadleError, withFault } from "./errors.ts";
import {
  ANNOTATIONS,
  type Binding,
  type Definition,
  fieldPath,
  type Path,
  pathTo,
  reorderFields,
  type Stamped,
} from "./fields.ts";
import { closedShapeRefusal, demandsOn } from "./key-rules.ts";
import type { MeetContext, MeetHooks, MeetState } from "./meet-context.ts";
import { counted, ONLY_WRITTEN_EDITS, REPLACE_WITH_EDIT } from "./message-text.ts";
import { type Clash, type Later, worded } from "./placement.ts";
import { ScalarMeet } from "./scalar-meet.ts";
import { readByContract } from "./scope.ts";
import { noPlace, type Span, spanKey } from "./source.ts";
import type { Aside } from "./sweep.ts";
import {
  BOTTOM,
  declarationsOf,
  heldToDeclarations,
  inRole,
  isConstraint,
  isKeyed,
  isTop,
  type KeyedValue,
  madeByTreadle,
  notedAt,
  roleOf,
  sameFunction,
  shapesIn,
  stamped,
  statesData,
  type Value,
  type ValueOf,
  writtenBodyOf,
} from "./value.ts";
import { valueText } from "./value-text.ts";

/** @internal What the meets of one load learn of its values, shared by each of them and the load's fold: what each meet with a shape was made from, and each composition of shapes. */
export class MeetMemory {
  /** Pairs being met, by any of the load's meets: met again while still being met, a pair is taken to hold. */
  readonly inProgress = new PairCache<Value, true>();
  private readonly operands = new WeakMap<Value, readonly [Value, Value]>();
  /** What the shapes of each set composed into, by how and where it was composed: one value however often, and however grouped or ordered, they are composed again (SPEC §3.2, §3.3). */
  private readonly compositions = new Map<string, Value>();
  /** What a meet said composing them, said again wherever it is composed again: the load's registry says each once (SPEC §12.2). */
  private readonly saidComposing = new Map<string, readonly TreadleError[]>();
  /** Each shape a composition was made of, by number. */
  private readonly shapeNumbers = new WeakMap<Value, number>();
  private shapesNumbered = 0;
  /** The numbers of the shapes each value was made of, and of each composition a gather made, beneath an edit or not. */
  private readonly madeOf = new WeakMap<Value, readonly (number | string)[]>();
  /** The compositions gathers made. */
  private readonly gathered = new WeakSet<Value>();

  /** What the shapes `a` and `b` were made of composed into, as a meet reading as `reading` made it, and what that said. */
  composition(a: Value, b: Value, reading: string): { made: Value; said: readonly TreadleError[] } | undefined {
    const key = this.compositionKey(a, b, reading);
    const made = this.compositions.get(key);
    return made && { made, said: this.saidComposing.get(key) ?? [] };
  }

  /** Remembers that the shapes `a` and `b` were made of composed into `made`, saying `said`. */
  composed(a: Value, b: Value, reading: string, made: Value, said: readonly TreadleError[]): void {
    const key = this.compositionKey(a, b, reading);
    this.compositions.set(key, made);
    if (said.length) this.saidComposing.set(key, said);
  }

  private compositionKey(a: Value, b: Value, reading: string): string {
    return `${reading} ${[...new Set([...this.shapesOf(a), ...this.shapesOf(b)])].sort().join(",")}`;
  }

  /** The composition of the shapes `parts` give, as one composed `how` already, or one of them alone; else none, `made` the composition from now. The same shapes in another order are the same composition, its fields where this order names them; one that holds itself expands a level at a time (SPEC §3.2, §3.3, §3.7). */
  composedAgain(
    parts: readonly { value: KeyedValue; beneath: boolean }[],
    how: string,
    made: KeyedValue,
  ): KeyedValue | undefined {
    const of = [
      ...new Set(
        parts.flatMap(({ value, beneath }) =>
          (this.gathered.has(value) ? this.madeOf.get(value)! : this.shapesOf(value)).map((number) =>
            beneath && typeof number === "number" ? `beneath ${number}` : number,
          ),
        ),
      ),
    ];
    const [only] = of;
    if (of.length === 1 && typeof only === "number") {
      const alone = parts.find(({ value }) => this.shapeNumbers.get(value) === only && !this.gathered.has(value));
      if (alone) return alone.value;
    }
    const key = `${how} ${of.join(",")}`;
    const known = this.compositions.get(key) as KeyedValue | undefined;
    if (known) return known;
    const set = `${how} ${[...of].sort().join(",")}`;
    const same = this.compositions.get(set) as KeyedValue | undefined;
    const composition = same ? { ...same, fields: new Map(same.fields) } : made;
    if (same)
      reorderFields(
        composition.fields,
        parts.flatMap(({ value }) => [...value.fields.keys()]),
      );
    else this.compositions.set(set, made);
    this.compositions.set(key, composition);
    this.madeOf.set(composition, of);
    this.gathered.add(composition);
    return same ? composition : undefined;
  }

  /** The numbers of the shapes no meet made that `value` was made of: its own, where no meet made it. */
  private shapesOf(value: Value): readonly (number | string)[] {
    const known = this.madeOf.get(value);
    if (known) return known;
    const parts = this.operands.has(value)
      ? [...this.metFrom(value)].filter((part) => !this.operands.has(part))
      : [value];
    const numbers = parts.map((part) => getOrCreate(this.shapeNumbers, part, () => this.shapesNumbered++));
    this.madeOf.set(value, numbers);
    return numbers;
  }

  /** Remembers that `made` was met from `a` and `b`, where either may describe itself (SPEC §3.2). */
  record(a: Value, b: Value, made: Value): void {
    if (made !== a && made !== b && mayRecur(made) && (describesItself(a) || describesItself(b))) {
      this.operands.set(made, [a, b]);
    }
  }

  /** Absorption: `(x & b) & b` and `(x & b) & (b & x)` are `x & b` (SPEC §3.3). */
  absorbed(a: Value, b: Value): Value | undefined {
    if (describesItself(b) && this.absorbs(a, b)) return a;
    if (describesItself(a) && this.absorbs(b, a)) return b;
    return undefined;
  }

  /** Whether `value` was met from `operand`, or from every value `operand` was met from. */
  private absorbs(value: Value, operand: Value): boolean {
    if (!this.operands.has(value)) return false;
    const within = this.metFrom(value);
    if (within.has(operand)) return true;
    if (!this.operands.has(operand)) return false;
    return [...this.metFrom(operand)].every((part) => within.has(part) || this.operands.has(part));
  }

  /** Every value `value` was met from, at any depth of the meets that made it. */
  private metFrom(value: Value): Set<Value> {
    const seen = new Set<Value>();
    const toVisit = [value];
    for (let next = toVisit.pop(); next; next = toVisit.pop()) {
      for (const operand of this.operands.get(next) ?? []) {
        if (!seen.has(operand)) {
          seen.add(operand);
          toVisit.push(operand);
        }
      }
    }
    return seen;
  }
}

/** @internal The meet, `&` (SPEC §3.3): one operation for fragment merge, schema conformance, the operator and a host's meet. */
export class Meet {
  private readonly said: TreadleError[] = [];
  readonly budget: Budget;
  readonly declarations: NonNullable<MeetContext["declarations"]>;
  readonly hooks: MeetHooks;
  readonly later?: Later;
  readonly earlier?: Span;
  readonly claimSpans?: readonly Span[];
  readonly containers = new ContainerMeet(this);
  readonly disjunctions = new DisjunctionMeet(this);
  private readonly scalars = new ScalarMeet(this);
  private readonly context: MeetContext;
  private readonly memory: MeetMemory;
  private state: MeetState;
  private depth = 0;
  /** What a probe sets aside, held back until its arm is known to hold. */
  private heldAsides: HeldAside[] | undefined;

  constructor(context: MeetContext = {}) {
    this.declarations = context.declarations ?? {};
    this.budget = context.budget ?? new Budget();
    this.hooks = context.hooks ?? {};
    this.later = context.later;
    this.earlier = context.earlier;
    this.claimSpans = context.claimSpans;
    this.context = context;
    this.memory = context.memory ?? new MeetMemory();
    this.state = {
      span: context.span ?? noPlace(),
      swapped: context.swapped ?? false,
      laterEntry: context.laterEntry ?? "none",
      probing: false,
      annotating: false,
      betweenShapes: context.betweenShapes === true,
      around: [],
    };
  }

  /** The container what decides its fields is read for, which what the meet says is about, where it is one (SPEC §12.2). */
  get about(): Path | undefined {
    return this.context.about;
  }

  /** Where the meet is written, or the field a fault of a field's meet is said at. */
  get span(): Span {
    return this.state.span;
  }

  /** Whether the operands a method meets are in the other order than in the written meet. */
  get swapped(): boolean {
    return this.state.swapped;
  }

  /** Whether an arm is probed. */
  get probing(): boolean {
    return this.state.probing;
  }

  /** Whether both operands are shapes' contributions. */
  get betweenShapes(): boolean {
    return this.state.betweenShapes;
  }

  /** Whether what this meet says goes unread: in a probe, or in a meet asked only whether it holds. */
  get quiet(): boolean {
    return this.context.quiet === true || this.state.probing;
  }

  /** How this meet reads, which a composition of shapes it makes is one value for (SPEC §3.2). */
  get reading(): string {
    return `${this.quiet} ${this.state.annotating} ${this.strict} ${this.meetsWhenRead}`;
  }

  /** A probe's meet, and one judging closedness at once, folds what it gathers now. */
  private get strict(): boolean {
    return this.context.deferClosedness !== true || this.state.probing;
  }

  /** Whether closedness waits for the end of the load: never in a probe, nor among annotations. */
  get defersClosedness(): boolean {
    return !this.strict && !this.state.annotating;
  }

  /** Whether the chain this meet is made for writes a field in its own text, where it says: its edits are edits there (SPEC §9). */
  get writes(): ((field: Binding) => boolean) | undefined {
    return this.context.ownText;
  }

  /** Whether the host makes this meet of a load's values: what it finds is said where they were written, and offers no edit (SPEC §12.6). */
  get byHost(): boolean {
    return this.context.byHost === true;
  }

  /** Whether fields meet when what they make is read: in a load, not probing nor annotating, nor met at once (SPEC §7.4). */
  get meetsWhenRead(): boolean {
    return this.hooks.report !== undefined && !this.context.atOnce && !this.state.probing && !this.state.annotating;
  }

  /** `meet`, made when first called as it would be made now, and what it says said then. */
  whenRead<A extends unknown[]>(meet: (...args: A) => Value): (...args: A) => Value {
    const within = this.standing();
    return (...args) => within(() => meet(...args));
  }

  /** Runs what it is given as this meet stands now, what that says said then. */
  standing(): <T>(body: () => T) => T {
    const started = this.state;
    return (body) => {
      const outer = this.state;
      const saidBefore = this.said.length;
      this.state = started;
      try {
        return body();
      } finally {
        this.state = outer;
        this.hooks.report?.(this.said.splice(saidBefore));
      }
    };
  }

  /** What the meets said, in the order they said it. */
  get errors(): readonly TreadleError[] {
    return this.said;
  }

  /** What `body` gives, and what the meets said while it ran, taken back out. */
  saidBy<T>(body: () => T): { value: T; said: TreadleError[] } {
    const before = this.said.length;
    try {
      const value = body();
      return { value, said: this.said.splice(before) };
    } catch (thrown) {
      this.said.length = before;
      throw thrown;
    }
  }

  /** `a & b` at `path`, as a load's meets make it. */
  meetAt(a: Value, b: Value, path: Path = []): Value {
    return this.oneLevel(() => {
      // A value met from a shape already holds it: a shape that describes itself meets itself once (SPEC §3.2, §3.3).
      const absorbed = this.memory.absorbed(a, b);
      const met =
        absorbed ?? (a !== b && mayRecur(a) && mayRecur(b) ? this.meetOnce(a, b, path) : this.meetByKind(a, b, path));
      this.memory.record(a, b, met);
      return met;
    });
  }

  /** What `meet` makes, a step and a level of the budgets, ⊥ where they are spent; made by treadle where it is the outermost (SPEC §11). */
  oneLevel(meet: () => Value): Value {
    if (!this.budget.spendStep()) return BOTTOM;
    if (!this.budget.allowsDepth(++this.depth)) {
      this.depth--;
      return BOTTOM;
    }
    try {
      const met = meet();
      return this.depth === 1 ? madeByTreadle(met) : met;
    } finally {
      this.depth--;
    }
  }

  /** An error about the field at `path`, worded only where read: what is wrong, then `more`; none once a budget is spent (SPEC §11). */
  fail(
    code: ErrorCode,
    path: Path,
    message: (said?: Value) => string,
    clash?: Clash,
    more?: (said: Value | undefined, at: Span) => string,
  ): Value {
    if (this.budget.exhausted) return BOTTOM;
    const error = this.quiet ? { code, message: "", span: this.span } : worded(this, code, path, message, clash, more);
    this.record(error, path);
    return BOTTOM;
  }

  /** A field no closed shape the claim meets admits; a quiet meet's errors are never worded. */
  refuse(key: string, written: Span, shapes: readonly KeyedValue[], path: Path, container?: Stamped): void {
    const error = this.quiet
      ? { code: "field-not-allowed" as const, message: "", span: written }
      : closedShapeRefusal(key, written, shapes, path, { container, about: this.about });
    this.record(error, fieldPath(path, key, container));
  }

  /** Values at `path` no field holds, judged where written; in a probe, held back for its arm (SPEC §12.2). */
  setAside(path: Path, values: readonly Aside[]): void {
    if (this.state.probing) this.heldAsides?.push({ path, values });
    else this.hooks.setAside?.(path, values);
  }

  /** What `meet` gives, and what it set aside in a probe, held back for `keepAsides` where its arm is. */
  holdingAsides<T>(meet: () => T): { result: T; asides: readonly HeldAside[] } {
    const outer = this.heldAsides;
    const asides: HeldAside[] = [];
    this.heldAsides = asides;
    try {
      return { result: meet(), asides };
    } finally {
      this.heldAsides = outer;
    }
  }

  /** Sets aside what probes held back, their arms kept (SPEC §3.4, §12.2). */
  keepAsides(asides: readonly HeldAside[]): void {
    for (const { path, values } of asides) this.setAside(path, values);
  }

  /** `{later} and {earlier}` of the method's first and second operands, as the written meet orders them. */
  laterAndEarlier(first: Value, second: Value): string {
    const [later, earlier] = this.swapped ? [first, second] : [second, first];
    return `${valueText(later)} and ${valueText(earlier)}`;
  }

  /** The hint to write an edit, where `said`, said `at`, is a claim's value an edit of its entry would make replace the other; where its entry was handed over an `=`, that it is no edit (SPEC §9). */
  replaceHint(a: Value, b: Value, said: Value | undefined, at: Span): string {
    // A host writes no field, and an edit of what a facet stamps lands under the stamp's key: neither edit would replace the other (SPEC §6.3, §12.6).
    const { laterEntry } = this.state;
    if (this.byHost || laterEntry === "none" || this.betweenShapes || stamped(a) || stamped(b)) return "";
    if (laterEntry === "separate" && !this.state.annotating && this.hooks.writtenInEdit?.(at)) return "";
    const other = said === a ? b : said === b ? a : undefined;
    const read = this.hooks.read;
    // A function a shape's container declares is given with it; reading one evaluates nothing (SPEC §7.1, §9).
    const readFunction: FieldReader | undefined =
      read && ((field) => (field.expr.kind === "function" ? read(field) : undefined));
    const offered =
      said !== undefined && other !== undefined
        ? statesData(said) && replaceable(other, readFunction)
        : (statesData(a) && replaceable(b, readFunction)) || (statesData(b) && replaceable(a, readFunction));
    return !offered ? "" : laterEntry === "separate" ? REPLACE_WITH_EDIT : ONLY_WRITTEN_EDITS;
  }

  /** Where `value` is noted: a formula a field reads through a reference where the field writes the reference, else where it is written (SPEC §12.2). */
  notedAt(value: Value): Span | undefined {
    return this.writtenAt(value) ?? notedAt(value);
  }

  /** Where `value` is written: a formula a field reads through a reference where the field writes the reference (SPEC §12.2). */
  writtenAt(value: Value): Span | undefined {
    return value.at;
  }

  /** `meet`, its operands being in the other order than in the written meet. */
  swapping<T>(meet: () => T): T {
    return this.within({ swapped: !this.state.swapped }, meet);
  }

  /** `meet` of an arm, probed: strict, and read only for whether it says anything (SPEC §3.4). */
  inProbe<T>(meet: () => T): T {
    return this.within({ probing: true }, meet);
  }

  /** The shapes the claims being met conform to after, beside their own. */
  get around(): readonly KeyedValue[] {
    return this.state.around;
  }

  /** `body`, whose claims conform after to `values` too, each arm of a disjunction among them: a key one admits is refused by none yet (SPEC §3.3, §3.4). */
  conformingAfter<T>(values: readonly Value[], body: () => T): T {
    if (!values.length) return body();
    return this.within({ around: [...this.state.around, ...values.flatMap(shapesIn)] }, body);
  }

  /** `body` for the field `key` of the claims being met, a definition's none: the shapes around it are what those around its container ask of `key` (SPEC §3.3, §4.2). */
  atField<T>(key: string | undefined, body: () => T): T {
    if (!this.state.around.length) return body();
    const { guard, read } = this.hooks;
    const reading = (field: Binding): Value | undefined =>
      read ? (guard ? guard(() => read(field)) : read(field)) : field.value;
    const around =
      key === undefined
        ? []
        : this.state.around.flatMap((shape) => demandsOn(shape, key, this.budget, reading).flatMap(shapesIn));
    return this.within({ around }, body);
  }

  /** What two sides say of themselves, met at once, whatever the load defers (SPEC §4.4). */
  meetAnnotations(a: Value | undefined, b: Value | undefined, path: Path): Value | undefined {
    if (!a || !b) return a ?? b;
    return this.within({ annotating: true }, () => this.meetAt(a, b, path));
  }

  private within<T>(changes: Partial<MeetState>, body: () => T): T {
    const outer = this.state;
    this.state = { ...outer, ...changes };
    try {
      return body();
    } finally {
      this.state = outer;
    }
  }

  private record(error: TreadleError, field: Path): void {
    this.said.push(withFault(error, { field }));
  }

  /** Two values that may describe themselves met once: met again while being met, the pair holds (SPEC §3.2). */
  private meetOnce(a: Value, b: Value, path: Path): Value {
    if (this.memory.inProgress.get(a, b) || this.memory.inProgress.get(b, a)) {
      let read: Value | undefined;
      return {
        kind: "deferred",
        get: () => {
          if (read) return read;
          if (this.memory.inProgress.get(a, b) || this.memory.inProgress.get(b, a)) {
            return { kind: "conjunction", parts: [a, b] };
          }
          read = this.meetAt(a, b, path);
          return read;
        },
      };
    }
    // The shapes a meet written composes are one value however often, and however grouped, it reaches them again (SPEC §3.2, §12.2).
    const reading = describesItself(a) && describesItself(b) ? `${this.reading} ${spanKey(this.span)}` : undefined;
    const known = reading && this.memory.composition(a, b, reading);
    if (known) {
      pushAll(this.said, known.said);
      return known.made;
    }
    const reportedBefore = this.said.length;
    this.memory.inProgress.set(a, b, true);
    let out: Value;
    try {
      out = this.meetByKind(a, b, path);
    } finally {
      this.memory.inProgress.delete(a, b);
    }
    if (reading && !this.budget.exhausted) this.memory.composed(a, b, reading, out, this.said.slice(reportedBefore));
    return out;
  }

  private meetByKind(a: Value, b: Value, path: Path): Value {
    if (a === b) return a;
    if (a.kind === "bottom" || b.kind === "bottom") return BOTTOM;
    // A list whose tail is ⊥ is ⊥ as its tail is, wherever another value meets it (SPEC §12.2).
    if (endsInBottom(a) || endsInBottom(b)) return BOTTOM;
    if (a.kind === "awaiting") return this.meetAwaiting(a, b, path, { awaitedFirst: true });
    if (isTop(a)) return this.meetTop(a, b, path, { topFirst: true });
    if (b.kind === "awaiting") return this.meetAwaiting(b, a, path, { awaitedFirst: false });
    if (isTop(b)) return this.meetTop(b, a, path, { topFirst: false });
    if (a.kind === "deferred" || b.kind === "deferred") return this.meetDeferred(a, b, path);
    if (a.kind === "formula") return this.meetFormula(a, b, path);
    if (b.kind === "formula") return this.meetFormula(b, a, path);
    if (a.kind === "disjunction" || b.kind === "disjunction") return this.distributed(a, b, path);
    // A constraint judges a function as it judges any value of another kind (SPEC §7.1).
    if ((a.kind === "function" || b.kind === "function") && !isConstraint(a) && !isConstraint(b)) {
      return this.meetFunction(a, b, path);
    }
    if (a.kind === "struct" && b.kind === "struct") return this.gathered(a, b, path);
    return inRole(this.meetUnkeyed(a, b, path), meetRoles(roleOf(a), roleOf(b)));
  }

  /** `a & b`, a disjunction among them distributed: each arm met with the other in written order; the host's two values are the whole of what meets (SPEC §3.4, §12.6). */
  private distributed(a: Value, b: Value, path: Path): Value {
    const written = this.swapped ? [b, a] : [a, b];
    const whole = this.byHost && !path.length;
    return this.within({ swapped: false }, () =>
      this.disjunctions.distributed(written, path, ([x, y]) => this.meetAt(x!.value, y!.value, path), {
        whole,
      }),
    );
  }

  /** Two containers of one kind gathered, each field folded from both (SPEC §3.3); with no load to fold them, both as one constraint. */
  gathered(a: KeyedValue, b: KeyedValue, path: Path): Value {
    const { gather } = this.hooks;
    if (!gather) return { kind: "conjunction", parts: [a, b] };
    const terms = [a, b].map((value) => ({ value, written: false, beneath: false, rule: false }));
    return this.within({ swapped: false }, () => gather(this, terms, path));
  }

  /** A value still to be read, met: now, or, in a probe, where it is still being built, when the meet is read, as a shape that holds itself is met at no depth (SPEC §3.2). */
  private meetDeferred(a: Value, b: Value, path: Path): Value {
    const guard = this.probing ? this.hooks.guard : undefined;
    const now = (value: Value): Value | undefined =>
      value.kind !== "deferred" ? value : guard ? guard(() => value.get()) : value.get();
    const [x, y] = [now(a), now(b)];
    if (x && y) return this.meetAt(x, y, path);
    const later = (value: Value): Value => (value.kind === "deferred" ? value.get() : value);
    let met: Value | undefined;
    return { kind: "deferred", get: () => (met ??= this.meetAt(later(a), later(b), path)) };
  }

  /** What constrains first, each kind ahead of what it constrains; then sequences, lists and scalars (SPEC §3.3). */
  private meetUnkeyed(a: Value, b: Value, path: Path): Value {
    const scalars = this.scalars;
    if (a.kind === "conjunction") return scalars.meetConjunction(a.parts, b, path);
    if (b.kind === "conjunction") return this.swapping(() => scalars.meetConjunction(b.parts, a, path));
    if (a.kind === "keys") return scalars.meetKeys(a, b, path);
    if (b.kind === "keys") return this.swapping(() => scalars.meetKeys(b, a, path));
    if (a.kind === "measure") return scalars.meetMeasure(a, b, path);
    if (b.kind === "measure") return this.swapping(() => scalars.meetMeasure(b, a, path));
    if (a.kind === "pattern") return scalars.meetPattern(a, b, path);
    if (b.kind === "pattern") return this.swapping(() => scalars.meetPattern(b, a, path));
    if (a.kind === "type") return scalars.meetType(a, b, path);
    if (b.kind === "type") return this.swapping(() => scalars.meetType(b, a, path));
    if (a.kind === "range") return scalars.meetRange(a, b, path);
    if (b.kind === "range") return this.swapping(() => scalars.meetRange(b, a, path));
    if (isEmptyList(a) && b.kind === "sequence") return this.meetAt(emptySequence(roleOf(a)), b, path);
    if (a.kind === "sequence" && isEmptyList(b)) return this.meetAt(a, emptySequence(roleOf(b)), path);
    if (a.kind === "sequence" && b.kind === "sequence") return this.containers.meetSequences(a, b, path);
    if (a.kind === "list" && b.kind === "list") return this.containers.meetLists(a, b, path);
    return scalars.meetScalars(a, b, path);
  }

  /** `_`, `other` itself, bringing the definitions it was written as and what one of annotations alone declares: a shape takes the declarations, and a claim keeps them, its annotations held to them (SPEC §4.4, §4.5). */
  private meetTop(top: ValueOf<"type">, other: Value, path: Path, { topFirst }: { topFirst: boolean }): Value {
    const named = top.provenance ? withProvenance(other, top.provenance, { namesFirst: topFirst }) : other;
    const { declares } = top;
    if (!declares || !isKeyed(named)) return named;
    const at: Path = pathTo(path, ANNOTATIONS);
    if (named.role === "vocabulary") {
      const met = this.meetAnnotations(named.declares, declares, at);
      const annotations = heldToDeclarations(named.annotations, met, (declared, said) =>
        this.meetAnnotations(declared, said, at),
      );
      return { ...named, annotations, declares: met };
    }
    const annotations = heldToDeclarations(named.annotations, declares, (declared, claim) =>
      topFirst ? this.meetAnnotations(declared, claim, at) : this.meetAnnotations(claim, declared, at),
    );
    const met = topFirst
      ? this.meetAnnotations(declares, named.declares, at)
      : this.meetAnnotations(named.declares, declares, at);
    return { ...named, annotations, declares: met };
  }

  /** What a shape leaves open, met: a value meets the constraint it keeps, and answers once it can (SPEC §3.5). */
  private meetAwaiting(
    awaited: ValueOf<"awaiting">,
    other: Value,
    path: Path,
    { awaitedFirst }: { awaitedFirst: boolean },
  ): Value {
    const kept = (others: Value): Value => {
      const own = awaited.constraint;
      if (!own) return others;
      return awaitedFirst ? this.meetAt(own, others, path) : this.meetAt(others, own, path);
    };
    if (isTop(other)) return awaited;
    if (other.kind === "awaiting") {
      const constraint = other.constraint ? kept(other.constraint) : awaited.constraint;
      if (constraint?.kind === "bottom") return constraint;
      const names = [...new Set([...awaited.names, ...other.names])];
      return { kind: "awaiting", names, ...(constraint ? { constraint } : {}) };
    }
    const constraint = kept(other);
    if (constraint.kind === "bottom" || answers(constraint)) return constraint;
    return { kind: "awaiting", names: awaited.names, constraint };
  }

  /** A formula joins what it meets, met at its run (SPEC §10.4). */
  private meetFormula(formula: ValueOf<"formula">, other: Value, path: Path): Value {
    const keeps = (kept: ValueOf<"formula">, constraint: Value): Value => ({
      ...kept,
      constraints: [...(kept.constraints ?? []), { shape: constraint, span: this.span, path }],
    });
    if (keptForRun(other) || !isRangeFormula(formula)) return keeps(formula, other);
    // A range with a formula for a bound meets as any range does, whichever operand it is (SPEC §10.4).
    if (other.kind === "formula") return keeps(other, formula);
    // What the load knows of the range, its written bounds and the kind a contract gives a bound that waits, refuses at load what it excludes, a container whatever a run makes its bounds (SPEC §3.3, §10.4).
    if (this.scalars.outsideKnownRange(formula, other, path)) return BOTTOM;
    return {
      kind: "formula",
      body: formula.body,
      scope: formula.scope,
      ...(formula.syntax ? { syntax: formula.syntax } : {}),
      ...(formula.path ? { path: formula.path } : {}),
      knownValue: other,
      constraints: [{ shape: formula, span: this.span, path }],
    };
  }

  /** Of values that are not constraints, a function meets only `_` and itself, and one a contract declares composes as the contract does (SPEC §7.1, §10.3). */
  private meetFunction(a: Value, b: Value, path: Path): Value {
    if (a.kind === "function" && b.kind === "function") {
      if (declaredByContract(a) && declaredByContract(b)) {
        if (a.parameters.length === b.parameters.length) return composedDeclaration(a, b);
        return this.fail(
          "conflict",
          path,
          () =>
            `the contract declares it with ${counted(a.parameters.length, "parameter")} and with ${counted(b.parameters.length, "parameter")}`,
          { first: a, second: b, note: "the other declaration" },
        );
      }
      if (sameFunction(a, b)) return a;
    }
    const other = a.kind === "function" ? b : a;
    const named = other.kind === "function" ? "another function" : valueText(other);
    return this.fail(
      "conflict",
      path,
      () => `a function meets only \`_\`, \`#function\` and itself, not ${named}`,
      { first: a, second: b, note: "the other value" },
      (said, at) => this.replaceHint(a, b, said, at),
    );
  }
}

/** @internal Values a probe set aside at `path`. */
export interface HeldAside {
  path: Path;
  values: readonly Aside[];
}

/** A function a contract declares, whose body is the shape of each answer the host gives (SPEC §10.3). */
const declaredByContract = (fn: ValueOf<"function">): boolean => {
  const written = writtenBodyOf(fn);
  return written !== undefined && readByContract(written.scope);
};

/** Two declarations a contract writes of one function: each answer is held to every one (SPEC §10.3). */
function composedDeclaration(a: ValueOf<"function">, b: ValueOf<"function">): ValueOf<"function"> {
  const declarations = [...declarationsOf(a)];
  for (const declaration of declarationsOf(b)) {
    if (!declarations.some((kept) => sameFunction(kept, declaration))) declarations.push(declaration);
  }
  return declarations.length === 1 ? a : { ...a, declarations };
}

const endsInBottom = (value: Value): boolean => value.kind === "list" && value.tail?.kind === "bottom";

/** A value whose meet may reach the same pair again: a container or a disjunction (SPEC §3.2). */
const mayRecur = (value: Value): boolean => isKeyed(value) || value.kind === "list" || value.kind === "disjunction";

/** A shape whose meet may reach the same pair again: only vocabulary describes itself (SPEC §3.2). */
const describesItself = (value: Value): boolean => mayRecur(value) && roleOf(value) === "vocabulary";

/** What a formula keeps for its run rather than meeting now (SPEC §10.4). */
const keptForRun = (value: Value): boolean => isConstraint(value) || isRangeFormula(value);

const isRangeFormula = (value: Value): value is ValueOf<"formula"> =>
  value.kind === "formula" && value.body.kind === "range" && value.knownValue === undefined;

/** `value`, `_` met into it bringing the definitions it was written against (SPEC §4.5). */
function withProvenance(
  value: Value,
  definitions: readonly Definition[],
  { namesFirst }: { namesFirst: boolean },
): Value {
  if (value.kind !== "struct" && !isTop(value)) return value;
  const provenance = namesFirst
    ? unionProvenance(definitions, value.provenance)
    : unionProvenance(value.provenance, definitions);
  return provenance === value.provenance ? value : { ...value, provenance };
}

/** Whether an edit would replace `value`: data, or what a shape gives, its fields not yet read read by `read` (SPEC §9). */
const replaceable = (value: Value, read?: FieldReader): boolean =>
  statesData(value) || (value.kind !== "formula" && isGiven(value, read));
