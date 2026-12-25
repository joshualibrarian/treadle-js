import type { Budget } from "./budgets.ts";
import { getOrCreate, PairCache } from "./collections.ts";
import { type Marks, mergedMarks } from "./defaults.ts";
import { asWrittenOf, type Binding, type Requirement } from "./fields.ts";
import { testPattern } from "./key-rules.ts";
import { sameValue } from "./scalar-meet.ts";
import { definitionReferenced } from "./scope.ts";
import { declaredOrders } from "./sequence-order.ts";
import type { UnitDeclaration } from "./units.ts";
import {
  isKeyed,
  isOpen,
  isTop,
  itemAt,
  type KeyedValue,
  type KeyPredicate,
  type KeyRule,
  type Lazy,
  roleOf,
  SCALAR_KINDS,
  type Value,
  type ValueOf,
} from "./value.ts";

/** How a comparison reads what is not read yet: a container's field or definition, a list's item, a rule's shape. */
export interface ArmReader {
  field(of: KeyedValue, key: string, field: Binding): Value | undefined;
  definition(definition: Binding): Value | undefined;
  item(of: ValueOf<"list">, index: number): Value | undefined;
  shape(lazy: Lazy): Value | undefined;
}

/** What comparing arms reads: the units the conversion law reads, each comparison's step, and what is not read yet. */
export interface Comparing {
  units: Record<string, UnitDeclaration> | undefined;
  budget: Budget;
  read?: ArmReader;
}

/** An arm, and the marks of the written disjunctions' `*` it carries (SPEC §3.4). */
export interface MarkedArm {
  value: Value;
  marks?: Marks | undefined;
  via?: Value | undefined;
}

/** `arms` as one disjunction holds them: an arm equal to an earlier one merged into it by `merge`, its marks with the earlier's (SPEC §3.4). */
export function mergedArms<A extends MarkedArm>(
  arms: Iterable<A>,
  comparing: Comparing,
  merge: (earlier: A, equal: A) => A = (earlier, equal) => ({
    ...earlier,
    marks: mergedMarks(earlier.marks, equal.marks),
  }),
): A[] {
  const comparison = new ArmComparison(comparing);
  const parts: Value[] = [];
  const merged: A[] = [];
  const byKey = new Map<string, number>();
  const alike = new Map<string, Likes>();
  const indexOf = (value: Value): number => {
    const key = armKey(value);
    if (key !== undefined) return getOrCreate(byKey, key, () => parts.push(value) - 1);
    const likes = getOrCreate(alike, armSignature(value), () => new Likes(parts, comparing));
    const same = (part: Value): boolean => comparing.budget.spendStep() && comparison.same(part, value);
    return likes.equalTo(value, parts.length, same) ?? parts.push(value) - 1;
  };
  for (const arm of arms) {
    const index = indexOf(arm.value);
    merged[index] = index < merged.length ? merge(merged[index]!, arm) : arm;
  }
  return merged;
}

/** What finds a string, a number, a truth value or null among the arms without a comparison: the value, data whoever wrote it. */
function armKey(value: Value): string | undefined {
  switch (value.kind) {
    case "string":
      return `string ${value.value}`;
    case "boolean":
      return `${value.value}`;
    case "null":
      return "null";
    case "number":
      return value.exact ? `exact ${value.exact.numerator}/${value.exact.denominator}` : `float ${value.value}`;
    default:
      return undefined;
  }
}

/** The kinds of value that are data whoever wrote them, a shape or a claim, so an arm of them is one with its equal of either role (SPEC §3.4, §12.1). */
const DATA_KINDS: ReadonlySet<Value["kind"]> = new Set([...SCALAR_KINDS, "pattern"]);

/** The role two arms must share to be one: none for data (SPEC §3.4). */
const armRole = (value: Value): string => (DATA_KINDS.has(value.kind) ? "data" : roleOf(value));

/** What two equal arms share: their kind and role, and a container's field names, closedness and length. */
function armSignature(value: Value): string {
  const role = armRole(value);
  if (isKeyed(value)) {
    return `${value.kind} ${role} ${value.closed === true} ${[...value.fields.keys()].sort().join("\u0000")}`;
  }
  if (value.kind === "list") return `list ${role} ${value.items.length} ${value.tail !== undefined}`;
  return isOpen(value) ? `open ${role}` : `${value.kind} ${role}`;
}

