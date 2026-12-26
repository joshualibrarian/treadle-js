import {
  armedRequirements,
  awaitsAnswer,
  holdsBottom,
  lackingBeyondShared,
  markBottomHeld,
  suppliesItself,
  takeDefault,
} from "./answers.ts";
import { ungrouped } from "./ast.ts";
import type { Budget } from "./budgets.ts";
import { getOrCreate } from "./collections.ts";
import { disjunctionOf } from "./defaults.ts";
import { armsText, type Fault, reasons } from "./disjunction-meet.ts";
import { notesBeside, type RelatedNote, type TreadleError, withFault } from "./errors.ts";
import type { Evaluator } from "./evaluator.ts";
import {
  ANNOTATIONS,
  type Binding,
  declarationStep,
  definitionStep,
  fieldPath,
  holdValue,
  isDefinitionStep,
  isUnfilled,
  LIST_TAIL,
  lastEdit,
  lastEditWritten,
  lastWritten,
  loadOrder,
  type Path,
  pathOf,
  pathTo,
  type Requirement,
  samePath,
  unfilledDeclaration,
  type WrittenOperand,
  writtenOperands,
} from "./fields.ts";
import { closedShapeRefusal, refusedByShapes, testPattern } from "./key-rules.ts";
import { keyText, quoted } from "./message-text.ts";
import { noPlace, type Span, spanKey, writtenInFragment } from "./source.ts";
import { describedExpr, namesRead, readsNameOutsideLiterals } from "./syntax.ts";
import {
  type Arm,
  BOTTOM,
  claimShapes,
  defaultsOf,
  isClaim,
  isConstraint,
  isKeyed,
  isOpen,
  isShape,
  itemsOf,
  type KeyedValue,
  madeByTreadle,
  notedAt,
  peeked,
  roleOf,
  type StructValue,
  type Value,
  type ValueOf,
} from "./value.ts";
import { keyedText, namesKeys, nothingFills, pathPrefix, pathText } from "./value-text.ts";
import { holdsParts, type Reach, type Reached, walker } from "./value-walk.ts";

/** A value set aside, or how to read it once the load is whole. */
export type Aside = Value | ((held: () => Value | undefined) => Value);

/** What the load judges once its value is whole: values no field holds, fields closed shapes refuse (SPEC §12.2). */
/** A value set aside and judged whole, at the path of the field it was written for. */
interface Judged {
  value: Value;
  path: Path;
}

export class SetAside {
  private readonly values: { value: Aside; path: Path; met?: boolean }[] = [];
  private readonly judgedValues: Judged[] = [];
  /** The first value set aside still to judge. */
  private next = 0;
  private added = 0;

  constructor(private readonly evaluator: Evaluator) {}

  /** Sets `values` aside, to be judged whole once the load's value is: each contribution is its own place; `met`, what several met to, judged for what their meet says alone (SPEC §12.2). */
  add(path: Path, values: readonly Aside[], { met = false }: { met?: boolean } = {}): void {
    this.added += values.length;
    for (const value of values) this.values.push({ value, path, ...(met ? { met } : {}) });
  }

  /** How many values were set aside so far, judged or not. */
  get total(): number {
    return this.added;
  }

  /** Sets aside a field a closed shape refuses, read once the load is whole as any contribution is (SPEC §12.2). */
  refused(field: Binding): void {
    const evaluator = this.evaluator;
    this.add(pathOf(field), [() => evaluator.within({ apartFromShapes: true }, () => evaluator.thunks.force(field))]);
  }

  /** What was set aside, judged whole once `root` is: what its generators give, reading where the field lands, too. */
  judge(root: Value): void {
    const evaluator = this.evaluator;
    // What the field `path` names holds once the load is whole.
    const heldAt = (path: Path) => (): Value | undefined => {
      let landed: Value | undefined = root;
      for (const step of path) landed = landed && evaluator.meets.childAt(landed, step);
      return landed;
    };
    for (let aside = this.values[this.next++]; aside; aside = this.values[this.next++]) {
      const { path } = aside;
      const value = typeof aside.value === "function" ? aside.value(heldAt(path)) : aside.value;
      if (isKeyed(value) && value.generators) {
        let landed: Value | undefined = root;
        for (const step of path) landed = landed && evaluator.meets.childAt(landed, step);
        evaluator.comprehensions.generateIn(
          value,
          { spanFor: (s) => s, path },
          { landed: isKeyed(landed) ? landed : value },
        );
      }
      evaluator.thunks.forceWhole(value);
      if (!aside.met) this.judgedValues.push({ value, path });
    }
    this.values.length = 0;
    this.next = 0;
  }

  /** What was set aside and judged whole, each contribution by itself, at the path of the field it was written for. */
  get judged(): readonly Judged[] {
    return this.judgedValues;
  }
}

const AT_THE_ROOT: Reached = { path: [], span: noPlace };

/** Where what a field leaves unanswered is said: the last claim to write it, else where what holds it is said, never a shape's field (SPEC §12.2). */
function unansweredAt(field: Binding, holder: () => Span): Span {
  let last: Span | undefined;
  for (const { span, shape } of writtenOperands(field)) {
    if (!shape && (!last || loadOrder(span.fragmentIndex) >= loadOrder(last.fragmentIndex))) last = span;
  }
  if (last) return last;
  const held = holder();
  return writtenInFragment(held) ? held : lastWritten(field);
}

/** What a claim holds as data: its fields but its definitions, and a list's items; nothing of a shape (SPEC §4.2). */
function heldData(holder: Value, { path, span }: Reached, reach: Reach<Reached>): void {
  if (isShape(holder)) return;
  if (isKeyed(holder)) {
    for (const [key, binding] of holder.fields) {
      if (!binding.value) continue;
      const replaced = reach(binding.value, () => ({
        path: fieldPath(path, key, holder),
        span: () => unansweredAt(binding, span),
      }));
      if (replaced) holdValue(holder.fields, key, binding, replaced);
    }
  } else if (holder.kind === "list") {
    for (const [index, item] of holder.items.entries()) {
      const replaced = reach(item, () => ({ path: pathTo(path, index), span }));
      if (replaced) holder.items[index] = replaced;
    }
  }
}

