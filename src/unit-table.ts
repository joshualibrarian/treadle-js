import { type Entry, type Expr, type ExprOf, isPlainField, ungrouped } from "./ast.ts";
import { defineOwnField, ownEntry } from "./collections.ts";
import { exactSizeOf, isConversionFailure } from "./conversion.ts";
import type { Evaluator } from "./evaluator.ts";
import { type ExactNumber, multiplyExact, nearestDoubleOf, toExact } from "./exact-number.ts";
import { type Binding, declarationStep, type Path } from "./fields.ts";
import { quoted, stringText, writtenText } from "./message-text.ts";
import { isPositive, numberValueOf } from "./numbers.ts";
import { parseUnit } from "./parser.ts";
import { noPlace, type Span } from "./source.ts";
import { LIBRARY_SIZED_MEASURES } from "./standard-library.generated.ts";
import { writtenInLibrary } from "./standard-library.ts";
import { unitTerms } from "./unit-text.ts";
import {
  baseUnitOf,
  type Dimension,
  declared,
  dimensionOf,
  dimensionText,
  keepMeasureDimensions,
  pointOrLevel,
  quantityValue,
  sameDimension,
  type UnitDeclaration,
  type UnitDraft,
} from "./units.ts";
import { BOTTOM, type QuantityValue, type Value, type ValueOf } from "./value.ts";
import { keysText, valueText } from "./value-text.ts";

type SizedBy = "number" | "quantity" | "offset" | "logarithmic";

export interface SizedUnit {
  declaration: UnitDeclaration;
  sizedBy: SizedBy;
}

/** A load's measures, each unit sized, with the steps sizing them took. */
export interface SizedMeasures {
  units: ReadonlyMap<string, SizedUnit>;
  steps: number;
}

interface MeasureDraft {
  name: string;
  units: string[];
  spans: Map<string, Span>;
  sizedBy: Map<string, SizedBy>;
}

/** Measures loads declared alike, by their source: the standard library's, as its load sizes them, then the latest few. */
export const SIZED_MEASURES = new Map<string, SizedMeasures>([[LIBRARY_SIZED_MEASURES.key, LIBRARY_SIZED_MEASURES]]);
const SIZED_MEASURES_KEPT = 16;

/** A number's or a quantity's magnitude as a key: its value, and its integer's text where it is one. */
const numberKey = (expression: ExprOf<"number" | "quantity">): string =>
  `${expression.value}${expression.integer !== undefined ? `:${expression.integer.text}` : ""}`;

function sizeSourceKey(expression: Expr): string | undefined {
  switch (expression.kind) {
    case "number":
      return numberKey(expression);
    case "quantity":
      return `${numberKey(expression)}'${expression.unit}${expression.terms ? JSON.stringify(expression.terms) : ""}`;
    case "string":
      return JSON.stringify(expression.value);
    case "boolean":
      return String(expression.value);
    case "null":
      return "null";
    case "group":
      return sizeSourceKey(expression.inner);
    case "unary": {
      const operand = sizeSourceKey(expression.operand);
      return operand === undefined ? undefined : `${expression.operator}${operand}`;
    }
    case "binary": {
      const left = sizeSourceKey(expression.left);
      const right = sizeSourceKey(expression.right);
      return left === undefined || right === undefined ? undefined : `(${left}${expression.operator}${right})`;
    }
    case "meet":
    case "disjunction": {
      const parts = (expression.kind === "meet" ? expression.operands : expression.arms).map(sizeSourceKey);
      return parts.includes(undefined) ? undefined : `(${parts.join(expression.kind === "meet" ? "&" : "|")})`;
    }
    case "struct": {
      const fields: string[] = [];
      for (const entry of expression.entries) {
        if (!isPlainField(entry) || entry.optional || entry.edit) return undefined;
        const value = sizeSourceKey(entry.value);
        if (value === undefined) return undefined;
        fields.push(`${JSON.stringify(entry.name)}:${value}`);
      }
      return `{${fields.join(",")}}`;
    }
    default:
      return undefined;
  }
}

