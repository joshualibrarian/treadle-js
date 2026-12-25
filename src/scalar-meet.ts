import type { NumberBudget } from "./budgets.ts";
import { ownEntry } from "./collections.ts";
import {
  type ConversionFailure,
  compareQuantities,
  isConversionFailure,
  judgedOrder,
  type OrderRefusals,
  oneDimension,
  sameQuantity,
  unordered,
} from "./conversion.ts";
import type { ErrorCode } from "./errors.ts";
import { facetKeys } from "./facets.ts";
import { isUnfilled, type Path } from "./fields.ts";
import { passes } from "./key-rules.ts";
import type { Meet } from "./meet.ts";
import { codePointName, listed, MOST_KEYS, quoted, stringText, withArticle } from "./message-text.ts";
import { isExact, isFloat, isInteger, numbersEqual, numberValueOf, sameExactness } from "./numbers.ts";
import type { Clash } from "./placement.ts";
import { unitTerms } from "./unit-text.ts";
import {
  commonDimension,
  type Dimension,
  dimensionOf,
  dimensionsMessage,
  measureDimension,
  sameDimension,
  type UnitDeclaration,
  unitlessMessage,
  unknownUnit,
} from "./units.ts";
import {
  BOTTOM,
  isConstraint,
  isKeyed,
  isShape,
  type QuantityValue,
  roleOf,
  SCALAR_KINDS,
  sameScalar,
  type TypeName,
  type Value,
  type ValueOf,
} from "./value.ts";
import { valueText } from "./value-text.ts";

/** Constraints and scalars: a value checked against its constraint, two constraints narrowed (SPEC §3.3, §5.3). */
export class ScalarMeet {
  constructor(private readonly meet: Meet) {}

  /** A conjunction's parts met with `other` in turn; a range or a type narrows the part of its kind (SPEC §3.3). */
  meetConjunction(parts: readonly Value[], other: Value, path: Path): Value {
    let out = other;
    for (const part of parts) {
      const index =
        out.kind === "conjunction" && (part.kind === "range" || part.kind === "type")
          ? out.parts.findIndex((there) => there.kind === part.kind)
          : -1;
      const there = out.kind === "conjunction" ? out.parts[index] : undefined;
      if (out.kind === "conjunction" && there !== undefined) {
        const narrowed = this.meet.meetAt(part, there, path);
        if (narrowed.kind === "bottom") return BOTTOM;
        out = { kind: "conjunction", parts: out.parts.map((kept, at) => (at === index ? narrowed : kept)) };
        continue;
      }
      out = this.meet.meetAt(part, out, path);
      if (out.kind === "bottom") return BOTTOM;
    }
    return out;
  }

  /** A pattern meets text it matches, `#string`, and itself (SPEC §8.2). */
  meetPattern(pattern: ValueOf<"pattern">, other: Value, path: Path): Value {
    if (other.kind === "pattern") {
      if (pattern.datum === true || other.datum === true) {
        const [data, otherData] = [
          { ...pattern, datum: true },
          { ...other, datum: true },
        ];
        return pattern.pattern.source === other.pattern.source ? data : this.scalarConflict(data, otherData, path);
      }
      return pattern.pattern.source === other.pattern.source
        ? pattern
        : { kind: "conjunction", parts: this.meet.swapped ? [other, pattern] : [pattern, other] };
    }
    const asValue: Clash = { first: pattern, second: other, valueJudged: true, note: "the pattern" };
    if (other.kind === "string") {
      const hit = pattern.pattern.test(other.value, this.meet.budget);
      if (hit === undefined) return BOTTOM;
      return hit
        ? other
        : this.meet.fail(
            "pattern-mismatch",
            path,
            () => `${valueText(other)} does not match ${valueText(pattern)}`,
            asValue,
          );
    }
    if (other.kind === "type" && other.name === "string") return pattern;
    if (other.kind === "type" && other.name === "pattern") return { ...pattern, datum: true };
    if (isConstraint(other)) {
      return this.shareNoValue("type-mismatch", pattern, other, path);
    }
    return this.meet.fail("type-mismatch", path, () => `${valueText(other)} is not a #string`, asValue);
  }