/** Where a walk reached a value: through `field`, where a field holds it. */
interface ReachedThrough extends Reached {
  readonly field?: Binding;
}

/** Every value below `holder`: fields, items, arms and parts; definitions, annotations and tails as asked. */
function everyPart(
  holder: Value,
  at: Reached,
  reach: Reach<ReachedThrough>,
  { definitions = false, annotations = false, tails = false } = {},
): void {
  if (isKeyed(holder)) {
    // A field is reached at the path where it is written, and a definition's field a claim holds, where the claim holds it.
    const inClaim = !at.path.some(isDefinitionStep);
    const reachField = (fields: Map<string, Binding>, key: string, binding: Binding, step: Path[number]): void => {
      if (binding.value === undefined) return;
      const written = binding.path;
      const path = (): Path =>
        written && !(inClaim && written.some(isDefinitionStep)) ? written : fieldPath(at.path, step, holder);
      const replaced = reach(binding.value, () => ({ path: path(), span: () => binding.span, field: binding }));
      if (replaced) holdValue(fields, key, binding, replaced);
    };
    for (const [key, binding] of holder.fields) reachField(holder.fields, key, binding, key);
    if (definitions) {
      for (const [name, binding] of holder.definitions ?? []) {
        reachField(holder.definitions!, name, binding, definitionStep(name));
      }
    }
    if (annotations && holder.annotations) {
      holder.annotations =
        reach(holder.annotations, () => ({ ...at, path: pathTo(at.path, ANNOTATIONS) })) ?? holder.annotations;
    }
  } else if (holder.kind === "list") {
    // An item is reached through no field of its own.
    for (const [index, item] of holder.items.entries()) {
      holder.items[index] = reach(item, () => ({ path: pathTo(at.path, index), span: at.span })) ?? item;
    }
    if (tails && holder.tail) {
      holder.tail = reach(holder.tail, () => ({ path: pathTo(at.path, LIST_TAIL), span: at.span })) ?? holder.tail;
    }
  } else if (holder.kind === "disjunction") {
    for (const [index, arm] of holder.arms.entries()) {
      const value = reach(arm.value, () => at);
      if (value) holder.arms[index] = { ...arm, value };
    }
  } else if (holder.kind === "conjunction") {
    for (const [index, part] of holder.parts.entries()) holder.parts[index] = reach(part, () => at) ?? part;
  }
}

/** Refuses a claim that holds itself, at the field closing the ring, or at the edit whose value it runs through; a shape may describe itself (SPEC §3.2, §12.2). */
export function refuseSelfContainingClaims(evaluator: Evaluator, root: Value): void {
  const { containment } = evaluator;
  const path: Value[] = [];
  const reached: ReachedThrough[] = [];
  const rings: Ring[] = [];
  const walk = walker<ReachedThrough>({
    budget: evaluator.budget,
    children: (holder, at, reach) => everyPart(holder, at, reach, { annotations: true }),
    replace: (child) => (child.kind === "deferred" ? child.get() : child),
    again: (child, reachedAt) => {
      const from = path.lastIndexOf(child);
      if (!containment.closesRing(path, child)) return undefined;
      const at = reachedAt();
      // A ring that runs through what an edit gives is the edit's: said at its value's last field on the ring (SPEC §12.2).
      const edges = [...reached.slice(from + 1), at];
      const editedAt = reached
        .slice(from)
        .findIndex(({ field }) => field !== undefined && lastEdit(field) !== undefined);
      const edited = reached[from + editedAt]?.field;
      const edit = edited && lastEditWritten(edited);
      const atEdit = edit && inEdit(edges.slice(editedAt), edit, evaluator);
      // A ring is said at the field that holds it, where that field is written; one through an edit's value, at the edit (SPEC §3.2, §12.2).
      const written = at.field?.chain[0]?.origin;
      const claimWrote = written?.length && !written.some(isDefinitionStep);
      const named = atEdit ?? (claimWrote ? { ...at, path: written } : at);
      // A step that moves along no path, as into an arm, runs through no field of its own.
      const steps = edges.filter((edge, index) => !samePath(edge.path, (edges[index - 1] ?? reached[from])?.path));
      joinRing(rings, { said: atEdit ?? at, named, edges, fields: new Set(steps.flatMap(fieldWritten)) });
      return BOTTOM;
    },
    enter: (value, at) => {
      path.push(value);
      reached.push(at);
    },
    leave: () => {
      path.pop();
      reached.pop();
    },
  });
  walk(root, AT_THE_ROOT);
  // Each contribution a ⊥ field set aside is its own place: a ring in it is said (SPEC §12.2).
  for (const { value, path: at } of evaluator.setAside.judged) walk(value, { path: at, span: noPlace });
  for (const { said, named } of rings) {
    const message = `${pathPrefix(named.path)}this claim contains itself — only a definition may describe itself`;
    evaluator.within({ path: named.path }, () => evaluator.fail("reference-cycle", message, said.span()));
  }
  // Every claim on a ring is ⊥, and so is whatever holds one, a contribution set aside too: nothing inside it is said (SPEC §3.2).
  if (!rings.length) return;
  const cut = walker<ReachedThrough>({
    budget: evaluator.budget,
    children: (holder, at, reach) => everyPart(holder, at, reach, { annotations: true }),
    replace: (child) => (containment.onRing(child) ? BOTTOM : child),
  });
  cut(root, AT_THE_ROOT);
  for (const { value, path: at } of evaluator.setAside.judged) cut(value, { path: at, span: noPlace });
}