/** Arms of one signature, compared only with those whose fields or items hold the same data; one alone is not read. */
class Likes {
  private alone: number | undefined;
  private readonly byData = new Map<string, number[]>();

  constructor(
    private readonly parts: readonly Value[],
    private readonly comparing: Comparing,
  ) {}

  /** The earlier arm `same` finds `value` to be, or none, `value` then among these as the arm at `index`. */
  equalTo(value: Value, index: number, same: (part: Value) => boolean): number | undefined {
    if (this.alone === undefined && this.byData.size === 0) {
      this.alone = index;
      return undefined;
    }
    if (this.alone !== undefined) this.file(this.alone, this.parts[this.alone]!);
    this.alone = undefined;
    const candidates = getOrCreate(this.byData, dataOf(value, this.comparing), () => []);
    const equal = candidates.find((candidate) => same(this.parts[candidate]!));
    if (equal === undefined) candidates.push(index);
    return equal;
  }

  private file(index: number, value: Value): void {
    getOrCreate(this.byData, dataOf(value, this.comparing), () => []).push(index);
  }
}

/** The datum each field or item of `value` holds, read as a comparison reads it; none where it holds no string, number, truth value or null. */
function dataOf(value: Value, { read }: Comparing): string {
  const datum = (part: Value | undefined): string => (part && armKey(part)) ?? "";
  if (isKeyed(value)) {
    const fields = [...value.fields.keys()].sort().map((key) => {
      const field = value.fields.get(key)!;
      return datum(field.value ?? read?.field(value, key, field));
    });
    return JSON.stringify(fields);
  }
  if (value.kind !== "list") return "";
  return JSON.stringify(value.items.map((_, index) => datum(read ? read.item(value, index) : itemAt(value, index))));
}

/** Whether two arms of a disjunction are one: structurally alike in one role, annotations aside (SPEC §3.4). */
class ArmComparison {
  /** The pairs being compared, by how many were under way around each: one met within itself is alike, as far as told. */
  private readonly underway = new PairCache<Value, number>();
  /** The pairs decided, each compared once however many paths reach it. */
  private readonly decided = new PairCache<Value, boolean>();
  /** The outermost pair under way that a comparison since took to be alike, by how many were under way around it. */
  private assumedFrom = Number.POSITIVE_INFINITY;
  private pairsUnderway = 0;

  constructor(private readonly comparing: Comparing) {}

  /** Whether two ranges' bounds at one end are one: both left out, or both the same value. */
  private sameBound(a: Value | undefined, b: Value | undefined): boolean {
    return a === undefined || b === undefined ? a === b : this.same(a, b);
  }

  same(a: Value, b: Value): boolean {
    // A ⊥ is alike to nothing: arms holding one stay apart, and their disjunction holds it (SPEC §12.2).
    if (a.kind === "bottom" || b.kind === "bottom") return false;
    if (a === b) return true;
    const known = this.decided.get(a, b);
    if (known !== undefined) return known;
    const around = this.underway.get(a, b);
    if (around !== undefined) {
      this.assumedFrom = Math.min(this.assumedFrom, around);
      return true;
    }
    if (!this.comparing.budget.spendStep()) return false;
    const depth = this.pairsUnderway++;
    const outer = this.assumedFrom;
    this.assumedFrom = Number.POSITIVE_INFINITY;
    this.underway.set(a, b, depth);
    try {
      const alike = this.compared(a, b);
      // Alike only by taking a pair around this one to be alike, it is decided with that pair.
      if (!alike || this.assumedFrom >= depth) this.decided.set(a, b, alike);
      return alike;
    } finally {
      this.underway.delete(a, b);
      this.pairsUnderway--;
      this.assumedFrom = Math.min(outer, this.assumedFrom < depth ? this.assumedFrom : Number.POSITIVE_INFINITY);
    }
  }

