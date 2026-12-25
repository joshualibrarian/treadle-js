import { answers, answersAsBuilt, holdsBottom, isMalformedArm, markMalformedArm } from "./answers.ts";
import { type ArmReader, type MarkedArm, mergedArms } from "./arm-comparison.ts";
import type { Budget } from "./budgets.ts";
import { pushAll } from "./collections.ts";
import { disjunctionOf, marksOfMeeting, mergedMarks } from "./defaults.ts";
import { type ErrorCode, faultFacts, type TreadleError, withFault } from "./errors.ts";
import {
  describesOnly,
  judgedByNoShape,
  type Path,
  type Requirement,
  writtenOnlyByMalformedEntries,
} from "./fields.ts";
import { admits } from "./key-rules.ts";
import type { HeldAside, Meet } from "./meet.ts";
import type { Landing } from "./meet-context.ts";
import { listed, MOST_ARMS, quoted, withArticle } from "./message-text.ts";
import { claimsOf, termOf } from "./placement.ts";
import type { Span } from "./source.ts";
import {
  BOTTOM,
  defaultsOf,
  definitionOfList,
  isClaim,
  isKeyed,
  isShape,
  isTop,
  type KeyedValue,
  type KeyRule,
  type Lazy,
  notedAt,
  roleOf,
  sameScalar,
  shapesIn,
  type Value,
  type ValueOf,
} from "./value.ts";
import { keyedText, numberTypeText, pathPrefix, pathText, toldApart, valueText } from "./value-text.ts";

type Disjunction = ValueOf<"disjunction">;

/** @internal Where an arm's own meet left a ⊥ in it, from the arm, and where what it refused is written. */
export interface Refutation {
  at: Path;
  written?: Span;
}

/** Whether `value` refutes a choice of `chosen` without reading a field: it and one of them differ in kind, or are scalars that differ, or they hold one definition two strings give apart (SPEC §3.2, §3.3, §3.4). */
function refutesChoice(chosen: readonly Value[], value: Value): boolean {
  return chosen.some((other) => differInKind(other, value)) || definitionsDiffer([...chosen, value]);
}

/** Whether a claim among the values a choice meets has a key no shape among them admits, nor any the claims conform to `around` them (SPEC §3.3, §4.2). */
function refutedByKeys(chosen: readonly Value[], around: readonly KeyedValue[], budget: Budget): boolean {
  const shapes = chosen.flatMap(shapesIn);
  if (!shapes.length) return false;
  shapes.push(...around);
  return chosen.some(
    (value) =>
      isClaim(value) &&
      [...value.fields].some(
        ([key, field]) =>
          !judgedByNoShape(field) && !writtenOnlyByMalformedEntries(field) && !admits(shapes, key, budget),
      ),
  );
}

/** Whether two of the values hold a definition of one name that two strings give apart (an `#is` one gives as "assembly"
 *  and another as "part"): their meet conflicts there, so the choice is refused before it is worked out (SPEC §3.2, §3.4). */
function definitionsDiffer(chosen: readonly Value[]): boolean {
  const given = new Map<string, string>();
  for (const value of chosen) {
    if (!isKeyed(value)) continue;
    for (const [name, definition] of value.definitions ?? []) {
      const said = definition.value;
      if (said?.kind !== "string") continue;
      const other = given.get(name);
      if (other !== undefined && other !== said.value) return true;
      given.set(name, said.value);
    }
  }
  return false;
}

/** Whether, beside a claim, a shape among the values a choice meets demands a key that nothing among them names, those `beneath` an edit giving no data (SPEC §4.3, §9). */
function demandsUnnamed(
  chosen: readonly Value[],
  { read, beneath }: { read: ArmReader | undefined; beneath: readonly boolean[] },
): boolean {
  return (
    chosen.some(isClaim) &&
    chosen.some((value, at) => isShape(value) && leavesDemandUnnamed(value, chosen, { gives: !beneath[at], read }))
  );
}

/** Whether `shape` demands a key that nothing else among `chosen` names — an entry, a field, a generator that may give it, or a conditional requirement's body — and that it gives no data, where it `gives` any (SPEC §4.3, §9). */
function leavesDemandUnnamed(
  shape: KeyedValue,
  chosen: readonly Value[],
  { gives, read }: { gives: boolean; read: ArmReader | undefined },
): boolean {
  for (const key of shape.required ?? []) {
    const own = shape.fields.get(key);
    if (!own || describesOnly(own)) continue;
    const named = chosen.some((other) => other !== shape && isKeyed(other) && namesKey(other, key));
    if (named || namesKey(shape, key, { ownFields: false })) continue;
    if (!gives) return true;
    const given = own.state === "done" ? own.value : read?.field(shape, key, own);
    if (given !== undefined && !answers(given)) return true;
  }
  return false;
}