  /** An axis's keys admit its keys, a measure's any of its dimension, and meet the same axis's keys (SPEC §6.1). */
  meetKeys(keys: ValueOf<"keys">, other: Value, path: Path): Value {
    if (other.kind === "keys" && this.sameKeys(keys.axis, other.axis)) return keys;
    if (other.kind === "key" && this.admitsKey(keys.axis, other)) return other;
    if (isConstraint(other)) return this.shareNoValue("type-mismatch", keys, other, path);
    const named = quoted(`~${keys.axis}`);
    return this.meet.fail("type-mismatch", path, () => `${valueText(other)} is no key of ${named}`, {
      first: keys,
      second: other,
      valueJudged: true,
      note: "the keys",
    });
  }

  /** Whether two axes have one set of keys: the same axis, or measures of one dimension. */
  private sameKeys(a: string, b: string): boolean {
    if (a === b) return true;
    const { units, facets } = this.meet.declarations;
    if (ownEntry(facets, a) !== undefined || ownEntry(facets, b) !== undefined) return false;
    return sameDimension(measureDimension(units, a), measureDimension(units, b));
  }

  /** Whether `key` is a key of `axis`: a facet's own, or a unit of a measure's dimension. */
  private admitsKey(axis: string, key: ValueOf<"key">): boolean {
    if (!key.terms) return key.axis === axis;
    const { units, facets } = this.meet.declarations;
    if (ownEntry(facets, axis) !== undefined) return false;
    const dimension = dimensionOf(key.terms, units);
    return typeof dimension !== "string" && sameDimension(dimension, measureDimension(units, axis));
  }

  /** A measure meets a quantity, a range of quantities, and a measure of its dimension (SPEC §6.2). */
  meetMeasure(measure: ValueOf<"measure">, other: Value, path: Path): Value {
    const units = this.meet.declarations.units;
    const wanted = measureDimension(units, measure.name);
    const named = quoted(`~${measure.name}`);
    if (other.kind === "measure") {
      if (measure.name === other.name) return measure;
      const theirs = measureDimension(units, other.name);
      if (sameDimension(wanted, theirs)) return measure;
      const constraints = constraintClash(measure, other);
      return this.differentDimensions(constraints, [wanted, theirs], path);
    }
    const asValue: Clash = { first: measure, second: other, valueJudged: true, note: "the measure" };
    if (other.kind === "quantity") {
      const dimension = this.dimensionOrFail(other, path);
      if (!dimension) return BOTTOM;
      if (sameDimension(dimension, wanted)) return other;
      return this.meet.fail(
        "unit-mismatch",
        path,
        () => dimensionsMessage(valueText(other), [dimension, wanted], named),
        asValue,
      );
    }
    const bound = other.kind === "range" ? quantityBoundOf(other) : undefined;
    if (bound) {
      const dimension = this.dimensionOrFail(bound, path);
      if (!dimension) return BOTTOM;
      if (sameDimension(dimension, wanted)) {
        return { kind: "conjunction", parts: this.meet.swapped ? [other, measure] : [measure, other] };
      }
      const constraints = constraintClash(measure, other);
      return this.differentDimensions(constraints, [wanted, dimension], path);
    }
    if (isConstraint(other)) {
      return this.shareNoValue("unit-mismatch", measure, other, path);
    }
    return this.meet.fail("unit-mismatch", path, () => `${valueText(other)} is not a quantity of ${named}`, asValue);
  }

  /** A type meets a value of its type, a range of its kind, and a type that shares values with it (SPEC §5.1). */
  meetType(type: ValueOf<"type">, other: Value, path: Path): Value {
    if (other.kind === "type") {
      if (type.name === other.name) return type;
      if (type.name === "rational" && other.name === "int") return other;
      if (other.name === "rational" && type.name === "int") return type;
      return this.shareNoValue("type-mismatch", type, other, path);
    }
    if (other.kind === "range") {
      const kind = rangeKind(other);
      const numbers = NUMBER_TYPES.has(type.name);
      if ((kind === "number" && numbers) || (kind === "instant" && type.name === "instant")) {
        return { kind: "conjunction", parts: this.meet.swapped ? [other, type] : [type, other] };
      }
      // A range of quantities and a type of numbers differ by a unit, and any other two by their kinds (SPEC §3.3).
      return this.shareNoValue(kind === "quantity" && numbers ? "unit-mismatch" : "type-mismatch", type, other, path);
    }
    const holds =
      (type.name === "string" && other.kind === "string") ||
      (type.name === "instant" && other.kind === "instant") ||
      (type.name === "function" && other.kind === "function") ||
      (other.kind === "tagged" && type.name === other.tag) ||
      (type.name === "int" && other.kind === "number" && isInteger(other)) ||
      (type.name === "rational" && other.kind === "number" && isExact(other)) ||
      (type.name === "float" && other.kind === "number" && isFloat(other));
    if (holds) return other;
    return this.meet.fail("type-mismatch", path, () => `${valueText(other)} is not ${withArticle(valueText(type))}`, {
      first: type,
      second: other,
      valueJudged: true,
      note: "the type",
    });
  }

