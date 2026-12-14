import { type FieldReader, isAnswerReading } from "./answers.ts";
import { getOrCreate, pushAll } from "./collections.ts";
import { keyText, quoted } from "./message-text.ts";
import { definitionReferenced } from "./scope.ts";
import type { SequenceValue } from "./value.ts";

/** Orders of keys, each as a sequence or a shape writes them. */
export type Orders = readonly (readonly string[])[];

/** One of the two sequences a verdict is about. */
export type SequenceSide = "a" | "b";

/** How two sequences' entries order: in `order`, from `base`, the side holding the other's entries; or a conflict. */
export type SequenceVerdict = { kind: "ordered"; order: string[]; base?: SequenceSide } | SequenceConflict;

/** Each side adds an entry nothing orders; or an order, `by` a side or declared, puts `agreed`'s keys otherwise. */
export type SequenceConflict =
  | { kind: "bothExtend"; added: [string, string] }
  | { kind: "disagree"; agreed: string[]; disagreeing: string[]; by?: SequenceSide };

/** Neither side's order holds the other's entries, so a chain's other operands may settle it (SPEC §3.7). */
export const isUnsettled = (verdict: SequenceVerdict): boolean =>
  verdict.kind === "bothExtend" || (verdict.kind === "ordered" && verdict.base === undefined);

/** The orders that judge two sequences' entries: those shapes declare, those a chain's other operands hold. */
export interface Ordering {
  declared?: Orders;
  held?: Orders;
}

/** How the entries `a` and `b` order, under the orders shapes declare and a chain's operands hold (SPEC §3.7). */
export function sequenceVerdict(
  a: readonly string[],
  b: readonly string[],
  { declared = [], held = [] }: Ordering = {},
): SequenceVerdict {
  const inA = new Set(a);
  const inB = new Set(b);
  const aExtra = a.find((key) => !inB.has(key));
  const bExtra = b.find((key) => !inA.has(key));
  let base: SequenceSide | undefined;
  let whole: readonly string[] | undefined;
  if (bExtra === undefined) {
    [base, whole] = ["a", a];
  } else if (aExtra === undefined) {
    [base, whole] = ["b", b];
  } else {
    const entries = [...a, ...b.filter((key) => !inA.has(key))];
    whole = declared.find((order) => {
      const named = new Set(order);
      return entries.every((key) => named.has(key));
    });
    if (!whole) {
      const named = new Set(declared.flat());
      // Where the two sides compose but another operand's order does not agree, the orders disagree (SPEC §3.7).
      whole = shapesFirst(a, b, { declared, held, named }) ?? shapesFirst(a, b, { declared, held: [], named });
      if (!whole) {
        const added = (side: readonly string[], other: ReadonlySet<string>): string | undefined =>
          side.find((key) => !other.has(key) && !named.has(key));
        return { kind: "bothExtend", added: [added(a, inB) ?? aExtra, added(b, inA) ?? bExtra] };
      }
    }
  }
  const order = whole.filter((key) => inA.has(key) || inB.has(key));
  const position = new Map(order.map((key, index) => [key, index]));
  for (const written of [a, b, ...declared, ...held]) {
    const mine = written.filter((key) => position.has(key));
    const theirs = [...mine].sort((x, y) => position.get(x)! - position.get(y)!);
    if (mine.some((key, index) => key !== theirs[index])) {
      const by = written === a ? "a" : written === b ? "b" : undefined;
      return { kind: "disagree", agreed: theirs, disagreeing: mine, ...(by ? { by } : {}) };
    }
  }
  return { kind: "ordered", order, ...(base ? { base } : {}) };
}

/** Why two sequences do not meet, as the error said at the `here` side says it, and what to write (SPEC §3.7). */
export function sequenceConflictText(
  conflict: SequenceConflict,
  here: { side: SequenceSide; keys: readonly string[] },
): { wrong: string; hint: string } {
  if (conflict.kind === "bothExtend") {
    const [mine, theirs] = (here.side === "a" ? conflict.added : [...conflict.added].reverse()).map(keyCode);
    return {
      wrong: `this sequence adds ${mine} and the other adds ${theirs}, and nothing orders the two`,
      hint: " — write them in one sequence",
    };
  }
  const { agreed, disagreeing, by } = conflict;
  // The order written here: the side's own where it disagrees, else its keys' as they are (SPEC §3.7).
  const disagreeingKeys = new Set(disagreeing);
  const written = here.keys.filter((key) => disagreeingKeys.has(key));
  const disagreesHere = by === undefined ? written.every((key, index) => key === disagreeing[index]) : by === here.side;
  const [mine, theirs] = disagreesHere ? [disagreeing, agreed] : [agreed, disagreeing];
  const [first, then] = firstSwapped(mine, theirs);
  return {
    wrong: `${keyCode(first)} comes before ${keyCode(then)} here, and after it in the other sequence`,
    hint: " — order them alike",
  };
}

/** The first two keys, in `here`'s order, that `there` orders the other way round. */
function firstSwapped(here: readonly string[], there: readonly string[]): [string, string] {
  const position = new Map(there.map((key, index) => [key, index]));
  const positions = here.map((key) => position.get(key) ?? Number.NaN);
  const leastAfter = new Array<number>(here.length + 1).fill(Number.POSITIVE_INFINITY);
  for (let index = here.length - 1; index >= 0; index--) {
    const at = positions[index]!;
    leastAfter[index] = Number.isNaN(at) ? leastAfter[index + 1]! : Math.min(at, leastAfter[index + 1]!);
  }
  // A disagreeing order holds an inversion.
  const first = positions.findIndex((at, index) => at > leastAfter[index + 1]!);
  const then = positions.findIndex((at, index) => index > first && at < positions[first]!);
  return [here[first]!, here[then]!];
}