/** Whether `value` names `key`: among its fields, by a generator that may give it, or in a conditional requirement's body, one not read yet among them. */
function namesKey(value: KeyedValue, key: string, { ownFields = true } = {}): boolean {
  if (ownFields && value.fields.has(key)) return true;
  if (value.generators?.some((generator) => generator.mayGive(key))) return true;
  return (value.kind === "struct" ? (value.requirements ?? []) : []).some((requirement) => {
    const body = requirement.shape.known?.();
    return body === undefined || (isKeyed(body) && body.fields.has(key));
  });
}

/** Whether two definite values differ in kind, or are scalars that differ, which no meet reconciles: a container meets no scalar nor a constraint on scalars (SPEC §3.3). */
function differInKind(one: Value, other: Value): boolean {
  const kinds = [containerKind(one), containerKind(other)];
  if (kinds[0] && kinds[1]) {
    if (kinds[0] === kinds[1]) return false;
    const empty = (value: Value, sequence: Value): boolean =>
      value.kind === "list" && value.items.length === 0 && !value.tail && sequence.kind === "sequence";
    return !empty(one, other) && !empty(other, one);
  }
  if (kinds[0] || kinds[1]) {
    const unkeyed = kinds[0] ? other : one;
    return (
      SCALAR_DATA.has(unkeyed.kind) ||
      SCALAR_CONSTRAINTS.has(unkeyed.kind) ||
      (unkeyed.kind === "type" && !isTop(unkeyed))
    );
  }
  return SCALAR_DATA.has(one.kind) && SCALAR_DATA.has(other.kind) && sameScalar(one, other) === false;
}

/** The kind of container a value is, where it is one. */
const containerKind = (value: Value): string | undefined =>
  value.kind === "struct" || value.kind === "sequence" || value.kind === "list" ? value.kind : undefined;

/** The kinds of scalar that state a datum, no type or constraint. */
const SCALAR_DATA: ReadonlySet<Value["kind"]> = new Set([
  "number",
  "string",
  "boolean",
  "null",
  "instant",
  "tagged",
  "quantity",
]);

/** The kinds of constraint that admit only scalars. */
const SCALAR_CONSTRAINTS: ReadonlySet<Value["kind"]> = new Set(["range", "pattern", "measure", "keys"]);

/** What made an arm fall: the code of its first fault, and where, from the field the disjunction is at. */
export interface Fault {
  code: ErrorCode;
  at: Path;
  /** Where what the arm refuses is written. */
  written?: Span;
}

/** A code a choice of arms is refused by at the disjunction's field, and the term that refuses it, where it is known. */
interface Refused {
  code: ErrorCode;
  term?: Value;
}

/** The codes of what a probe said at `path` itself, by `term` where it is known. */
const refusedAt = (said: readonly TreadleError[], path: Path, term: Value | undefined): Refused[] =>
  said
    .filter((error) => faultFacts(error).field?.length === path.length)
    .map(({ code }) => (term ? { code, term } : { code }));

/** The code every choice is refused by, the first the first choice's terms give, and the term that refuses each, where they write it alike (SPEC §3.4). */
function sharedRefusal(refusals: readonly (readonly Refused[])[]): Refused | undefined {
  const [head, ...rest] = refusals;
  const code = head?.find(({ code }) => rest.every((choice) => choice.some((refused) => refused.code === code)))?.code;
  if (!code) return undefined;
  const terms = refusals.map((choice) => choice.find((refused) => refused.code === code)?.term);
  const [term] = terms;
  return term && terms.every((other) => other && valueText(other) === valueText(term)) ? { code, term } : { code };
}

/** What the arms of `arms` say of `written` where they refuse it by one code, where it has words of its own. */
function sharedMessage({ code, term }: Refused, written: string, arms: string): string | undefined {
  const by = term ? valueText(term) : arms;
  if (code === "type-mismatch") return `${written} is not ${withArticle(arms)}`;
  if (code === "out-of-range") return `${written} is outside ${by}`;
  if (code === "pattern-mismatch") return `${written} does not match ${by}`;
  return undefined;
}

/** Each claim's arm lands where it is met. */
const LANDS_WHERE_MET: Landing = () => true;
/** No arm lands: each is read as written. */
const AS_WRITTEN: Landing = () => false;

/** The most arms' faults a message gives, and the most defaults it names. */
const MOST_REASONS = 3;
const MOST_DEFAULTS = 3;

/** A value a chain's meet takes, met from the chain's values at positions `from` to `to`. */
export interface Chosen {
  value: Value;
  from: number;
  to: number;
}

/** How a chain's meet meets the values it is handed, in that order. */
export type Combine = (chosen: readonly Chosen[]) => Value;

/** What a meet of a choice made beside its value: what its probe read, to keep or take back, what it set aside, the values it landed, and what it was met from. */
interface Made {
  kept?: (keeps: boolean) => void;
  asides: readonly HeldAside[];
  landed: readonly Value[];
  from: readonly Made[];
}