  /** `other`, which a range of `kind`, `range` as a message names it, does not run between: a unit apart, or of another kind (SPEC §5.3). */
  private outsideKind(kind: RangeKind | undefined, range: string, other: Value, path: Path, asValue: Clash): Value {
    if (kind === "quantity" && other.kind === "number") {
      return this.meet.fail("unit-mismatch", path, () => unitlessMessage(range, valueText(other)), asValue);
    }
    if (kind === "number" && other.kind === "quantity") {
      return this.meet.fail("unit-mismatch", path, () => unitlessMessage(valueText(other), range), asValue);
    }
    const why = kind ? `is not ${rangeKindText(kind)}` : "is in no range";
    return this.meet.fail("type-mismatch", path, () => `${valueText(other)} ${why}`, asValue);
  }

  /** Whether what the load knows of `formula`, a range a run bounds, refuses `other`, saying why: its written bounds, the kind a contract gives a bound that waits, and a container's kind, whatever the run makes its bounds (SPEC §3.3, §10.4). */
  outsideKnownRange(formula: ValueOf<"formula">, other: Value, path: Path): boolean {
    const { range, kind } = formula.bounded ?? {};
    const asValue: Clash = { first: formula, second: other, valueJudged: true, note: "the range" };
    if (range) return this.meetRange(range, other, path).kind === "bottom";
    const fits =
      kind === "number"
        ? other.kind === "number"
        : kind === "quantity"
          ? other.kind === "quantity"
          : kind === "instant"
            ? other.kind === "instant"
            : !(isKeyed(other) || other.kind === "list");
    return !fits && this.outsideKind(kind, "the range a run bounds", other, path, asValue).kind === "bottom";
  }

  /** A range meets a value inside it and a range of its kind, narrowed to what both admit (SPEC §5.3). */
  meetRange(range: ValueOf<"range">, other: Value, path: Path): Value {
    const kind = rangeKind(range);
    const constraints = constraintClash(range, other);
    const asValue: Clash = { first: range, second: other, valueJudged: true, note: "the range" };
    if (other.kind === "range") {
      const theirs = rangeKind(other);
      if (theirs !== kind) {
        // A range of quantities and one of numbers differ by a unit, and any other two by their kinds (SPEC §3.3).
        const kinds = [kind, theirs];
        return this.shareNoValue(
          kinds.includes("quantity") && kinds.includes("number") ? "unit-mismatch" : "type-mismatch",
          range,
          other,
          path,
        );
      }
      const ourBound = quantityBoundOf(range);
      const theirBound = quantityBoundOf(other);
      if (ourBound && theirBound && !this.oneDimension(ourBound, theirBound, path, constraints)) return BOTTOM;
      const from = this.innerBound(range.low, other.low, 1, path, constraints);
      const to = from === null ? null : this.innerBound(range.high, other.high, -1, path, constraints);
      if (from === null || to === null) return BOTTOM;
      if (from && to) {
        const empty = this.order(from, to, path, constraints);
        if (empty === undefined) return BOTTOM;
        if (empty > 0) return this.shareNoValue("out-of-range", range, other, path);
      }
      // The narrower range keeps its place, and one made of both is placed at the later (SPEC §12.2).
      if (from === range.low && to === range.high) return range;
      if (from === other.low && to === other.high) return other;
      const at = (this.meet.swapped ? range : other).at;
      return { kind: "range", ...(from ? { low: from } : {}), ...(to ? { high: to } : {}), ...(at ? { at } : {}) };
    }
    const fits =
      kind === "number"
        ? other.kind === "number"
        : kind === "quantity"
          ? other.kind === "quantity"
          : other.kind === "instant";
    if (!fits) return this.outsideKind(kind, `the range ${valueText(range)}`, other, path, asValue);
    const bound = quantityBoundOf(range);
    if (other.kind === "quantity" && bound) {
      const match = commonDimension(other, bound, this.meet.declarations.units);
      if (match.kind === "different") {
        return this.meet.fail(
          "unit-mismatch",
          path,
          () => dimensionsMessage(valueText(other), match.dimensions, `the range ${valueText(range)}`),
          asValue,
        );
      }
    }
    const below = range.low ? this.order(other, range.low, path, asValue) : 0;
    if (below === undefined) return BOTTOM;
    const above = range.high ? this.order(other, range.high, path, asValue) : 0;
    if (above === undefined) return BOTTOM;
    return below >= 0 && above <= 0
      ? other
      : this.meet.fail("out-of-range", path, () => `${valueText(other)} is outside ${valueText(range)}`, asValue);
  }

