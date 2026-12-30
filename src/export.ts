import { isDatum, SelfSupplies, takeDefault } from "./answers.ts";
import { defineOwnField, getOrCreate, PathMemo } from "./collections.ts";
import type { Binding } from "./fields.ts";
import { withinHostStack } from "./host-stack.ts";
import { numberValueOf } from "./numbers.ts";
import { unitPowers } from "./units.ts";
import {
  isKeyed,
  itemReadSoFar,
  itemsOf,
  type KeyedValue,
  type NumberValue,
  type QuantityValue,
  type Value,
  type ValueOf,
} from "./value.ts";
import { plainNumber } from "./value-text.ts";

/** How `toHost` writes what plain data has no form for; each hook is given the value and gives what to write. */
export interface ExportOptions {
  /** An exact number, as its reduced numerator and denominator; by default a number where it is a safe integer, else its text. */
  readonly exact?: (numerator: bigint, denominator: bigint) => unknown;
  /** A quantity, with each of its units' power, `{ km: 1, h: -1 }`; by default `{ value, unit }`. */
  readonly quantity?: (quantity: QuantityValue, powers: Readonly<Record<string, number>>) => unknown;
  /** A sequence's entries in order; by default an object. */
  readonly sequence?: (entries: [string, unknown][]) => unknown;
  /** A struct's fields in order; by default an object. */
  readonly struct?: (entries: [string, unknown][]) => unknown;
  /** An instant, as POSIX milliseconds; by default the number. */
  readonly instant?: (ms: number) => unknown;
  /** A formula, which waits for a run; by default it is left out. */
  readonly formula?: (formula: ValueOf<"formula">) => unknown;
  /** Where given, each struct's and sequence's own annotations that export are written under this key, in place of a field of that name. */
  readonly annotationsUnder?: string;
}

/** A value as plain host data (SPEC §12.1): what is not data — shapes, formulas, slots — is left out, and so is no value at all. */
export function toHost(value: Value | undefined, options: ExportOptions = {}): unknown {
  return exported(value, new Exporter(building(options)));
}

/** A value as a host's function takes it: as a claim reads what its shape fixes, which crosses as the claim's own (SPEC §10.2, §12.1). */
export function toArgument(value: Value | undefined, options: ExportOptions = {}): unknown {
  return exported(value, new Exporter(building(options)), FIXED);
}

/** How many values exporting `root` writes, a value once for each path that reaches it, its containers' own annotations among them, as export judges it: nothing for what it leaves out (SPEC §11). */
export function exportSize(root: Value, { argument = false }: { argument?: boolean } = {}): number {
  return exported(root, new Exporter(COUNTING), argument ? FIXED : OUTERMOST) ?? 0;
}

/** What a value exports to, how many values that writes, each once for every path that reaches it, and whether the walk met a ⊥ in it. */
export interface Measured {
  readonly data: unknown;
  readonly size: number;
  readonly holdsBottom: boolean;
}

/** Values exported one after another in one walk, each container once however many of them reach it, the walk held to `most` values: undefined once it passes them (SPEC §11). */
export function measuredExports(most: number): (value: Value) => Measured | undefined {
  let walked = 0;
  const walking = (): void => {
    walked++;
  };
  const exporter = new Exporter<Measured>({
    formulas: false,
    readsUnread: true,
    stopped: () => walked > most,
    scalar: (value) => {
      walking();
      if (value.kind === "bottom") return { data: undefined, size: 0, holdsBottom: true };
      const data = scalarExport(value, {});
      return data === undefined ? undefined : { data, size: 1, holdsBottom: false };
    },
    list: (items) => {
      walking();
      return measuredOf(
        items.map((item) => item.data),
        items,
      );
    },
    keyed: (_, entries) => {
      walking();
      return measuredOf(
        objectOf(entries.map(([name, entry]) => [name, entry.data])),
        entries.map(([, entry]) => entry),
      );
    },
  });
  return (value) => exported(value, exporter);
}

const measuredOf = (data: unknown, parts: readonly Measured[]): Measured => ({
  data,
  size: parts.reduce((total, part) => total + part.size, 1),
  holdsBottom: parts.some((part) => part.holdsBottom),
});

function exported<T>(value: Value | undefined, exporter: Exporter<T>, at = OUTERMOST): T | undefined {
  if (value === undefined) return undefined;
  return withinHostStack(
    () => exporter.export(value, at),
    () => undefined,
  );
}

/** What an export walk makes of what it reaches: the export itself, or how many values it writes. */
interface ExportSink<T> {
  /** Whether a formula exports, and is data where a slot holds it. */
  readonly formulas: boolean;
  /** Whether a list's item not read yet is read to cross; a count counts what is read (SPEC §11). */
  readonly readsUnread: boolean;
  /** The key a container's own annotations cross under, where they cross. */
  readonly annotationsUnder?: string;
  /** Whether a container's own annotations are walked: where they cross, or where they are counted. */
  readonly annotations?: boolean;
  /** Whether the walk stops here, what it has not exported left out. */
  stopped?(): boolean;
  /** What a value that holds no other exports to; undefined where export leaves it out. */
  scalar(value: Value): T | undefined;
  list(items: T[]): T;
  /** A struct or a sequence, from its fields in order and its own annotations where they cross. */
  keyed(container: KeyedValue, entries: [string, T][], annotations: [string, T][]): T;
}