  private compared(a: Value, b: Value): boolean {
    if (armRole(a) !== armRole(b)) return false;
    if ((a.kind === "struct" && b.kind === "struct") || (a.kind === "sequence" && b.kind === "sequence")) {
      return this.sameContainers(a, b);
    }
    // `_` is only `_`; what a shape computes is one only with what one written expression computes (SPEC §3.4).
    if (isTop(a) && isTop(b)) return true;
    if (isOpen(a) || isOpen(b)) return false;
    if (a.kind === "type" && b.kind === "type") return a.name === b.name;
    if (a.kind === "measure" && b.kind === "measure") return a.name === b.name;
    if (a.kind === "keys" && b.kind === "keys") return a.axis === b.axis;
    if (a.kind === "range" && b.kind === "range") return this.sameBound(a.low, b.low) && this.sameBound(a.high, b.high);
    // The same constraints, in whatever order they were met (SPEC §3.4).
    if (a.kind === "conjunction" && b.kind === "conjunction") {
      return (
        a.parts.length === b.parts.length &&
        a.parts.every((part) => b.parts.some((other) => this.same(part, other))) &&
        b.parts.every((other) => a.parts.some((part) => this.same(part, other)))
      );
    }
    if (a.kind === "pattern" && b.kind === "pattern") {
      return a.pattern.source === b.pattern.source && (a.datum === true) === (b.datum === true);
    }
    if (a.kind === "list" && b.kind === "list") return this.sameLists(a, b);
    if (a.kind === "disjunction" && b.kind === "disjunction") return this.sameArms(a, b);
    // A disjunction each arm of which is the other value is that value (SPEC §3.4).
    if (a.kind === "disjunction") return a.arms.every((arm) => this.same(arm.value, b));
    if (b.kind === "disjunction") return b.arms.every((arm) => this.same(a, arm.value));
    if (a.kind === "deferred" && b.kind === "deferred") {
      const named = a.definition?.();
      return named !== undefined && named === b.definition?.();
    }
    return sameValue(a, b, this.comparing.units, this.comparing.budget);
  }

  private sameContainers(a: KeyedValue, b: KeyedValue): boolean {
    if (a.fields.size !== b.fields.size || (a.closed === true) !== (b.closed === true)) return false;
    // What decides a container's fields, still to run, is part of it: arms whose generators differ are two (SPEC §3.4).
    if (!sameOrder(a.generators ?? [], b.generators ?? [])) return false;
    if ((a.definitions?.size ?? 0) !== (b.definitions?.size ?? 0)) return false;
    if (!sameSet(a.required, b.required)) return false;
    const requirements = (container: KeyedValue): readonly Requirement[] =>
      container.kind === "struct" ? (container.requirements ?? []) : [];
    if (a.kind === "sequence" && b.kind === "sequence") {
      if (!sameOrder([...a.fields.keys()], [...b.fields.keys()])) return false;
      const orders = (sequence: ValueOf<"sequence">): Set<string> =>
        new Set(declaredOrders(sequence).map((order) => JSON.stringify(order)));
      if (!sameSet(orders(a), orders(b))) return false;
    }
    if (!this.sameRules(a.keyRules ?? [], b.keyRules ?? [])) return false;
    // Arms differ by their definitions, each by the shape it holds (SPEC §3.4).
    for (const [name, mine] of a.definitions ?? []) {
      const theirs = b.definitions?.get(name);
      if (!theirs) return false;
      const ours = mine.value ?? this.comparing.read?.definition(mine);
      const others = theirs.value ?? this.comparing.read?.definition(theirs);
      if (ours === undefined || others === undefined || !this.same(ours, others)) return false;
    }
    for (const [key, mine] of a.fields) {
      const theirs = b.fields.get(key);
      if (!theirs) return false;
      const named = namedBy(mine);
      if (named && named === namedBy(theirs)) continue;
      const ours = mine.value ?? this.comparing.read?.field(a, key, mine);
      const others = theirs.value ?? this.comparing.read?.field(b, key, theirs);
      if (ours === undefined || others === undefined) return false;
      if (ours.kind === "awaiting" && others.kind === "awaiting") {
        if (asWrittenOf(mine).expr !== asWrittenOf(theirs).expr) return false;
      } else if (!this.same(ours, others)) {
        return false;
      }
    }
    return this.sameRequirements(requirements(a), requirements(b));
  }