  /** Of two bounds at one end, the one that admits less — the greater low (`sign` 1), the lesser high (-1) — or the one written; null where they cannot be ordered. */
  private innerBound(
    mine: Value | undefined,
    theirs: Value | undefined,
    sign: 1 | -1,
    path: Path,
    clash: Clash,
  ): Value | undefined | null {
    if (!mine || !theirs) return mine ?? theirs;
    const order = this.order(mine, theirs, path, clash);
    if (order === undefined) return null;
    return order * sign >= 0 ? mine : theirs;
  }

  /** Two scalars, or two values no other meet takes: one value, else a conflict (SPEC §3.3). */
  meetScalars(a: Value, b: Value, path: Path): Value {
    const { units } = this.meet.declarations;
    const budget = this.meet.budget;
    if (a.kind === "quantity" && b.kind === "quantity") {
      if (!this.oneDimension(a, b, path)) return BOTTOM;
      const same = sameQuantity(a, b, units, budget);
      if (isConversionFailure(same)) {
        const [later, earlier] = this.meet.swapped ? [a, b] : [b, a];
        return this.unordered(same, [later, earlier], path, { first: a, second: b, note: "the other value" });
      }
      if (same) return claimsFirst(a, b);
      const exactnessOnly = !sameExactness(a, b) && compareQuantities(a, b, units, budget) === 0;
      return this.scalarConflict(a, b, path, { exactnessOnly });
    }
    if ((a.kind === "number" && b.kind === "quantity") || (a.kind === "quantity" && b.kind === "number")) {
      const [number, quantity] = a.kind === "number" ? [a, b] : [b, a];
      return this.meet.fail("unit-mismatch", path, () => unitlessMessage(valueText(quantity), valueText(number)), {
        first: a,
        second: b,
        note: "the other value",
      });
    }
    if (sameValue(a, b, units, budget)) return claimsFirst(a, b);
    if (!SCALAR_KINDS.has(a.kind) || !SCALAR_KINDS.has(b.kind)) {
      const untranslated = this.untranslatedTextConflict(a, b);
      return this.meet.fail(
        "conflict",
        path,
        () => untranslated ?? `${this.meet.laterAndEarlier(a, b)} are different kinds of value`,
        { first: a, second: b, note: "the other value" },
        (said, at) =>
          untranslated ? " — give it for each key, or once for all" : this.meet.replaceHint(a, b, said, at),
      );
    }
    return this.scalarConflict(a, b, path, {
      exactnessOnly: a.kind === "number" && b.kind === "number" && numbersEqual(a, b),
    });
  }

  /** Two scalars given as data that differ; `exactnessOnly` where only their exactness does. */
  private scalarConflict(a: Value, b: Value, path: Path, { exactnessOnly = false } = {}): Value {
    const [later, earlier] = this.meet.swapped ? [a, b] : [b, a];
    const why = exactnessOnly ? " (one is exact, the other a float)" : differingCodePoints(later, earlier);
    return this.meet.fail(
      "conflict",
      path,
      () => `${this.meet.laterAndEarlier(a, b)} are different values${why}`,
      { first: a, second: b, note: "the other value" },
      (said, at) => this.meet.replaceHint(a, b, said, at),
    );
  }