/** What an entry of a measure, or of a unit written as a struct, is where it is no plain field. */
export function entryThatIsNoUnit(entry: Entry): string {
  switch (entry.kind) {
    case "keyRule":
      return "a key rule";
    case "requirement":
      return "a conditional requirement";
    case "for":
    case "if":
      return "a comprehension";
    case "computedField":
      return "a computed key";
    case "field":
      if (entry.optional) return "an optional field";
      if (entry.edit) return "an edit";
      if (entry.definition) return `${quoted(`#${entry.name}`)}, a definition,`;
      return entry.annotation ? "an annotation" : "a field";
    default:
      return "an entry";
  }
}

/** A struct literal's entries that are no plain field, `name: value`: a measure's, or a unit size's (SPEC §6.2). */
export function entriesNotPlain(written: Expr): Entry[] {
  const literal = ungrouped(written);
  return literal.kind === "struct"
    ? literal.entries.filter((entry) => !isPlainField(entry) || entry.optional || entry.edit)
    : [];
}

/** A size as a declaration holds it: the double nearest it, and exactly, a float's at its exact binary value. */
function heldSize(size: ExactNumber): Pick<UnitDeclaration, "size" | "exactSize" | "floatSize"> {
  const { numerator, denominator } = size;
  const exact = { numerator, denominator };
  return { size: nearestDoubleOf(size), ...(size.fromFloat ? { floatSize: exact } : { exactSize: exact }) };
}

/** A name that can be a unit's: one a number can be followed by and read as that one unit (SPEC §6.2). */
const namesUnit = (unit: string): boolean => {
  const parts = parseUnit(unit);
  const [part] = parts ?? [];
  return parts?.length === 1 && part?.power === 1 && part.name === unit;
};

/** `~length.m: `, the path an error about a measure's unit leads with. */
const unitPath = (measure: string, unit: string): string =>
  `~${measure}.${namesUnit(unit) ? unit : stringText(unit)}: `;

/** Where a measure's unit is declared, from the root: what is said of it is said there (SPEC §12.2). */
const unitAt = (measure: string, unit: string): Path => [declarationStep("~", measure), unit];

const copyDeclaration = (declaration: UnitDeclaration): UnitDraft => {
  const copy: UnitDraft = { ...declaration };
  if (copy.exactSize) copy.exactSize = { ...copy.exactSize };
  if (copy.floatSize) copy.floatSize = { ...copy.floatSize };
  if (copy.dimension) copy.dimension = { ...copy.dimension };
  if (copy.kind === "offset") copy.zero = { ...copy.zero };
  if (copy.kind === "logarithmic") copy.decade = { ...copy.decade };
  return copy;
};

/** What each unit name means (SPEC §6.2): a measure's units, sized on first need; one sized by itself is a cycle. */
export class UnitTable {
  private readonly measures: MeasureDraft[] = [];
  private readonly unsizedUnits = new Map<string, { measure: MeasureDraft; binding: Binding }>();
  /** Each unit refused, as the ⊥ a quantity in it is: one holding the error that refused it (SPEC §6.2, §12.2). */
  private readonly refusedUnits = new Map<string, ValueOf<"bottom">>();
  private readonly unitsBeingSized = new Set<string>();

  constructor(private readonly evaluator: Evaluator) {}

  declaresMeasure(name: string): boolean {
    return this.measures.some((measure) => measure.name === name);
  }

