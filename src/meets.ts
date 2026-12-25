import { holdsMalformedEntry, markMalformedArm } from "./answers.ts";
import { type ArmReader, type MarkedArm, mergedArms } from "./arm-comparison.ts";
import { type Expr, type ExprOf, ungrouped } from "./ast.ts";
import { getOrCreate, once, pushAll } from "./collections.ts";
import { disjunctionOf, newMarking } from "./defaults.ts";
import type { Refutation } from "./disjunction-meet.ts";
import type { TreadleError } from "./errors.ts";
import type { Evaluator } from "./evaluator.ts";
import {
  ANNOTATIONS,
  asWrittenOf,
  type Binding,
  type FieldOrders,
  isDefinitionStep,
  LIST_TAIL,
  type Path,
  type PathSegment,
  pathTo,
  samePath,
  writtenOnlyByMalformedEntries,
} from "./fields.ts";
import { demandedOf, demandsOn, keyRulesClaiming, refusedByShapes } from "./key-rules.ts";
import { Meet, MeetMemory } from "./meet.ts";
import type { LaterEntry, MeetHooks } from "./meet-context.ts";
import { grouped } from "./message-text.ts";
import type { Place } from "./place.ts";
import type { Scope } from "./scope.ts";
import { declaredOrders, entriesOf } from "./sequence-order.ts";
import { noPlace, type Span } from "./source.ts";
import type { Aside } from "./sweep.ts";
import { disjunctionArms, holdsOnlyAnnotations } from "./syntax.ts";
import {
  BOTTOM,
  claimShapes,
  defaultsOf,
  describedAs,
  isKeyed,
  itemAt,
  itemReadSoFar,
  type KeyedValue,
  peeked,
  type Value,
  type ValueOf,
} from "./value.ts";

/** How a load's meet is set: where its operands are written, and how it judges. */
export interface LoadMeetOptions {
  /** Where the two are, which a conflict inside them is said under. */
  path?: Path;
  /** Where the operands that bring the later and the earlier value, and the claims, are written (`MeetContext`). */
  later?: { span: Span; betweenFragments?: boolean };
  earlier?: Span;
  claimSpans?: readonly Span[];
  /** The first operand is the later one's. */
  swapped?: boolean;
  orders?: (path: Path) => FieldOrders;
  /** @internal What `=` at the later operand's entry would make of it (`MeetContext`). */
  laterEntry?: LaterEntry;
  /** Both operands are shapes' contributions (`MeetContext`). */
  betweenShapes?: boolean;
  /** Whether the chain writes a field in its own text (`MeetContext`). */
  ownText?: (field: Binding) => boolean;
  /** Closedness judged at once, nothing left for later: what no sweep of the load visits — annotations, contracts. */
  strict?: boolean;
  /** Meeting what two sides say of a field: what a field it makes ⊥ held is read by itself (SPEC §12.2). */
  describing?: boolean;
  /** Saying nothing: whether it would say anything is all it tells. */
  quiet?: boolean;
}

/** What an arm's search for a refutation found: an introduced ⊥, none, or a read of what is still being built. */
type Search = "refuted" | "holds" | "unread";

/** Where a search is: the operands' values at its place, read only where it finds a ⊥, whether what it holds is its own, and its path from the arm. */
interface Searching {
  held: () => readonly Value[];
  settled: boolean;
  at: Path;
  /** Whether an arm's search of the load read the container that holds it before. */
  again?: boolean;
}

/** The search for a ⊥ an arm's own meet introduced: one where none of its operands held one (SPEC §12.2). */
class Refuting {
  /** Where the ⊥ found is, from the arm. */
  at: Path = [];
  /** Each value searched, and whether it was searched as settled. */
  private readonly searched = new Map<Value, boolean>();

  /** `holding`, the containers a search found whole and holding no ⊥, which no search reads again; `readByArms`, each container an arm's search of the load has read. */
  constructor(
    private readonly evaluator: Evaluator,
    private readonly holding: WeakSet<Value>,
    private readonly readByArms: WeakSet<Value>,
  ) {}