/** A ring of claims: where the first walk to close it says it and the field it names, each edge it runs through, and the fields written on them. */
interface Ring {
  said: ReachedThrough;
  named: ReachedThrough;
  edges: ReachedThrough[];
  fields: Set<string>;
}

/** Where the field an edge runs through is written, where it runs through one. */
const fieldWritten = (edge: ReachedThrough): string[] => (edge.field ? [spanKey(edge.field.span)] : []);

/** Adds `ring` to `rings`: one ring with each that runs through a field it does, said where the first of them is. */
function joinRing(rings: Ring[], ring: Ring): void {
  const sharing = rings.filter(({ fields }) => [...ring.fields].some((field) => fields.has(field)));
  const [first] = sharing;
  if (!first) {
    rings.push(ring);
    return;
  }
  for (const shared of [ring, ...sharing.slice(1)]) {
    for (const field of shared.fields) first.fields.add(field);
    first.edges.push(...shared.edges);
    if (shared !== ring) rings.splice(rings.indexOf(shared), 1);
  }
}

/** Of a ring's `edges` from an edited field on, the last whose field `edit` writes, or an item, said where the edit writes it; none where the ring runs through no field the edit writes, as through a definition it names. */
function inEdit(
  edges: readonly ReachedThrough[],
  edit: Pick<WrittenOperand, "span" | "expr">,
  evaluator: Evaluator,
): ReachedThrough | undefined {
  const { span } = edit;
  const within = (written: Span): boolean =>
    written.fragmentIndex === span.fragmentIndex && written.start >= span.start && written.end <= span.end;
  const lastWrittenEdge = edges.filter(({ field }) => field !== undefined && within(field.span)).at(-1);
  if (lastWrittenEdge) return lastWrittenEdge;
  const [first] = edges;
  if (!first || first.field) return undefined;
  const index = first.path.at(-1);
  const { rest } = describedExpr(edit.expr);
  const list = rest && ungrouped(rest);
  const item = list?.kind === "list" && typeof index === "number" ? list.items[index] : undefined;
  const at = item ? evaluator.placedInFragment(item.span, span.fragmentIndex ?? 0) : span;
  return { ...first, span: () => at };
}

/** Refuses a field with annotations that no fragment declares (SPEC §4.4). */
export function refuseStrayAnnotations(evaluator: Evaluator, root: Value): void {
  const reported = new Set<Span>();
  walker({
    budget: evaluator.budget,
    children: (holder, at, reach) => everyPart(holder, at, reach, { definitions: true, tails: true }),
    enter: (value, { path }) => {
      if (!isKeyed(value)) return;
      for (const [key, binding] of value.fields) {
        if (!binding.annotationsOnly || reported.has(binding.span)) continue;
        reported.add(binding.span);
        const message = `${quoted(keyText(key))} has annotations, and no fragment declares it — an annotation describes a field, and declares none`;
        evaluator.within({ path: fieldPath(path, key, value) }, () =>
          evaluator.fail("unknown-name", message, binding.span),
        );
      }
    },
  })(root, AT_THE_ROOT);
}

/** Refuses each field no closed shape admits, in the load's value and in what was set aside (SPEC §4.2, §12.2). */
export function checkClosedness(
  evaluator: Evaluator,
  root: Value,
  { path: rootPath = [], judged = evaluator.setAside.judged }: { path?: Path; judged?: readonly Judged[] } = {},
): void {
  if (!holdsParts(root) && !judged.length) return;
  const refusals: Refusal[] = [];
  const disjunctions: ValueOf<"disjunction">[] = [];
  const walk = walker({
    budget: evaluator.budget,
    children: (holder, at, reach) => {
      if (holder.kind === "disjunction") for (const arm of holder.arms) reach(arm.value, () => at);
      else heldData(holder, at, reach);
    },
    enter: (value, { path }) => {
      if (value.kind === "disjunction") disjunctions.push(value);
      // An arm that holds a field its shape refuses holds a ⊥ already said (SPEC §3.4, §12.2).
      if (isClaim(value) && refuseUnadmittedFields(evaluator, value, path, refusals)) {
        for (const disjunction of disjunctions) markBottomHeld(disjunction);
      }
    },
    leave: (value) => {
      if (value.kind === "disjunction") disjunctions.pop();
    },
  });
  if (holdsParts(root)) walk(root, { path: rootPath, span: noPlace });
  for (const { value, path } of judged) walk(value, { path, span: noPlace });
  evaluator.say(sayRefusals(refusals));
}

/** A field its shapes refuse: where, the entry it is said at, and the field whose chain that entry is written in. */
interface Refusal {
  key: string;
  path: Path;
  claim: KeyedValue;
  shapes: readonly KeyedValue[];
  written: Span;
  origin?: Path;
}

/** Each refusal said at its own field, a claim's entry read by name the claim's where it is written (SPEC §12.2). */
function sayRefusals(refusals: readonly Refusal[]): TreadleError[] {
  return refusals.map(({ key, path, claim, shapes, written, origin: from }) => {
    const error = closedShapeRefusal(key, written, shapes, path, { container: claim });
    const at = pathText(fieldPath(path, key, claim), { whole: true });
    const origin = from && pathText(from, { whole: true });
    return origin && origin !== at ? withFault(error, { readFrom: [origin] }) : error;
  });
}