  /** The measure `name`'s units, each sized when first needed; a name no unit can have, or another measure's unit, is refused. */
  declareUnits(name: string, units: ValueOf<"struct">["fields"]): void {
    const measure: MeasureDraft = { name, units: [], spans: new Map(), sizedBy: new Map() };
    for (const [unit, binding] of units) {
      if (!binding.malformed && !namesUnit(unit)) {
        this.evaluator.fail(
          "bad-axis",
          `~${name}: ${quoted(writtenText(unit))} cannot name a unit — a unit's name is one a number can be followed by and read as that one unit, as in \`1km\` or \`1%\``,
          binding.span,
        );
        continue;
      }
      const otherMeasure = this.measures.find((measure) => measure.spans.has(unit));
      const other =
        ownEntry(this.evaluator.declarations.units, unit)?.measure ?? this.unsizedUnits.get(unit)?.measure.name;
      if (other !== undefined) {
        const otherSpan = otherMeasure?.spans.get(unit);
        this.evaluator.fail(
          "bad-axis",
          `~${name}: ${quoted(unit)} is a unit of ${quoted(`~${other}`)} already — a unit belongs to one measure`,
          binding.span,
          otherSpan ? [{ message: "the other unit", span: otherSpan }] : undefined,
        );
        continue;
      }
      measure.units.push(unit);
      measure.spans.set(unit, binding.span);
      const [part] = binding.malformed ? [] : entriesNotPlain(binding.expr);
      if (part) {
        const said = this.evaluator.errors.length;
        this.evaluator.within({ path: unitAt(name, unit) }, () =>
          this.evaluator.fail(
            "bad-axis",
            `${unitPath(name, unit)}a struct size holds plain fields only, \`step\` and \`zero\` or \`ref\` and \`decade\`, and ${entryThatIsNoUnit(part)} is none`,
            binding.span,
          ),
        );
        this.refusedUnits.set(unit, this.bottomSaidSince(said));
        continue;
      }
      this.unsizedUnits.set(unit, { measure, binding });
    }
    this.measures.push(measure);
  }

  /** The unit `name`, sized; a ⊥ holding why where it is refused; none where no measure declares it. */
  unitOf(name: string, span: Span): UnitDeclaration | ValueOf<"bottom"> | undefined {
    if (this.unitsBeingSized.has(name)) {
      const measure = this.measures.find((each) => each.spans.has(name));
      const said = this.evaluator.errors.length;
      this.evaluator.fail(
        "reference-cycle",
        `the unit ${quoted(name)} is sized in terms of itself`,
        measure ? this.spanOfUnit(measure, name) : span,
      );
      return this.bottomSaidSince(said);
    }
    const refused = this.refusedUnits.get(name);
    if (refused) return refused;
    // Sizing the unit may refuse it.
    return this.declarationOf(name) ?? this.refusedUnits.get(name);
  }

  /** A ⊥ holding the first error said since the `said`th, where one was. */
  private bottomSaidSince(said: number): ValueOf<"bottom"> {
    const error = this.evaluator.errors.list[said];
    return error ? { kind: "bottom", error } : BOTTOM;
  }

  /** Sizes every measure's units, each measure's dimension then kept (SPEC §6.2). */
  sizeMeasures(): void {
    this.sizeEveryUnit();
    keepMeasureDimensions(
      this.declaredUnits(),
      this.measures.map((measure) => measure.name),
    );
  }

  private sizeEveryUnit(): void {
    const key = this.cacheKey();
    const kept = key !== undefined ? SIZED_MEASURES.get(key) : undefined;
    // A load spends what sizing its measures takes, whether or not another load sized them first (SPEC §11).
    if (kept && this.evaluator.budget.spendSteps(kept.steps)) {
      for (const measure of this.measures) {
        for (const unit of measure.units) {
          const cached = kept.units.get(unit);
          if (!cached) continue;
          this.unsizedUnits.delete(unit);
          defineOwnField(this.declaredUnits(), unit, copyDeclaration(cached.declaration));
          measure.sizedBy.set(unit, cached.sizedBy);
        }
      }
      return;
    }
    if (kept) return;
    const offeredBefore = this.evaluator.errors.offered;
    const stepsBefore = this.evaluator.budget.stepsTaken;
    for (const measure of this.measures) {
      for (const unit of measure.units) if (this.unsizedUnits.has(unit)) this.sizeUnit(unit);
      this.checkUnitsAgree(measure);
    }
    this.inDeclarationOrder();
    const steps = this.evaluator.budget.stepsTaken - stepsBefore;
    if (key === undefined || this.evaluator.errors.offered !== offeredBefore || this.evaluator.budget.exhausted) return;
    const sized = new Map<string, SizedUnit>();
    for (const measure of this.measures) {
      for (const unit of measure.units) {
        const declaration = ownEntry(this.evaluator.declarations.units, unit);
        const sizedBy = measure.sizedBy.get(unit);
        if (!declaration || !sizedBy) return;
        sized.set(unit, { declaration: copyDeclaration(declaration), sizedBy });
      }
    }
    const [oldest] = SIZED_MEASURES.keys();
    if (SIZED_MEASURES.size >= SIZED_MEASURES_KEPT && oldest !== undefined) SIZED_MEASURES.delete(oldest);
    SIZED_MEASURES.set(key, { units: sized, steps });
  }

