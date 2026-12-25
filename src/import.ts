import { Budget, type Budgets } from "./budgets.ts";
import { COLOR_HINT, canonicalColor } from "./colors.ts";
import { convert, isConversionFailure } from "./conversion.ts";
import type { ErrorCode } from "./errors.ts";
import type { Evaluation } from "./evaluation.ts";
import { type Binding, declarationStep, HOST_EXPRESSION, type Path, readyBinding, writtenOperand } from "./fields.ts";
import { holdsInstant, INSTANT_RANGE_TEXT, instantValue } from "./instants.ts";
import { grouped, quoted, stringText, withArticle } from "./message-text.ts";
import { DIVISION_BY_ZERO, floatValue, integerValue, rationalValue } from "./numbers.ts";
import { parseUnit } from "./parser.ts";
import { bitLength } from "./ratio.ts";
import type { Scope } from "./scope.ts";
import { noPlace } from "./source.ts";
import { HOST_TAG_RULE, isHostTagName, taggedValue } from "./tags.ts";
import { unitTerms } from "./unit-text.ts";
import { dimensionOf, quantityValue, sameDimension, type UnitDeclaration, unknownUnitMessage } from "./units.ts";
import {
  BOTTOM,
  type HostFunction,
  isKeyed,
  isMadeByTreadle,
  madeByTreadle,
  type NumberValue,
  type Value,
  type ValueOf,
} from "./value.ts";
import { pathPrefix, pathText, valueText } from "./value-text.ts";

/** A host's record as handed over: each name, read when it is (a getter too); one set to `undefined`, not given. */
export const handedOver = (record: object): [name: string, read: () => unknown][] =>
  ownEntries(record).map(({ key, raw, get }) => [key, get ?? (() => raw)]);

/** A plain object's own fields: each datum, or the getter that reads it; one set to `undefined`, none. */
function ownEntries(record: object): (HostEntry & { key: string })[] {
  const entries: (HostEntry & { key: string })[] = [];
  for (const key of Object.keys(record)) {
    const property = Object.getOwnPropertyDescriptor(record, key);
    if (property?.get) entries.push({ key, get: property.get.bind(record) });
    else if (property?.value !== undefined) entries.push({ key, raw: property.value });
  }
  return entries;
}

/** A host's answer, read when something first asks for it. */
export function hostAnswerBinding(
  key: string,
  read: () => unknown,
  scope: Scope,
  extra: Partial<Binding> = {},
): Binding {
  const written = { expr: HOST_EXPRESSION, scope, span: HOST_EXPRESSION.span };
  const path = extra.path ?? [key];
  return { state: "pending", key, hostGetter: read, ...written, chain: [writtenOperand(written, path)], ...extra };
}

/** The path of an oracle's answer: `$name` (SPEC §12.2). */
export const oracleStep = (name: string): Path => [declarationStep("$", name)];

/** A quantity a host builds, its number read as host data's is: `quantity(90, "km/h")` exact, `quantity(1.5, "h")` a float; ⊥ holding why for a number with no treadle meaning or past the number budget, or a unit that is no unit's spelling (SPEC §12.6). */
export function quantity(value: number | bigint, unit: string): Value {
  return quantityOf(fromHost(value), unit);
}

/** `number` in the unit `unit` spells, as `quantity` builds it: ⊥ where `number` is, or where `unit` is no unit's spelling. */
export function quantityOf(number: Value, unit: string): Value {
  if (number.kind !== "number") return number;
  const terms = parseUnit(unit);
  if (!terms) return refusedByHost(new Refusal(noUnitSpelling(unit), "unknown-unit"));
  return madeByTreadle(quantityValue(number, terms));
}

/** `value`, a quantity, in the unit `unit` spells, as `evaluation` sizes its units: exact where its number and the sizes are; none where it is no quantity, `unit` no unit of its dimension, or it has no value there (SPEC §6.2). */
export function inUnit(evaluation: Evaluation, value: Value, unit: string): Value | undefined {
  const terms = parseUnit(unit);
  if (value.kind !== "quantity" || !terms) return undefined;
  const { units } = evaluation.declarations;
  const from = dimensionOf(unitTerms(value), units);
  const to = dimensionOf(terms, units);
  if (typeof from === "string" || typeof to === "string" || !sameDimension(from, to)) return undefined;
  const number = convert(value, terms, units, new Budget());
  return isConversionFailure(number) ? undefined : madeByTreadle(quantityValue(number, terms));
}