/** Refuses each field of `claim` its shapes do not admit, making it ⊥, and keeps each refusal to say: whether any is (SPEC §12.2). */
function refuseUnadmittedFields(evaluator: Evaluator, claim: KeyedValue, path: Path, refusals: Refusal[]): boolean {
  const shapes = claimShapes(claim);
  if (!shapes.length) return false;
  let refusesAny = false;
  for (const [key, binding] of claim.fields) {
    const refused = refusedByShapes(claim, key, binding, evaluator.budget);
    // A key rule's test the budget stopped decides nothing (SPEC §11).
    if (evaluator.budget.exhausted) return false;
    if (!refused) continue;
    refusesAny = true;
    // A field its shapes refuse is ⊥ in the claim: left out of its export, read with nothing said (SPEC §3.3, §12.2).
    claim.fields.set(key, { ...binding, state: "done", value: BOTTOM });
    const origin = binding.chain.at(-1)?.origin;
    refusals.push({ key, path, claim, shapes, written: lastWritten(binding), ...(origin ? { origin } : {}) });
  }
  return refusesAny;
}

/** A claim no field holds, judged where it is read: the fields its shapes refuse and those it leaves missing, under the reading's `path`, said at `readAt` (SPEC §3.5, §12.2). */
export function judgeClaimRead(evaluator: Evaluator, claim: KeyedValue, path: Path, readAt: Span): void {
  const refusals: Refusal[] = [];
  refuseUnadmittedFields(evaluator, claim, path, refusals);
  const said: TreadleError[] = sayRefusals(refusals);
  const unfilled = new Set(
    [...(claim.required ?? [])].filter((key) => {
      const field = claim.fields.get(key);
      return field?.slot === true && awaitsAnswer(evaluator.thunks.force(field));
    }),
  );
  for (const key of unfilled) {
    const field = claim.fields.get(key)!;
    // A field only waiting on another the claim leaves missing is not missing itself (SPEC §3.5).
    if (waitsOnMissing(field, (other) => other !== key && unfilled.has(other), [claim.fields])) continue;
    const demand = field.requiredAt ?? field.span;
    const message = `has no value${requiring(field, { container: claim })}`;
    sayDemand(saidInto(said), fieldPath(path, key, claim), message, readAt, demand);
  }
  for (const error of said) withFault(error, { atRead: true });
  evaluator.say(said);
}

/** The field a value read apart from the bundle is: its path, and where it is written. */
export interface FieldAt {
  readonly path?: Path;
  readonly span?: Span;
}