  /** Each measure's units in the order it declares them, whichever was sized first (SPEC §3.7, §6.2). */
  private inDeclarationOrder(): void {
    const units = this.declaredUnits();
    for (const measure of this.measures) {
      for (const unit of measure.units) {
        const declaration = ownEntry(units, unit);
        if (!declaration) continue;
        delete units[unit];
        defineOwnField(units, unit, declaration);
      }
    }
  }

  private cacheKey(): string | undefined {
    if (!this.measures.length || Object.keys(this.evaluator.declarations.units).length) return undefined;
    const parts = [`${this.evaluator.budget.budgets.numberBits}`];
    for (const measure of this.measures) {
      const units: string[] = [];
      for (const unit of measure.units) {
        const written = this.unsizedUnits.get(unit)?.binding.expr;
        const size = written && sizeSourceKey(written);
        if (written === undefined || size === undefined) return undefined;
        // The standard library's sizes spend none of the load's steps (SPEC §11).
        const author = writtenInLibrary(written) ? "library:" : "";
        units.push(`${author}${JSON.stringify(unit)}=${size}`);
      }
      parts.push(`~${measure.name}{${units.join(",")}}`);
    }
    return parts.join(";");
  }

  private declarationOf(name: string): UnitDeclaration | undefined {
    if (this.unsizedUnits.has(name)) this.sizeUnit(name);
    return ownEntry(this.evaluator.declarations.units, name);
  }

  private sizeUnit(name: string): void {
    const unsized = this.unsizedUnits.get(name);
    if (!unsized) return;
    const { measure, binding } = unsized;
    this.unsizedUnits.delete(name);
    this.unitsBeingSized.add(name);
    const said = this.evaluator.errors.length;
    let sized: SizedUnit | undefined;
    try {
      sized = this.evaluator.within({ path: unitAt(measure.name, name) }, () =>
        this.evaluator.withinBudgetsOf(binding.expr, () =>
          this.sizeOf(measure, name, this.evaluator.defaultOf(this.evaluator.thunks.force(binding)), binding.span),
        ),
      );
    } finally {
      this.unitsBeingSized.delete(name);
    }
    if (!sized) {
      this.refusedUnits.set(name, this.bottomSaidSince(said));
      return;
    }
    defineOwnField(this.declaredUnits(), name, sized.declaration);
    measure.sizedBy.set(name, sized.sizedBy);
  }

  private declaredUnits(): Record<string, UnitDraft> {
    return this.evaluator.declarations.units;
  }

  /** A struct size's part, `step` or `ref` and the like, read with its default taken. */
  private sizePart(value: ValueOf<"struct">, key: string): Value {
    const field = value.fields.get(key);
    return field ? this.evaluator.defaultOf(this.evaluator.thunks.force(field)) : BOTTOM;
  }