/** The export itself, written as `options` say. */
function building(options: ExportOptions): ExportSink<unknown> {
  const { annotationsUnder } = options;
  return {
    formulas: options.formula !== undefined,
    readsUnread: true,
    ...(annotationsUnder !== undefined ? { annotationsUnder, annotations: true } : {}),
    scalar: (value) => scalarExport(value, options),
    list: (items) => items,
    keyed: (container, entries, annotations) => {
      if (annotationsUnder !== undefined && annotations.length) {
        // In place of a field of that name, so each key is written once.
        const crossing: [string, unknown] = [annotationsUnder, objectOf(annotations)];
        const at = entries.findIndex(([name]) => name === annotationsUnder);
        if (at < 0) entries.push(crossing);
        else entries[at] = crossing;
      }
      const hook = container.kind === "sequence" ? options.sequence : options.struct;
      return hook ? hook(entries) : objectOf(entries);
    },
  };
}

function objectOf(entries: readonly [string, unknown][]): Record<string, unknown> {
  const object: Record<string, unknown> = {};
  for (const [name, exported] of entries) defineOwnField(object, name, exported);
  return object;
}

function scalarExport(value: Value, options: ExportOptions): unknown {
  switch (value.kind) {
    case "number":
      return exportNumber(value, options.exact);
    case "string":
    case "boolean":
      return value.value;
    case "null":
      return null;
    case "quantity":
      return options.quantity
        ? options.quantity(value, unitPowers(value))
        : { value: exportNumber(numberValueOf(value), options.exact), unit: value.unit };
    case "instant":
      return options.instant ? options.instant(value.ms) : value.ms;
    case "tagged":
      return value.text;
    case "key":
      return value.key;
    case "pattern":
      return value.datum === true ? value.pattern.source : undefined;
    case "formula":
      return options.formula ? options.formula(value) : undefined;
    default:
      return undefined;
  }
}

const WRITTEN_ALONE: ReadonlySet<Value["kind"]> = new Set([
  "number",
  "string",
  "boolean",
  "null",
  "quantity",
  "instant",
  "tagged",
  "formula",
]);

/** How many values the export writes, each formula among them, and each container's own annotations as `annotationsUnder` writes them, as a run's value or a crossing writes it (SPEC §11). */
const COUNTING: ExportSink<number> = {
  formulas: true,
  readsUnread: false,
  annotations: true,
  scalar: (value) =>
    WRITTEN_ALONE.has(value.kind) || (value.kind === "pattern" && value.datum === true) ? 1 : undefined,
  list: (items) => items.reduce((total, size) => total + size, 1),
  keyed: (_, entries, annotations) =>
    entries.reduce((total, [, size]) => total + size, annotations.length ? 2 : 1) +
    annotations.reduce((total, [, size]) => total + size, 0),
};

interface Position {
  /** A field's value, which is left out where the export empties it. */
  readonly isField: boolean;
  /** Inside a shape's slot that holds data: its shapes are data too. */
  readonly insideAnsweredSlot: boolean;
}

const OUTERMOST: Position = { isField: false, insideAnsweredSlot: false };
const FIXED: Position = { isField: false, insideAnsweredSlot: true };

const positionKey = ({ isField, insideAnsweredSlot }: Position): string => `${isField}:${insideAnsweredSlot}`;

/** Whether a container a field holds is left out: nothing of it exports, though something was there to (SPEC §12.1). */
const leavesOut = (at: Position, empty: boolean, leftOut: number): boolean => at.isField && empty && leftOut > 0;

/** What decides whether a field exports: formulas crossing, and what was judged data, or a shape that holds itself, already. */
interface Judging {
  readonly formulas: boolean;
  readonly judgedData: Map<Value, boolean>;
  readonly selfSupplies: SelfSupplies;
}

/** Whether a container exports at `at`: a shape crosses only as data a slot holds (SPEC §12.1). */
const exportsAt = (container: Value, at: Position): boolean =>
  !((isKeyed(container) || container.kind === "list") && container.role === "vocabulary" && !at.insideAnsweredSlot);

/** A field of `container` as it exports from `at`: its value and its position; undefined where export leaves it out (SPEC §12.1). */
function fieldExport(
  container: KeyedValue,
  field: Binding,
  at: Position,
  judging: Judging,
): { value: Value; position: Position } | undefined {
  const { value } = field;
  if (!value) return undefined;
  const taken = takeDefault(value);
  const judged = field.slot === true || container.role === "vocabulary";
  const datum = judged && (isDatum(taken, judging.judgedData) || (taken.kind === "formula" && judging.formulas));
  if (judged && !datum) return undefined;
  if ((at.insideAnsweredSlot || field.slot === true) && judging.selfSupplies.of(taken)) return undefined;
  return {
    value,
    position: { isField: true, insideAnsweredSlot: at.insideAnsweredSlot || (field.slot === true && datum) },
  };
}