/** A disjunction left undecided keeps only the arms that answer every field they require, `root` too, the field `at` names; a claim's left with more than one and no default, but for a formula's arm at load, is ⊥ (SPEC §3.4, §4.3, §10.4). */
export function settleUndecidedDisjunctions(
  evaluator: Evaluator,
  root: Value,
  { path: rootPath = [], span: rootSpan = noPlace() }: FieldAt = {},
): Value {
  if (!holdsParts(root)) return root;
  const settled = new Map<Value, Value>();
  const settle = (disjunction: ValueOf<"disjunction">, path: Path, span: Span): Value => {
    const known = settled.get(disjunction);
    if (known) return known;
    // One an arm's ⊥ makes ⊥ stays so (SPEC §12.2).
    if (holdsBottom(disjunction)) return disjunction;
    settled.set(disjunction, disjunction);
    // Arms read whole compare again: arms that recur are equal where comparing them meets only pairs already being compared (SPEC §3.4).
    const merged = evaluator.meets.mergedAgain(disjunction);
    const result = merged.kind === "disjunction" ? keepAnsweringArms(merged, path, span) : merged;
    settled.set(disjunction, result);
    return result;
  };
  /** The fields an arm leaves unanswered, each by its path from the arm; none where it answers every demand. */
  const unansweredIn = (arm: Value, path: Path, span: Span): Path[] => {
    if (!isClaim(arm)) return [];
    walk(arm, { path, span: () => span }, path.length);
    const unanswered: Path[] = [];
    reportDemands(arm, { path, span: () => span }, evaluator.budget, (_, at) => {
      unanswered.push(at.slice(path.length));
    });
    return unanswered;
  };
  // A claim's disjunction left undecided is one fault, its arms, however many fields hold it; what shapes give each claim that takes it is that claim's (SPEC §3.4, §12.2).
  const undecidedAmong = (
    disjunction: ValueOf<"disjunction">,
    kept: readonly Arm[],
    path: Path,
    span: Span,
    { taken = false } = {},
  ): Value => {
    const arms = notedAt(disjunction);
    const among = armsText(disjunctionOf(kept));
    const terms = [
      ...kept.map(({ value }) => ({ value: `arm ${getOrCreate(ARMS, value, () => ARMS_NUMBERED.next++)}` })),
      ...(taken ? [{ value: `taken at ${pathText(path, { whole: true })}` }] : []),
    ];
    return evaluator.within({ path }, () =>
      evaluator.fail(
        "undecided",
        `${pathPrefix(path)}nothing chooses among ${among}, and none is the default — narrow it to one, or mark one \`*\``,
        span,
        arms ? [{ message: "the arms", span: arms }] : undefined,
        undefined,
        terms,
      ),
    );
  };
  const noArmAnswers = (
    disjunction: ValueOf<"disjunction">,
    lacking: ReadonlyMap<number, Path>,
    path: Path,
    span: Span,
    failing: ReadonlyMap<number, Fault> = new Map(),
  ): Value => {
    const faults = new Map<number, Fault>([
      ...[...lacking].map(([index, at]): [number, Fault] => [index, { code: "missing-required", at }]),
      ...failing,
    ]);
    const arms = notedAt(disjunction);
    const why = failing.size ? "holds what this run answers" : "has a value for every field it requires";
    return evaluator.within({ path }, () =>
      evaluator.fail(
        "no-disjunct",
        `${pathPrefix(path)}no arm of ${armsText(disjunction)} ${why}${reasons(disjunction, faults)}`,
        span,
        arms ? [{ message: "the arms", span: arms }] : undefined,
      ),
    );
  };
  const keepAnsweringArms = (disjunction: ValueOf<"disjunction">, path: Path, span: Span): Value => {
    const lacking = new Map<number, Path>();
    const failing = new Map<number, Fault>();
    const said = new Map<Arm, TreadleError[]>();
    const unanswered = new Map<Arm, Path[]>();
    // A claim's arm whose shapes give it only what leads back to a shape it met drops (SPEC §3.4, §12.1).
    const judged = disjunction.arms.filter(({ value }) => !(isClaim(value) && givesItselfAgain(value)));
    for (const arm of judged) {
      const read = evaluator.errors.taken(() => unansweredIn(arm.value, path, span));
      said.set(arm, read.said);
      unanswered.set(arm, read.value);
    }
    const beyond = lackingBeyondShared(judged.map((arm) => unanswered.get(arm)!));
    const kept = judged.filter((arm, judgedIndex) => {
      const index = disjunction.arms.indexOf(arm);
      const lacks = beyond[judgedIndex];
      if (lacks) {
        lacking.set(index, lacks);
        return false;
      }
      // At a run, an arm a formula it holds makes ⊥ drops, and what that formula said goes with it (SPEC §3.4, §10.4).
      const run = evaluator.errors.taken(() => evaluator.formulas.failingAtRun(arm.value));
      if (run.value) {
        said.delete(arm);
        failing.set(index, { code: run.said[0]?.code ?? "conflict", at: pathWithin(path, run.value.path) });
        return false;
      }
      said.set(arm, [...said.get(arm)!, ...run.said]);
      return true;
    });
    // What an arm holds is said where it is read: of the arms kept, the default that decides them (SPEC §3.4).
    const decides = kept.find(({ isDefault }) => isDefault);
    for (const arm of decides ? [decides] : disjunction.arms) evaluator.say(said.get(arm) ?? []);
    // Arms that agree on the claim's data leave nothing to choose: it is the first of them (SPEC §3.4).
    if (leftOpen(kept)) {
      // A choice whose arms hold a formula waits for a run, which decides it (SPEC §3.4, §10.4).
      if (kept.some(({ value }) => evaluator.formulas.heldIn(value))) {
        return evaluator.formulas.deciding(keepArms(disjunction, kept), path);
      }
      return evaluator.agreeOnData(kept.map(({ value }) => value))
        ? kept[0]!.value
        : undecidedAmong(disjunction, kept, path, span);
    }
    if (kept.length === disjunction.arms.length) return leftLacking(disjunction, unanswered.get(kept[0]!)!);
    if (!kept.length) return noArmAnswers(disjunction, lacking, path, span, failing);
    return leftLacking(keepArms(disjunction, kept), unanswered.get(kept[0]!)!);
  };
  /** Whether `arms` leave a claim more than one value and no default. */
  const leftOpen = (arms: readonly Arm[]): boolean =>
    arms.length > 1 && arms.some(({ value }) => roleOf(value) === "claim") && !arms.some(({ isDefault }) => isDefault);
  /** Each field `claim` leaves out, holding what its shapes give as the claim takes it (SPEC §3.4, §4.3). */
  const takeGiven = (claim: KeyedValue, { path, span }: Reached): void => {
    for (const [key, binding] of claim.fields) {
      if (!binding.value || !isUnfilled(binding)) continue;
      const at = (inner: Path): Path => [...fieldPath(path, key, claim), ...inner];
      const said = (): Span => unansweredAt(binding, span);
      const taken = evaluator.takenByClaim(binding.value, {
        demanded: claim.required?.has(key) === true,
        several: (disjunction, arms, inner) => undecidedAmong(disjunction, arms, at(inner), said(), { taken: true }),
        none: (disjunction, lacking, inner) => noArmAnswers(disjunction, lacking, at(inner), said()),
      });
      if (taken !== binding.value) claim.fields.set(key, { ...binding, state: "done", value: taken });
    }
  };
  const walk = walker({
    budget: evaluator.budget,
    depth: 0,
    children: (holder, at, reach) => {
      if (isClaim(holder)) takeGiven(holder, at);
      heldData(holder, at, reach);
    },
    replace: (child, at) => {
      if (child.kind !== "disjunction") return child;
      const { path, span } = at();
      return settle(child, path, span());
    },
  });
  const settledRoot = root.kind === "disjunction" ? settle(root, rootPath, rootSpan) : root;
  walk(settledRoot, { path: rootPath, span: noPlace });
  // A field whose disjunction was settled holds another value now (SPEC §3.4).
  evaluator.places.changed();
  return settledRoot;
}

/** `at`, a field's path, from `path`, which holds it: none where it is elsewhere. */
function pathWithin(path: Path, at: Path | undefined): Path {
  return at && path.every((key, index) => at[index] === key) ? at.slice(path.length) : [];
}

/** Each choice whose arms, settled, all leave a field unanswered. */
const LACKING = new WeakSet<Value>();

/** `settled`, marked where its arms leave `unanswered` fields, which each of them leaves. */
function leftLacking(settled: Value, unanswered: readonly Path[]): Value {
  if (settled.kind === "disjunction" && unanswered.length) LACKING.add(settled);
  return settled;
}

function keepArms(disjunction: ValueOf<"disjunction">, kept: readonly Arm[]): Value {
  if (kept.length === 1) return kept[0]!.value;
  return madeByTreadle(disjunctionOf(kept, disjunction.ambiguity));
}

/** Says why each disjunction export reads is ⊥ where a meet left it two defaults, once (SPEC §3.4, §12.2). */
export function reportAmbiguousReads(evaluator: Evaluator, root: Value): void {
  walker({
    budget: evaluator.budget,
    children: (holder, at, reach) => {
      if (holder.kind === "disjunction") {
        const taken = takeDefault(holder, (error) => evaluator.say([error]));
        const read = taken !== holder ? taken : holder.arms.length === 1 ? holder.arms[0]!.value : undefined;
        if (read) reach(read, () => at);
      } else if (isClaim(holder)) {
        for (const binding of holder.fields.values()) if (binding.value) reach(binding.value, () => at);
      } else if (holder.kind === "list" && holder.role !== "vocabulary") {
        for (const item of holder.items) reach(item, () => at);
      }
    },
  })(root, AT_THE_ROOT);
}