  /** A value given in no facet key meeting text given for some: the rule, said where it is met (SPEC §4.4, §6.4). */
  private untranslatedTextConflict(a: Value, b: Value): string | undefined {
    const [given, stamped] = isKeyed(a) ? [b, a] : [a, b];
    if (!SCALAR_KINDS.has(given.kind) || !isKeyed(stamped)) return undefined;
    // The keys it writes: a shape writes none, nor does a slot it leaves open.
    const written = isShape(stamped)
      ? []
      : [...stamped.fields].flatMap(([key, field]) => (isUnfilled(field) ? [] : [key]));
    const budget = this.meet.budget;
    const facets = this.meet.declarations.facets ?? {};
    // A facet's text is a struct its stamp placed, never one whose keys merely look like the facet's (SPEC §6.3, §6.4).
    const stamps = stamped.stamps ?? [];
    const facet = stamps.find(({ facet: name }) => {
      const declared = ownEntry(facets, name);
      return declared !== undefined && written.every((key) => passes(facetKeys(name, declared, budget), key, budget));
    })?.facet;
    if (facet === undefined) return undefined;
    // Where it writes none, it is the text its stamps mark (SPEC §6.3).
    const keys = written.length ? written : stamps.flatMap((stamp) => (stamp.facet === facet ? [stamp.key] : []));
    const shown = listed(
      keys.slice(0, MOST_KEYS).map((key) => stringText(key)),
      { more: keys.length > MOST_KEYS },
    );
    return `${valueText(given)}, given for no ${quoted(`~${facet}`)} key, is not the text for ${shown}`;
  }

  /** `first` and `other`, constraints that share no value: ⊥, said as `code` (SPEC §3.3). */
  private shareNoValue(code: ErrorCode, first: Value, other: Value, path: Path): Value {
    return this.meet.fail(
      code,
      path,
      () => `${this.meet.laterAndEarlier(first, other)} share no value`,
      constraintClash(first, other),
    );
  }

  private dimensionOrFail(quantity: QuantityValue, path: Path): Dimension | undefined {
    const dimension = dimensionOf(unitTerms(quantity), this.meet.declarations.units);
    if (typeof dimension !== "string") return dimension;
    this.refuseUnknownUnit(path, dimension);
    return undefined;
  }

  private refuseUnknownUnit(path: Path, name: string): void {
    const { wrong, hint } = unknownUnit(name);
    this.meet.fail(
      "unknown-unit",
      path,
      () => wrong,
      undefined,
      () => hint,
    );
  }

  /** Whether quantities `a` and `b` are of one dimension; where they are not, `clash`'s two are said to differ. */
  private oneDimension(
    a: QuantityValue,
    b: QuantityValue,
    path: Path,
    clash: Clash = { first: a, second: b, note: "the other value" },
  ): boolean {
    return oneDimension(a, b, this.meet.declarations.units, this.dimensionRefusals(path, clash));
  }

  /** How a meet at `path` says two quantities measure no one dimension: `clash`'s two said to differ. */
  private dimensionRefusals(path: Path, clash: Clash): Omit<OrderRefusals, "unordered"> {
    return {
      unknownUnit: (unit) => this.refuseUnknownUnit(path, unit),
      dimensions: (dimensions) => this.differentDimensions(clash, dimensions, path),
    };
  }

  /** `clash`'s two, of the dimensions `[ofFirst, ofSecond]`, said to differ: the later first. */
  private differentDimensions(clash: Clash, [ofFirst, ofSecond]: readonly [Dimension, Dimension], path: Path): Value {
    const first = [clash.first, ofFirst] as const;
    const second = [clash.second, ofSecond] as const;
    const [[later, ofLater], [earlier, ofEarlier]] = this.meet.swapped ? [first, second] : [second, first];
    return this.meet.fail(
      "unit-mismatch",
      path,
      () => dimensionsMessage(measured(later), [ofLater, ofEarlier], measured(earlier)),
      clash,
    );
  }

  /** The order of two values a range holds, or none where they have none or one is past a double. */
  private order(a: Value, b: Value, path: Path, clash: Clash): number | undefined {
    const { declarations, budget } = this.meet;
    return judgedOrder(
      a,
      b,
      { units: declarations.units, budget },
      {
        ...this.dimensionRefusals(path, { first: a, second: b, note: "the other value" }),
        // What a range is bounded by is named first.
        unordered: (failure) => this.unordered(failure, [b, a], path, clash),
      },
    );
  }

