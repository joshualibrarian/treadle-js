import { ownEntry } from "./collections.ts";
import { type ExactNumber, toExact } from "./exact-number.ts";
import { clipped, quoted, resemblance } from "./message-text.ts";
import { numberValueOf } from "./numbers.ts";
import type { Ratio } from "./ratio.ts";
import { singleUnitName, type UnitTerm, unitTerms, unitText } from "./unit-text.ts";
import type { NumberValue, QuantityValue } from "./value.ts";

/** Each base measure to its power; `{}` is dimensionless. */
export type Dimension = Readonly<Record<string, number>>;

/** How a unit counts (SPEC §6.2): an amount, a point from a zero of its own, or a level of tenfolds of its size. */
export type UnitKind = "linear" | "offset" | "logarithmic";

/** A unit as its measure declares it, sized in the bases of the measures it is made of (SPEC §6.2). */
export type UnitDeclaration = {
  readonly measure: string;
  /** How many of its measure's base units one is: an offset unit's step, a logarithmic unit's reference. */
  readonly size: number;
  readonly exactSize?: Ratio;
  /** @internal A float size at its exact binary value, which may be past what a double holds (SPEC §6.2). */
  readonly floatSize?: Ratio;
  /** A derived measure's unit only. */
  readonly dimension?: Dimension;
} & (
  | { readonly kind: "linear" }
  | {
      readonly kind: "offset";
      /** Where its scale's zero lies, in the base. */
      readonly zero: NumberValue;
    }
  | {
      readonly kind: "logarithmic";
      /** A level `L` is `size × 10^(L / decade.number)`, the decade a gain such as `10dB`. */
      readonly decade: { readonly number: NumberValue; readonly unit: readonly UnitTerm[] };
    }
);

type Draft<Declared> = { -readonly [Key in keyof Declared]: Declared[Key] };

/** A unit's declaration as a load fills it in. */
export type UnitDraft = Draft<UnitDeclaration>;

export type OffsetUnit = Extract<UnitDeclaration, { kind: "offset" }>;
export type LogarithmicUnit = Extract<UnitDeclaration, { kind: "logarithmic" }>;

export type DeclaredUnits = Record<string, UnitDeclaration> | undefined;

function unitDimension(unit: UnitDeclaration): Dimension {
  return unit.dimension ?? { [unit.measure]: 1 };
}

/** The dimension of a unit, or the first name in it no measure declares. */
export function dimensionOf(parts: readonly UnitTerm[], units: DeclaredUnits): Dimension | string {
  const powers = new Map<string, number>();
  for (const part of parts) {
    const unit = ownEntry(units, part.name);
    if (!unit) return part.name;
    for (const [measure, power] of Object.entries(unitDimension(unit))) {
      const total = (powers.get(measure) ?? 0) + power * part.power;
      if (total === 0) powers.delete(measure);
      else powers.set(measure, total);
    }
  }
  return Object.fromEntries(powers);
}

export function sameDimension(a: Dimension, b: Dimension): boolean {
  const measures = Object.keys(a);
  return (
    measures.length === Object.keys(b).length &&
    measures.every((measure) => Object.hasOwn(b, measure) && b[measure] === a[measure])
  );
}

export function dimensionText(dimension: Dimension): string {
  const parts = Object.entries(dimension).map(([name, power]) => ({ name, power }));
  return parts.length ? unitText(parts) : "dimensionless";
}

export function unitSize(unit: UnitDeclaration): NumberValue {
  return numberValueOf({ value: unit.size, exact: unit.exactSize });
}

/** A unit's size exactly, a float's at its exact binary value, past a double too (SPEC §6.2). */
export function exactUnitSize(unit: UnitDeclaration): ExactNumber {
  return unit.floatSize ? { ...unit.floatSize, fromFloat: true } : declared(unitSize(unit));
}

/** A declared number is finite, so it always has an exact value. */
export function declared(number: NumberValue): ExactNumber {
  return toExact(number)!;
}

function singleUnit(parts: readonly UnitTerm[], units: DeclaredUnits): UnitDeclaration | undefined {
  const name = singleUnitName(parts);
  return name === undefined ? undefined : ownEntry(units, name);
}

/** The unit of a quantity written in one offset unit, a point's (SPEC §6.2). */
export function offsetUnitIn(parts: readonly UnitTerm[], units: DeclaredUnits): OffsetUnit | undefined {
  const unit = singleUnit(parts, units);
  return unit?.kind === "offset" ? unit : undefined;
}

/** The unit of a quantity written in one logarithmic unit, a level's (SPEC §6.2). */
export function logarithmicUnitIn(parts: readonly UnitTerm[], units: DeclaredUnits): LogarithmicUnit | undefined {
  const unit = singleUnit(parts, units);
  return unit?.kind === "logarithmic" ? unit : undefined;
}

export function offsetUnitOf(quantity: QuantityValue, units: DeclaredUnits): OffsetUnit | undefined {
  return offsetUnitIn(unitTerms(quantity), units);
}

export function logarithmicUnitOf(quantity: QuantityValue, units: DeclaredUnits): LogarithmicUnit | undefined {
  return logarithmicUnitIn(unitTerms(quantity), units);
}

/** Whether a quantity is a point on a scale or a level (SPEC §6.2); undefined for an amount. */
export function pointOrLevel(quantity: QuantityValue, units: DeclaredUnits): "point" | "level" | undefined {
  if (offsetUnitOf(quantity, units)) return "point";
  return logarithmicUnitOf(quantity, units) ? "level" : undefined;
}