const noUnitSpelling = (unit: string): string =>
  `${quoted(unit)} is no unit's spelling — write it as a quantity does, as \`km/h\` or \`m/s²\``;

/** Each value a host builds, by `fromHost`, `exact`, `quantity`, `instant` or `color`, and for a ⊥ why: read by a load or a run, what it refuses is said where it is read, named by its path there (SPEC §12.6). */
const MADE_BY_HOST = new WeakMap<Value, Refusal | undefined>();

/** ⊥ holding why a host's datum at `path` has no value, named by that path, as treadle made it. */
function refusedByHost(refusal: Refusal, path: Path = []): Value {
  const refused = madeByTreadle({
    kind: "bottom",
    error: {
      code: refusal.code,
      path: pathText(path, { whole: true }),
      message: `${pathPrefix(path)}${refusal.reason}`,
      span: noPlace(),
    },
  });
  MADE_BY_HOST.set(refused, refusal);
  return refused;
}

/** An exact number a host builds, `numerator/denominator` in lowest terms; ⊥ holding why for a zero denominator, or past the number budget (SPEC §12.6). */
export function exact(numerator: bigint, denominator: bigint): Value {
  if (denominator === 0n) return refusedByHost(new Refusal(DIVISION_BY_ZERO, "out-of-range"));
  return fromHost(madeByTreadle(rationalValue(numerator, denominator)));
}

/** An instant a host builds, from its POSIX milliseconds: ⊥ holding why where they are no whole number within treadle's instants (SPEC §8.3, §12.6). */
export const instant = (ms: number): Value => fromHost(madeByTreadle(instantValue(ms)));

/** A colour a host builds, from text a colour's payload may be, `#f28c00`: ⊥ holding why where it is none (SPEC §8.4, §12.6). */
export function color(text: string): Value {
  const hex = canonicalColor(text);
  if (hex) return fromHost(madeByTreadle(taggedValue("color", hex)));
  return refusedByHost(new Refusal(`the host's text ${stringText(text)} is not a colour — ${COLOR_HINT}`));
}

/** A value of a host's own tag a host builds, from the tag and the canonical text its parser gives: ⊥ holding why where no host's tag has that name (SPEC §8.1, §12.6). */
export function tagged(tag: string, text: string): Value {
  if (isHostTagName(tag)) return fromHost(madeByTreadle(taggedValue(tag, text)));
  return refusedByHost(new Refusal(`${stringText(tag)} cannot be a host's tag — ${HOST_TAG_RULE}`));
}

/** A host's JavaScript number (SPEC §12.6): a whole one exact, unless its contract admits a float and no exact number. */
function hostNumber(raw: number): NumberValue {
  if (!Number.isInteger(raw)) return floatValue(raw);
  return {
    kind: "number",
    value: raw === 0 ? 0 : raw,
    exact: { numerator: BigInt(raw), denominator: 1n },
    fromHostNumber: true,
  };
}

export interface FromHostOptions {
  /** What the data's nesting and its exact numbers spend; by default the default budgets (SPEC §11). */
  readonly budgets?: Partial<Budgets>;
}

/** Host data as treadle reads it within `budgets`: scalars, arrays as lists, maps and objects as structs; where it has no value, ⊥ holding why (SPEC §12.6). */
export function fromHost(data: unknown, { budgets }: FromHostOptions = {}): Value {
  const budget = new Budget(budgets);
  let refused: Refusal | undefined;
  const value = hostValue(data, {
    budget,
    apart: true,
    onRefusal: (refusal) => {
      refused ??= refusal;
    },
  });
  if (value.kind !== "bottom") return value;
  const { exhaustion } = budget;
  const why = exhaustion ? new Refusal(exhaustion.message, exhaustion.code) : refused;
  return why ? refusedByHost(why) : madeByTreadle(BOTTOM);
}

/** Why the host's datum has no treadle value, said where the document reads it (SPEC §12.6). */
export class Refusal {
  constructor(
    readonly reason: string,
    readonly code: ErrorCode = "type-mismatch",
  ) {}
}