/** Whether a demand of `claim` leads back to a shape it met: an arm only its own shape would answer; an optional field demands nothing (SPEC §3.4, §4.3, §12.1). */
function givesItselfAgain(claim: KeyedValue): boolean {
  const met = new Set<Value>(claim.shapesMet ?? []);
  if (!met.size) return false;
  const seen = new Set<Value>();
  const toVisit = demandedValues(claim, (field) => field.slot === true);
  for (let next = toVisit.pop(); next; next = toVisit.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    if (met.has(next)) return true;
    if (next.kind === "disjunction") for (const { value } of next.arms) toVisit.push(value);
    else if (isShape(next) && isKeyed(next)) toVisit.push(...demandedValues(next));
  }
  return false;
}

/** The values of the fields `container` demands that pass `test`. */
function demandedValues(container: KeyedValue, test: (field: Binding) => boolean = () => true): Value[] {
  return [...container.fields].flatMap(([key, field]) =>
    container.required?.has(key) && test(field) && field.value ? [field.value] : [],
  );
}

/** Each arm a disjunction left undecided holds, by number: the arms that make it one fault. */
const ARMS = new WeakMap<Value, number>();
const ARMS_NUMBERED = { next: 0 };

/** Each claim whose armed requirements were applied: once, so a host's question of a loaded value changes nothing (SPEC §4.3, §12.6). */
const REQUIREMENTS_APPLIED = new WeakSet<Value>();

/** Applies each armed requirement whose fields the claim's shapes declare, once for each claim, in the evaluator reading (SPEC §4.3). */
export function applyRequirements(
  evaluator: Evaluator,
  root: Value,
  say: (errors: readonly TreadleError[]) => void = (errors) => evaluator.say(errors),
  budget = evaluator.budget,
): void {
  walker({
    budget,
    depth: 0,
    children: heldData,
    enter: (value, { path, span }) => {
      if (value.kind !== "struct" || isShape(value) || REQUIREMENTS_APPLIED.has(value)) return;
      REQUIREMENTS_APPLIED.add(value);
      for (const rule of armedRequirements(value)) {
        const shape = requiredShape(rule);
        if (shape.kind === "struct") say(evaluator.settling.applyRequirement(rule, value, path, span()));
      }
    },
  })(root, AT_THE_ROOT);
}

/** The demands `value` leaves unanswered (SPEC §4.3), each said to `say` with its path from `value`: required fields with no answer, and unmet requirements; its own container's written where `writtenAt` says. */
export function reportDemandsOf(
  evaluator: Evaluator,
  value: Value,
  writtenAt: () => Span,
  budget: Budget,
  say: SayDemand,
): void {
  // What applying its requirements says, the load or the meet that made the value said already.
  applyRequirements(evaluator, value, () => {}, budget);
  reportDemands(value, { path: [], span: writtenAt }, budget, say);
}

/** Each claim `root` holds as data, by its value: the path that first reaches it, and where the claim that writes it is written (SPEC §12.2). */
export function claimsHeld(root: Value): WeakMap<Value, Reached> {
  const held = new WeakMap<Value, Reached>();
  walker({ children: heldData, enter: (value, at) => held.set(value, at) })(root, AT_THE_ROOT);
  return held;
}

/** Reports the demands the load's value leaves unanswered. */
export function reportUnansweredDemands(root: Value, say: SayDemand, budget: Budget): void {
  reportDemands(root, AT_THE_ROOT, budget, say);
}

/** Where a walk for demands has reached: what is missing above, which a field only waiting on is not said missing. */
interface DemandsReached extends Reached {
  readonly missingAbove: ReadonlySet<string>;
  /** Where the last edit of the field holding the container is written: a demand it leaves is its own (SPEC §12.2). */
  readonly edited?: Span;
}

/** Reports what a value leaves unanswered (SPEC §4.3). */
function reportDemands(root: Value, start: Reached, budget: Budget, say: SayDemand): void {
  const missingIn = new Map<KeyedValue, ReadonlySet<string>>();
  walker<DemandsReached>({
    budget,
    enter: (value, { path, span, missingAbove, edited }) => {
      if (!isKeyed(value) || isShape(value)) return;
      missingIn.set(value, reportMissing(value, { path, span, missingAbove, edited }, say));
      if (value.kind === "struct") reportUnmetRequirements(value, path, span, say);
    },
    children: (holder, at, reach) => {
      const { path, span, missingAbove } = at;
      if (holder.kind === "list") {
        for (const [index, item] of holder.items.entries()) {
          reach(item, () => ({ path: pathTo(path, index), span, missingAbove }));
        }
        return;
      }
      // A choice whose arms all lack a field is judged as the arm its default decides (SPEC §3.4, §4.3).
      if (holder.kind === "disjunction") {
        const [decides, ...more] = defaultsOf(holder);
        if (LACKING.has(holder) && decides && !more.length) reach(decides.value, () => at);
        return;
      }
      if (!isKeyed(holder) || isShape(holder)) return;
      const missing = missingIn.get(holder) ?? NONE_MISSING;
      const missingHere = missing.size ? new Set([...missingAbove, ...missing]) : missingAbove;
      for (const [key, binding] of holder.fields) {
        if (!binding.value) continue;
        if (binding.slot && (!isClaim(binding.value) || missing.has(key))) continue;
        reach(binding.value, () => ({
          path: fieldPath(path, key, holder),
          span: () => unansweredAt(binding, span),
          missingAbove: missingHere,
          edited: lastEdit(binding),
        }));
      }
    },
  })(root, { ...start, missingAbove: new Set() });
}