/** A container being exported: what it holds still to export, what it has exported, and where it is on the walk's path. */
interface Exporting<T> {
  readonly container: Value;
  readonly memo: Map<Value, T | undefined>;
  /** Whether the walk was cut short before it was entered. */
  readonly outer: boolean;
  /** What it holds next to export, and where; none once all is. */
  next(): { value: Value; position: Position } | undefined;
  /** What the last of what it holds exported to. */
  take(exported: T | undefined): void;
  /** What it exports to, all it holds exported. */
  finish(): T | undefined;
}

/** What `start` gives where it opened a container, whose contents the walk exports next. */
const OPENED = Symbol("opened");

/** Exports each value once for each position it is reached in, so a value many paths share is walked once; a worklist, however deep (SPEC §11). */
class Exporter<T> {
  /** What each container exported to, by position, where no walk below it was cut short. */
  private readonly exported = new Map<string, Map<Value, T | undefined>>();
  private readonly walk = new PathMemo<Value>();
  private readonly judging: Judging;

  constructor(private readonly sink: ExportSink<T>) {
    this.judging = { formulas: sink.formulas, judgedData: new Map(), selfSupplies: new SelfSupplies() };
  }

  export(value: Value, at: Position): T | undefined {
    const open: Exporting<T>[] = [];
    let exported = this.start(value, at, open);
    for (let container = open.at(-1); container; container = open.at(-1)) {
      if (this.sink.stopped?.()) return undefined;
      if (exported !== OPENED) container.take(exported);
      const next = container.next();
      if (next) {
        exported = this.start(next.value, next.position, open);
        continue;
      }
      open.pop();
      exported = this.walk.kept(container.container, container.memo, container.finish());
      this.walk.leave(container.container, container.outer);
    }
    return exported === OPENED ? undefined : exported;
  }

  /** `value` exported where it holds no other, or as it was where it is a container exported already; else opened on `open`. */
  private start(value: Value, at: Position, open: Exporting<T>[]): T | undefined | typeof OPENED {
    const taken = takeDefault(value);
    if (taken.kind !== "list" && !isKeyed(taken)) return this.sink.scalar(taken);
    if (!exportsAt(taken, at)) return undefined;
    const memo = getOrCreate(this.exported, positionKey(at), () => new Map<Value, T | undefined>());
    if (memo.has(taken)) return memo.get(taken);
    if (this.walk.meets(taken)) return undefined;
    const outer = this.walk.enter(taken);
    open.push({
      container: taken,
      memo,
      outer,
      ...(taken.kind === "list" ? this.list(taken, at) : this.keyed(taken, at)),
    });
    return OPENED;
  }

  /** A list's items, each exported in turn: none where one exports nothing. */
  private list(list: ValueOf<"list">, at: Position): Pick<Exporting<T>, "next" | "take" | "finish"> {
    const items = this.sink.readsUnread ? itemsOf(list) : list.items.flatMap((item) => itemReadSoFar(item) ?? []);
    const exported: (T | undefined)[] = [];
    return {
      next: () => {
        const item = items[exported.length];
        return item && { value: item, position: { ...at, isField: false } };
      },
      take: (each) => exported.push(each),
      finish: () => (exported.includes(undefined) ? undefined : this.sink.list(exported as T[])),
    };
  }

  /** A struct's or a sequence's fields, each exported in turn, and its own annotations where the sink takes them. */
  private keyed(value: KeyedValue, at: Position): Pick<Exporting<T>, "next" | "take" | "finish"> {
    const fields = value.fields.entries();
    const entries: [string, T][] = [];
    let key = "";
    let leftOut = 0;
    return {
      next: () => {
        for (const [name, binding] of fields) {
          if (binding.value && this.walk.meets(takeDefault(binding.value))) continue;
          const field = fieldExport(value, binding, at, this.judging);
          if (!field) continue;
          key = name;
          return field;
        }
        return undefined;
      },
      take: (exported) => {
        if (exported === undefined) leftOut++;
        else entries.push([key, exported]);
      },
      finish: () =>
        leavesOut(at, entries.length === 0, leftOut)
          ? undefined
          : this.sink.keyed(value, entries, this.annotations(value)),
    };
  }

  /** A container's own annotations that export, where the sink takes them. */
  private annotations(value: KeyedValue): [string, T][] {
    if (!this.sink.annotations || !isKeyed(value.annotations)) return [];
    return [...value.annotations.fields].flatMap(([key, binding]): [string, T][] => {
      const exported = binding.value && this.export(binding.value, { isField: true, insideAnsweredSlot: false });
      return exported === undefined ? [] : [[key, exported]];
    });
  }
}

/** An exact number a JavaScript number cannot hold crosses as its canonical text, or as `exact` writes it (SPEC §12.1). */
export function exportNumber(value: NumberValue): number | string;
export function exportNumber(value: NumberValue, exact?: (numerator: bigint, denominator: bigint) => unknown): unknown;
export function exportNumber(value: NumberValue, exact?: (numerator: bigint, denominator: bigint) => unknown): unknown {
  return value.exact && exact ? exact(value.exact.numerator, value.exact.denominator) : plainNumber(value);
}
