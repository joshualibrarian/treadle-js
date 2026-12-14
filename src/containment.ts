import type { Expr } from "./ast.ts";
import type { Evaluator } from "./evaluator.ts";
import { type Binding, writtenByHost } from "./fields.ts";
import { readsNameAnywhere } from "./syntax.ts";
import { isClaim, isKeyed, isShape, roleOf, type Value } from "./value.ts";

/** What a read of a claim on a ring from outside it gives: ⊥, told apart so that what iterates skips it (SPEC §3.2). */
const RINGED: Value = { kind: "bottom" };

/** The claims containment rings hold, each decided once by a walk of what claims hold: ⊥ wherever read from outside its ring (SPEC §3.2). */
export class Containment {
  /** The claims containment rings hold: each is ⊥ wherever it is read (SPEC §3.2). */
  private readonly ringed = new WeakSet<Value>();
  /** The claims whose ring, or none, is decided. */
  private readonly ringsDecided = new WeakSet<Value>();
  private deciding = false;

  constructor(private readonly evaluator: Evaluator) {}

  /** What every run of the load decided already: a walk that forced nothing (`LoadMemory.rings`). */
  private get kept() {
    return this.evaluator.loadMemory.rings;
  }

  private decided(value: Value): boolean {
    return this.ringsDecided.has(value) || this.kept.decided.has(value);
  }

  /** Whether `value`, reached again below itself on `path`, closes a ring of claims, each then ⊥ (SPEC §3.2). */
  closesRing(path: readonly Value[], value: Value): boolean {
    const at = path.lastIndexOf(value);
    const ring = at < 0 ? [] : path.slice(at);
    // A shape may describe itself, a list one wrote included, and a claim inside one is read where it lands (SPEC §3.2).
    if (!ring.length || (ring.some(describes) && !isClaim(value))) return false;
    for (const member of ring) if (!describes(member)) this.ringed.add(member);
    return true;
  }

  /** Whether a containment ring holds `value`. */
  onRing(value: Value): boolean {
    return this.ringed.has(value) || this.kept.ringed.has(value);
  }

  /** Whether `value` is a claim on a ring read from outside it, or the ⊥ such a read gave: no field of what holds it (SPEC §3.2, §7.2). */
  ringedOutside(value: Value): boolean {
    return value === RINGED || (this.onRing(value) && !this.evaluator.thunks.readingWhole(value));
  }

  /** `value`, which a read reaches past — a member, an index, an iteration — or ⊥ where a ring of claims holds it, found now: what reads it says nothing more (SPEC §3.2). */
  readPast(value: Value): Value {
    if (!this.deciding && !this.evaluator.thunks.inProbe) {
      this.deciding = true;
      try {
        this.decideRings(value);
      } finally {
        this.deciding = false;
      }
    }
    return this.ringedOutside(value) ? RINGED : value;
  }

  /** Decides, once, which claims reachable from `start` a ring of claims holds, through what each holds that is read or written to read a name; a container still deciding its fields waits (SPEC §3.2). */
  private decideRings(start: Value): void {
    if (!ringMember(start) || this.decided(start) || this.evaluator.comprehensions.isDeciding(start)) return;
    // Tarjan's walk, on a stack of its own: each strongly connected set of claims is a ring where it closes one.
    interface Visit {
      value: Value;
      index: number;
      lowest: number;
      holdsItself: boolean;
      /** Whether what it holds was read by forcing a field, which this run may answer as no other does. */
      forced: boolean;
      holds: Iterator<Value | undefined>;
    }
    const visits = new Map<Value, Visit>();
    const walking: Visit[] = [];
    const unfinished: Visit[] = [];
    const isUnfinished = new Set<Visit>();
    const enter = (value: Value): void => {
      const index = visits.size;
      const visit: Visit = {
        value,
        index,
        lowest: index,
        holdsItself: false,
        forced: false,
        holds: this.held(value, () => {
          visit.forced = true;
        }),
      };
      visits.set(value, visit);
      walking.push(visit);
      unfinished.push(visit);
      isUnfinished.add(visit);
    };
    enter(start);
    while (walking.length) {
      const visit = walking.at(-1)!;
      const next = visit.holds.next();
      if (!next.done) {
        const held = next.value;
        if (held === visit.value) visit.holdsItself = true;
        if (!held || !ringMember(held) || this.decided(held)) continue;
        const seen = visits.get(held);
        if (!seen) enter(held);
        else if (isUnfinished.has(seen)) visit.lowest = Math.min(visit.lowest, seen.index);
        continue;
      }
      walking.pop();
      const outer = walking.at(-1);
      if (outer) outer.lowest = Math.min(outer.lowest, visit.lowest);
      if (visit.lowest !== visit.index) continue;
      const component = unfinished.splice(unfinished.indexOf(visit));
      const ring = component.length > 1 || visit.holdsItself;
      const sets = component.some((m) => m.forced) ? { decided: this.ringsDecided, ringed: this.ringed } : this.kept;
      for (const member of component) {
        isUnfinished.delete(member);
        sets.decided.add(member.value);
        if (ring) sets.ringed.add(member.value);
      }
    }
  }

  /** What a claim holds that a ring may run through: what is read already, or written to read a name, never a host's unread field. */
  private *held(value: Value, forcing: () => void): Generator<Value | undefined> {
    const read = (field: Binding): Value | undefined => {
      if (field.state === "done") return field.value;
      if (writtenByHost(field) || !readsNameAnywhere(field.expr) || !mayBeContainer(field.expr)) return undefined;
      forcing();
      return this.evaluator.thunks.guarded(() => this.evaluator.thunks.force(field));
    };
    if (isKeyed(value)) {
      if (value.annotations) yield value.annotations;
      for (const field of value.fields.values()) yield read(field);
    } else if (value.kind === "list") {
      for (const item of value.items) yield item.kind === "deferred" && item.item ? read(item.item) : item;
      if (value.tail) yield value.tail;
    } else if (value.kind === "disjunction") {
      for (const arm of value.arms) yield arm.value;
    }
  }
}

/** Whether `expression` may give a container that is already made: a name, a read of one, a literal, or a meet of them. */
function mayBeContainer(expression: Expr): boolean {
  switch (expression.kind) {
    case "reference":
    case "struct":
    case "sequence":
    case "list":
      return true;
    case "member":
    case "index":
      return mayBeContainer(expression.base);
    case "group":
      return mayBeContainer(expression.inner);
    case "meet":
      return expression.operands.some(mayBeContainer);
    default:
      return false;
  }
}

/** A claim's container or disjunction, which a ring of claims may run through (SPEC §3.2). */
const ringMember = (value: Value): boolean =>
  (isKeyed(value) || value.kind === "list" || value.kind === "disjunction") && roleOf(value) === "claim";

/** A value that may describe itself: a shape, or a list a shape wrote (SPEC §3.2). */
const describes = (value: Value): boolean =>
  isShape(value) || (value.kind === "list" && roleOf(value) === "vocabulary");
