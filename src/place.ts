import { type Entry, isGenerator } from "./ast.ts";
import { exactly, getOrCreate } from "./collections.ts";
import type { Evaluator } from "./evaluator.ts";
import {
  type Binding,
  bindingAt,
  type Container,
  isWithin,
  type KeyStep,
  type Operand,
  pathOf,
  pathTo,
  unreadCopy,
  writtenOperand,
} from "./fields.ts";
import { type Binds, relocated, type Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import { meetOperands, type NamesRead, namesRead } from "./syntax.ts";
import { BOTTOM, isKeyed, itemReadSoFar, type KeyedValue, type Value } from "./value.ts";

/** Where a literal is in the bundle: the container there, every contribution met in, once it is built. */
export class Place {
  /** What every fragment writes in the container here, as the source has it. */
  written?: WrittenContainer;
  /** The place of the container around this one, which holds this one as its field or definition at `key`. */
  readonly parent?: Place;
  readonly key?: KeyStep;
  /** Where a definition wrote the container a claim reads here, which decides its fields (SPEC §7.3). */
  origin?: Place;
  /** While the field here is met: the shapes it is met with, how a name they declare reads here before the container is built, and each name read so. */
  private metWith?: { shapes: readonly Value[]; read: () => Value; declared: Map<string, Binding | undefined> };

  constructor(
    private readonly reader: () => Value | undefined,
    {
      written,
      parent,
      key,
      origin,
    }: { written?: WrittenContainer; parent?: Place; key?: KeyStep; origin?: Place } = {},
  ) {
    if (written) this.written = written;
    if (parent) this.parent = parent;
    if (key !== undefined) this.key = key;
    if (origin) this.origin = origin;
  }

  /** The container here, once it is built. */
  read(): Value | undefined {
    return this.reader();
  }

  /** `meet`, the field here met with `shapes`: a name read here before the container is built that they declare reads by `read` (SPEC §3.5). */
  whileMet<T>(shapes: readonly Value[], read: () => Value, meet: () => T): T {
    const outer = this.metWith;
    this.metWith = { shapes, read, declared: new Map() };
    try {
      return meet();
    } finally {
      this.metWith = outer;
    }
  }

  /** The field `name` the shapes the field here is met with declare, read before the container here is built. */
  declaredWhileMet(name: string): Binding | undefined {
    const { metWith } = this;
    if (!metWith || this.read() !== undefined) return undefined;
    return getOrCreate(metWith.declared, name, () => {
      for (const shape of metWith.shapes) {
        const field = declaredBy(shape, name);
        if (field) return readBeforeBuilt(field.span, metWith.read);
      }
      return undefined;
    });
  }
}

/** The place of a container's field or definition: what it holds, read through the container, found again only once the bundle changes. */
class FieldPlace extends Place {
  private found?: { generation: number; value: Value };

  constructor(
    private readonly places: Places,
    parent: Place,
    key: KeyStep,
    { written, origin }: { written?: WrittenContainer; origin?: Place },
  ) {
    super(unread, { parent, key, written, origin });
  }

  override read(): Value | undefined {
    const generation = this.places.generationNow;
    if (this.found?.generation === generation) return this.found.value;
    const value = this.places.readAt(this.parent!, this.key!);
    this.found = value === undefined ? undefined : { generation, value };
    return value;
  }
}

/** What a place reads that reads through its container instead. */
const unread = (): undefined => undefined;

/** Entries one fragment writes in a container, by the fragment's place in the load. */
export interface FragmentEntries {
  entries: readonly Entry[];
  fragmentIndex: number;
}

/** The ⊥ bindings a name written elsewhere in a container that is ⊥ reads as. */
const WRITTEN_ELSEWHERE = new WeakSet<Binding>();

/** Whether `binding` is a name another contribution, or a malformed entry, writes in a container that is ⊥ (SPEC §12.2). */
export const isWrittenElsewhere = (binding: Binding): boolean => WRITTEN_ELSEWHERE.has(binding);

/** A name written at `span` by what is read apart from the reading: ⊥ there, with no error of its own (SPEC §12.2). */
function boundElsewhere(span: Span, { malformed }: { malformed?: boolean } = {}): Binding {
  const written = { expr: { kind: "error" as const, span }, scope: { fields: new Map() }, span, malformed };
  const binding: Binding = {
    state: "done",
    value: BOTTOM,
    ...written,
    chain: [writtenOperand(written, [])],
  };
  WRITTEN_ELSEWHERE.add(binding);
  return binding;
}

/** A name a shape declares at `span`, read before the container that holds it is built: `read` as built so far (SPEC §3.5). */
function readBeforeBuilt(span: Span, read: () => Value): Binding {
  const written = { expr: { kind: "error" as const, span }, scope: { fields: new Map() }, span };
  return { state: "pending", compute: read, ...written, chain: [writtenOperand(written, [])] };
}

/** The field `name` that `shape`, or an arm of it, declares. */
function declaredBy(shape: Value, name: string): Binding | undefined {
  if (isKeyed(shape)) return shape.fields.get(name);
  if (shape.kind !== "disjunction") return undefined;
  for (const { value } of shape.arms) {
    const field = declaredBy(value, name);
    if (field) return field;
  }
  return undefined;
}

const NO_NAME: unique symbol = Symbol("no name");

/** What each computed key a load reads gives: a field's name, or none, which it writes no field under (SPEC §12.2). */
export class ComputedNames {
  private readonly names = new WeakMap<Entry, string | typeof NO_NAME>();

  /** `entry`, a computed key, read: the name of the field it writes, or none. */
  read(entry: Entry, name: string | undefined): void {
    this.names.set(entry, name ?? NO_NAME);
  }

  /** Whether `entry`, a computed key, could write the field `name`: any, until it is read (SPEC §3.5, §12.2). */
  mayGive(entry: Entry, name: string): boolean {
    const named = this.names.get(entry);
    return named === undefined || named === name;
  }

  /** What `entry`, a computed key, gave: a name, none, or undefined where it is not read. */
  given(entry: Entry): string | typeof NO_NAME | undefined {
    return this.names.get(entry);
  }
}

/** How a load reads what is written in its containers: where a span of a fragment is placed, and what its computed keys gave. */
export interface WrittenReading {
  readonly placedIn: (span: Span, fragmentIndex: number) => Span;
  readonly computedNames: ComputedNames;
}

/** What a container holds by the names of its fields and of its definitions, each made once it holds one. */
interface ByName<T> {
  fields?: Map<string, T>;
  definitions?: Map<string, T>;
}

/** What `byName` holds of `which`, made where it holds none yet. */
function namesOf<T>(byName: ByName<T>, which: keyof ByName<T>): Map<string, T> {
  const held = byName[which] ?? new Map<string, T>();
  byName[which] = held;
  return held;
}

/** What every fragment writes in one container, as written: a malformed entry's name outlives its ⊥ (SPEC §12.2). */
export class WrittenContainer {
  private entriesByName?: ByName<FragmentEntries[]>;
  private containers?: ByName<WrittenContainer>;
  private bottomFields?: { every?: Map<string, Binding>; malformed?: Map<string, Binding> };
  /** A computed key its entries or what they generate write, which could give any name, as a ⊥ binding. */
  private anyName?: Binding;

  constructor(
    private readonly written: readonly FragmentEntries[],
    private readonly reading: WrittenReading,
  ) {}

  /** What every fragment writes in the container of its field or definition at `step`, where any writes one. */
  field(step: KeyStep): WrittenContainer | undefined {
    const [which, name] =
      typeof step === "string" ? (["fields", step] as const) : (["definitions", step.definition] as const);
    const written = this.containerEntries()[which]?.get(name);
    if (!written) return undefined;
    this.containers ??= {};
    return getOrCreate(namesOf(this.containers, which), name, () => new WrittenContainer(written, this.reading));
  }

  /** A name its entries write, ⊥ and said nowhere again: any name every contribution writes or generates where the container is ⊥, else its malformed entries' (SPEC §12.2). */
  writtenAsBottom(name: string, { containerIsBottom }: { containerIsBottom: boolean }): Binding | undefined {
    const which = containerIsBottom ? "every" : "malformed";
    this.bottomFields ??= {};
    const fields = this.bottomFields[which] ?? this.namesAsBottom({ containerIsBottom });
    this.bottomFields[which] = fields;
    return fields.get(name) ?? (containerIsBottom ? this.anyName : undefined);
  }

  private namesAsBottom({ containerIsBottom }: { containerIsBottom: boolean }): Map<string, Binding> {
    const fields = new Map<string, Binding>();
    const bottom = (span: Span, fragmentIndex: number, malformed?: boolean): Binding =>
      boundElsewhere(this.reading.placedIn(span, fragmentIndex), { malformed });
    const write = (entries: readonly Entry[], fragmentIndex: number): void => {
      for (const entry of entries) {
        if (containerIsBottom && isGenerator(entry)) write(entry.body.entries, fragmentIndex);
        if (containerIsBottom && entry.kind === "computedField") {
          const named = this.reading.computedNames.given(entry);
          if (named === undefined) this.anyName ??= bottom(entry.span, fragmentIndex);
          else if (named !== NO_NAME) fields.set(named, bottom(entry.span, fragmentIndex));
        }
        if (entry.kind !== "field" || entry.annotation || entry.definition) continue;
        if (!containerIsBottom && !entry.malformed) continue;
        fields.set(entry.name, bottom(entry.span, fragmentIndex, entry.malformed));
      }
    };
    for (const { entries, fragmentIndex } of this.written) write(entries, fragmentIndex);
    return fields;
  }

  private containerEntries(): ByName<FragmentEntries[]> {
    if (this.entriesByName) return this.entriesByName;
    const byKind: ByName<FragmentEntries[]> = {};
    this.entriesByName = byKind;
    for (const { entries, fragmentIndex } of this.written) {
      const named = new Map<string, Entry>();
      for (const entry of entries) {
        if (entry.kind !== "field" || entry.annotation) continue;
        // A name written twice in one literal binds nothing the second time, but where it takes a malformed entry's place (SPEC §2.2, §12.2).
        const key = `${entry.definition ? "#" : ""}${entry.name}`;
        const before = named.get(key);
        if (before && !(before.kind === "field" && before.malformed && !entry.malformed)) continue;
        named.set(key, entry);
        const which = entry.definition ? "definitions" : "fields";
        // An edit replaces what was written before it, a malformed entry's names too (SPEC §9, §12.2).
        if (entry.edit) byKind[which]?.delete(entry.name);
        for (const expression of meetOperands(entry.value)) {
          const inner =
            expression.kind === "struct" || expression.kind === "sequence" || expression.kind === "error"
              ? expression.entries
              : undefined;
          if (inner) getOrCreate(namesOf(byKind, which), entry.name, () => []).push({ entries: inner, fragmentIndex });
        }
      }
    }
    for (const byName of [byKind.fields, byKind.definitions]) {
      for (const [name, written] of byName ?? []) byName!.set(name, exactly(written));
    }
    return byKind;
  }
}

/** The place of a list's item at `index`, once it is read. */
export function itemPlace(place: Place, index: number): Place {
  return new Place(() => {
    const container = place.read();
    const item = container?.kind === "list" ? container.items[index] : undefined;
    const read = item && itemReadSoFar(item);
    return read?.kind === "deferred" ? undefined : read;
  });
}

/** The container at `place`, once it is built. */
export function containerAt(place: Place | undefined): Container | undefined {
  const container = place?.read();
  return isKeyed(container) ? container : undefined;
}

/** The names what a field writes reads, and whether a literal in it reads one. */
/** Places in the bundle, and a field written in one container read in another that it lands in (SPEC §3.5). */
export class Places {
  private readonly relocated = new WeakMap<Binding, WeakMap<Map<string, Binding>, Binding>>();
  /** Each container an edit replaced, by its fields, with the field whose value replaced it. */
  private readonly replacements = new WeakMap<Map<string, Binding>, Binding>();
  private readonly reads = new WeakMap<Binding, NamesRead>();
  /** Each field read in a container it landed in, with the field as its shape wrote it. */
  private readonly written = new WeakMap<Binding, Binding>();
  /** How often a field already read was read anew or replaced: what a place found holds until it changes. */
  private generation = 0;

  constructor(private readonly evaluator: Evaluator) {}

  /** The place of the container at `place`'s field or definition at `key`, once it is built. */
  child(place: Place, key: KeyStep): Place {
    const written = place.written?.field(key);
    const origin = place.origin && this.child(place.origin, key);
    return new FieldPlace(this, place, key, { written, origin });
  }

  /** How often a field already read was read anew or replaced. */
  get generationNow(): number {
    return this.generation;
  }

  /** @internal What the field `key` of the container at `place` holds, as a place reads it. */
  readAt(place: Place, key: KeyStep): Value | undefined {
    const container = place.read();
    const field = isKeyed(container) ? bindingAt(container, key) : undefined;
    if (field === undefined) return undefined;
    // A field still being built is no container yet, but the one its generators are deciding (SPEC §3.5).
    return field.state === "forcing"
      ? this.evaluator.comprehensions.containerOf(field)
      : this.evaluator.thunks.force(field);
  }

  /** The field `reading` is, as the shape that wrote it has it, where it is one read in a container it landed in. */
  writtenAs(reading: Binding): Binding | undefined {
    return this.written.get(reading);
  }

  /** A field already read is read anew or replaced: each place finds its container again. */
  changed(): void {
    this.generation++;
  }

  /** The field holding the container at `place`, read without forcing, as far as the containers around it are built. */
  holderAt(place: Place): Binding | undefined {
    const keys: KeyStep[] = [];
    let outermost = place;
    for (; outermost.parent && outermost.key !== undefined; outermost = outermost.parent) keys.push(outermost.key);
    let container: Value | undefined = keys.length ? outermost.read() : undefined;
    let holder: Binding | undefined;
    for (const key of keys.reverse()) {
      holder = isKeyed(container) ? bindingAt(container, key) : undefined;
      container = holder?.state === "done" ? holder.value : holder && this.evaluator.comprehensions.containerOf(holder);
    }
    return holder;
  }

  /** A container an edit replaced, read as the field `holder` holds it: everything reads the replacement (SPEC §9). */
  replaced(container: Container, holder: Binding): void {
    this.replacements.set(container.fields, holder);
  }

  /** The field whose edit replaced the container whose fields are `fields`, where one did. */
  replacedBy(fields: Map<string, Binding>): Binding | undefined {
    return this.replacements.get(fields);
  }

  /** `field`, written in the container `home`, read in the container `landed`; `atPlace`, where a claim's literal is; `handed`, a claim's field whose own text stays where the claim is written, and what its shapes give it lands (SPEC §3.5). */
  readRelocated(
    field: Binding,
    home: Container,
    landed: Container,
    { atPlace, handed = false }: { atPlace: boolean; handed?: boolean },
  ): Value {
    const evaluator = this.evaluator;
    const { fields } = landed;
    // A claim's field that lands at or below itself holds itself: it is read as written, closing the cycle (SPEC §3.2).
    const landsInItself = atPlace && isWithin(evaluator.settling.pathOf(fields), pathOf(field));
    if (fields === home.fields || landsInItself || !this.readsAnewIn(field, home, landed, { handed })) {
      return evaluator.thunks.force(field);
    }
    const read = getOrCreate(this.relocated, field, () => new WeakMap<Map<string, Binding>, Binding>());
    let reading = read.get(fields);
    if (!reading) {
      const at = (scope: Scope): Scope => (handed ? scope : relocated(scope, home.fields, landed, { atPlace }));
      const container: Value = { kind: "struct", fields, definitions: landed.definitions, role: "claim" };
      const key = atPlace ? undefined : field.key;
      let place = field.place;
      if (key !== undefined) {
        place = this.child(new Place(() => container), key);
        if (field.place) place.origin = field.place;
      }
      const landedAt = key === undefined ? undefined : evaluator.settling.pathOf(fields);
      const chain = field.chain.map((operand): Operand => {
        if (operand.kind === "written") return { ...operand, scope: at(operand.scope) };
        const landing = operand.landed === home || (operand.kind === "template" && operand.landed === undefined);
        return landing ? { ...operand, landed } : operand;
      });
      reading = unreadCopy(field, {
        path: landedAt && key !== undefined ? pathTo(landedAt, key) : field.path,
        scope: at(field.scope),
        place,
        chain,
        readInContainer: undefined,
        beforeSettling: undefined,
        site: undefined,
      });
      read.set(fields, reading);
      this.written.set(reading, field);
    }
    return evaluator.thunks.force(reading);
  }

  /** Whether `field`, written in `home`, reads anew in `landed`: a name its text reads finds another field there, or a field met into it lands anew (SPEC §3.5). */
  readsAnewIn(field: Binding, home: Binds, landed: Binds, { handed = false }: { handed?: boolean } = {}): boolean {
    return (!handed && this.findsOther(field, home, landed)) || this.landsAnew(field, home, landed);
  }

  /** `claim` read by itself, where a name only `others` give is ⊥ with no error of its own (SPEC §3.5, §12.2). */
  apart(claim: KeyedValue, others: readonly Value[]): KeyedValue {
    const fields = new Map(claim.fields);
    for (const other of others) {
      if (!isKeyed(other)) continue;
      for (const [key, field] of other.fields) if (!fields.has(key)) fields.set(key, boundElsewhere(field.span));
    }
    if (fields.size === claim.fields.size) return claim;
    const landed: Container = { fields, definitions: claim.definitions };
    const apart = new Map<string, Binding>();
    for (const [key, field] of claim.fields) {
      const { readInContainer } = field;
      apart.set(
        key,
        readInContainer
          ? unreadCopy(field, { compute: () => readInContainer(landed, this.evaluator), readInContainer: undefined })
          : field,
      );
    }
    return { ...claim, fields: apart };
  }

  /** Whether a name `field`'s text reads finds another field in `landed` than in `home`. */
  private findsOther(field: Binding, home: Binds, landed: Binds): boolean {
    if (!field.chain.some((operand) => operand.kind === "written")) return false;
    const read = getOrCreate(this.reads, field, () => {
      const written = field.chain.flatMap((operand) => (operand.kind === "written" ? [operand.expr] : []));
      const names = written.map(namesRead);
      return {
        fields: new Set(names.flatMap((each) => [...each.fields])),
        definitions: new Set(names.flatMap((each) => [...each.definitions])),
      };
    });
    for (const name of read.fields) if (landed.fields.get(name) !== home.fields.get(name)) return true;
    for (const name of read.definitions) if (landed.definitions?.get(name) !== home.definitions?.get(name)) return true;
    return false;
  }

  /** Whether a field met into `field` from `home`, or a key rule of it, reads anew where `field` lands in `landed` (SPEC §3.5, §4.2). */
  private landsAnew(field: Binding, home: Binds, landed: Binds): boolean {
    return field.chain.some((operand) => {
      if (operand.kind === "written") return false;
      if (operand.kind === "rule") return operand.landed === home && operand.rule.readInContainer !== undefined;
      const lands = operand.landed === home || (operand.kind === "template" && operand.landed === undefined);
      const inner = operand.field;
      if (!lands || !inner.readInContainer) return false;
      return (
        this.findsOther(inner, operand.landed ?? operand.home, landed) || this.landsAnew(inner, operand.home, landed)
      );
    });
  }
}