  /** Searches `value`, whose operands' values at its place are `held`; `settled` once what it holds is its own. */
  search(value: Value, { held, settled, at, again }: Searching): Search {
    if (value.kind === "bottom") {
      const introduced = settled && !held().some((operand) => operand.kind === "bottom");
      if (introduced) this.at = at;
      return introduced ? "refuted" : "holds";
    }
    // What holds no fields or items holds no ⊥ to find: its container's first reading is paid by the meet that made it, and each later one pays a step for it.
    if (value.kind !== "list" && !isKeyed(value)) {
      if (again) this.evaluator.budget.spendStep();
      return "holds";
    }
    if (this.holding.has(value)) return "holds";
    const searched = this.searched.get(value);
    if (searched === true || (searched === false && !settled) || !this.evaluator.budget.spendStep()) return "holds";
    this.searched.set(value, settled);
    const readAgain = this.readByArms.has(value);
    this.readByArms.add(value);
    return this.evaluator.withinDepth<Search>("holds", () =>
      value.kind === "list"
        ? this.items(value, { held, settled, at, again: readAgain })
        : this.fields(value, { held, settled, at, again: readAgain }),
    );
  }

  private items(list: ValueOf<"list">, { held, settled, at, again }: Searching): Search {
    let whole = true;
    for (const index of list.items.keys()) {
      const item = this.evaluator.thunks.guarded(() => itemAt(list, index)!);
      if (item === undefined) return "unread";
      const there = once(() =>
        held().flatMap((operand) => {
          if (operand.kind !== "list") return [];
          const other = operand.items[index] ? itemReadSoFar(operand.items[index]) : operand.tail;
          return other ? [other] : [];
        }),
      );
      const found = this.search(item, { held: there, settled, at: pathTo(at, index), again });
      if (found !== "holds") return found;
      whole &&= this.holds(item);
    }
    if (whole) this.holding.add(list);
    return "holds";
  }

  private fields(claim: KeyedValue, { held, settled, at, again }: Searching): Search {
    let whole = !claim.generators?.length;
    for (const [key, field] of claim.fields) {
      if (writtenOnlyByMalformedEntries(field)) continue;
      if (refusedByShapes(claim, key, field, this.evaluator.budget)) continue;
      const reads = field.compute !== undefined;
      if (field.state !== "done" && !settled && !reads) {
        whole = false;
        continue;
      }
      const value = this.read(field, claim);
      if (value === undefined) return "unread";
      const there = once(() =>
        held().flatMap((operand) => {
          if (!isKeyed(operand)) return [];
          const theirs = operand.fields.get(key);
          const read = theirs ? this.readOperand(theirs, operand, claim) : this.ruledBottom(operand, key);
          return read ? [read] : [];
        }),
      );
      const found = this.search(value, { held: there, settled: settled || reads, at: pathTo(at, key), again });
      if (found !== "holds") return found;
      whole &&= this.holds(value);
    }
    if (whole) this.holding.add(claim);
    return "holds";
  }

  /** Whether `value`, searched, holds no ⊥ at any depth a search reads. */
  private holds(value: Value): boolean {
    return value.kind !== "bottom" && (!(isKeyed(value) || value.kind === "list") || this.holding.has(value));
  }

  /** A field of `of`: a claim's read whole, so one still being built closes its cycle; a shape's only as far as built, as it may describe itself (SPEC §3.2). */
  private read(field: Binding, of: KeyedValue): Value | undefined {
    const { thunks } = this.evaluator;
    if (field.state === "done") return field.value;
    return of.role === "claim" ? thunks.force(field) : thunks.guarded(() => thunks.force(field));
  }

  /** The ⊥ a key rule of `container` claiming `key` gives, said already: the field it types holds it too (SPEC §12.2). */
  private ruledBottom(container: KeyedValue, key: string): Value | undefined {
    const { budget, meets } = this.evaluator;
    const ruled = keyRulesClaiming(container.keyRules, key, budget).some(
      (rule) => rule.shape !== undefined && meets.readToCompare.shape(rule.shape)?.kind === "bottom",
    );
    return ruled ? BOTTOM : undefined;
  }

  /** A field of `operand` as the arm's own field reads it: in a claim the arm makes, there (`composeLater`); in a shape, and in a claim written at another place and handed over, as written (SPEC §3.5). */
  private readOperand(field: Binding, operand: KeyedValue, container: KeyedValue): Value | undefined {
    const side = asWrittenOf(field);
    const { readInContainer } = side;
    const { settling } = this.evaluator;
    const inClaim = settling.claimOf(container.fields) !== undefined;
    const writtenAt = settling.pathOf(operand.fields);
    const handed = writtenAt !== undefined && !samePath(writtenAt, settling.pathOf(container.fields));
    return readInContainer && inClaim && !handed
      ? this.evaluator.thunks.guarded(() => readInContainer(container, this.evaluator))
      : this.read(side, operand);
  }
}

