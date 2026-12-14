import { Budget } from "./budgets.ts";
import { getOrCreate } from "./collections.ts";
import { Errors, type TreadleError } from "./errors.ts";
import type { Evaluation } from "./evaluation.ts";
import type { Evaluator } from "./evaluator.ts";
import { nestedTooDeep, withinHostStack } from "./host-stack.ts";
import { noPlace, writtenInFragment } from "./source.ts";
import {
  applyRequirements,
  checkClosedness,
  claimsHeld,
  reportAmbiguousReads,
  reportDemandsOf,
  settleUndecidedDisjunctions,
} from "./sweep.ts";
import { keptBy, verify } from "./treadle.ts";
import { BOTTOM, isClaim, isKeyed, isShape, type Value } from "./value.ts";
import { type Reached, walker } from "./value-walk.ts";

/** What a host's meet gives: the value, and what is wrong in it that the load did not say. */
export interface MeetResult {
  /** `left & right`, read whole: ⊥ where a budget or this host's stack stopped the meet. */
  readonly value: Value;
  /** What the meet found wrong, each fault once and none the load said; where a budget stopped it, why. */
  readonly errors: readonly TreadleError[];
}

/** What a host's questions of a load read: the load's evaluator, what the load said, and where each claim is. */
interface LoadRead {
  readonly evaluator: Evaluator;
  /** What the load has said: what it met, and once it is verified, all it found. */
  readonly errors: Errors;
  /** Each claim the root holds, by its value: where it is. */
  readonly claims: WeakMap<Value, Reached>;
  /** Each value a host's meet made from claims the root holds: where they are. */
  readonly metFrom: WeakMap<Value, readonly Reached[]>;
}

const READS = new WeakMap<Evaluation, LoadRead>();

/** What a host's questions read of `evaluation`: the load verified first, so each answers alike whether or not the host verified it (SPEC §12.6). */
const readOf = (evaluation: Evaluation): LoadRead =>
  getOrCreate(READS, evaluation, () => {
    verify(evaluation);
    return {
      evaluator: keptBy(evaluation).evaluator,
      errors: keptBy(evaluation).errors,
      claims: withinHostStack(
        () => claimsHeld(evaluation.root),
        () => new WeakMap(),
      ),
      metFrom: new WeakMap(),
    };
  });

/** Where the claims that write `value` are: the load's own, those a host's meet made it from, or none. */
const writersOf = (read: LoadRead, value: Value): readonly Reached[] => {
  const held = read.claims.get(value);
  return held ? [held] : (read.metFrom.get(value) ?? []);
};

/** `left & right` as a document would write it, read in `evaluation`'s load: it says nothing the load said, a value met with a shape it was written against is that value, it spends the load's budgets on counters of its own, and it says what it finds where the value judged was written, at no place beside a value the host built (SPEC §3.3, §12.6). */
export function meet(evaluation: Evaluation, left: Value, right: Value): MeetResult {
  if (writtenAgainst(right, left)) return { value: right, errors: [] };
  if (writtenAgainst(left, right)) return { value: left, errors: [] };
  const read = readOf(evaluation);
  const { evaluator } = read;
  const built = [left, right].filter((operand) => !isShape(operand) && !writersOf(read, operand).length);
  const { value, said } = asked(read, "this meet", () =>
    evaluator.meets.byHost(() => {
      for (const operand of built) madeBottomsSaid(operand, evaluator);
      const judgedBefore = evaluator.setAside.judged.length;
      const met = evaluator.meets.meet(left, right, noPlace());
      evaluator.thunks.forceWhole(met);
      evaluator.setAside.judge(met);
      applyRequirements(evaluator, met);
      checkClosedness(evaluator, met, { judged: evaluator.setAside.judged.slice(judgedBefore) });
      // What a load's last sweep settles, the meet settles too (SPEC §3.4).
      const settled = settleUndecidedDisjunctions(evaluator, met);
      reportAmbiguousReads(evaluator, settled);
      return settled;
    }),
  );
  const writers = [left, right].flatMap((operand) => writersOf(read, operand));
  if (writers.length && value.kind !== "bottom") read.metFrom.set(value, writers);
  return { value, errors: said };
}