/** How a load or a run reads host data; read apart from any load, under the default budgets, with any unit. */
export interface HostReading {
  /** What the data's nesting and its exact numbers spend (SPEC §11). */
  readonly budget?: Budget;
  /** Where the datum is: a field or an item refused in it is named by its path from here. */
  readonly path?: Path;
  /** What a unit name means to the load: a declaration, one in error, or none (SPEC §6.2). */
  readonly unitOf?: (name: string) => UnitDeclaration | ValueOf<"bottom"> | undefined;
  /** Reads a refused item when the document reads it; without it the item is ⊥. */
  readonly force?: (item: Binding) => Value;
  /** Read apart from any load, as `fromHost` reads: a field or an item refused in it is a ⊥ holding why, named by its path. */
  readonly apart?: boolean;
  /** Hears why the datum itself is refused; a field or an item refused in it is said where it is read. */
  readonly onRefusal?: (refusal: Refusal) => void;
  /** Hears of each field or item in it read only when the document reads it: a getter's, or one refused. */
  readonly deferred?: (binding: Binding) => void;
  /** Data the host handed over at load, whose functions are constants (SPEC §10.2): each is told to `keep`. */
  readonly constant?: { keep: (host: HostFunction) => void };
  /** The datum is a field's, whose name the host can leave out. */
  readonly field?: boolean;
}

/** A host value with no treadle meaning, as a message names it: a set by its kind, anything else by its class. */
const hostKind = (raw: object): string =>
  raw instanceof Set ? "a set" : withArticle(raw.constructor?.name || "object");

/** Host data as treadle reads it: a `Date` an instant, a bigint or a whole number exact; what has no meaning is ⊥. */
export function hostValue(data: unknown, reading: HostReading = {}): Value {
  return new HostReader(reading).read(data);
}

/** A host container's entry: a struct's field or a list's item, its datum given or read by its getter. */
interface HostEntry {
  key: string | number;
  raw?: unknown;
  get?: () => unknown;
}

/** A container opened for reading: its value, filled as its entries are read. */
interface Opened {
  value: ValueOf<"list"> | ValueOf<"struct">;
  entries: readonly HostEntry[];
}

/** A container being read, on the path of what it holds. */
interface Frame extends Opened {
  raw: object;
  /** Its key in the container that holds it; none for the datum read. */
  key?: string | number;
  level: number;
  next: number;
}

/** Reads host data with a worklist, however deep, spending a level of `depth` for each container (SPEC §11). */
class HostReader {
  private readonly budget: Budget;
  private readonly frames: Frame[] = [];
  private readonly onPath = new Set<object>();
  /** Each container read, by identity: one the data reaches twice is one value (SPEC §11, §12.6). */
  private readonly containers = new Map<object, Value>();

  constructor(private readonly reading: HostReading) {
    this.budget = reading.budget ?? new Budget();
  }

  read(data: unknown): Value {
    const root = this.entered(data, { level: 1, field: this.reading.field === true });
    if (root instanceof Refusal) return this.refused(root);
    while (this.frames.length && !this.budget.exhausted) {
      const frame = this.frames.at(-1)!;
      const entry = frame.entries[frame.next++];
      if (entry) {
        this.place(frame, entry);
      } else {
        this.frames.pop();
        this.onPath.delete(frame.raw);
      }
    }
    return this.budget.exhausted ? BOTTOM : root;
  }

  /** A refused datum: ⊥, its refusal said to the reading, or the budget it exhausts. */
  private refused(refusal: Refusal): Value {
    if (isBudgetCode(refusal.code)) this.budget.exhaust(refusal.code, refusal.reason);
    else this.reading.onRefusal?.(refusal);
    return BOTTOM;
  }

  /** `entry` of the container read last, whose frame is on top. */
  private place(frame: Frame, entry: HostEntry): void {
    const { value } = frame;
    const level = frame.level + 1;
    if (value.kind === "list") {
      const item = this.entered(entry.raw, { key: entry.key, level, field: false });
      value.items.push(item instanceof Refusal ? this.refusedItem(item, this.pathTo(entry)) : item);
      return;
    }
    const key = String(entry.key);
    const scope: Scope = { fields: value.fields };
    if (entry.get) {
      value.fields.set(key, this.deferred(key, entry.get, scope, this.pathTo(entry)));
      return;
    }
    const read = this.entered(entry.raw, { key: entry.key, level, field: true });
    value.fields.set(
      key,
      read instanceof Refusal
        ? this.refusedField(key, read, scope, this.pathTo(entry))
        : readyBinding(read, scope, key),
    );
  }

  /** The path of `entry` of the container read last: made only where it is named, so a deep datum keeps no path per level. */
  private pathTo(entry: HostEntry): Path {
    return [
      ...(this.reading.path ?? []),
      ...this.frames.flatMap(({ key }) => (key === undefined ? [] : [key])),
      entry.key,
    ];
  }

  /** A refused field, said where the document reads it; read apart from any load, a ⊥ that holds why (SPEC §12.6). */
  private refusedField(key: string, refusal: Refusal, scope: Scope, path: Path): Binding {
    if (this.reading.apart) return readyBinding(this.holding(refusal, path), scope, key);
    return this.deferred(key, () => refusal, scope, path);
  }