/** The meet as a load makes it, its hooks into the evaluator, and `&` and `|` as written (SPEC §3.3, §3.4). */
export class Meets {
  /** @internal What each meet with a shape was made from, so that meeting it again with a part absorbs that part, and each composition of shapes. */
  readonly memory = new MeetMemory();
  private readonly requirementsAt = new WeakMap<KeyedValue, Map<string, Value | undefined>>();
  /** The containers an arm's search found whole and holding no ⊥, read by no search again (SPEC §12.2). */
  private readonly holdingNoBottom = new WeakSet<Value>();
  /** Each container an arm's search has read. */
  private readonly readByArms = new WeakSet<Value>();
  private hostMeeting = false;

  /** How every meet of the load compares arms: a field a closed shape refuses unread, a shape only as far as built. */
  readonly readToCompare: ArmReader = {
    field: (of, key, field) => {
      if (refusedByShapes(of, key, field, this.evaluator.budget)) return undefined;
      const read = (): Value => this.evaluator.thunks.force(field);
      return of.role === "vocabulary" ? this.evaluator.thunks.guarded(read) : read();
    },
    definition: (definition) => this.evaluator.thunks.guarded(() => this.evaluator.thunks.force(definition)),
    item: (of, index) => this.evaluator.thunks.guarded(() => itemAt(of, index)!),
    shape: (lazy) => this.evaluator.thunks.guarded(() => peeked(lazy)),
  };

  /** How a written disjunction compares its arms: a claim's field that reads a name is read where its arm lands, so unread it tells that arm from every other (SPEC §3.4, §3.5). */
  private readonly readWrittenToCompare: ArmReader = {
    ...this.readToCompare,
    field: (of, key, field) =>
      of.role === "claim" && field.readInContainer ? undefined : this.readToCompare.field(of, key, field),
  };

  /** What every meet of the evaluator reads with: arms compared, reads guarded against what is still being built, containers gathered by the load's fold. */
  private readonly readingHooks: MeetHooks = {
    readToCompare: this.readToCompare,
    guard: (read) => this.evaluator.thunks.guarded(read),
    readArms: (disjunction, lands) => this.evaluator.thunks.readArms(disjunction, lands),
    read: (field) => this.evaluator.thunks.force(field),
    gather: (meet, terms, path) => this.evaluator.fold.gather(terms, path, { meet }),
  };

  private readonly loadHooks: MeetHooks = {
    ...this.readingHooks,
    probe: (body) => {
      const { thunks } = this.evaluator;
      const { value, said, probe } = thunks.probing(body);
      return {
        value,
        kept: (keeps) => {
          if (!keeps) return thunks.undoProbe(probe);
          this.evaluator.say(said);
          thunks.keepProbe(probe);
        },
      };
    },
    refutes: (arm, operands) => this.refutes(arm, operands),
    writtenInEdit: (at) => this.evaluator.loadMemory.edits.holds(at),
  };

  constructor(private readonly evaluator: Evaluator) {}

  /** A load's meet, as `options` set it: closedness judged at the load's end, or at once where strict; what it finds said. */
  meet(a: Value, b: Value, written: Span, options: LoadMeetOptions = {}): Value {
    const absorbed = this.memory.absorbed(a, b);
    if (absorbed) return absorbed;
    const meet = this.made(written, options);
    const out = meet.meetAt(a, b, [...(options.path ?? [])]);
    this.evaluator.say(meet.errors);
    return out;
  }

  /** @internal The meet a load makes at `written`, as `options` set it: what it finds said to the load, but where quiet. */
  made(written: Span, options: LoadMeetOptions = {}): Meet {
    const evaluator = this.evaluator;
    const { strict = false, describing = false, quiet = false, orders, path: _, ...context } = options;
    const setAside = { setAside: (at: Path, values: readonly Aside[]) => evaluator.setAside.add(at, values) };
    const report = { report: (said: readonly TreadleError[]) => evaluator.say(said) };
    const hooks: MeetHooks = strict
      ? { ...this.readingHooks, ...report, ...(describing ? setAside : {}) }
      : { ...this.loadHooks, orders, ...(quiet ? {} : { ...setAside, ...report }) };
    const { declarations, budget } = evaluator;
    return new Meet({
      ...context,
      ...(strict ? { atOnce: true } : { deferClosedness: true }),
      ...(quiet ? { quiet } : {}),
      span: evaluator.placed(written),
      declarations,
      budget,
      hooks,
      memory: this.memory,
      byHost: this.hostMeeting,
      about: evaluator.reading.decidingAt,
    });
  }