/** The demands `value` leaves unanswered (SPEC §4.3) that `evaluation`'s load did not say — required fields with no answer, and unmet requirements — each where the claim that writes its container was written; then, where a budget or this host's stack stopped the walk, why. */
export function unansweredDemands(evaluation: Evaluation, value: Value): TreadleError[] {
  const read = readOf(evaluation);
  const writers = writersOf(read, value);
  const found = unsaidBy(read);
  const budget = new Budget(evaluation.budget.budgets);
  withinHostStack(
    () => reportDemandsOf(read.evaluator, value, writers[0]?.span ?? noPlace, budget, (error) => found.say(error)),
    () => budget.exhaust("budget-depth", nestedTooDeep("this value")),
  );
  return budget.exhaustion ? [...found.list, budget.exhaustion] : [...found.list];
}

/** What a host's question says: each fault once, none the load said, whatever it says of it (SPEC §12.6). */
const unsaidBy = (read: LoadRead): Errors => new Errors({ errors: read.errors, byTerms: true });

/** What `ask` gives, read by the load's evaluator on fresh counters of its budgets, and what it said, the load's errors and reads left as they were; past a budget or this host's stack, ⊥, and why (SPEC §11). */
function asked(read: LoadRead, what: string, ask: () => Value): { value: Value; said: TreadleError[] } {
  const { evaluator } = read;
  const said = unsaidBy(read);
  const { value, exhaustion } = evaluator.saying(said, () =>
    evaluator.budget.afresh(() =>
      withinHostStack(ask, () => {
        evaluator.budget.exhaust("budget-depth", nestedTooDeep(what));
        return BOTTOM;
      }),
    ),
  );
  return exhaustion ? { value: BOTTOM, said: [...said.list, exhaustion] } : { value, said: [...said.list] };
}

/** Says each ⊥ the host made in `value`, which the meet reads as a load reads it: its error, led by its path (SPEC §12.6). */
function madeBottomsSaid(value: Value, evaluator: Evaluator): void {
  walker({
    budget: evaluator.budget,
    children: (holder, at, reach) => {
      if (isKeyed(holder)) {
        for (const binding of holder.fields.values()) if (binding.value) reach(binding.value, () => at);
      } else if (holder.kind === "list") {
        for (const item of holder.items) reach(item, () => at);
      }
    },
    enter: (reached) => {
      if (reached.kind === "bottom" && reached.error && !writtenInFragment(reached.error.span)) {
        evaluator.say([reached.error]);
      }
    },
  })(value, { path: [], span: noPlace });
}

/** Whether `value` was written against `shape`: a shape it was conformed to, a definition its provenance holds or those compose, or a disjunction it took an arm of (SPEC §3.3, §4.5, §12.6). */
function writtenAgainst(value: Value, shape: Value): boolean {
  if (!isKeyed(value) && !(value.kind === "type" && value.provenance?.length)) return false;
  const shapes = new Set<Value>();
  const toVisit: Value[] = [value];
  for (let next = toVisit.pop(); next; next = toVisit.pop()) {
    const parts = [
      ...(isClaim(next) ? (next.shapesMet ?? []) : []),
      ...(next.kind === "struct" || next.kind === "type" ? (next.provenance ?? []) : []).map(
        (definition) => definition.value,
      ),
    ];
    for (const part of parts) {
      if (part && !shapes.has(part)) {
        shapes.add(part);
        toVisit.push(part);
      }
    }
  }
  const among = (read: Value): boolean => [...shapes].some((held) => readingOf(held, read));
  return among(shape) || (shape.kind === "disjunction" && shape.arms.some((arm) => among(arm.value)));
}

/** Whether `one` and `other` are one shape, or readings of it that name it: the same fields, arms or items. */
function readingOf(one: Value, other: Value): boolean {
  if (one === other) return true;
  if (isKeyed(one)) return isKeyed(other) && one.fields === other.fields;
  if (one.kind === "disjunction") return other.kind === "disjunction" && one.arms === other.arms;
  if (one.kind === "list") return other.kind === "list" && one.items === other.items && one.tail === other.tail;
  return false;
}