/** A choice of arms met as far as it is chosen: its value, the marks it carries and how it was made; met first where a scalar arm spells it (SPEC §3.4, §3.7). */
interface Survivor extends Chosen, MarkedArm {
  armFirst: boolean;
  made: Made;
}

/** Disjunctions distributed over what they meet: a chain folded left to right, what survives so far met with each arm of the next value, what survives merged after each step, its marks deciding the default (SPEC §3.4). */
export class DisjunctionMeet {
  constructor(private readonly meet: Meet) {}

  /** `values`, a chain in written order, met with each disjunction among them distributed: folded left to right, what survives so far met with each arm of the next value by `combine`, probed; a meet that is ⊥, or that its own meet refutes, drops; what survives merged after each step, its default decided by its marks; none surviving, `no-disjunct`. A claim's container is conformed to every shape the chain holds together, so where one is among `values` each whole choice is met as one chain. Where `values` are the `whole` of what meets there, a choice that leaves a demand unnamed drops unprobed; those `beneath` an edit give no data (SPEC §3.3, §3.4, §9, §11, §12.2). */
  distributed(
    values: readonly Value[],
    path: Path,
    combine: Combine,
    { whole = false, beneath = [] }: { whole?: boolean; beneath?: readonly boolean[] } = {},
  ): Value {
    const disjunctions = values.filter((value): value is Disjunction => value.kind === "disjunction");
    const [first] = disjunctions;
    if (!first) return combine(values.map((value, at) => ({ value, from: at, to: at })));
    // `d & d` is `d`: references share their arms, and a narrowed disjunction has its own.
    if (values.length === 2 && disjunctions.length === 2 && disjunctions[1]!.arms === first.arms) return first;
    const others = values.filter((value) => value.kind !== "disjunction");
    // An arm that holds a ⊥ makes its disjunction ⊥ where it is read, a meet too, saying nothing more; met with no container, an arm lands nowhere and is read as written (SPEC §12.2).
    const lands = others.some(isKeyed) || disjunctions.length > 1 ? LANDS_WHERE_MET : AS_WRITTEN;
    if (disjunctions.some((disjunction) => this.holdsBottomSaid(disjunction, lands))) return BOTTOM;
    // An arm that names a field a malformed entry of a claim writes meets its ⊥, said already: so does the disjunction (SPEC §12.2).
    if (disjunctions.some((disjunction) => others.some((other) => meetsMalformedField(disjunction, other))))
      return BOTTOM;
    const choices = new Choices(this.meet, values, combine, { whole, beneath });
    const survivors = choices.survivors();
    const { asides, landed } = choices.settled(survivors ?? []);
    if (!survivors) return BOTTOM;
    // A claim's arm that lands nowhere is read as written, and a ⊥ it holds makes the disjunction ⊥, saying nothing more (SPEC §3.5, §12.2).
    if (
      survivors.length &&
      disjunctions.some((disjunction) => this.holdsBottomSaid(disjunction, (arm) => landed.has(arm)))
    )
      return BOTTOM;
    const markedTwice = disjunctions.find(markedMoreThanOnce);
    if (survivors.length) this.meet.keepAsides(asides);
    const [offered] = others.length ? others : disjunctions.slice(1);
    return this.fromSurvivors(survivors, path, {
      markedTwice,
      at: notedAt(first),
      claims: offered && claimsOf(this.meet, first, offered),
      noneSurvive: () => {
        if (disjunctions.some((disjunction) => this.holdsBottomSaid(disjunction, AS_WRITTEN))) return BOTTOM;
        const texts = armsTexts(disjunctions);
        const written = [...texts.slice(1), ...others.map(keyedText)].join(" & ") || texts[0]!;
        const faults = this.meet.quiet ? new Map<number, Fault>() : this.faultsOf(choices, first, path);
        const refused = this.meet.quiet ? undefined : choices.refusals(path);
        const shared = refused && sharedRefusal(refused.choices);
        const refusedAt = first.arms
          .map(({ value }, index) => (isKeyed(value) || value.kind === "list" ? faults.get(index) : undefined))
          .find((fault) => fault?.at.length)?.written;
        const second = offered ?? first;
        return this.meet.fail(
          shared?.code ?? "no-disjunct",
          path,
          () =>
            (shared && sharedMessage(shared, refused?.value ? keyedText(refused.value) : written, texts[0]!)) ??
            `no arm of ${texts[0]} admits ${written}`,
          { first, second, valueJudged: true, note: "the arms", refusedAt },
          () =>
            reasons(first, faults, { refusing: others.length === 1 ? refusingShape(first, others[0]!) : undefined }),
        );
      },
    });
  }

