/** One factor of a unit, `s` in `m/s²` is `{ name: "s", power: -2 }`. */
export interface UnitTerm {
  readonly name: string;
  readonly power: number;
}

const SUPERSCRIPT_DIGIT_TEXT = "⁰¹²³⁴⁵⁶⁷⁸⁹";
/** Each superscript digit, to the digit it writes. */
export const SUPERSCRIPT_DIGITS: ReadonlyMap<string, number> = new Map(
  [...SUPERSCRIPT_DIGIT_TEXT].map((digit, value) => [digit, value]),
);
export const SUPERSCRIPT_MINUS = "⁻";

const superscript = (power: number): string =>
  (power < 0 ? SUPERSCRIPT_MINUS : "") +
  [...String(Math.abs(power))].map((digit) => SUPERSCRIPT_DIGIT_TEXT[Number(digit)]).join("");

/** `km/h`, `m²`, `kg·m/s²`, `s⁻¹`: positive powers first, then the rest after one `/`. */
export function unitText(terms: readonly UnitTerm[]): string {
  const factor = (name: string, power: number): string => (power === 1 ? name : name + superscript(power));
  const above = terms.filter((term) => term.power > 0);
  const below = terms.filter((term) => term.power < 0);
  if (!above.length) return below.map((term) => factor(term.name, term.power)).join("·");
  const numerator = above.map((term) => factor(term.name, term.power)).join("·");
  return below.length ? `${numerator}/${below.map((term) => factor(term.name, -term.power)).join("·")}` : numerator;
}

/** A unit's terms: those it carries, or its one name to the first power. */
export function unitTerms(unit: { unit: string; terms?: readonly UnitTerm[] }): readonly UnitTerm[] {
  return unit.terms ?? [{ name: unit.unit, power: 1 }];
}

/** The one name a unit is, to the first power; undefined where it is a product or a power. */
export function singleUnitName(terms: readonly UnitTerm[]): string | undefined {
  return terms.length === 1 && terms[0]!.power === 1 ? terms[0]!.name : undefined;
}