  private sizeOf(measure: MeasureDraft, name: string, value: Value, span: Span): SizedUnit | undefined {
    if (value.kind === "bottom") return undefined;
    const at = unitPath(measure.name, name);
    if (value.kind === "number") {
      if (!isPositive(value)) {
        this.evaluator.fail("bad-axis", `${at}a size is positive, and this is ${valueText(value)}`, span);
        return undefined;
      }
      return {
        declaration: { kind: "linear", measure: measure.name, ...heldSize(declared(value)) },
        sizedBy: "number",
      };
    }
    if (value.kind === "struct") {
      const keys = [...value.fields.keys()].sort().join(", ");
      if (keys === "step, zero") return this.offsetUnitSize(measure, name, value, span);
      if (keys === "decade, ref") return this.logarithmicUnitSize(measure, name, value, span);
      this.evaluator.fail(
        "bad-axis",
        `${at}a struct size is \`{ step, zero }\` or \`{ ref, decade }\`, and this is ${keysText(value)}`,
        span,
      );
      return undefined;
    }
    if (value.kind === "quantity") {
      const place = pointOrLevel(value, this.evaluator.declarations.units);
      if (place) {
        this.evaluator.fail("bad-axis", `${at}${valueText(value)} is a ${place}, and a size is an amount`, span);
        return undefined;
      }
      const based = this.inBaseUnits(value);
      if (!based) return undefined;
      if (based.size.numerator <= 0n) {
        this.evaluator.fail("bad-axis", `${at}a size is positive, and this is ${valueText(value)}`, span);
        return undefined;
      }
      return {
        declaration: { kind: "linear", measure: measure.name, ...heldSize(based.size), dimension: based.dimension },
        sizedBy: "quantity",
      };
    }
    this.evaluator.fail(
      "bad-axis",
      `${at}a size is a positive number, a positive quantity, \`{ step, zero }\` or \`{ ref, decade }\`, and this is ${valueText(value)}`,
      span,
    );
    return undefined;
  }

  private offsetUnitSize(
    measure: MeasureDraft,
    name: string,
    value: ValueOf<"struct">,
    span: Span,
  ): SizedUnit | undefined {
    const step = this.sizePart(value, "step");
    const zero = this.sizePart(value, "zero");
    if (step.kind === "bottom" || zero.kind === "bottom") return undefined;
    if (step.kind !== "number" || zero.kind !== "number" || !isPositive(step)) {
      this.evaluator.fail(
        "bad-axis",
        `${unitPath(measure.name, name)}an offset unit's step and zero are numbers in the measure's base, the step positive`,
        span,
      );
      return undefined;
    }
    return {
      declaration: {
        kind: "offset",
        measure: measure.name,
        ...heldSize(declared(step)),
        zero: numberValueOf(zero),
      },
      sizedBy: "offset",
    };
  }

  private logarithmicUnitSize(
    measure: MeasureDraft,
    name: string,
    value: ValueOf<"struct">,
    span: Span,
  ): SizedUnit | undefined {
    const ref = this.sizePart(value, "ref");
    const decade = this.sizePart(value, "decade");
    if (ref.kind === "bottom" || decade.kind === "bottom") return undefined;
    const amount = (quantity: Value): quantity is QuantityValue =>
      quantity.kind === "quantity" &&
      pointOrLevel(quantity, this.evaluator.declarations.units) === undefined &&
      isPositive(quantity);
    const at = unitPath(measure.name, name);
    if (!amount(ref)) {
      this.evaluator.fail(
        "bad-axis",
        `${at}\`ref\` is a positive amount of ${quoted(`~${measure.name}`)}, and this is ${valueText(ref)}`,
        span,
      );
      return undefined;
    }
    if (!amount(decade)) {
      this.evaluator.fail(
        "bad-axis",
        `${at}\`decade\` is a positive amount, a gain such as \`10dB\`, and this is ${valueText(decade)}`,
        span,
      );
      return undefined;
    }
    const based = this.inBaseUnits(ref);
    if (!based) return undefined;
    const { dimension, size } = based;
    return {
      declaration: {
        kind: "logarithmic",
        measure: measure.name,
        ...heldSize(size),
        dimension,
        decade: { number: numberValueOf(decade), unit: unitTerms(decade) },
      },
      sizedBy: "logarithmic",
    };
  }

