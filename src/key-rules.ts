import type { Budget } from "./budgets.ts";
import { getOrCreate } from "./collections.ts";
import { notesBeside, type TreadleError, withWhatIsWrong } from "./errors.ts";
import {
  ANNOTATIONS,
  type Binding,
  fieldPath,
  judgedByNoShape,
  type Path,
  type Requirement,
  type Stamped,
  writtenOnlyByMalformedEntries,
} from "./fields.ts";
import { keyText, listed, MOST_KEYS, quoted } from "./message-text.ts";
import { parseUnit } from "./parser.ts";
import type { Pattern } from "./pattern.ts";
import { pastSigil, type Span } from "./source.ts";
import { dimensionOf, sameDimension } from "./units.ts";
import {
  claimShapes,
  type KeyedValue,
  type KeyPredicate,
  type KeyRule,
  type Lazy,
  peeked,
  TOP,
  type Value,
} from "./value.ts";
import { pathText, valueText } from "./value-text.ts";

/** Whether a conditional requirement is ⊥, arming nothing: `claim`'s shapes do not declare the field it names, or each field it requires (SPEC §4.3). */
export function armsNothing(rule: Requirement, claim: KeyedValue): boolean {
  const shapes = claimShapes(claim);
  const declared = (name: string): boolean => shapes.some((shape) => shape.fields.has(name));
  const body = peeked(rule.shape);
  return !declared(rule.whenPresent) || (body.kind === "struct" && ![...body.fields.keys()].every(declared));
}

/** A key rule that gives what it claims a shape, `_: T` rather than a bare test. */
export type ShapedKeyRule = KeyRule & { shape: Lazy };

/** What each key rule's pattern found of each name it was tried on, where what spends the budget keeps none of its own:
 *  a pattern answers a name once. */
const TRIED = new WeakMap<object, Map<string, boolean>>();

/** Whether `pattern` matches `key`, tried once; none where the budget stopped it. */
function matches(pattern: Pattern, key: string, budget: Budget): boolean | undefined {
  const tried = getOrCreate(budget.answers ?? TRIED, pattern, () => new Map<string, boolean>());
  const known = tried.get(key);
  if (known !== undefined) return known;
  const hit = pattern.test(key, budget);
  if (hit !== undefined) tried.set(key, hit);
  return hit;
}

/** Whether a key rule's test passes the field name `key` (SPEC §4.2). */
export function passes(predicate: KeyPredicate, key: string, budget: Budget): boolean {
  if (predicate.kind === "any") return true;
  if (predicate.kind === "facet") {
    return (
      predicate.keys?.includes(key) ?? (predicate.pattern ? matches(predicate.pattern, key, budget) === true : false)
    );
  }
  if (predicate.kind === "units") {
    const terms = parseUnit(key);
    const dimension = terms && dimensionOf(terms, predicate.units);
    return dimension !== undefined && typeof dimension !== "string" && sameDimension(dimension, predicate.dimension);
  }
  const pattern = predicate.pattern.get();
  // A key rule's test is a pattern literal (SPEC A.2), or ⊥ where the literal was refused.
  if (pattern.kind !== "pattern") return false;
  const hit = matches(pattern.pattern, key, budget);
  if (hit === undefined) return false;
  return predicate.kind === "excluding" ? !hit : hit;
}

/** The key rules claiming `key`: each literal's first, unless the literal names the key itself (SPEC §4.2). */
export function keyRulesClaiming(rules: readonly KeyRule[] | undefined, key: string, budget: Budget): KeyRule[] {
  if (!rules?.length) return [];
  const claiming: KeyRule[] = [];
  const decided = new Set<object | undefined>();
  for (const rule of rules) {
    if (decided.has(rule.sourceLiteral) || rule.sourceLiteral?.names.has(key)) continue;
    if (passes(rule.predicate, key, budget)) {
      decided.add(rule.sourceLiteral);
      claiming.push(rule);
    }
  }
  return claiming;
}

/** Whether a key rule gives what it claims a shape. */
export const isShaped = (rule: KeyRule): rule is ShapedKeyRule => rule.shape !== undefined;