  /** ⊥, and where it is not a budget spent, why the two have no order, the later named first (SPEC §6.2, §12.2). */
  private unordered(failure: ConversionFailure, [later, earlier]: [Value, Value], path: Path, clash: Clash): Value {
    const refusal = unordered(failure, later, earlier);
    return refusal ? this.meet.fail(refusal.code, path, () => refusal.message, clash) : BOTTOM;
  }
}

/** Where two strings that read alike differ: the first code point that does, as each holds it. */
function differingCodePoints(later: Value, earlier: Value): string {
  if (later.kind !== "string" || earlier.kind !== "string") return "";
  const alike =
    later.value.normalize("NFC") === earlier.value.normalize("NFC") || valueText(later) === valueText(earlier);
  if (!alike) return "";
  const [mine, theirs] = [[...later.value], [...earlier.value]];
  let at = 0;
  while (at < mine.length && at < theirs.length && mine[at] === theirs[at]) at++;
  const named = (character: string | undefined): string =>
    character === undefined ? "the end" : codePointName(character);
  return ` — at code point ${at + 1}, ${named(mine[at])} and ${named(theirs[at])}`;
}

/** A constraint beside another is noted by its role: a measure as the measure (SPEC §12.2). */
const constraintNote = (other: Value): string => (other.kind === "measure" ? "the measure" : "the other constraint");

/** Two constraints that share no value, each noted by what it is (SPEC §12.2). */
const constraintClash = (first: Value, second: Value): Clash => ({
  first,
  second,
  note: constraintNote,
  judgedNote: (judged) => (judged.kind === "measure" ? "the measure" : "the constraint"),
});

/** A quantity, a measure `` `~m` ``, or `the range …`, as a message names it. */
const measured = (value: Value): string =>
  value.kind === "measure"
    ? quoted(`~${value.name}`)
    : value.kind === "range"
      ? `the range ${valueText(value)}`
      : valueText(value);

const NUMBER_TYPES: ReadonlySet<TypeName> = new Set(["int", "rational", "float"]);

/** What a range of `kind` holds, as a message names it. */
export const rangeKindText = (kind: RangeKind | undefined): string =>
  kind === "instant" ? "an #instant" : kind === "number" ? "a #number" : "a quantity";

export type RangeKind = "number" | "quantity" | "instant";

/** What a range runs between: numbers, quantities or instants; none where its bounds differ in kind or are none of these. */
export function rangeKind(range: ValueOf<"range">): RangeKind | undefined {
  const { kind } = boundOf(range);
  if (range.low && range.high && range.high.kind !== kind) return undefined;
  return kind === "number" || kind === "quantity" || kind === "instant" ? kind : undefined;
}

/** A range's low bound, or its high one where it is open below: either says what it runs between (SPEC §5.3). */
export const boundOf = (range: ValueOf<"range">): Value => range.low ?? range.high!;

/** A range of quantities' bound, which says its dimension; none for a range of anything else. */
const quantityBoundOf = (range: ValueOf<"range">): ValueOf<"quantity"> | undefined => {
  const bound = boundOf(range);
  return bound.kind === "quantity" ? bound : undefined;
};

/** Whether two scalars are one value: equal and alike exact, a quantity in any of its units (SPEC §3.3, §6.2). */
export function sameValue(
  a: Value,
  b: Value,
  units: Record<string, UnitDeclaration> | undefined,
  budget: NumberBudget,
): boolean {
  if (a === b) return true;
  if (a.kind === "number" && b.kind === "number") return sameExactness(a, b) && numbersEqual(a, b);
  if (a.kind === "quantity" && b.kind === "quantity") {
    if (a.unit === b.unit) return sameExactness(a, b) && numbersEqual(numberValueOf(a), numberValueOf(b));
    return commonDimension(a, b, units).kind === "same" && sameQuantity(a, b, units, budget) === true;
  }
  return sameScalar(a, b) === true;
}

/** Of two equal values, the claim's, which keeps its place: a shape's only where neither is a claim's (SPEC §12.2). */
const claimsFirst = (a: Value, b: Value): Value => (roleOf(a) !== "claim" && roleOf(b) === "claim" ? b : a);