  /** A quantity in the bases, exactly, a float at its exact binary value, past a double too (SPEC §6.2). */
  private inBaseUnits(quantity: QuantityValue): { dimension: Dimension; size: ExactNumber } | undefined {
    const { units } = this.evaluator.declarations;
    const { budget } = this.evaluator;
    const dimension = dimensionOf(unitTerms(quantity), units);
    const unitSize = exactSizeOf(unitTerms(quantity), units, budget);
    const number = toExact(numberValueOf(quantity));
    if (typeof dimension === "string" || isConversionFailure(unitSize) || !number) return undefined;
    const size = multiplyExact(number, unitSize);
    return budget.allowsExactNumber(size.numerator, size.denominator) ? { dimension, size } : undefined;
  }

  private checkUnitsAgree(draft: MeasureDraft): void {
    const units = this.evaluator.declarations.units;
    const drop = (unit: string, said: number): void => {
      delete units[unit];
      draft.sizedBy.delete(unit);
      this.refusedUnits.set(unit, this.bottomSaidSince(said));
    };
    const refuse = (unit: string, why: string): void => {
      const said = this.evaluator.errors.length;
      this.evaluator.within({ path: unitAt(draft.name, unit) }, () =>
        this.evaluator.fail("bad-axis", `${unitPath(draft.name, unit)}${why}`, this.spanOfUnit(draft, unit)),
      );
      drop(unit, said);
    };
    const measure = quoted(`~${draft.name}`);
    const sized = [...draft.sizedBy].flatMap(([unit, by]) => {
      const declared = ownEntry(units, unit);
      return declared ? [{ unit, by, declared }] : [];
    });
    const isBase = sized.some(({ by }) => by === "number" || by === "offset");
    const first = sized.find(({ by }) => by === "quantity") ?? sized.find(({ by }) => by === "logarithmic");
    const dimension = isBase ? { [draft.name]: 1 } : first?.declared.dimension;
    if (!dimension) return;
    for (const { unit, by, declared } of sized) {
      const measures = dimensionText(declared.dimension ?? dimension);
      if (by === "quantity" && !sameDimension(declared.dimension ?? dimension, dimension)) {
        refuse(
          unit,
          isBase
            ? `the size measures ${measures}, and ${measure} is a base measure — size it by a number, or a quantity of ${measure}`
            : `the size measures ${measures}, and ${quoted(first?.unit ?? unit)}'s ${dimensionText(dimension)} — a derived measure's units share one dimension`,
        );
        continue;
      }
      if (declared.kind === "logarithmic") {
        if (!sameDimension(declared.dimension ?? dimension, dimension)) {
          refuse(
            unit,
            `the reference measures ${measures}, and ${measure} ${dimensionText(dimension)} — a level counts tenfolds of its own measure`,
          );
          continue;
        }
        const decade = dimensionOf(declared.decade.unit, units);
        if (typeof decade === "string" || sameDimension(decade, dimension)) {
          const written = valueText(quantityValue(declared.decade.number, declared.decade.unit));
          refuse(unit, `the decade ${written} is of ${measure} itself — a decade is a gain, such as \`10dB\``);
          continue;
        }
      }
      if (isBase && (by === "quantity" || by === "logarithmic")) delete declared.dimension;
      else if (by === "logarithmic") declared.dimension = dimension;
    }
    const offsets = sized.flatMap(({ unit, by }) => (by === "offset" ? [unit] : []));
    const [offset] = offsets;
    if (offset !== undefined && baseUnitOf(units, draft.name) === undefined) {
      const said = this.evaluator.errors.length;
      this.evaluator.within({ path: unitAt(draft.name, offset) }, () =>
        this.evaluator.fail(
          "bad-axis",
          `${unitPath(draft.name, offset)}an offset unit counts from the measure's base, and ${measure} has none — add a unit of size 1`,
          this.spanOfUnit(draft, offset),
        ),
      );
      for (const unit of offsets) drop(unit, said);
    }
  }

  private spanOfUnit(measure: MeasureDraft, unit: string): Span {
    return measure.spans.get(unit) ?? noPlace();
  }
}