  /** A refused item, said where the document reads it; read apart from any load, a ⊥ that holds why (SPEC §7.4, §12.6). */
  private refusedItem(refusal: Refusal, path: Path): Value {
    const { force, apart } = this.reading;
    if (apart) return this.holding(refusal, path);
    if (!force) return BOTTOM;
    const item = this.deferred(String(path.at(-1)), () => refusal, { fields: new Map() }, path);
    return { kind: "deferred", get: () => force(item), item };
  }

  /** ⊥ holding why a part of the data at `path` has no value, named by its path; or the budget it exhausts (SPEC §11, §12.6). */
  private holding(refusal: Refusal, path: Path): Value {
    return isBudgetCode(refusal.code) ? this.refused(refusal) : refusedByHost(refusal, path);
  }

  /** A field or an item read when the document reads it. */
  private deferred(key: string, read: () => unknown, scope: Scope, path: Path): Binding {
    const binding = hostAnswerBinding(key, read, scope, {
      path,
      ...(this.reading.constant ? { hostConstant: true } : {}),
    });
    this.reading.deferred?.(binding);
    return binding;
  }

  /** `raw` read: a value, a container whose entries are still to read, or why it has no value. */
  private entered(
    raw: unknown,
    { key, level, field }: { key?: string | number; level: number; field: boolean },
  ): Value | Refusal {
    if (!holdsData(raw)) return this.datum(raw, { field });
    if (this.onPath.has(raw)) return new Refusal("the host's answer contains itself");
    const read = this.containers.get(raw);
    if (read) return read;
    const opened = openedOf(raw);
    if (opened instanceof Refusal) return opened;
    if (!this.budget.allowsDepth(level)) return BOTTOM;
    this.frames.push({ ...opened, raw, ...(key === undefined ? {} : { key }), level, next: 0 });
    this.onPath.add(raw);
    const value = this.made(opened.value);
    this.containers.set(raw, value);
    if (this.reading.apart) MADE_BY_HOST.set(value, undefined);
    return value;
  }

  /** A datum that holds no other: a scalar, an instant, a function, or a value treadle made. */
  private datum(raw: unknown, { field }: { field: boolean }): Value | Refusal {
    if (raw === null) return this.made({ kind: "null" });
    if (raw instanceof Refusal) return raw;
    if (isValue(raw)) return this.handedBack(raw);
    if (raw instanceof Date) return this.handedBack(instantValue(raw.getTime()));
    switch (typeof raw) {
      case "number":
        return Number.isFinite(raw) ? this.withinNumberBits(hostNumber(raw)) : notFinite(String(raw));
      case "bigint":
        return this.withinNumberBits(integerValue(raw));
      case "boolean":
        return this.made({ kind: "boolean", value: raw });
      case "string":
        if (LONE_SURROGATE.test(raw)) {
          return new Refusal("the host's string holds a lone surrogate, which no treadle text can write");
        }
        return this.made({ kind: "string", value: raw });
      case "undefined":
        return new Refusal(`the host's answer is undefined${field ? " — leave the name out instead" : ""}`);
      case "function":
        this.reading.constant?.keep(raw as HostFunction);
        return this.made(hostFunction(raw as HostFunction));
      default:
        return new Refusal(`the host's answer, a ${typeof raw}, has no treadle meaning`);
    }
  }

  /** `value`, marked as treadle's where the host gets it, read apart from any load: the host may hand it back (SPEC §12.6). */
  private made<T extends Value>(value: T): T {
    return this.reading.apart ? madeByTreadle(value) : value;
  }

  /** A value a host built or a load gave, read as it is but for what this load holds it to. */
  private handedBack(raw: Value): Value | Refusal {
    // A ⊥ the host built is refused for its reason where it is read; one another load or run gave was said there (SPEC §11, §12.6).
    if (raw.kind === "bottom") return MADE_BY_HOST.get(raw) ?? raw;
    if (raw.kind === "instant") {
      if (!Number.isInteger(raw.ms)) {
        return new Refusal(`the host's instant, ${raw.ms} ms, is not a whole number of milliseconds`);
      }
      if (!holdsInstant(raw.ms)) {
        return new Refusal(
          `the host's instant, ${raw.ms} ms, is past the instants treadle holds, ${INSTANT_RANGE_TEXT}`,
          "out-of-range",
        );
      }
      return this.made(raw);
    }
    if (raw.kind !== "number" && raw.kind !== "quantity") return raw;
    // An exact number past a double is held to the number budget instead (SPEC §11).
    if (!raw.exact && !Number.isFinite(raw.value)) return notFinite(String(raw.value));
    return (raw.kind === "quantity" && this.unitRefused(raw)) || this.withinNumberBits(raw);
  }