  /** Each container arm of `first` met with the first arm of each other disjunction, and its first fault (SPEC §12.2). */
  private faultsOf(choices: Choices, first: Disjunction, path: Path): Map<number, Fault> {
    const faults = new Map<number, Fault>();
    for (const [index, { value: arm }] of first.arms.entries()) {
      if (!isKeyed(arm) && arm.kind !== "list") continue;
      const { value, said, refuted } = choices.probedApart(index);
      if (value.kind === "bottom" || refuted) faults.set(index, this.faultOf(said, refuted, path));
    }
    return faults;
  }

  /** What survives a meet, merged, its default decided by its arms' marks; a side marked twice keeps its say (SPEC §3.4). */
  private fromSurvivors(
    survivors: readonly MarkedArm[],
    path: Path,
    {
      markedTwice,
      claims,
      noneSurvive,
      at,
    }: { markedTwice: Disjunction | undefined; claims: Value | undefined; noneSurvive: () => Value; at?: Span },
  ): Value {
    if (!survivors.length) return noneSurvive();
    // One survivor keeps the role the meet gave it, not that of where the disjunction is written (SPEC §3.2).
    const [only] = survivors;
    if (only && survivors.length === 1) return only.value;
    // What survives of a disjunction is written where it is: a later error points at its arms (SPEC §12.2).
    const disjunction = { ...disjunctionOf(survivors), ...(at ? { metAt: at } : {}) };
    const defaults = defaultsOf(disjunction).map((arm) => arm.value);
    if (defaults.length <= 1) return disjunction;
    // Two defaults the other sides leave are the meet's own to say; else a side marked twice keeps its say (SPEC §3.4).
    const left = markedTwice
      ? defaultsOf(disjunctionOf(unmarkedBy(survivors, markedTwice))).map((arm) => arm.value)
      : defaults;
    const said = left.length > 1 ? this.twoDefaultsSurvive(path, left, claims) : markedTwice?.ambiguity;
    return said ? { ...disjunction, ambiguity: said } : disjunction;
  }

  /** Two defaults a meet leaves: reading the disjunction is ⊥, said at `claims`, else where it meets (SPEC §12.2). */
  private twoDefaultsSurvive(path: Path, defaults: readonly Value[], claims: Value | undefined): TreadleError {
    const named = listed(defaults.map(valueText), { most: MOST_DEFAULTS, last: " and " });
    const span = claims?.at ?? this.meet.later?.span ?? this.meet.span;
    const error: TreadleError = {
      code: "ambiguous-default",
      path: pathText(this.meet.about ?? path, { whole: true }),
      message: `${pathPrefix(path)}the meet leaves ${defaults.length} defaults, ${named}, so the disjunction has none`,
      span,
    };
    return withFault(error, { terms: [{ at: span }, ...defaults.map(termOf)] });
  }

  /** Why an arm fell, relative to `path`: the first fault its probe said at a field (SPEC §12.2). */
  private faultOf(said: readonly TreadleError[], refuted: Refutation | undefined, path: Path): Fault {
    for (const why of said) {
      const at = faultFacts(why).field?.slice(path.length);
      if (at) return { code: why.code, at, written: why.span };
    }
    return { code: "conflict", at: refuted?.at ?? [], ...(refuted?.written ? { written: refuted.written } : {}) };
  }

  /** Whether an arm holds a ⊥, at any depth, in what a key rule gives or in a conditional requirement's body, or is malformed, or a ⊥ source or guard left what decides its fields deciding nothing, each arm read first, a claim's that `lands` where it lands: it makes its disjunction ⊥, and nothing more is said (SPEC §3.5, §4.3, §12.2). */
  private holdsBottomSaid(disjunction: Disjunction, lands: Landing): boolean {
    const { readToCompare: read, readArms } = this.meet.hooks;
    readArms?.(disjunction, lands);
    const shapeOf = (lazy: Lazy): Value | undefined => (read ? read.shape(lazy) : lazy.get());
    const ruledBottom = (rule: KeyRule): boolean => rule.shape !== undefined && shapeOf(rule.shape)?.kind === "bottom";
    // A malformed entry in a requirement's body excuses its own demand and no other (SPEC §12.2).
    const requiredBottom = (rule: Requirement): boolean => {
      const body = shapeOf(rule.shape);
      return (
        isKeyed(body) &&
        [...body.fields].some(
          ([key, field]) =>
            !writtenOnlyByMalformedEntries(field) &&
            (read ? read.field(body, key, field) : field.value)?.kind === "bottom",
        )
      );
    };
    return (
      holdsBottom(disjunction) ||
      disjunction.arms.some(
        ({ value }) =>
          isKeyed(value) &&
          ((value.keyRules ?? []).some(ruledBottom) ||
            (value.kind === "struct" && (value.requirements ?? []).some(requiredBottom))),
      )
    );
  }
}

