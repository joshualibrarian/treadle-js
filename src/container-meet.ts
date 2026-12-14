import type { FieldReader } from "./answers.ts";
import {
  ANNOTATIONS,
  type Binding,
  type Definition,
  LIST_TAIL,
  lastWritten,
  type Path,
  pathTo,
  reorderFields,
  unreadCopy,
  writtenOnlyByMalformedEntries,
} from "./fields.ts";
import { admits } from "./key-rules.ts";
import type { Meet } from "./meet.ts";
import { type Clash, judgedOf } from "./placement.ts";
import {
  arranged,
  declaredOrders,
  distinctOrders,
  entriesOf,
  isUnsettled,
  type Orders,
  sequenceConflictText,
  sequenceVerdict,
} from "./sequence-order.ts";
import { namesRead } from "./syntax.ts";
import {
  BOTTOM,
  claimShapes,
  describedAs,
  heldToDeclarations,
  type KeyedValue,
  notedAt,
  type Role,
  roleOf,
  type SequenceValue,
  type Value,
  type ValueOf,
} from "./value.ts";

/** Sequences met in order, their fields gathered, and lists item by item (SPEC §3.3, §3.7). */
export class ContainerMeet {
  constructor(private readonly meet: Meet) {}

  /** Two sequences meet keyed, and ordered: order is data, judged among the entries that hold a value (SPEC §3.7). */
  meetSequences(a: SequenceValue, b: SequenceValue, path: Path): Value {
    const budget = this.meet.budget;
    let declared = distinctOrders([...declaredOrders(a), ...declaredOrders(b)]);
    if (!budget.spendSteps(orderLength(declared))) return BOTTOM;
    const shape = a.role !== b.role ? (a.role === "vocabulary" ? a : b) : undefined;
    const inShapes = a.role === "vocabulary" && b.role === "vocabulary";
    const { read, guard } = this.meet.hooks;
    const readField = (field: Binding): Value | undefined =>
      !read ? field.value : inShapes && guard ? guard(() => read(field)) : read(field);
    // Each side's entries are read by themselves: one reading only the other side's name holds a value (SPEC §3.7, §12.2).
    const readIn = (side: SequenceValue, other: SequenceValue): FieldReader => {
      if (!inShapes) return readField;
      return (field) => {
        const reads = [...namesRead(field.expr).fields];
        if (reads.some((name) => other.fields.has(name) && !side.fields.has(name))) return undefined;
        return readField(field);
      };
    };
    const written = [entriesOf(a, readIn(a, b)), entriesOf(b, readIn(b, a))] as const;
    // A key a closed shape refuses is refused before any question of order, and orders nothing, wherever it is held (SPEC §3.7).
    const admittedBy = (shapes: readonly KeyedValue[]) => (keys: readonly string[]) =>
      shapes.length ? keys.filter((key) => admits(shapes, key, budget)) : [...keys];
    const admitted = (shapes: readonly KeyedValue[]): readonly [string[], string[]] => {
      const kept = admittedBy(shapes);
      return [kept(written[0]), kept(written[1])];
    };
    let shapes = [...shapesOf(a), ...shapesOf(b)];
    let entries = admitted(shapes);
    let verdict = sequenceVerdict(...entries, { declared });
    const orders = this.meet.hooks.orders;
    const sides: SequenceValue[] = [a, b];
    if (orders && (verdict.kind !== "ordered" || isUnsettled(verdict))) {
      const heard = orders(path);
      for (const claim of heard.claims) if (claim.kind === "sequence" && !sides.includes(claim)) sides.push(claim);
      shapes = [...shapes, ...heard.shapes];
      entries = admitted(shapes);
      let held: Orders = [];
      if (isUnsettled(verdict)) {
        declared = distinctOrders([...declared, ...heard.declared]);
        held = heard.held.map(admittedBy(shapes));
        if (!budget.spendSteps(orderLength([...declared, ...held]))) return BOTTOM;
      }
      verdict = sequenceVerdict(...entries, { declared, held });
    }
    if (budget.exhausted) return BOTTOM;
    if (verdict.kind !== "ordered") {
      this.refuseUnadmitted(sides, [...shapesOf(a), ...shapesOf(b)], path);
      const sequences: Clash = { first: a, second: b, note: "the other sequence" };
      // "This sequence" names the one the error is said at (SPEC §12.2).
      const text = (said?: Value) => {
        const here = said ?? judgedOf(this.meet, sequences);
        return sequenceConflictText(verdict, {
          side: here === a ? "a" : "b",
          keys: [...(here === a ? a : b).fields.keys()],
        });
      };
      return this.meet.fail(
        "sequence-order",
        path,
        (said) => text(said).wrong,
        sequences,
        (said) => text(said).hint,
      );
    }
    const base = verdict.base === "b" ? b : verdict.base === "a" ? a : (shape ?? a);
    const out = this.meet.gathered(a, b, path);
    if (out.kind !== "sequence") return out;
    reorderFields(
      out.fields,
      arranged([...base.fields.keys(), ...(base === a ? b : a).fields.keys()], verdict.order, declared),
    );
    return { ...out, declaredOrders: declared };
  }

  /** What a closed shape of a sequence its order makes ⊥ refuses, said here, as nothing judges it after (SPEC §3.7, §12.2). */
  private refuseUnadmitted(sides: readonly SequenceValue[], shapes: readonly KeyedValue[], path: Path): void {
    if (!shapes.some((shape) => shape.closed === true)) return;
    for (const side of sides) {
      if (side.role === "vocabulary") continue;
      for (const [key, field] of side.fields) {
        if (field.slot === true || writtenOnlyByMalformedEntries(field) || admits(shapes, key, this.meet.budget)) {
          continue;
        }
        this.meet.refuse(key, lastWritten(field), shapes, path, side);
      }
    }
  }