  /** The same arms, each the default where the other's is, in whatever order and however often each is written, and left ambiguous alike (SPEC §3.4). */
  private sameArms(a: ValueOf<"disjunction">, b: ValueOf<"disjunction">): boolean {
    const within = (one: ValueOf<"disjunction">, other: ValueOf<"disjunction">): boolean =>
      one.arms.every((arm) =>
        other.arms.some((theirs) => arm.isDefault === theirs.isDefault && this.same(arm.value, theirs.value)),
      );
    return (a.ambiguity === undefined) === (b.ambiguity === undefined) && within(a, b) && within(b, a);
  }

  private sameLists(a: ValueOf<"list">, b: ValueOf<"list">): boolean {
    if (a.items.length !== b.items.length || (a.tail === undefined) !== (b.tail === undefined)) return false;
    const read = this.comparing.read;
    const item = (list: ValueOf<"list">, index: number): Value | undefined =>
      read ? read.item(list, index) : itemAt(list, index);
    for (const [index, written] of a.items.entries()) {
      const theirs = b.items[index];
      const named = definedAs(written);
      if (named && theirs && named === definedAs(theirs)) continue;
      const ours = item(a, index);
      const others = ours && item(b, index);
      if (ours === undefined || others === undefined || !this.same(ours, others)) return false;
    }
    return a.tail === undefined || b.tail === undefined || this.same(a.tail, b.tail);
  }

  /** Whether two shapes a rule or a requirement gives are one: the same definition, or alike as values (SPEC §3.4). */
  private sameShape(one: Lazy | undefined, other: Lazy | undefined): boolean {
    if (one === other) return true;
    if (!one || !other) return false;
    const named = one.definition?.();
    if (named && named === other.definition?.()) return true;
    const read = this.comparing.read;
    const shape = (lazy: Lazy): Value | undefined => (read ? read.shape(lazy) : lazy.get());
    const ours = shape(one);
    if (ours === undefined) return false;
    const others = shape(other);
    return others !== undefined && this.same(ours, others);
  }

  private sameRequirements(mine: readonly Requirement[], theirs: readonly Requirement[]): boolean {
    const alike = (one: Requirement, other: Requirement): boolean =>
      one === other || (one.whenPresent === other.whenPresent && this.sameShape(one.shape, other.shape));
    return (
      mine.every((one) => theirs.some((other) => alike(one, other))) &&
      theirs.every((other) => mine.some((one) => alike(one, other)))
    );
  }

  private sameRules(mine: readonly KeyRule[], theirs: readonly KeyRule[]): boolean {
    const sameTest = (one: KeyPredicate, other: KeyPredicate): boolean => {
      if (one.kind === "facet" || other.kind === "facet") {
        return one.kind === "facet" && other.kind === "facet" && one.facet === other.facet;
      }
      return one.kind === other.kind && this.sameShape(testPattern(one), testPattern(other));
    };
    const sameRule = (one: KeyRule, other: KeyRule): boolean =>
      sameTest(one.predicate, other.predicate) && this.sameShape(one.shape, other.shape);
    const distinct = (rules: readonly KeyRule[]): KeyRule[] =>
      rules.filter((rule, index) => !rules.slice(0, index).some((earlier) => sameRule(earlier, rule)));
    const [ours, others] = [distinct(mine), distinct(theirs)];
    return (
      ours.length === others.length &&
      ours.every((rule, index) => {
        const other = others[index];
        return other !== undefined && sameRule(rule, other);
      })
    );
  }
}

/** The definition a list's item is written as, where it is one reference `#name`. */
function definedAs(item: Value): Binding | undefined {
  return item.kind === "deferred" ? item.definition?.() : undefined;
}

/** The definition a field is written as, where it is one reference `#name` read as written. */
function namedBy(field: Binding): Binding | undefined {
  const written = field.expr;
  if (field.state !== "pending" || field.hostGetter || field.chain.length > 1 || field.compute || field.contractCheck) {
    return undefined;
  }
  return definitionReferenced(written, field.scope);
}

/** Whether two lists hold the same items, by identity, in order. */
function sameOrder<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameSet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean {
  return (a?.size ?? 0) === (b?.size ?? 0) && [...(a ?? [])].every((key) => b?.has(key) === true);
}