/** One distribution of a chain's disjunctions: each choice of arms met, probed, and how what survives was made (SPEC §3.4). */
class Choices {
  /** Each meet a choice survived, in the order made. */
  private readonly made: Made[] = [];
  /** Each position's arms, each a choice of itself; the value itself where it is no disjunction. */
  private readonly arms: readonly (readonly Survivor[])[];
  /** The fields each position's arms name. */
  private names: readonly ReadonlySet<string>[] | undefined;
  /** The last meet made: its positions — what survived so far and the next value's arms, or each value's where whole choices meet — and which of two holds the arms. */
  private lastMeet: { positions: readonly (readonly Survivor[])[]; arms?: 0 | 1 } | undefined;

  constructor(
    private readonly meet: Meet,
    private readonly values: readonly Value[],
    private readonly combine: Combine,
    private readonly judging: { whole: boolean; beneath: readonly boolean[] },
  ) {
    this.arms = values.map((value, at) => {
      const arms: readonly MarkedArm[] = value.kind === "disjunction" ? value.arms : [{ value }];
      return arms.map(({ value: arm, marks }) => ({
        value: arm,
        marks,
        from: at,
        to: at,
        armFirst: value.kind === "disjunction" && !isKeyed(arm) && arm.kind !== "list",
        made: { asides: [], landed: [arm], from: [] },
      }));
    });
  }

  /** What survives the chain, merged: folded a value at a step, what survives so far met with each arm of the next; where a claim's container is among the values, each whole choice met as one chain, so it is conformed to every shape the chain holds together; none where the steps run out (SPEC §3.3, §3.4, §11). */
  survivors(): Survivor[] | undefined {
    if (this.values.some(conforms)) {
      this.lastMeet = { positions: this.arms };
      const met = this.survivorsOf(choices(this.arms, this.meet.budget), true);
      return met && this.merged(met);
    }
    const [head, ...rest] = this.arms;
    let survivors = [...head!];
    for (const [at, arms] of rest.entries()) {
      if (!survivors.length) break;
      this.lastMeet = { positions: [survivors, arms], arms: arms.length > 1 || survivors.length === 1 ? 1 : 0 };
      const met = this.survivorsOf(choices([survivors, arms], this.meet.budget), at === rest.length - 1);
      if (!met) return undefined;
      survivors = this.merged(met);
    }
    return survivors;
  }

  /** Where no arm survives, why each choice of the meet that left none is refused: each code a term of its arms refuses it by at `path`, in order, a choice refuted before its last position by the values that refute it; and the `value` the arms meet, where one does (SPEC §3.4). */
  refusals(path: Path): { choices: Refused[][]; value?: Value } {
    const { positions, arms } = this.lastMeet ?? { positions: [] };
    const refused: Refused[][] = [];
    for (const sides of choices(positions, this.meet.budget, { refuted: true }))
      refused.push(this.refusedBy(sides, path, arms));
    if (this.meet.budget.exhausted) return { choices: [] };
    const other = arms === undefined ? undefined : positions[1 - arms];
    return { choices: refused, ...(other?.length === 1 ? { value: other[0]!.value } : {}) };
  }

  /** What refuses `sides`, met as one chain, at `path`: each term of each arm that joins several with `&`, else the chain, by the arm at `arms` (SPEC §3.4). */
  private refusedBy(sides: readonly Survivor[], path: Path, arms: number | undefined): Refused[] {
    const said = (chain: readonly Survivor[]): readonly TreadleError[] => {
      const probed = this.probed(chain);
      probed.made.kept?.(false);
      return probed.said;
    };
    const joined = sides.flatMap(({ value }, at) => (value.kind === "conjunction" ? [{ at, parts: value.parts }] : []));
    if (!joined.length) return refusedAt(said(sides), path, arms === undefined ? undefined : sides[arms]?.value);
    return joined.flatMap(({ at, parts }) =>
      parts.flatMap((term) =>
        refusedAt(said(sides.map((side, other) => (other === at ? { ...side, value: term } : side))), path, term),
      ),
    );
  }

  /** The first disjunction's `arm`th arm with the first arm of each other disjunction, met as one chain, probed, what its probe read taken back. */
  probedApart(arm: number): { value: Value; said: readonly TreadleError[]; refuted: Refutation | undefined } {
    const first = this.values.findIndex((value) => value.kind === "disjunction");
    const probed = this.probed(this.arms.map((arms, at) => (at === first ? arms[arm]! : arms[0]!)));
    probed.made.kept?.(false);
    return probed;
  }

  /** Keeps what the probes that made `survivors` read and takes back every other's: what those probes set aside, and the values they landed. */
  settled(survivors: readonly Survivor[]): { asides: HeldAside[]; landed: ReadonlySet<Value> } {
    const reached = new Set<Made>();
    const toVisit = survivors.map(({ made }) => made);
    for (let next = toVisit.pop(); next; next = toVisit.pop()) {
      if (reached.has(next)) continue;
      reached.add(next);
      pushAll(toVisit, next.from);
    }
    const asides: HeldAside[] = [];
    for (const made of this.made) {
      made.kept?.(reached.has(made));
      if (reached.has(made)) pushAll(asides, made.asides);
    }
    const landed = new Set<Value>();
    for (const made of reached) for (const value of made.landed) landed.add(value);
    return { asides, landed };
  }