/** Whether `shapes` admit a field `key`: one is open, or one names it, or a key rule of one claims it (SPEC §4.2). */
export function admits(shapes: readonly KeyedValue[], key: string, budget: Budget): boolean {
  return shapes.some(
    (shape) =>
      shape.closed !== true || shape.fields.has(key) || keyRulesClaiming(shape.keyRules, key, budget).length > 0,
  );
}

/** Whether the shapes a claim met refuse its field `key`: never one no shape judges (SPEC §4.2, §12.2). */
export function refusedByShapes(claim: KeyedValue, key: string, field: Binding, budget: Budget): boolean {
  if (judgedByNoShape(field) || writtenOnlyByMalformedEntries(field)) return false;
  const shapes = claimShapes(claim);
  return shapes.length > 0 && !admits(shapes, key, budget);
}

/** What a shape asks of its field `key`: the field it declares, then each key rule claiming the key (SPEC §4.2). */
export function demandsOn(
  shape: KeyedValue,
  key: string,
  budget: Budget,
  read: (field: Binding) => Value | undefined = (field) => field.value,
): Value[] {
  const declared = shape.fields.get(key);
  const value = declared ? read(declared) : undefined;
  const ruled = keyRulesClaiming(shape.keyRules, key, budget).map((rule) => rule.shape?.get() ?? TOP);
  return value ? [value, ...ruled] : ruled;
}

/** One value that asks what each of `demands` asks: their meet, or where they share no value, each asked in turn. */
export function demandedOf(
  demands: readonly Value[],
  meet: (a: Value, b: Value) => Value | undefined,
): Value | undefined {
  let met: Value | undefined = demands[0];
  for (const demand of demands.slice(1)) {
    met = met && meet(met, demand);
    if (met === undefined || met.kind === "bottom") return { kind: "conjunction", parts: [...demands] };
  }
  return met;
}

/** A matching or excluding test's pattern, by which two key rules are told alike. */
export function testPattern(predicate: KeyPredicate): Lazy | undefined {
  return predicate.kind === "matching" || predicate.kind === "excluding" ? predicate.pattern : undefined;
}

/** A field no closed shape the claim meets admits, said at its key with what the shapes admit. */
export function closedShapeRefusal(
  key: string,
  written: Span,
  shapes: readonly KeyedValue[],
  path: Path,
  { container, about }: { container?: Stamped; about?: Path } = {},
): TreadleError {
  const named = [...new Set(shapes.flatMap((shape) => [...shape.fields.keys()]))];
  const shown = named.slice(0, MOST_KEYS).map((name) => quoted(keyText(name)));
  const names = listed(shown, { more: named.length > MOST_KEYS });
  const ruled = [...new Set(shapes.flatMap((shape) => shape.keyRules ?? []).flatMap(admittedByRule))];
  const admitted = [names, ruled.join(" or ")].filter((part) => part).join(" and ");
  const tail = admitted ? ` — it admits only ${admitted}` : " — it admits none";
  const span = path.at(-1) === ANNOTATIONS ? pastSigil(written) : written;
  const closing = shapes.filter((shape) => shape.closed === true);
  const refusing = closing.find((shape) => shape.at) ?? closing[0] ?? shapes[0];
  const refused = fieldPath(path, key, container);
  const wrong = `${pathText(refused)}: its shape has no such field`;
  return withWhatIsWrong(
    {
      code: "field-not-allowed",
      path: pathText(about ?? refused, { whole: true }),
      message: `${wrong}${tail}`,
      span,
      ...notesBeside(span, refusing?.at ? [{ message: "the shape", span: refusing.at }] : []),
    },
    wrong,
  );
}

/** What a key rule admits, as a field the shape refuses is told: none where its test is ⊥. */
function admittedByRule(rule: KeyRule): string[] {
  const predicate = rule.predicate;
  if (predicate.kind === "any") return ["any name"];
  if (predicate.kind === "facet") return [`keys of ${quoted(`~${predicate.facet}`)}`];
  if (predicate.kind === "units") return [`units of ${quoted(`~${predicate.measure}`)}`];
  const pattern = predicate.pattern.get();
  if (pattern.kind !== "pattern") return [];
  return [`names ${predicate.kind === "excluding" ? "not " : ""}matching ${valueText(pattern)}`];
}