const keyCode = (key: string): string => quoted(keyText(key));

/** One order of both sides' entries every order agrees with, a shape's keys first; none where two could come next. */
function shapesFirst(
  a: readonly string[],
  b: readonly string[],
  { declared, held, named }: { declared: Orders; held: Orders; named: ReadonlySet<string> },
): string[] | undefined {
  const entries = new Set([...a, ...b]);
  const orders = [a, b, ...declared, ...held];
  // Orders compose through the keys the other operands hold and the entries shapes declare, where those agree (SPEC §3.7).
  const through = [new Set([...entries, ...held.flat(), ...named]), new Set([...entries, ...held.flat()]), entries];
  for (const keys of through) {
    const walked = topological(orders, keys, entries, named);
    if (walked.kind !== "stuck") return walked.kind === "ordered" ? walked.order : undefined;
  }
  return undefined;
}

/** How a topological walk of orders ends: in one order, where two keys could come next, or where none can. */
type Topological = { kind: "ordered"; order: string[] } | { kind: "unordered" } | { kind: "stuck" };

/** `entries` in an order each of `orders` agrees with. */
function topological(
  orders: Orders,
  keys: ReadonlySet<string>,
  entries: ReadonlySet<string>,
  named: ReadonlySet<string>,
): Topological {
  const orderings = orders
    .map((order) => order.filter((key) => keys.has(key)))
    .filter((order) => order.length)
    .map((order) => ({ order, position: new Map(order.map((key, index) => [key, index])), next: 0 }));
  const out: string[] = [];
  for (let placed = 0; placed < keys.size; placed++) {
    const heads = new Set(orderings.flatMap(({ order, next }) => order[next] ?? []));
    const ready = [...heads].filter((key) =>
      orderings.every(({ position, next }) => !position.has(key) || position.get(key) === next),
    );
    const shaped = ready.filter((key) => named.has(key));
    const candidates = shaped.length ? shaped : ready;
    if (candidates.filter((key) => entries.has(key)).length > 1) return { kind: "unordered" };
    const chosen = candidates.find((key) => !entries.has(key)) ?? candidates[0];
    if (chosen === undefined) return out.length === entries.size ? { kind: "ordered", order: out } : { kind: "stuck" };
    if (entries.has(chosen)) out.push(chosen);
    for (const ordering of orderings) if (ordering.position.get(chosen) === ordering.next) ordering.next++;
  }
  return { kind: "ordered", order: out };
}

/** A sequence's entries: the keys holding a value, as `read` reads a shape's fields, at any depth; one `read` cannot read yet holds one, whatever it holds, but a slot a definition names (SPEC §3.7). */
export function entriesOf(side: SequenceValue, read?: FieldReader): string[] {
  const entries: string[] = [];
  for (const [key, field] of side.fields) {
    if (side.role === "vocabulary" || field.slot === true) {
      const value = read ? read(field) : field.value;
      const holds =
        value === undefined
          ? read !== undefined && definitionReferenced(field.expr, field.scope) === undefined
          : isAnswerReading(value, read ?? ((unread) => unread.value));
      if (!holds) continue;
    }
    entries.push(key);
  }
  return entries;
}

/** The orders a sequence declares: those it met, or a shape's own. */
export function declaredOrders(side: SequenceValue): Orders {
  if (side.declaredOrders) return side.declaredOrders;
  return side.role === "vocabulary" && side.fields.size ? [[...side.fields.keys()]] : [];
}

/** `orders`, each once. */
export function distinctOrders(orders: Orders): Orders {
  const seen = new Set<string>();
  return orders.filter((order) => {
    const id = JSON.stringify(order);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** `keys` laid out: `order`, each other key after the key a declared order puts it after, else first or last. */
export function arranged(keys: readonly string[], order: readonly string[], declared: Orders): string[] {
  const placed = new Set(order);
  const orderings = declared.map((ordering) => ({
    ordering,
    position: new Map(ordering.map((key, index) => [key, index])),
  }));
  const first: string[] = [];
  const last: string[] = [];
  const after = new Map<string, string[]>();
  for (const slot of new Set(keys)) {
    if (placed.has(slot)) continue;
    let anchor: string | undefined;
    let shaped = false;
    for (const { ordering, position } of orderings) {
      const at = position.get(slot);
      if (at === undefined) continue;
      shaped = true;
      for (let before = at - 1; anchor === undefined && before >= 0; before--) {
        const key = ordering[before];
        if (key !== undefined && placed.has(key)) anchor = key;
      }
    }
    if (anchor !== undefined) getOrCreate(after, anchor, () => []).push(slot);
    else (shaped ? first : last).push(slot);
    placed.add(slot);
  }
  const out: string[] = [];
  const stack = [...first, ...order].reverse();
  for (let key = stack.pop(); key !== undefined; key = stack.pop()) {
    out.push(key);
    pushAll(stack, [...(after.get(key) ?? [])].reverse());
  }
  return [...out, ...last];
}