  /** What survives each of `candidates`, cheapest first: one with a claim's key no shape among it admits is met only where nothing else survives; at the `last` value, one that leaves a demand unnamed drops where another answers every demand, as far as it is read, else the arms are judged together when the load is whole; none where the steps run out (SPEC §3.4, §4.3, §11). */
  private survivorsOf(candidates: Iterable<readonly Survivor[]>, last: boolean): Survivor[] | undefined {
    const { budget } = this.meet;
    const { readToCompare: read } = this.meet.hooks;
    const { whole, beneath } = this.judging;
    const survivors: Survivor[] = [];
    const unnamed: (readonly Survivor[])[] = [];
    const refused: (readonly Survivor[])[] = [];
    for (const sides of candidates) {
      if (budget.exhausted) return undefined;
      const chosen = sides.map(({ value }) => value);
      const below = sides.map(({ from, to }) => from === to && beneath[from] === true);
      if (refutedByKeys(chosen, this.meet.around, budget)) refused.push(sides);
      else if (last && whole && demandsUnnamed(chosen, { read, beneath: below })) unnamed.push(sides);
      else pushAll(survivors, this.survivorsOfMeet(sides));
    }
    if (unnamed.length && !survivors.some(({ value }) => answersAsBuilt(value)))
      for (const sides of unnamed) pushAll(survivors, this.survivorsOfMeet(sides));
    if (!survivors.length) for (const sides of refused) pushAll(survivors, this.survivorsOfMeet(sides));
    return budget.exhausted ? undefined : survivors;
  }

  /** What survives `sides` met as one chain: its value, or each arm of a disjunction it makes, each judged where it was made; none where its meet is ⊥ or its own meet refutes it (SPEC §3.4, §12.2). */
  private survivorsOfMeet(sides: readonly Survivor[]): Survivor[] {
    const { value: met, refuted, made } = this.probed(sides);
    if (met.kind === "bottom" || refuted) {
      made.kept?.(false);
      return [];
    }
    this.made.push(made);
    const operands = sides.map(({ value }) => value);
    const marks = marksOfMeeting(sides.map((side) => side.marks));
    if (operands.some(isMalformedArm)) markMalformedArm(met);
    const meetOf = { from: sides[0]!.from, to: sides.at(-1)!.to, armFirst: sides.some((side) => side.armFirst), made };
    if (met.kind !== "disjunction") return [{ value: met, marks, ...meetOf }];
    const { refutes } = this.meet.hooks;
    return met.arms.flatMap((part) => {
      if (isMalformedArm(met)) markMalformedArm(part.value);
      if (refutes?.(part.value, [...operands, part.value])) return [];
      return [{ value: part.value, marks: marksOfMeeting([marks, part.marks]), ...meetOf }];
    });
  }

  /** `sides` met as one chain by `combine`, probed, a scalar arm first, keeping its spelling: what it makes and says, where its own meet refutes it, and how it was made (SPEC §3.4, §3.7). */
  private probed(sides: readonly Survivor[]): {
    value: Value;
    said: readonly TreadleError[];
    refuted: Refutation | undefined;
    made: Made;
  } {
    const ordered = sides.some(({ armFirst }) => armFirst)
      ? [...sides.filter(({ armFirst }) => armFirst), ...sides.filter(({ armFirst }) => !armFirst)]
      : sides;
    const described = this.described(ordered);
    const { value, said, asides, kept } = this.probing(() => this.combine(described));
    const refuted =
      value.kind === "bottom" || value.kind === "disjunction"
        ? undefined
        : this.meet.hooks.refutes?.(
            value,
            sides.map((side) => side.value),
          );
    return { value, said, refuted, made: { kept, asides, landed: [], from: sides.map((side) => side.made) } };
  }

  /** `sides` as `combine` takes them: each shape less the fields braces holding only annotations describe that no partner names, nor any value still to be chosen, and an arm elsewhere does (SPEC §3.4, §4.4). */
  private described(sides: readonly Survivor[]): Chosen[] {
    const later = Math.max(...sides.map(({ to }) => to)) + 1;
    return sides.map(({ value, from, to }, at) => {
      if (!describesSome(value)) return { value, from, to };
      this.names ??= this.values.map((each) => namedBy(each.kind === "disjunction" ? each.arms : [{ value: each }]));
      const { names } = this;
      const elsewhere = new Set(
        names.flatMap((named, position) => (position < from || position > to ? [...named] : [])),
      );
      const partners = new Set([
        ...sides.flatMap((partner, other) => (other === at ? [] : [...fieldNames(partner.value)])),
        ...names.slice(later).flatMap((named) => [...named]),
      ]);
      return { value: describingWhatPartnerNames(value, partners, elsewhere), from, to };
    });
  }