  /** Two lists meet item by item, a tail standing for each item past the last written (SPEC §2.4, §3.3). */
  meetLists(a: ValueOf<"list">, b: ValueOf<"list">, path: Path): Value {
    const length = Math.max(a.items.length, b.items.length);
    const pairs: [Value, Value][] = [];
    for (let index = 0; index < length; index++) {
      const mine = a.items[index] ?? a.tail;
      const theirs = b.items[index] ?? b.tail;
      if (mine === undefined || theirs === undefined) {
        return this.meet.fail(
          "conflict",
          path,
          () => `${this.meet.laterAndEarlier(a, b)} differ in length`,
          { first: a, second: b, note: "the other value" },
          (said, at) => this.meet.replaceHint(a, b, said, at),
        );
      }
      pairs.push([mine, theirs]);
    }
    const composing = roleOf(a) === "vocabulary" && roleOf(b) === "vocabulary";
    const items = pairs.map(([mine, theirs], index) => this.itemMet(mine, theirs, pathTo(path, index), { composing }));
    const tail = a.tail && b.tail ? this.tailMet(a.tail, b.tail, path) : undefined;
    // A list whose tail is ⊥ is ⊥ as its tail is (SPEC §12.2).
    if (tail?.kind === "bottom") return tail;
    if (items.some((item) => item.kind === "bottom")) return BOTTOM;
    // Two lists met are noted where the earlier is (SPEC §12.2).
    const [earlier, later] = this.meet.swapped ? [b, a] : [a, b];
    const metAt = notedAt(earlier) ?? notedAt(later);
    return { kind: "list", items, ...(tail ? { tail } : {}), ...(metAt ? { metAt } : {}) };
  }

  /** Two lists' items met at `path`: two shapes' now, but one that holds a shape still being built, and a claim's in a load's meet when read, as a read reads what it selects (SPEC §3.2, §7.4). */
  private itemMet(mine: Value, theirs: Value, path: Path, { composing }: { composing: boolean }): Value {
    const { read, guard } = this.meet.hooks;
    const written = itemOf(mine) ?? itemOf(theirs);
    if (!this.meet.meetsWhenRead || !read || !written) return this.meet.meetAt(mine, theirs, path);
    const now = composing && guard ? guard(() => this.meet.meetAt(mine, theirs, path)) : undefined;
    if (now) return now;
    const item = unreadCopy(written, { path, compute: this.meet.whenRead(() => this.meet.meetAt(mine, theirs, path)) });
    return { kind: "deferred", get: () => read(item), item };
  }

  /** The tails of two lists at `path` met; one still to be read, when it is read: a shape may hold itself there (SPEC §3.2). A tail that is ⊥ is said where another value first meets its list, else as the tail (SPEC §12.2). */
  private tailMet(mine: Value, theirs: Value, path: Path): Value {
    const tail: Path = pathTo(path, LIST_TAIL);
    if ((mine.kind !== "deferred" && theirs.kind !== "deferred") || !this.meet.meetsWhenRead) {
      return this.meet.meetAt(mine, theirs, tail);
    }
    const meet = this.meet.whenRead(() => this.meet.meetAt(mine, theirs, tail));
    let met: Value | undefined;
    return { kind: "deferred", get: () => (met ??= meet()) };
  }

  /** `container` described by `annotations`, of which a claim says those under `said`, held to what it declares (SPEC §4.4). */
  described(container: KeyedValue, annotations: Value | undefined, said: Iterable<string>, path: Path): KeyedValue {
    const at: Path = pathTo(path, ANNOTATIONS);
    const held = heldToDeclarations(annotations, container.declares, (declared, claim) =>
      this.meet.meetAnnotations(declared, claim, at),
    );
    return describedAs(container, held, said);
  }
}

/** The role of a meet: a claim where either operand is one (SPEC §3.2). */
export function meetRoles(a: Role, b: Role): Role {
  return a === "claim" || b === "claim" ? "claim" : "vocabulary";
}

/** Two lists of the definitions a value was written against, each name once, in the order first named. */
export function unionProvenance(
  a: readonly Definition[] | undefined,
  b: readonly Definition[] | undefined,
): readonly Definition[] | undefined {
  if (!a?.length) return b?.length ? b : undefined;
  if (!b?.length) return a;
  const extra = b.filter((definition) => !a.some((named) => named.key === definition.key));
  return extra.length ? [...a, ...extra] : a;
}

/** The field a list's item not read yet is written as. */
const itemOf = (item: Value): Binding | undefined => (item.kind === "deferred" ? item.item : undefined);

/** Whether a value is `[]`, which is an empty sequence where it meets one (SPEC §2.4). */
export function isEmptyList(value: Value): boolean {
  return value.kind === "list" && value.items.length === 0 && value.tail === undefined;
}

/** The empty sequence `[]` is where it meets one, in the role it is written in (SPEC §2.4, §3.2). */
export function emptySequence(role: Role): Value {
  return { kind: "sequence", fields: new Map(), role, writtenEmpty: true };
}

/** How many keys `orders` hold, each once for each order: what judging them spends (SPEC §11). */
const orderLength = (orders: readonly (readonly string[])[]): number =>
  orders.reduce((count, order) => count + order.length, 0);

/** The shapes a sequence is, or met: a key a closed one refuses orders nothing (SPEC §3.7). */
const shapesOf = (side: SequenceValue): readonly KeyedValue[] =>
  side.role === "vocabulary" ? [side] : claimShapes(side);