/** Reports the required fields left unanswered, but not those only waiting on another that is. */
function reportMissing(
  value: KeyedValue,
  { path, span, missingAbove, edited }: DemandsReached,
  say: SayDemand,
): ReadonlySet<string> {
  const unansweredNames = unansweredFieldsOf(value);
  if (!unansweredNames.size) return NONE_MISSING;
  const missing = new Set(
    [...unansweredNames].filter((name) => {
      const isMissing = (n: string) => n !== name && (unansweredNames.has(n) || missingAbove.has(n));
      return !waitsOnMissing(value.fields.get(name), isMissing, [value.fields]);
    }),
  );
  const editOf = (name: string): Span | undefined => {
    const binding = value.fields.get(name);
    return binding && lastEdit(binding);
  };
  for (const name of missing) {
    if (editOf(name)) continue;
    const binding = value.fields.get(name);
    const demand = binding?.requiredAt ?? binding?.span;
    // A demand its container's edit leaves is the edit's, wherever a later claim writes the container and whichever fragment declares the shape (SPEC §12.2).
    const at = edited ?? span();
    sayDemand(say, fieldPath(path, name, value), `has no value${requiring(binding, { container: value })}`, at, demand);
  }
  for (const name of missing) {
    const edit = editOf(name);
    if (!edit) continue;
    const binding = value.fields.get(name);
    const demand = binding && (binding.requiredAt ?? binding.span);
    sayDemand(
      say,
      fieldPath(path, name, value),
      `this edit leaves it without a value${requiring(binding, { edited: true })}`,
      edit,
      demand,
    );
  }
  return missing;
}

/** What a walk for demands says each demand left unanswered to, with the path of the field it is about. */
export type SayDemand = (error: TreadleError, path: Path) => void;

const saidInto =
  (errors: TreadleError[]): SayDemand =>
  (error) => {
    errors.push(error);
  };

/** A demand left unanswered, said of the field at `path`; `demand` is where the shape that requires it writes it. Its terms are the container and the key it lacks, however many shapes demand it (SPEC §4.3, §12.2). */
function sayDemand(say: SayDemand, path: Path, message: string, span: Span, demand?: Span): void {
  const notes: RelatedNote[] = demand ? [{ message: "the demand", span: demand }] : [];
  const error = {
    code: "missing-required" as const,
    path: pathText(path, { whole: true }),
    message: `${pathText(path)}: ${message}`,
    span,
    ...notesBeside(span, notes),
  };
  say(withFault(error, { terms: [{ at: span }, { value: pathText(path.slice(-1)) }] }), path);
}

/** What a demand of `held` requires, as written: `a value` where it is `_` (SPEC §4.3). */
const demandText = (held: Value | undefined): string => (!held || isOpen(held) ? "a value" : keyedText(held));

/** Whether a demand names what it requires: a container naming a key, or a constraint that says more than `_`. */
const saysWhatItRequires = (held: Value | undefined): boolean =>
  held !== undefined && (isKeyed(held) ? namesKeys(held) : isConstraint(held) && !isOpen(held));

/** ` — its shape requires #int`, ` — it holds the constraint #int` where a claim wrote what it holds, or what it awaits where a shape declares that in `container` and nothing fills it: ` — `serves` here is `#recipe.serves`, which nothing fills` (SPEC §3.5). */
const requiring = (
  field: Binding | undefined,
  { edited = false, container }: { edited?: boolean; container?: KeyedValue } = {},
): string => {
  const held = field?.value;
  for (const name of held?.kind === "awaiting" ? held.names : []) {
    const declaration = unfilledDeclaration(container?.fields.get(name));
    if (declaration) return ` — ${nothingFills(name, declaration)}`;
  }
  const claimWrote = field?.slot !== true && !edited;
  return claimWrote && saysWhatItRequires(held)
    ? ` — it holds the constraint ${demandText(held)}`
    : ` — its shape requires ${demandText(held)}`;
};

const NONE_MISSING: ReadonlySet<string> = new Set();

/** The fields `value` requires that hold no answer, in its field order. */
function unansweredFieldsOf(value: KeyedValue): ReadonlySet<string> {
  const { required } = value;
  if (!required?.size) return NONE_MISSING;
  return new Set(
    [...value.fields].flatMap(([name, binding]) => (required.has(name) && unanswered(binding) ? [name] : [])),
  );
}

/** Whether a field leaves its demand unanswered: no answer, or what a shape gives that would give itself again, which is not the claim's (SPEC §12.1). */
const unanswered = (binding: Binding): boolean =>
  awaitsAnswer(binding.value) ||
  (binding.slot === true && binding.value !== undefined && suppliesItself(binding.value));

function waitsOnMissing(
  binding: Binding | undefined,
  isMissing: (name: string) => boolean,
  scopes: readonly ReadonlyMap<string, Binding>[],
  shapesEntered?: Set<Value>,
): boolean {
  if (!binding) return false;
  const reads =
    binding.siblingsRead ??
    (shapesEntered && readsNameOutsideLiterals(binding.expr) ? namesRead(binding.expr).fields : undefined);
  if (reads) return [...readThroughFunctions(reads, scopes)].some(isMissing);
  const shape = binding.value;
  if (!isShape(shape) || shapesEntered?.has(shape)) return false;
  const open = unansweredFieldsOf(shape);
  const entered = (shapesEntered ?? new Set()).add(shape);
  return (
    open.size > 0 &&
    [...open].every((name) => {
      const isMissingHere = (n: string) => n !== name && (isMissing(n) || open.has(n));
      return waitsOnMissing(shape.fields.get(name), isMissingHere, [shape.fields, ...scopes], entered);
    })
  );
}