  /** What survives merged: an arm equal to an earlier one merged into it, with its marks and how it was made (SPEC §3.4). */
  private merged(survivors: readonly Survivor[]): Survivor[] {
    if (survivors.length < 2) return [...survivors];
    const { declarations, budget, hooks } = this.meet;
    return mergedArms(survivors, { units: declarations.units, budget, read: hooks.readToCompare }, (kept, equal) => ({
      ...kept,
      marks: mergedMarks(kept.marks, equal.marks),
      made: { asides: [], landed: [], from: [kept.made, equal.made] },
    }));
  }

  /** Meets an arm with the other side, saying nothing, and answers what it would have said. */
  private probing(meet: () => Value): {
    value: Value;
    said: TreadleError[];
    asides: readonly HeldAside[];
    kept: (keeps: boolean) => void;
  } {
    const probed = (): { value: Value; said: TreadleError[]; asides: readonly HeldAside[] } =>
      this.meet.inProbe(() => {
        const { result, asides } = this.meet.holdingAsides(() => this.meet.saidBy(meet));
        return { ...result, asides };
      });
    const { probe } = this.meet.hooks;
    if (!probe) return { ...probed(), kept: () => {} };
    // What the folds a probe reads say is the probe's too: kept with its arm, else taken back (SPEC §3.4, §12.2).
    const { value, kept } = probe(probed);
    return { ...value, kept };
  }
}

/** Whether meeting `value` judges closedness: a claim's container, or a disjunction with one among its arms (SPEC §3.3, §4.2). */
const conforms = (value: Value): boolean =>
  value.kind === "disjunction"
    ? value.arms.some((arm) => conforms(arm.value))
    : (isKeyed(value) || value.kind === "list") && roleOf(value) === "claim";

/** A disjunction's arms as a message lists them: by their definitions, a container by its keys; at most four. */
export function armsText(disjunction: Disjunction): string {
  return armsTexts([disjunction])[0]!;
}

/** Each of `disjunctions` as `armsText` writes it, the containers it shows written alike told apart across all of them. */
function armsTexts(disjunctions: readonly Disjunction[]): string[] {
  const written = (value: Value): string => definitionsOf(value) ?? keyedText(value);
  const shown = disjunctions.map(({ arms }) => arms.slice(0, MOST_ARMS + 1));
  const told = toldApart(
    shown.flatMap((arms) => arms.map(({ value }) => value)),
    written,
  );
  let next = 0;
  return disjunctions.map((disjunction, index) => {
    const arms = shown[index]!;
    const texts = told.slice(next, next + arms.length);
    next += arms.length;
    const number = numberTypeText(disjunction, written);
    if (number) return number;
    const marked = arms.map(({ isDefault }, at) => `${isDefault ? "*" : ""}${texts[at]}`);
    return listed(marked, { most: MOST_ARMS, separator: " | " });
  });
}

/** Whether meets left `disjunction` more than one default, so it has none (SPEC §3.4). */
const markedMoreThanOnce = (disjunction: Disjunction): boolean => defaultsOf(disjunction).length > 1;

/** `arms` without the `*`s `side`'s arms carry: as the meet's other sides mark them. */
function unmarkedBy(arms: readonly MarkedArm[], side: Disjunction): MarkedArm[] {
  const markings = new Set(side.arms.flatMap(({ marks }) => (marks ?? []).flatMap((way) => [...way.keys()])));
  return arms.map(({ value, marks }) => {
    const ways = (marks ?? []).map((way) => new Map([...way].filter(([marking]) => !markings.has(marking))));
    const kept = ways.filter((way) => way.size > 0);
    return kept.length ? { value, marks: kept } : { value };
  });
}

/** Whether an arm of `disjunction` names a field only a malformed entry of the claim `other` writes. */
function meetsMalformedField(disjunction: Disjunction, other: Value): boolean {
  if (!isClaim(other)) return false;
  const malformed = [...other.fields].flatMap(([key, field]) => (writtenOnlyByMalformedEntries(field) ? [key] : []));
  return malformed.some((key) => disjunction.arms.some(({ value }) => isKeyed(value) && value.fields.has(key)));
}

/** The fields a container names, required or optional; braces holding only annotations name none: they constrain nothing (SPEC §3.4, §4.4). */
function fieldNames(value: Value): ReadonlySet<string> {
  if (!isKeyed(value)) return new Set();
  return new Set([...value.fields].flatMap(([key, field]) => (describesOnly(field) ? [] : [key])));
}

/** Whether a shape holds a field braces holding only annotations write. */
function describesSome(value: Value): boolean {
  if (!isShape(value)) return false;
  for (const field of value.fields.values()) if (describesOnly(field)) return true;
  return false;
}