  /** `container` described by `annotations`, of which a claim says those under `said`, held to what it declares (SPEC §4.4). */
  described(
    container: KeyedValue,
    annotations: Value | undefined,
    said: Iterable<string>,
    span: Span,
    path: Path = this.evaluator.reading.path,
  ): KeyedValue {
    if (!container.declares) return describedAs(container, annotations, said);
    const meet = this.made(span, { strict: true, describing: true });
    const described = meet.containers.described(container, annotations, said, [...path]);
    this.evaluator.say(meet.errors);
    return described;
  }

  /** The meet, or undefined where it would have said anything. */
  tryMeet(a: Value, b: Value, span: Span, options: Pick<LoadMeetOptions, "path" | "orders"> = {}): Value | undefined {
    const { value, reported } = this.meetSilently(a, b, span, options);
    return reported ? undefined : value;
  }

  /** The meet, saying nothing, and whether it would have said anything. */
  meetSilently(
    a: Value,
    b: Value,
    written: Span,
    options: Pick<LoadMeetOptions, "path" | "orders"> = {},
  ): { value: Value; reported: boolean } {
    const absorbed = this.memory.absorbed(a, b);
    if (absorbed) return { value: absorbed, reported: false };
    const { path = [], orders } = options;
    const meet = this.made(written, { orders, quiet: true });
    const value = meet.meetAt(a, b, [...path]);
    return { value, reported: meet.errors.length > 0 };
  }

  /** `meet`, which the host makes of the load's values: what each meet in it finds is said where its values were written, and offers no edit (SPEC §12.6). */
  byHost<T>(meet: () => T): T {
    const outer = this.hostMeeting;
    this.hostMeeting = true;
    try {
      return meet();
    } finally {
      this.hostMeeting = outer;
    }
  }

  /** Where a conflict the arm's own meet introduced makes it ⊥: none of its `operands` held one (SPEC §12.2). */
  private refutes(arm: Value, operands: readonly Value[]): Refutation | undefined {
    const refuting = new Refuting(this.evaluator, this.holdingNoBottom, this.readByArms);
    const {
      value: found,
      said,
      probe,
    } = this.evaluator.thunks.probing(() => refuting.search(arm, { held: () => operands, settled: false, at: [] }));
    if (found === "holds" || (found === "refuted" && said.some((error) => error.code === "reference-cycle"))) {
      this.evaluator.say(said);
      this.evaluator.thunks.keepProbe(probe);
      return undefined;
    }
    this.evaluator.thunks.undoProbe(probe);
    if (found === "unread") return undefined;
    const written = said[0]?.span;
    return { at: refuting.at, ...(written ? { written } : {}) };
  }

  /** The orders `values` give the sequences at `path` inside them: those they declare, and the entries they hold. */
  fieldOrdersAt(values: readonly Value[], path: Path): FieldOrders {
    const declared: (readonly string[])[] = [];
    const held: (readonly string[])[] = [];
    const shapes: KeyedValue[] = [];
    const claims: KeyedValue[] = [];
    for (const value of values) {
      let reached: Value | undefined = value;
      for (const step of path) reached = reached && this.childAt(reached, step);
      if (reached?.kind !== "sequence") continue;
      pushAll(declared, declaredOrders(reached));
      const entries = entriesOf(reached);
      if (entries.length) held.push(entries);
      if (reached.role === "vocabulary") shapes.push(reached);
      else {
        pushAll(shapes, claimShapes(reached));
        claims.push(reached);
      }
    }
    return { declared, held, shapes, claims };
  }

  /** What `value` holds at `step`: a field, else what it requires there; an item, else its tail. */
  childAt(value: Value, step: PathSegment): Value | undefined {
    if (isKeyed(value) && isDefinitionStep(step)) {
      const definition = value.definitions?.get(step.definition);
      return definition && this.evaluator.thunks.force(definition);
    }
    if (isKeyed(value) && typeof step === "string") {
      const field = value.fields.get(step);
      return field ? this.evaluator.thunks.force(field) : this.requirementOf(value, step);
    }
    if (value.kind !== "list") return undefined;
    if (step === LIST_TAIL) return value.tail;
    return typeof step === "number" ? (itemAt(value, step) ?? value.tail) : undefined;
  }

  /** What `shape` asks of its field `key`: what it declares met with each key rule that claims the key (SPEC §4.2). */
  requirementOf(shape: KeyedValue, key: string): Value | undefined {
    const known = getOrCreate(this.requirementsAt, shape, () => new Map<string, Value | undefined>());
    if (known.has(key)) return known.get(key);
    const demands = demandsOn(shape, key, this.evaluator.budget, (field) => this.evaluator.thunks.force(field));
    const required = demandedOf(demands, (a, b) => this.tryMeet(a, b, shape.at ?? noPlace()));
    known.set(key, required);
    return required;
  }