function readThroughFunctions(
  reads: ReadonlySet<string>,
  scopes: readonly ReadonlyMap<string, Binding>[],
): ReadonlySet<string> {
  const all = new Set(reads);
  for (const name of all) {
    const expression = scopes.find((fields) => fields.has(name))?.get(name)?.expr;
    if (expression?.kind === "function") {
      for (const read of namesRead(expression.body).fields) if (!expression.parameters.includes(read)) all.add(read);
    }
  }
  return all;
}

const requiredShape = (rule: Requirement): Value => peeked(rule.shape);

/** Reports what armed requirements demand beyond what the container's shapes demand, each field once (SPEC §4.3). */
function reportUnmetRequirements(value: StructValue, path: Path, span: () => Span, say: SayDemand): void {
  const demanded = new Set(value.required);
  for (const rule of armedRequirements(value)) {
    // A requirement's body is a struct literal (SPEC A.2).
    const shape = requiredShape(rule);
    if (shape.kind !== "struct") continue;
    const unmet = [...value.fields.keys()].filter(
      (name) => shape.required?.has(name) && !demanded.has(name) && awaitsAnswer(value.fields.get(name)?.value),
    );
    for (const name of unmet) {
      demanded.add(name);
      const demand = shape.fields.get(name);
      const held = demand?.value ?? value.fields.get(name)?.value;
      const present = `with ${quoted(keyText(rule.whenPresent))} present`;
      const message = `has no value — ${present}, its shape requires ${demandText(held)}`;
      sayDemand(say, fieldPath(path, name, value), message, span(), demand?.span);
    }
  }
}

/** Where a walk for shapes has reached: a shape it checks, or a claim it looks through for the definitions inside. */
interface ShapesReached extends Reached {
  readonly checking: boolean;
}

/** Checks every shape's key rules and requirement guards, in definitions, contracts, and claims' nested definitions. */
export function checkShapes(
  evaluator: Evaluator,
  root: KeyedValue,
  contracts: readonly [string, { shape: Value }][],
): void {
  const refusedRules = new Set<string>();
  const walk = walker<ShapesReached>({
    budget: evaluator.budget,
    enter: (value, { path, checking }) => {
      if (checking && value.kind === "struct") checkRequirementGuards(evaluator, value, path, refusedRules);
    },
    children: (holder, { path, span, checking }, reach) => {
      const below = (value: Value | undefined, step: Path, within = { checking }): void => {
        if (value) reach(value, () => ({ path: step, span, ...within }));
      };
      if (isKeyed(holder)) {
        if (checking) {
          for (const rule of holder.keyRules ?? []) {
            // A rule whose test is ⊥ makes no rule, and nothing of its shape is read (SPEC §12.2).
            if (testPattern(rule.predicate)?.get().kind !== "bottom") below(rule.shape?.get(), path);
          }
        }
        for (const [key, binding] of holder.fields) below(binding.value, fieldPath(path, key, holder));
        for (const [name, binding] of holder.definitions ?? []) {
          below(binding.value, pathTo(path, definitionStep(name)), { checking: true });
        }
      } else if (holder.kind === "list") {
        const items = checking ? itemsOf(holder) : holder.items;
        for (const [index, item] of items.entries()) below(item, pathTo(path, index));
        // A tail two lists' meet left to be read is read as the tail it is: one that is ⊥ makes its list ⊥ (SPEC §12.2).
        if (checking)
          below(holder.tail?.kind === "deferred" ? holder.tail.get() : holder.tail, pathTo(path, LIST_TAIL));
      } else if (checking && holder.kind === "disjunction") {
        for (const arm of holder.arms) below(arm.value, path);
      } else if (checking && holder.kind === "conjunction") {
        for (const part of holder.parts) below(part, path);
      }
    },
  });
  for (const [name, binding] of root.definitions ?? []) {
    walk(evaluator.thunks.force(binding), { path: [definitionStep(name)], span: noPlace, checking: true });
  }
  for (const [name, contract] of contracts) {
    walk(contract.shape, { path: [declarationStep("$", name)], span: noPlace, checking: true });
  }
  for (const [key, binding] of root.fields) {
    if (binding.value) walk(binding.value, { path: [key], span: noPlace, checking: false });
  }
  // Each contribution a ⊥ field set aside is its own place: what is wrong in its shapes is said (SPEC §12.2).
  for (const { value, path } of evaluator.setAside.judged) {
    walk(value, { path, span: noPlace, checking: isShape(value) });
  }
}

/** Each rule is refused once, where it is written, though several shapes hold it or a claim reads it anew; the bodies several literals write for one field compose, judged where they are written, armed or not (SPEC §4.3, §12.2). */
function checkRequirementGuards(evaluator: Evaluator, value: StructValue, path: Path, refused: Set<string>): void {
  const about = pathText(path, { whole: true });
  const at = pathPrefix(path);
  const written = (name: string): string => quoted(`?${keyText(name)}`);
  evaluator.settling.composeBodies(value.requirements ?? [], path);
  for (const rule of value.requirements ?? []) {
    const place = spanKey(rule.span);
    if (refused.has(place)) continue;
    if (!value.fields.has(rule.whenPresent)) {
      refused.add(place);
      evaluator.say([
        {
          code: "unknown-name",
          path: about,
          message: `${at}${written(rule.whenPresent)} names no field of this shape`,
          span: rule.span,
        },
      ]);
      continue;
    }
    const shape = requiredShape(rule);
    if (shape.kind !== "struct") continue;
    const undeclared = [...shape.fields.keys()].find((name) => !value.fields.has(name));
    if (undeclared !== undefined) {
      refused.add(place);
      const field = keyText(undeclared);
      evaluator.say([
        {
          code: "unknown-name",
          path: about,
          message: `${at}${written(rule.whenPresent)} requires ${quoted(field)}, which this shape does not declare — declare ${quoted(`${field}?:`)} beside the rule`,
          span: rule.span,
        },
      ]);
    }
  }
}