/** The fields some of `arms` name. */
const namedBy = (arms: readonly MarkedArm[]): ReadonlySet<string> =>
  new Set(arms.flatMap(({ value }) => [...fieldNames(value)]));

/** The shape `value`, less each field braces holding only annotations describe that no partner names and an arm elsewhere does: they describe a field in the arms that declare it, and extend none (SPEC §3.4, §4.4). */
function describingWhatPartnerNames(
  value: Value,
  partners: ReadonlySet<string>,
  elsewhere: ReadonlySet<string>,
): Value {
  if (!isShape(value)) return value;
  const dropped = new Set(
    [...value.fields]
      .filter(([key, field]) => describesOnly(field) && elsewhere.has(key) && !partners.has(key))
      .map(([key]) => key),
  );
  if (!dropped.size) return value;
  const fields = new Map([...value.fields].filter(([key]) => !dropped.has(key)));
  const required = value.required && new Set([...value.required].filter((key) => !dropped.has(key)));
  return { ...value, fields, ...(required ? { required } : {}) };
}

/** Each choice of one of each position's arms, the first position's outermost, none that a value refutes by kind or definition beside the values chosen before it, or, where `refuted`, those values and it; a step for each choice carried past a second position, and none once the steps run out (SPEC §3.4, §11). */
function* choices(
  positions: readonly (readonly Survivor[])[],
  budget: Budget,
  { refuted = false }: { refuted?: boolean } = {},
): Generator<readonly Survivor[]> {
  const last = positions.length - 1;
  const chosen: Survivor[] = [];
  const at = positions.map(() => -1);
  let depth = 0;
  while (depth >= 0) {
    const arms = positions[depth]!;
    const before = chosen.slice(0, depth).map(({ value }) => value);
    let next = at[depth]! + 1;
    for (; next < arms.length && refutesChoice(before, arms[next]!.value); next++)
      if (refuted) yield [...chosen.slice(0, depth), arms[next]!];
    if (next >= arms.length) {
      at[depth--] = -1;
      continue;
    }
    at[depth] = next;
    chosen[depth] = arms[next]!;
    if (depth === last) yield chosen.slice(0, depth + 1);
    else if (depth > 0 && !budget.spendStep()) return;
    else depth++;
  }
}

/** The shape that judges a claim's arms, as a reason names it: by its definitions, else as the shape; none where the arms are no claim's. */
function refusingShape(disjunction: Disjunction, other: Value): string | undefined {
  const claims = disjunction.arms.every(({ value }) => !isKeyed(value) || value.role === "claim");
  if (!claims || !isShape(other)) return undefined;
  return definitionsOf(other) ?? "the shape";
}

/** The definitions an arm was written against, `#circle & #labelled`, where it has any. */
function definitionsOf(arm: Value): string | undefined {
  const listed = arm.kind === "list" ? definitionOfList(arm) : undefined;
  const named =
    arm.kind === "struct"
      ? (arm.provenance ?? []).map((definition) => definition.key)
      : listed !== undefined
        ? [listed]
        : undefined;
  return named?.length ? named.map((name) => `#${name}`).join(" & ") : undefined;
}

/** Each container arm's first fault, in words from its code and path, never its message; once where all agree. Where the arms are a claim's and `refusing` names the shape that judges them, it is said from that shape's side. */
export function reasons(
  disjunction: Disjunction,
  faults: ReadonlyMap<number, Fault>,
  { refusing }: { refusing?: string } = {},
): string {
  const given = disjunction.arms.flatMap(({ value: arm }, index) => {
    const fault = faults.get(index);
    if ((!isKeyed(arm) && arm.kind !== "list") || !fault?.at.length) return [];
    const verb =
      fault.code === "field-not-allowed" ? "has no" : fault.code === "missing-required" ? "lacks" : "refuses";
    return [{ arm: definitionsOf(arm) ?? `arm ${index + 1}`, verb, field: quoted(pathText(fault.at)) }];
  });
  const [first] = given;
  if (!first) return "";
  if (refusing) {
    const said = given.map(({ arm, verb, field }) =>
      verb === "has no"
        ? `${refusing} refuses ${field}`
        : verb === "lacks"
          ? `${arm} lacks ${field}`
          : `${arm}'s ${field} is refused`,
    );
    return ` — ${listed([...new Set(said)], { most: MOST_REASONS })}`;
  }
  if (
    given.length === disjunction.arms.length &&
    given.every((reason) => reason.verb === first.verb && reason.field === first.field)
  ) {
    const every = first.verb === "has no" ? "no arm has" : `every arm ${first.verb}`;
    return ` — ${every} ${first.field}`;
  }
  const said = given.map((reason) => `${reason.arm} ${reason.verb} ${reason.field}`);
  return ` — ${listed(said, { most: MOST_REASONS })}`;
}