/** A number in `unit`, as a quantity. */
export function quantityValue(number: NumberValue, unit: string | readonly UnitTerm[]): QuantityValue {
  const text = typeof unit === "string" ? unit : unitText(unit);
  const quantity: QuantityValue = number.exact
    ? { kind: "quantity", value: number.value, exact: number.exact, unit: text }
    : { kind: "quantity", value: number.value, unit: text };
  if (typeof unit !== "string" && singleUnitName(unit) === undefined) quantity.terms = unit;
  return quantity;
}

/** The first unit of a measure that is its base. */
export function baseUnitOf(units: DeclaredUnits, measure: string): string | undefined {
  for (const [name, unit] of Object.entries(units ?? {})) if (unit.measure === measure && isBaseUnit(unit)) return name;
  return undefined;
}

/** Whether a unit can be its measure's base: exactly 1, neither offset, logarithmic nor derived. */
export const isBaseUnit = (unit: UnitDeclaration): boolean =>
  unit.kind === "linear" && !unit.dimension && unit.exactSize?.numerator === 1n && unit.exactSize.denominator === 1n;

/** Each measure's dimension, kept for the units a load has sized whole. */
const MEASURE_DIMENSIONS = new WeakMap<object, ReadonlyMap<string, Dimension>>();

/** The dimension `measure` measures: its units', or its own where it declares none (SPEC §6.2). */
export function measureDimension(units: DeclaredUnits, measure: string): Dimension {
  const kept = units && MEASURE_DIMENSIONS.get(units);
  if (kept) return kept.get(measure) ?? { [measure]: 1 };
  for (const unit of Object.values(units ?? {})) if (unit.measure === measure) return unitDimension(unit);
  return { [measure]: 1 };
}

/** Keeps the dimension of each of `measures` for `units`, which are sized whole and change no more. */
export function keepMeasureDimensions(units: NonNullable<DeclaredUnits>, measures: readonly string[]): void {
  const dimensions = new Map<string, Dimension>();
  for (const unit of Object.values(units)) {
    if (!dimensions.has(unit.measure)) dimensions.set(unit.measure, unitDimension(unit));
  }
  for (const measure of measures) if (!dimensions.has(measure)) dimensions.set(measure, { [measure]: 1 });
  MEASURE_DIMENSIONS.set(units, dimensions);
}

/** Two quantities' dimensions: one they share, two that differ, or a unit in either that no measure declares. */
export type DimensionMatch =
  | { kind: "same"; dimension: Dimension }
  | { kind: "different"; dimensions: readonly [Dimension, Dimension] }
  | { kind: "unknown-unit"; unit: string };

export function commonDimension(a: QuantityValue, b: QuantityValue, units: DeclaredUnits): DimensionMatch {
  const dimensionA = dimensionOf(unitTerms(a), units);
  if (typeof dimensionA === "string") return { kind: "unknown-unit", unit: dimensionA };
  const dimensionB = dimensionOf(unitTerms(b), units);
  if (typeof dimensionB === "string") return { kind: "unknown-unit", unit: dimensionB };
  return sameDimension(dimensionA, dimensionB)
    ? { kind: "same", dimension: dimensionA }
    : { kind: "different", dimensions: [dimensionA, dimensionB] };
}

/** `1h measures duration, and 1m length`: two things, each with the dimension it measures. */
export function dimensionsMessage(a: string, [first, second]: readonly [Dimension, Dimension], b: string): string {
  return `${a} measures ${dimensionText(first)}, and ${b} ${dimensionText(second)}`;
}

/** What is wrong with a unit no measure declares, and what to do, apart. */
export function unknownUnit(name: string): { wrong: string; hint: string } {
  return { wrong: `no measure declares ${quoted(name)}`, hint: unknownUnitHint(name) };
}

/** How to put an unknown unit right: an operator the position made a unit's is the likely slip, then a lookalike, then a missing declaration (SPEC §2.5). */
function unknownUnitHint(name: string): string {
  const operator = OPERATOR_CHARACTERS.has(name[0]!) ? name[0] : undefined;
  if (operator !== undefined) {
    const bracketed = operator === "^" ? "^(-3)" : `${operator} (-3)`;
    return ` — after a number, an operator with no operand after it is part of the unit: bracket a negative operand, as in ${quoted(bracketed)}`;
  }
  return resemblance(name) || ` — add ${quoted(`${clipped(name)}: …`)} to a measure`;
}

const OPERATOR_CHARACTERS: ReadonlySet<string> = new Set([..."+-*/%^<>=!&|?:"]);

export function unknownUnitMessage(name: string): string {
  const { wrong, hint } = unknownUnit(name);
  return `${wrong}${hint}`;
}

/** `1m has a unit and 2 has none`: a quantity beside a number, each as a message names it. */
export function unitlessMessage(withUnit: string, without: string): string {
  return `${withUnit} has a unit and ${without} has none`;
}

/** For a host: `{ km: 1, h: -1 }`. */
export function unitPowers(quantity: QuantityValue): Record<string, number> {
  const powers = new Map<string, number>();
  for (const part of unitTerms(quantity)) powers.set(part.name, (powers.get(part.name) ?? 0) + part.power);
  return Object.fromEntries(powers);
}
