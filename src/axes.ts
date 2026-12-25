import { type AxisDeclaration, type Expr, ungrouped } from "./ast.ts";
import { foldName } from "./characters.ts";
import { defineOwnField, ownEntry } from "./collections.ts";
import type { Evaluator, ReadingContext } from "./evaluator.ts";
import { facetHasKey, facetOfPattern } from "./facets.ts";
import { type Binding, declarationStep } from "./fields.ts";
import { isOracle } from "./host-check.ts";
import { quoted, stringText } from "./message-text.ts";
import type { Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import { entriesNotPlain, entryThatIsNoUnit } from "./unit-table.ts";
import { defaultsOf, type Value, type ValueOf } from "./value.ts";
import { keyedText } from "./value-text.ts";

/** `~mood: a selection …`, said of a selection written as no string literal; `key` the key it means, where its facet has it. */
const selectionMessage = (axis: string, key: string | undefined): string => {
  const written = key === undefined ? "" : ` — write ${quoted(`~${axis}: ${stringText(key)}`)}`;
  return `~${axis}: a selection names its key as a string literal${written}`;
};

const facetKeysMessage = (axis: string): string =>
  `~${axis}: a facet's keys are uninterpolated string literals — write ${quoted(`~${axis}: ["a", "b"]`)}`;

const NO_UNIT = " is no unit — a measure holds only units, `name: size`";

/** The `~` declarations (SPEC §6.1–§6.3): each facet's keys, and each measure, whose units the unit table sizes. */
export class Axes {
  private declaringAxes = false;
  /** Where a fragment declares each facet. */
  readonly declaredAt = new Map<string, Span>();
  /** Each axis a declaration names, whatever its value holds: a later declaration of it is a duplicate (SPEC §2.2, §6.1). */
  private readonly named = new Set<string>();

  constructor(private readonly evaluator: Evaluator) {}

  /** Whether the axes are being declared, when a unit's size reads only units and definitions (SPEC §6.2). */
  get declaring(): boolean {
    return this.declaringAxes;
  }

  /** Every axis the fragments declare, each read in the fragment that declares it. */
  declareAll(declared: readonly { entry: AxisDeclaration; fragmentIndex: number }[], scope: Scope): void {
    const refused: { entry: AxisDeclaration; key: string | undefined; fragmentIndex: number }[] = [];
    this.declaringAxes = true;
    try {
      for (const { entry, fragmentIndex } of declared) {
        const refuseSelection = (key: string | undefined): void => {
          refused.push({ entry, key, fragmentIndex });
        };
        this.evaluator.within(this.declarationText(entry, fragmentIndex), () =>
          this.evaluator.withinBudgetsOf(entry.value, () => this.declareAxis(entry, scope, refuseSelection)),
        );
      }
      this.evaluator.units.sizeMeasures();
    } finally {
      this.declaringAxes = false;
    }
    // A selection suggests its key unless the facet of its name lacks it, whichever fragment declares that (SPEC §6.1, §6.3).
    for (const { entry, key, fragmentIndex } of refused) {
      const offered = key !== undefined && !this.facetLacks(entry.name, key) ? key : undefined;
      this.evaluator.within(this.declarationText(entry, fragmentIndex), () =>
        this.evaluator.fail("bad-axis", selectionMessage(entry.name, offered), entry.span),
      );
    }
  }

  /** An axis entry's text, read at its path: what it writes is named from the axis, `~tally.v` (SPEC §12.2). */
  private declarationText(entry: AxisDeclaration, fragmentIndex: number): Partial<ReadingContext> {
    return { ...this.evaluator.textOf({ fragmentIndex }), path: [declarationStep("~", entry.name)] };
  }

  private facetLacks(name: string, key: string): boolean {
    const facet = ownEntry(this.evaluator.declarations.facets, name);
    return facet !== undefined && !facetHasKey(facet, key, this.evaluator.budget);
  }

  isMeasure(name: string): boolean {
    return (
      this.evaluator.units.declaresMeasure(name) ||
      Object.values(this.evaluator.declarations.units).some((unit) => unit.measure === name)
    );
  }

  private declareAxis(entry: AxisDeclaration, scope: Scope, refuseSelection: (key: string | undefined) => void): void {
    const value = ungrouped(entry.value);
    if (value.kind === "reference" && !value.definition && value.name !== "_") {
      refuseSelection(value.name);
      return;
    }
    if (value.kind === "interpolation" || value.kind === "string") {
      refuseSelection(value.kind === "string" ? value.value : undefined);
      return;
    }
    // Units, keys or a pattern written out declare: a second declaration's are not read (SPEC §2.2, §6.1).
    const writtenOut =
      value.kind === "struct" || value.kind === "list" || (value.kind === "tagged" && value.tag === "pattern");
    if (writtenOut && this.declaredBefore(entry)) return;
    const items = value.kind === "list" ? value.items.map(ungrouped) : [];
    if (value.kind === "list" && (value.tail !== undefined || items.some((item) => item.kind !== "string"))) {
      this.declareFacetOf(entry, items, { tail: value.tail !== undefined });
      return;
    }
    // An entry in error declares nothing, and the measure is still declared with its other units (SPEC §6.2).
    const notUnits = entriesNotPlain(value);
    for (const noUnit of notUnits) this.refuseNoUnit(entry, entryThatIsNoUnit(noUnit), noUnit.span);
    const written =
      notUnits.length && value.kind === "struct"
        ? { ...value, entries: value.entries.filter((unit) => !notUnits.includes(unit)) }
        : value;
    const body = this.evaluator.evaluate(written, scope);
    if (body.kind !== "struct") this.evaluator.thunks.forceWhole(body);
    if (body.kind === "bottom") return;
    if (body.kind === "string") {
      refuseSelection(body.value);
      return;
    }
    // A disjunction is no axis's value: its default is not taken, and one written as a string reads as a selection (SPEC §6.1).
    const [writtenDefault, ...moreDefaults] = body.kind === "disjunction" ? defaultsOf(body) : [];
    if (writtenDefault?.value.kind === "string" && !moreDefaults.length) {
      refuseSelection(writtenDefault.value.value);
      return;
    }
    if (body.kind !== "list" && body.kind !== "pattern" && body.kind !== "struct") {
      this.evaluator.fail(
        "bad-axis",
        `~${entry.name}: ${keyedText(body)} declares nothing and selects nothing — write units, \`{ name: size }\`, keys, \`["a", "b"]\`, or a key, \`"a"\``,
        entry.span,
      );
      return;
    }
    if (!writtenOut && this.declaredBefore(entry)) return;
    if (body.kind === "struct") this.declareMeasure(entry, body, { entriesInError: notUnits.length > 0 });
    else this.declareFacet(entry, body);
    if (this.isMeasure(entry.name)) this.inAxisOrder(entry.name);
  }

  /** Whether the axis `entry` declares is declared already: a bundle declares an axis once (SPEC §2.2, §6.1). */
  private declaredBefore(entry: AxisDeclaration): boolean {
    const taken =
      this.named.has(entry.name) || this.isAxis(entry.name) || isOracle(this.evaluator.declarations, entry.name);
    this.named.add(entry.name);
    if (!taken) return false;
    this.evaluator.fail(
      "duplicate-name",
      `${quoted(`~${entry.name}`)} is declared twice — a bundle declares an axis once`,
      entry.nameSpan,
    );
    return true;
  }

  /** `what`, an entry of `~name`'s struct, refused where it is written: a measure holds only units (SPEC §6.2). */
  private refuseNoUnit(entry: AxisDeclaration, what: string, at: Span): void {
    this.evaluator.fail("bad-axis", `~${entry.name}: ${what}${NO_UNIT}`, at);
  }

  private isAxis(name: string): boolean {
    return this.isMeasure(name) || ownEntry(this.evaluator.declarations.facets, name) !== undefined;
  }

  private inAxisOrder(name: string): void {
    const { declarations } = this.evaluator;
    declarations.axes = [...declarations.axes, name];
  }

  /** A facet with a refused key list is still declared, with the keys that are valid (SPEC §6.3). */
  private declareFacetKeys(entry: AxisDeclaration, keys: string[]): void {
    defineOwnField(this.evaluator.declarations.facets, entry.name, { keys });
    this.declaredAt.set(entry.name, this.evaluator.placed(entry.span));
    this.inAxisOrder(entry.name);
  }

  private declareFacet(entry: AxisDeclaration, body: ValueOf<"list" | "pattern">): void {
    if (body.kind === "pattern") {
      defineOwnField(this.evaluator.declarations.facets, entry.name, facetOfPattern(body.pattern));
      this.declaredAt.set(entry.name, this.evaluator.placed(entry.span));
      this.inAxisOrder(entry.name);
      return;
    }
    this.declareFacetOf(entry, body.items, { tail: body.tail !== undefined });
  }

  /** A facet's keys from the items its list holds: each a string, at least one, none twice; the valid ones declared still (SPEC §6.3). */
  private declareFacetOf(entry: AxisDeclaration, items: readonly (Expr | Value)[], { tail }: { tail: boolean }): void {
    // A facet's keys are read as every key is (SPEC §2.1).
    const names = items.flatMap((item) => (item.kind === "string" ? [foldName(item.value)] : []));
    const twice = names.find((key, index) => names.indexOf(key) !== index);
    if (names.length !== items.length || tail) {
      this.evaluator.fail("bad-axis", facetKeysMessage(entry.name), entry.span);
    } else if (!names.length) {
      this.evaluator.fail("bad-axis", `~${entry.name}: a facet declares at least one key`, entry.span);
    } else if (twice !== undefined) {
      this.evaluator.fail("bad-axis", `~${entry.name}: ${stringText(twice)} is listed twice`, entry.span);
    }
    this.declareFacetKeys(entry, [...new Set(names)]);
  }

  /** A measure's units: the fields its struct holds as units, each other entry refused, whatever wrote it (SPEC §6.2). */
  private declareMeasure(
    entry: AxisDeclaration,
    body: ValueOf<"struct">,
    { entriesInError }: { entriesInError: boolean },
  ): void {
    const isOptional = (key: string, field: Binding): boolean =>
      body.role === "vocabulary" && !field.malformed && !body.required?.has(key);
    const noUnits = [
      ...[...(body.definitions ?? [])].map(([name, definition]) => ({
        what: `${quoted(`#${name}`)}, a definition,`,
        at: definition.span,
      })),
      ...(body.keyRules ?? []).map((rule) => ({ what: "a key rule", at: rule.span })),
      ...(body.requirements ?? []).map((requirement) => ({ what: "a conditional requirement", at: requirement.span })),
      ...[...body.fields].flatMap(([key, field]) =>
        isOptional(key, field) ? [{ what: "an optional field", at: field.span }] : [],
      ),
    ];
    for (const { what, at } of noUnits) this.refuseNoUnit(entry, what, at);
    const units = new Map([...body.fields].filter(([key, field]) => !isOptional(key, field)));
    if (units.size === 0 && !entriesInError && !noUnits.length) {
      this.evaluator.fail(
        "bad-axis",
        `~${entry.name}: a measure declares at least one unit, as \`name: size\``,
        entry.span,
      );
      return;
    }
    this.evaluator.units.declareUnits(entry.name, units);
  }
}