  /** An exact number, held to `numberBits` as one a document writes is (SPEC §11, §12.6). */
  private withinNumberBits<T extends ValueOf<"number" | "quantity">>(number: T): T | Refusal {
    const { exact } = number;
    const most = this.budget.budgets.numberBits;
    if (!exact || (bitLength(exact.numerator) <= most && bitLength(exact.denominator) <= most)) {
      return this.made(number);
    }
    return new Refusal(
      `the host's number ${valueText(number)} is past the number budget of ${grouped(most)} bits`,
      "budget-number-bits",
    );
  }

  /** Why a quantity's unit is no unit of the load's, or ⊥ where its unit is in error (SPEC §6.2). */
  private unitRefused(quantity: ValueOf<"quantity">): Refusal | Value | undefined {
    const { unitOf } = this.reading;
    if (!unitOf) return undefined;
    const terms = quantity.terms ?? parseUnit(quantity.unit);
    if (!terms) return new Refusal(noUnitSpelling(quantity.unit), "unknown-unit");
    for (const { name } of terms) {
      const unit = unitOf(name);
      if (unit?.kind === "bottom") return unit;
      if (!unit) return new Refusal(unknownUnitMessage(name), "unknown-unit");
    }
    return undefined;
  }
}

/** Whether a refusal is a budget's, which stops the load or the run that reads it (SPEC §11). */
const isBudgetCode = (code: ErrorCode): boolean => code.startsWith("budget-");

/** A string that holds a surrogate unpaired. */
const LONE_SURROGATE = /\p{Surrogate}/u;

const notFinite = (text: string): Refusal =>
  new Refusal(`the host's answer ${text} is not finite, and treadle has no infinity or NaN`);

/** Whether `raw` is a container read entry by entry: host data, or a container a host built. */
function holdsData(raw: unknown): raw is object {
  if (raw === null || typeof raw !== "object" || raw instanceof Date || raw instanceof Refusal) return false;
  return !isValue(raw) || ((raw.kind === "struct" || raw.kind === "list") && MADE_BY_HOST.has(raw));
}

/** A host container's entries: an array's items, a map's fields in its order, a plain object's own fields; a container a host built, its own. */
function openedOf(raw: object): Opened | Refusal {
  if (isValue(raw)) return openedMade(raw);
  if (Array.isArray(raw)) {
    return { value: { kind: "list", items: [] }, entries: Array.from(raw, (item, key) => ({ key, raw: item })) };
  }
  const struct = (entries: HostEntry[]): Opened => ({
    value: { kind: "struct", fields: new Map(), role: "claim" },
    entries,
  });
  if (raw instanceof Map) {
    const entries: HostEntry[] = [];
    for (const [key, item] of raw) {
      if (typeof key !== "string") return new Refusal("the host's answer, a Map, holds a key that is not a string");
      if (item !== undefined) entries.push({ key, raw: item });
    }
    return struct(entries);
  }
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) {
    return new Refusal(`the host's answer, ${hostKind(raw)}, has no treadle meaning`);
  }
  return struct(ownEntries(raw));
}

/** A container a host built, its entries as `fromHost` read them: each item, and each field's value or getter. */
function openedMade(made: Value): Opened {
  if (made.kind === "list") {
    return { value: { kind: "list", items: [] }, entries: made.items.map((raw, key) => ({ key, raw })) };
  }
  const fields = isKeyed(made) ? [...made.fields] : [];
  return {
    value: { kind: "struct", fields: new Map(), role: "claim" },
    entries: fields.map(([key, binding]) =>
      binding.hostGetter ? { key, get: binding.hostGetter } : { key, raw: binding.value },
    ),
  };
}

/** A host's function, taking as many arguments as it declares until a contract says how many. */
function hostFunction(host: HostFunction): ValueOf<"function"> {
  return {
    kind: "function",
    name: host.name,
    parameters: Array.from({ length: host.length }, (_, i) => `argument${i + 1}`),
    host,
  };
}

/** A treadle value a host built or a load gave, as opposed to plain data with a field called `kind` (SPEC §12.6). */
const isValue = (raw: unknown): raw is Value => raw !== null && typeof raw === "object" && isMadeByTreadle(raw);