  /** What two sides say of the field at `path`, met, an edit their chain writes replacing (SPEC §4.4, §9). */
  addAnnotations(
    out: Value | undefined,
    added: Value | undefined,
    span: Span,
    { path = this.evaluator.reading.path, ownText }: Pick<LoadMeetOptions, "path" | "ownText"> = {},
  ): Value | undefined {
    return out && added ? this.meetAnnotations(out, added, span, { path, ownText }) : (out ?? added);
  }

  /** What two sides say of the field at `path`, both there, met, an edit their chain writes replacing (SPEC §4.4, §9). */
  meetAnnotations(
    a: Value,
    b: Value,
    span: Span,
    { path = this.evaluator.reading.path, ownText }: Pick<LoadMeetOptions, "path" | "ownText"> = {},
  ): Value {
    return this.meet(a, b, span, { path: pathTo(path, ANNOTATIONS), strict: true, describing: true, ownText });
  }

  /** A written disjunction, its arms merged where they are one, its `*`s one marking (SPEC §3.4). */
  disjunction(disjunctionExpression: ExprOf<"disjunction">, scope: Scope, place: Place | undefined): Value {
    const evaluator = this.evaluator;
    const arms = disjunctionArms(disjunctionExpression);
    const values = arms.map((arm) => this.arm(arm.kind === "defaultMark" ? arm.operand : arm, scope, place));
    if (values.some((value) => value.kind === "bottom")) {
      // What is wrong in each other arm is still said (SPEC §12.2).
      evaluator.setAside.add(
        evaluator.reading.path,
        values.filter((value) => value.kind !== "bottom"),
      );
      return BOTTOM;
    }
    // A written disjunction is one marking: each arm its `*`, or one it brings, marks carries it (SPEC §3.4).
    const marking = newMarking();
    const written: MarkedArm[] = [];
    let writtenDefaults = 0;
    for (const [index, arm] of values.entries()) {
      const starred = arms[index]!.kind === "defaultMark";
      if (starred) writtenDefaults++;
      // A `*` on an arm that is a disjunction marks every arm it brings.
      if (arm.kind === "disjunction") {
        for (const { value, isDefault } of arm.arms) {
          written.push({ value, marks: starred || isDefault ? marking : undefined, via: arm });
        }
      } else {
        written.push({ value: arm, marks: starred ? marking : undefined });
      }
    }
    // An arm that holds a malformed entry, written in it or in a definition it names, is malformed (SPEC §12.2).
    for (const { value } of written) if (holdsMalformedEntry(value)) markMalformedArm(value);
    const { units } = evaluator.declarations;
    const merged = mergedArms(written, { units, budget: evaluator.budget, read: this.readWrittenToCompare });
    const disjunction = disjunctionOf(merged);
    const marked = Math.max(writtenDefaults, defaultsOf(disjunction).length);
    if (marked > 1) {
      evaluator.fail(
        "ambiguous-default",
        `${grouped(marked)} arms are marked \`*\` — mark one at most`,
        disjunctionExpression.span,
      );
    }
    if (merged.length === 1) return merged[0]!.value;
    return { ...disjunction, at: evaluator.placed(disjunctionExpression.span) };
  }

  /** `disjunction`, its arms compared again once their generators gave their fields: equal arms are one (SPEC §3.4). */
  mergedAgain(disjunction: ValueOf<"disjunction">): Value {
    const { units } = this.evaluator.declarations;
    const merged = mergedArms(disjunction.arms, { units, budget: this.evaluator.budget, read: this.readToCompare });
    if (merged.length === disjunction.arms.length) return disjunction;
    if (merged.length === 1) return merged[0]!.value;
    return { ...disjunction, arms: disjunctionOf(merged).arms };
  }

  /** An arm of a written disjunction: a claim's literal is an arm, placed where the disjunction is. */
  private arm(arm: Expr, scope: Scope, place: Place | undefined): Value {
    const evaluator = this.evaluator;
    const written = ungrouped(arm);
    if (evaluator.reading.shape !== undefined || holdsOnlyAnnotations(written)) {
      return evaluator.evaluate(written, scope);
    }
    // What a claim's literal in a chain decides reads the arm it composes, where the disjunction is (SPEC §3.5).
    if (written.kind !== "struct" && written.kind !== "sequence") return evaluator.evaluate(written, scope, { place });
    return evaluator.charged<Value>(BOTTOM, () => evaluator.binder.literal(written, scope, { arm: true, place }));
  }
}
