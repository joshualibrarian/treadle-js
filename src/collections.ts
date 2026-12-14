/** A map's or a weak map's lookups and sets. */
interface Table<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): unknown;
}

/** The value under `key`, made by `create` and kept where there is none. */
export function getOrCreate<K, V>(table: Table<K, V>, key: K, create: () => V): V {
  let value = table.get(key);
  if (value === undefined) {
    value = create();
    table.set(key, value);
  }
  return value;
}

/** `items` in an array of their own length, for one a load keeps: an array built by pushing keeps the room it grew into, sixteen slots from its first item. */
export const exactly = <T>(items: readonly T[]): T[] => items.slice();

/** `read`, made at its first call and kept. */
export function once<T>(read: () => T): () => T {
  let made: { value: T } | undefined;
  return () => {
    made ??= { value: read() };
    return made.value;
  };
}

/** A table entry under a name a document chose: never one `Object.prototype` supplies. */
export function ownEntry<T>(table: Record<string, T> | undefined, name: string): T | undefined {
  return table !== undefined && Object.hasOwn(table, name) ? table[name] : undefined;
}

/** Sets a key a document chose as an own property — `__proto__` included. */
export function defineOwnField(object: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Visits `item` once along a path: met again on it, the visit answers `again`. */
export function visiting<K, T>(onPath: Set<K>, item: K, again: T, visit: () => T): T {
  if (onPath.has(item)) return again;
  onPath.add(item);
  try {
    return visit();
  } finally {
    onPath.delete(item);
  }
}

/** A walk that works each item out once: one met again on its own path gives `again`, and what such a meeting cut short is worked out anew. */
export class PathMemo<K> {
  private readonly onPath = new Set<K>();
  private cut = false;

  /** Whether `item` is on the walk's path, which cuts the walk short there. */
  meets(item: K): boolean {
    if (!this.onPath.has(item)) return false;
    this.cut = true;
    return true;
  }

  /** What `work` gives for `item`, kept in `memo` where nothing below it was cut short; `again` where `item` is on the path. */
  once<T>(item: K, memo: Map<K, T>, again: () => T, work: () => T): T {
    if (memo.has(item)) return memo.get(item)!;
    if (this.meets(item)) return again();
    const outer = this.enter(item);
    try {
      return this.kept(item, memo, work());
    } finally {
      this.leave(item, outer);
    }
  }

  /** `item` put on the path, for a walk that works it out step by step: whether the walk was cut short before it, which `leave` takes back. */
  enter(item: K): boolean {
    const outer = this.cut;
    this.cut = false;
    this.onPath.add(item);
    return outer;
  }

  /** `result`, the work of `item` on the path, kept in `memo` where nothing below it was cut short. */
  kept<T>(item: K, memo: Map<K, T>, result: T): T {
    if (!this.cut) memo.set(item, result);
    return result;
  }

  /** `item` taken off the path, `outer` as `enter` gave it. */
  leave(item: K, outer: boolean): void {
    this.onPath.delete(item);
    this.cut ||= outer;
  }
}

/** The first index below `length` that `isBefore` does not hold of, where it holds of each index before that one alone. */
export function firstIndexAtOrAfter(length: number, isBefore: (index: number) => boolean): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isBefore(middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Pushes one at a time: a chain's operands, or a document's entries, may number more than a call takes arguments. */
export function pushAll<T>(target: T[], items: Iterable<T>): void {
  for (const item of items) target.push(item);
}

/** What each ordered pair of objects came to, kept while the first is: made when first set. */
export class PairCache<K extends object, V> {
  private held?: WeakMap<K, WeakMap<K, V>>;

  get(first: K, second: K): V | undefined {
    return this.held?.get(first)?.get(second);
  }

  set(first: K, second: K, value: V): void {
    this.held ??= new WeakMap();
    getOrCreate(this.held, first, () => new WeakMap<K, V>()).set(second, value);
  }

  delete(first: K, second: K): void {
    this.held?.get(first)?.delete(second);
  }
}
