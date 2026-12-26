import type { Budget } from "./budgets.ts";
import { getOrCreate, PathMemo, visiting } from "./collections.ts";
import { disjunctionOf } from "./defaults.ts";
import type { TreadleError } from "./errors.ts";
import {
  type Binding,
  type Definition,
  fieldPath,
  type Path,
  pathTo,
  type Requirement,
  samePath,
  writtenOnlyByMalformedEntries,
} from "./fields.ts";
import { nestedTooDeep, withinHostStack } from "./host-stack.ts";
import { armsNothing } from "./key-rules.ts";
import { noPlace } from "./source.ts";
import {
  type Arm,
  armValues,
  BOTTOM,
  defaultsOf,
  inRole,
  isClaim,
  isKeyed,
  isShape,
  itemReadSoFar,
  itemsOf,
  type KeyedValue,
  madeByTreadle,
  peeked,
  roleOf,
  type StructValue,
  type Value,
  type ValueOf,
} from "./value.ts";

/** A disjunction reads as its default, a claim's arms that leave a demand unanswered dropped first where another does not; two are ⊥, said to `say`, as an arm holding ⊥ is (SPEC §3.4, §4.3, §12.2). */
export function takeDefault(value: Value, say?: (error: TreadleError) => void): Value {
  if (value.kind !== "disjunction") return value;
  if (holdsBottom(value)) return BOTTOM;
  const answered = answeringAsRead(value);
  if (answered !== value) return takeDefault(answered, say);
  const [only, ...more] = defaultsOf(value);
  if (only && !more.length) return takeDefault(only.value, say);
  if (more.length && value.ambiguity) say?.(value.ambiguity);
  return more.length ? BOTTOM : value;
}

/** A search of a disjunction's arms for a ⊥: what is still to read, what was, the containers read while their fields were still to decide, and whether it found one. */
interface BottomSearch {
  toRead: Value[];
  seen: Set<Value>;
  deciding: KeyedValue[];
  found: boolean;
}

const SEARCHES = new WeakMap<ValueOf<"disjunction">, BottomSearch>();
/** The searches each field not read yet holds up: they read its value once it is read. */
const WAITING_ON = new WeakMap<Binding, BottomSearch[]>();
/** The arms that hold a malformed entry their own text writes, and what a meet made of one (SPEC §12.2). */
const MALFORMED_ARMS = new WeakSet<Value>();
/** The containers, by their fields, a generator of which a ⊥ source or guard left deciding nothing: each holds that fault (SPEC §12.2). */
const UNDECIDED = new WeakSet<Map<string, Binding>>();

/** Marks the container whose fields are `fields`: a ⊥ source or guard left a generator of it deciding nothing (SPEC §12.2). */
export function markUndecided(fields: Map<string, Binding>): void {
  UNDECIDED.add(fields);
}

/** Whether a ⊥ source or guard left what decides `container`'s fields deciding nothing: a fault it holds (SPEC §12.2). */
const leftUndecided = (container: KeyedValue): boolean => UNDECIDED.has(container.fields);

/** Whether an arm holds a malformed entry written in it or in a definition it names: a malformed arm (SPEC §12.2). */
export const holdsMalformedEntry = (arm: Value): boolean =>
  isKeyed(arm) && [...arm.fields.values()].some(writtenOnlyByMalformedEntries);

/** `arm`, which holds a malformed entry of its own, or was met from one: its disjunction is ⊥ where it is read (SPEC §12.2). */
export function markMalformedArm(arm: Value): void {
  MALFORMED_ARMS.add(arm);
}

/** Whether `arm` holds a malformed entry, or was met from one. */
export const isMalformedArm = (arm: Value): boolean => MALFORMED_ARMS.has(arm);

/** A field is read: what searched past it reads its value. */
export function fieldRead(binding: Binding): void {
  const waiting = WAITING_ON.get(binding);
  if (!waiting) return;
  WAITING_ON.delete(binding);
  if (binding.value) for (const search of waiting) search.toRead.push(binding.value);
}

const waitFor = (binding: Binding, search: BottomSearch): void => {
  const waiting = WAITING_ON.get(binding);
  if (waiting) waiting.push(search);
  else WAITING_ON.set(binding, [search]);
};

const searchOf = (disjunction: ValueOf<"disjunction">): BottomSearch =>
  getOrCreate(SEARCHES, disjunction, () => {
    const arms = armValues(disjunction);
    return { toRead: arms, seen: new Set(), deciding: [], found: arms.some(isMalformedArm) };
  });

/** An arm the whole load found holding a fault, a field a closed shape refuses: reading it is ⊥ (SPEC §12.2). */
export function markBottomHeld(disjunction: ValueOf<"disjunction">): void {
  searchOf(disjunction).found = true;
}

/** Whether an arm holds a ⊥ at any depth, or a container a ⊥ source or guard left undecided, of what is read so far, each value searched once; a cycle is none. */
export function holdsBottom(disjunction: ValueOf<"disjunction">): boolean {
  const search = searchOf(disjunction);
  const { toRead, seen, deciding } = search;
  if (!search.found && deciding.some(leftUndecided)) search.found = true;
  for (let value = toRead.pop(); value && !search.found; value = toRead.pop()) {
    if (seen.has(value)) continue;
    seen.add(value);
    if (value.kind === "bottom" || (isKeyed(value) && leftUndecided(value))) {
      search.found = true;
    } else if (isKeyed(value)) {
      if (value.generators) deciding.push(value);
      for (const binding of value.fields.values()) {
        // A malformed entry's field is ⊥, and the arm that holds it is a struct still (SPEC §12.2).
        if (writtenOnlyByMalformedEntries(binding)) continue;
        if (binding.state === "done" && binding.value) toRead.push(binding.value);
        else waitFor(binding, search);
      }
    } else if (value.kind === "list") {
      for (const item of value.items) {
        const read = itemReadSoFar(item);
        if (read) toRead.push(read);
        else if (item.kind === "deferred" && item.item) waitFor(item.item, search);
      }
      if (value.tail) toRead.push(value.tail);
    } else if (value.kind === "disjunction") {
      for (const arm of value.arms) toRead.push(arm.value);
    }
  }
  return search.found;
}

/** Every default taken, at every depth, of fields already read; a ⊥ holding `budget-depth` past this host's stack (SPEC §11). */
export const takeDefaults = (value: Value): Value =>
  withinHostStack(
    () => defaultsTaken(value, new PathMemo<Value>(), new Map()),
    () =>
      madeByTreadle({
        kind: "bottom",
        error: { code: "budget-depth", message: nestedTooDeep("this value"), span: noPlace() },
      }),
  );

/** `given` with its defaults taken, each value once. */
function defaultsTaken(given: Value, walk: PathMemo<Value>, done: Map<Value, Value>): Value {
  const taken = takeDefault(given);
  if (taken.kind === "list") {
    return walk.once(
      taken,
      done,
      () => taken,
      () =>
        madeByTreadle({
          ...taken,
          items: taken.items.map((item) => {
            const read = itemReadSoFar(item);
            return read ? defaultsTaken(read, walk, done) : item;
          }),
        }),
    );
  }
  if (!isKeyed(taken)) return taken;
  return walk.once(
    taken,
    done,
    () => taken,
    () => {
      const fields = new Map<string, Binding>();
      let changed = false;
      for (const [key, binding] of taken.fields) {
        const value =
          binding.state === "done" && binding.value ? defaultsTaken(binding.value, walk, done) : binding.value;
        changed ||= value !== binding.value;
        fields.set(key, value === binding.value ? binding : { ...binding, value });
      }
      return changed ? { ...taken, fields } : taken;
    },
  );
}

/** Whether a demanded field's value still waits for its answer: neither one nor ⊥ (SPEC §4.3). */
export const awaitsAnswer = (value: Value | undefined): boolean => !failed(value) && !answers(value);

/** ⊥, or a disjunction reading makes ⊥, said where it failed: what meets, reads or demands it says nothing further (SPEC §12.2). */
export const failed = (value: Value | undefined): boolean =>
  value?.kind === "bottom" || (value?.kind === "disjunction" && (defaultsOf(value).length > 1 || holdsBottom(value)));

/** Whether a value answers a demand (SPEC §4.3): a value, rather than a shape still waiting for one; none past this host's stack (SPEC §11). */
export const isAnswer = (value: Value | undefined): boolean =>
  withinHostStack(
    () => answers(value),
    () => false,
  );

/** `isAnswer`, reading each field not read yet by `read`. */
export const isAnswerReading = (value: Value | undefined, read: FieldReader): boolean =>
  answers(value, new Answering(read));

/** How a question of a value reads a field not read yet; without one, such a field holds nothing so far. */
export type FieldReader = (field: Binding) => Value | undefined;

/** One question of whether values answer, each value worked out once however many paths reach it (SPEC §11). */
class Answering {
  readonly walk = new PathMemo<Value>();
  readonly known = new Map<Value, boolean>();

  constructor(readonly read?: FieldReader) {}

  /** What `work` gives for `value`, worked out once; a value met again on its own path does not answer. */
  once(value: Value, work: () => boolean): boolean {
    return this.walk.once(value, this.known, () => false, work);
  }
}

/** @internal `isAnswer` within a load, where a walk past this host's stack is the load's to say. */
export function answers(value: Value | undefined, answering = new Answering()): boolean {
  if (!value) return false;
  switch (value.kind) {
    case "type":
    case "awaiting":
    case "range":
    case "measure":
    case "keys":
    case "bottom":
    case "deferred":
      return false;
    case "pattern":
      return value.datum === true;
    case "disjunction": {
      const [only, ...more] = defaultsOf(value);
      return only !== undefined && !more.length && answers(only.value, answering);
    }
    case "conjunction":
      return value.parts.every((part) => answers(part, answering));
    case "list":
      // A container a claim writes answers, whatever its items hold (SPEC §4.3).
      if (value.role !== "vocabulary") return true;
      return answering.once(
        value, // An item that is ⊥ failed where it is: no hole (SPEC §4.3).
        () =>
          (!value.tail || value.items.length > 0) &&
          itemsOf(value).every((item) => answers(item, answering) || failed(item)),
      );
    case "struct":
      if (value.role !== "vocabulary") return true;
      return answering.once(value, () =>
        value.writtenEmpty
          ? demandsAnswered(value, answering)
          : value.fields.size > 0 && holdsAnswers(value, answering),
      );
    case "sequence":
      if (value.role !== "vocabulary" && !value.writtenEmpty) return true;
      return answering.once(value, () =>
        value.writtenEmpty
          ? demandsAnswered(value, answering) &&
            [...demanded(value, answeringField(answering))].every((key) => value.fields.has(key))
          : value.fields.size > 0 && holdsAnswers(value, answering),
      );
    default:
      return true;
  }
}

function holdsAnswers(value: KeyedValue, answering: Answering): boolean {
  const required = demanded(value, answeringField(answering));
  let holdsOne = false;
  for (const [key, binding] of value.fields) {
    const held = binding.value ?? answering.read?.(binding);
    if (answers(held, answering) || failed(held)) holdsOne = true;
    else if (required.has(key)) return false;
  }
  return holdsOne;
}

function demandsAnswered(value: KeyedValue, answering: Answering): boolean {
  const required = demanded(value, answeringField(answering));
  for (const [key, binding] of value.fields) {
    if (!required.has(key)) continue;
    const held = binding.value ?? answering.read?.(binding);
    if (!answers(held, answering) && !failed(held)) return false;
  }
  return true;
}

const NONE_REQUIRED: ReadonlySet<string> = new Set();

/** Whether a field holds what arms a requirement. */
type Arming = (field: Binding | undefined) => boolean;

const answeringField =
  (answering: Answering): Arming =>
  (field) =>
    answers(field && (field.value ?? answering.read?.(field)), answering);

/** The fields `value` demands: those its shapes require, and those each requirement it arms requires (SPEC §4.3). */
function demanded(value: KeyedValue, arms: Arming): ReadonlySet<string> {
  if (value.kind !== "struct" || !value.requirements?.length) return value.required ?? NONE_REQUIRED;
  const required = new Set(value.required);
  for (const rule of armedRequirements(value, arms)) {
    const body = peeked(rule.shape);
    if (body.kind === "struct") for (const key of body.required ?? []) required.add(key);
  }
  return required;
}

/** The requirements `struct` arms: each that is no ⊥, whose field holds an answer (SPEC §4.3). */
export const armedRequirements = (
  struct: StructValue,
  arms: Arming = (field) => answers(field?.value),
): Requirement[] =>
  (struct.requirements ?? []).filter((rule) => !armsNothing(rule, struct) && arms(struct.fields.get(rule.whenPresent)));

/** Whether every claim `value` holds, as far as it is read, answers each field it demands: not where a field is still to be read, nor where a conditional requirement or what decides its fields may yet demand one (SPEC §4.3). */
export function answersAsBuilt(value: Value): boolean {
  const seen = new Set<Value>();
  const toVisit = [value];
  for (let next = toVisit.pop(); next; next = toVisit.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    if (next.kind === "list") {
      for (const item of next.items) {
        const read = itemReadSoFar(item);
        if (!read) return false;
        toVisit.push(read);
      }
      continue;
    }
    if (!isClaim(next)) continue;
    if (next.generators?.length || (next.kind === "struct" && next.requirements?.length)) return false;
    for (const key of next.required ?? []) if (!next.fields.has(key)) return false;
    for (const [key, binding] of next.fields) {
      const held = binding.value;
      if (binding.state !== "done" || !held) return false;
      if (next.required?.has(key) && !answers(held) && !failed(held)) return false;
      toVisit.push(held);
    }
  }
  return true;
}

/** Data a shape gives, which an edit replaces (SPEC §9): an answer, but not a function, a field not yet read read by `read`. */
export const isGiven = (value: Value | undefined, read?: FieldReader): boolean => given(value, new Answering(read));

const given = (value: Value | undefined, answering: Answering): boolean =>
  value !== undefined && value.kind !== "function" && answers(value, answering);

/** Whether a definition's value gives a claim no data: no field, item or arm of it, at any depth, is a value it gives (SPEC §12.1) that holds data, an arm of a disjunction giving its own and a function none; a field `read` cannot read yet may give some (SPEC §3.2, §3.4). */
export function onlyDescribes(value: Value, read: FieldReader): boolean {
  const answering = new Answering(read);
  const walk = new PathMemo<Value>();
  const known = new Map<Value, boolean>();
  const readField = (binding: Binding): Value | undefined => binding.value ?? read(binding);
  const holds = (held: Value | undefined): boolean => {
    if (held === undefined) return true;
    if (held.kind === "function") return false;
    if (held.kind === "disjunction") {
      return walk.once(
        held,
        known,
        () => false,
        () => held.arms.some((arm) => holds(arm.value)),
      );
    }
    if (isShape(held)) {
      if (held.writtenEmpty) return answers(held, answering);
      return walk.once(
        held,
        known,
        () => false,
        () => [...held.fields.values()].some((binding) => gives(readField(binding))),
      );
    }
    if (held.kind === "list" && roleOf(held) === "vocabulary") {
      if (!held.tail && !held.items.length) return true;
      return walk.once(
        held,
        known,
        () => false,
        () => itemsOf(held).some(gives),
      );
    }
    return held.kind === "conjunction" ? held.parts.some(holds) : answers(held, answering);
  };
  const gives = (held: Value | undefined): boolean =>
    held === undefined || (held.kind === "disjunction" ? holds(held) : given(held, answering) && holds(held));
  return !holds(value);
}

/** Whether a shape would give itself again were it data: what it gives, followed through what that gives, comes back to a value it gave, or to a value of a definition it is a value of where that definition gives a value on its own (SPEC §3.2, §12.1). */
export const suppliesItself = (value: Value, read?: FieldReader): boolean => new SelfSupplies(read).of(value);

/** What a shape gives of definitions: whether it gives itself, and the definitions, each giving a value on its own, that what it gives is a value of. */
interface Supplied {
  readonly itself: boolean;
  readonly definitions: ReadonlySet<Definition>;
}

const SUPPLIES_NOTHING: Supplied = { itself: false, definitions: new Set() };
const SUPPLIES_ITSELF: Supplied = { itself: true, definitions: new Set() };

/** Whether shapes would give themselves again were they data, each shape worked out once however many paths reach it (SPEC §11). */
export class SelfSupplies {
  private readonly known = new Map<Value, Supplied>();
  private readonly onPath = new Set<Value>();
  private readonly giving = new Map<Definition, boolean>();
  private readonly answering: Answering;

  /** `read`, how a field a shape holds not yet read is read, where it is to be. */
  constructor(private readonly read?: FieldReader) {
    this.answering = new Answering(read);
  }

  /** Whether what `value` gives comes to it again; a field that only describes gives nothing, and neither does a definition that only describes (SPEC §3.2). */
  of(value: Value): boolean {
    return this.supplied(value).itself;
  }

  private supplied(value: Value): Supplied {
    const taken = takeDefault(this.resolved(value));
    if (taken.kind === "list") return this.together([], itemsOf(taken));
    if (!isShape(taken)) return SUPPLIES_NOTHING;
    const known = this.known.get(taken);
    if (known) return known;
    const supplied = visiting(this.onPath, taken, SUPPLIES_ITSELF, () =>
      this.together(
        (taken.kind === "struct" ? (taken.provenance ?? []) : []).filter((definition) =>
          this.givesOnItsOwn(definition),
        ),
        [...taken.fields.values()].flatMap((binding) => {
          const held = binding.value ?? this.read?.(binding);
          return held ? [held] : [];
        }),
      ),
    );
    this.known.set(taken, supplied);
    return supplied;
  }

  /** What a value of `definitions` holding `held` gives of definitions: it gives itself where a value it gives is again a value of one of them. */
  private together(definitions: readonly Definition[], held: readonly Value[]): Supplied {
    const reached = new Set(definitions);
    let itself = false;
    for (const written of held) {
      const value = this.resolved(written);
      if (!given(value, this.answering)) continue;
      const inner = this.supplied(value);
      itself ||= inner.itself || definitions.some((definition) => inner.definitions.has(definition));
      for (const definition of inner.definitions) reached.add(definition);
    }
    return { itself, definitions: reached };
  }

  /** Whether `definition`'s own shape is a value it would give, rather than a description that waits for data. */
  private givesOnItsOwn(definition: Definition): boolean {
    return getOrCreate(this.giving, definition, () =>
      given(definition.value ?? this.read?.(definition), this.answering),
    );
  }

  private resolved(value: Value): Value {
    return value.kind === "deferred" && this.read ? value.get() : value;
  }
}

/** Where a claim says what it finds in what its shapes give a field: whether the field is demanded; a disjunction whose arms give different data; and a demanded one whose shapes give data, though every arm leaves a demand unanswered, with the first field each lacks; each at its path from the field. */
export interface Saying {
  demanded: boolean;
  several: (disjunction: ValueOf<"disjunction">, arms: readonly Arm[], path: Path) => Value;
  none: (disjunction: ValueOf<"disjunction">, lacking: ReadonlyMap<number, Path>, path: Path) => Value;
}

/** How a claim takes what its shapes give: where it says what it finds; whether the data arms give agree; and the budget each value taken spends a step of. */
export interface Taking {
  saying?: Saying;
  agree: (data: readonly Value[]) => boolean;
  budget: Budget;
}

/** What claims take of what their shapes give, each value worked out once where no open choice, or cycle through what holds it, cut it short (SPEC §3.2, §3.4, §4.3). */
export class Taken {
  private readonly held = new WeakMap<Value, Value>();
  private readonly givingItself = new WeakSet<Value>();

  /** What shapes give a claim's field, as the claim takes it: each disjunction of shapes in it, at any depth, the first of the arms that answer every demand and would not give themselves again, where they agree on their data. */
  of(given: Value, { saying, agree, budget }: Taking): Value {
    const onPath = new Map<Value, number>();
    let outermost = Number.POSITIVE_INFINITY;
    let leftOpen = 0;
    const take = (value: Value, path: Path, said: Saying | undefined): Value => {
      const known = this.held.get(value);
      if (known) return known;
      const at = onPath.get(value);
      if (at !== undefined) {
        outermost = Math.min(outermost, at);
        return value;
      }
      if (!budget.spendStep()) return value;
      const level = onPath.size;
      const [outer, open] = [outermost, leftOpen];
      outermost = Number.POSITIVE_INFINITY;
      onPath.set(value, level);
      const held = takenOnce(value, path, said);
      onPath.delete(value);
      if (outermost === level) this.givingItself.add(value);
      if (outermost >= level && leftOpen === open) this.held.set(value, held);
      outermost = Math.min(outer, outermost < level ? outermost : Number.POSITIVE_INFINITY);
      return held;
    };
    const takenOnce = (value: Value, path: Path, said: Saying | undefined): Value => {
      if (value.kind === "disjunction") return takenArm(value, path, said);
      if (isShape(value)) {
        let fields: Map<string, Binding> | undefined;
        for (const [key, binding] of value.fields) {
          if (!binding.value) continue;
          const demanded = said?.demanded === true && value.required?.has(key) === true;
          const held = take(binding.value, fieldPath(path, key, value), said && { ...said, demanded });
          if (held === binding.value) continue;
          fields ??= new Map(value.fields);
          fields.set(key, { ...binding, state: "done", value: held });
        }
        return fields ? madeByTreadle({ ...value, fields }) : value;
      }
      if (value.kind !== "list" || roleOf(value) !== "vocabulary") return value;
      let changed = false;
      const items = value.items.map((item, index) => {
        const read = itemReadSoFar(item);
        const held = read && take(read, pathTo(path, index), said);
        changed ||= held !== read;
        return held === read ? item : held!;
      });
      return changed ? madeByTreadle({ ...value, items }) : value;
    };
    const takenArm = (disjunction: ValueOf<"disjunction">, path: Path, said: Saying | undefined): Value => {
      if (holdsBottom(disjunction)) return disjunction;
      const level = onPath.get(disjunction)!;
      const judged: { index: number; arm: Arm; held: Value; given: boolean; lacks: Path[] }[] = [];
      let givesData = false;
      let lacksNothing = false;
      for (const [index, arm] of disjunction.arms.entries()) {
        if (!givesContainer(arm.value)) {
          lacksNothing = true;
          continue;
        }
        const outer = outermost;
        outermost = Number.POSITIVE_INFINITY;
        const held = take(arm.value, path, undefined);
        // An arm whose data comes back to it, or to what holds it, would give itself again (SPEC §3.2).
        const comesBack = outermost <= level || this.givingItself.has(arm.value) || suppliesItself(held);
        outermost = Math.min(outer, outermost);
        if (comesBack) continue;
        const given = isGiven(held);
        if (!given) givesData ||= givesSome(held);
        judged.push({ index, arm, held, given, lacks: given ? [] : lackingIn(held) });
      }
      // An arm that leaves only what every arm leaves unanswered takes as one that answers does; one that gives no container leaves nothing (SPEC §3.4).
      const beyond = lackingBeyondShared([...judged.map(({ lacks }) => lacks), ...(lacksNothing ? [[]] : [])]);
      const lacking = new Map<number, Path>();
      const taking = judged.filter(({ index, given, lacks }, judgedIndex) => {
        const lacksBeyond = beyond[judgedIndex];
        if (lacksBeyond) lacking.set(index, lacksBeyond);
        return given || (lacks.length > 0 && !lacksBeyond);
      });
      if (defaultsOf(disjunction).length) return answering(disjunction, lacking);
      const [first] = taking;
      if (!first) {
        if (!givesData) return disjunction;
        leftOpen++;
        return said?.demanded ? said.none(disjunction, lacking, path) : disjunction;
      }
      if (taking.length > 1 && !agree(taking.map(({ held }) => heldByClaim(held)))) {
        leftOpen++;
        const arms = taking.map(({ arm }) => arm);
        return said ? said.several(disjunction, arms, path) : disjunction;
      }
      return said ? take(first.arm.value, path, said) : first.held;
    };
    return take(given, [], saying);
  }
}

/** For each arm, the first demand it leaves unanswered that another arm does not: a demand every arm leaves unanswered chooses none of them (SPEC §3.4). */
export function lackingBeyondShared(unanswered: readonly (readonly Path[])[]): (Path | undefined)[] {
  const [first = [], ...rest] = unanswered;
  const shared = first.filter((at) => rest.every((paths) => paths.some((other) => samePath(at, other))));
  return unanswered.map((paths) => paths.find((at) => !shared.some((other) => samePath(at, other))));
}

/** A disjunction with a default, the arms that leave a demand unanswered dropped before the default decides; where every arm does, as it is (SPEC §3.4). */
function answering(disjunction: ValueOf<"disjunction">, lacking: ReadonlyMap<number, Path>): Value {
  if (!lacking.size || lacking.size === disjunction.arms.length) return disjunction;
  const kept = disjunction.arms.filter((_, index) => !lacking.has(index));
  return kept.length === 1 ? kept[0]!.value : madeByTreadle(disjunctionOf(kept, disjunction.ambiguity));
}

/** What each disjunction reads as once its arms are read whole, worked out once (SPEC §11). */
const ANSWERED_AS_READ = new WeakMap<ValueOf<"disjunction">, Value>();

/** `disjunction` with each claim's arm that leaves a demand unanswered, as far as it is read, dropped where another does not: a field read that awaits an answer, in the arm or in a claim it holds (SPEC §3.4, §4.3). */
function answeringAsRead(disjunction: ValueOf<"disjunction">): Value {
  const known = ANSWERED_AS_READ.get(disjunction);
  if (known) return known;
  const lacking = new Map<number, Path>();
  let whole = true;
  for (const [index, { value }] of disjunction.arms.entries()) {
    const seen = new Set<Value>();
    const toVisit: [Value, Path][] = [[value, []]];
    for (let next = toVisit.pop(); next && !lacking.has(index); next = toVisit.pop()) {
      const [held, path] = next;
      if (!isClaim(held) || seen.has(held)) continue;
      seen.add(held);
      for (const [key, binding] of held.fields) {
        whole &&= binding.state === "done";
        if (binding.state !== "done" || !binding.value) continue;
        const at = fieldPath(path, key, held);
        if (held.required?.has(key) && awaitsAnswer(binding.value)) {
          lacking.set(index, at);
          break;
        }
        toVisit.push([binding.value, at]);
      }
    }
  }
  const answered = answering(disjunction, lacking);
  if (whole) ANSWERED_AS_READ.set(disjunction, answered);
  return answered;
}

/** Whether a shape gives some data at its top: a field or an item that answers. */
const givesSome = (shape: Value): boolean =>
  isKeyed(shape)
    ? [...shape.fields.values()].some(({ value }) => isGiven(value))
    : shape.kind === "list" && shape.items.some((item) => isGiven(itemReadSoFar(item)));

/** The fields a shape demands that nothing answers. */
function lackingIn(shape: Value): Path[] {
  if (!isKeyed(shape)) return [];
  return [...shape.fields].flatMap(([key, { value }]) => (shape.required?.has(key) && !answers(value) ? [[key]] : []));
}

/** A shape that gives a container: a struct's, a sequence's or a list's. */
const givesContainer = (value: Value): boolean =>
  isShape(value) || (value.kind === "list" && roleOf(value) === "vocabulary");

/** A value a shape fixed, as its claim holds it: its data at every depth, a ⊥ as ⊥, nothing that only describes (SPEC §12.1). */
export function heldByClaim(value: Value): Value {
  const taken = takeDefault(value);
  if (isKeyed(taken)) {
    if (taken.role === "claim") return taken;
    const fields = new Map<string, Binding>();
    for (const [key, binding] of taken.fields) {
      const held = binding.value;
      const lost = failed(held);
      if (held === undefined || (!lost && held.kind !== "function" && !isGiven(held))) continue;
      fields.set(key, heldField(binding, lost ? BOTTOM : heldByClaim(held)));
    }
    // A container a shape writes empty answers, and is data its claim holds (SPEC §4.3).
    return { kind: taken.kind, fields, role: "claim", ...(taken.writtenEmpty ? { writtenEmpty: true } : {}) };
  }
  if (taken.kind === "list") {
    return roleOf(taken) === "claim" ? taken : { kind: "list", items: itemsOf(taken).map(heldByClaim) };
  }
  return inRole(taken, "claim");
}

/** What a claim holds as data, on which its arms agree or not: what it writes, its definitions among it, and what its shapes give it, apart from the shapes it met, each formula as `read` gives it; anything else as it is (SPEC §3.4, §10.4). */
export function asData(value: Value, read?: (formula: ValueOf<"formula">) => Value): Value {
  if (value.kind === "formula" && read) return asData(read(value), read);
  if (value.kind === "list" && roleOf(value) === "claim") {
    return { kind: "list", items: itemsOf(value).map((item) => asData(item, read)) };
  }
  if (!isClaim(value)) return value;
  const fields = new Map<string, Binding>();
  for (const [key, binding] of value.fields) {
    const held = binding.value;
    if (held === undefined) continue;
    if (binding.slot !== true) fields.set(key, heldField(binding, asData(held, read)));
    else if (failed(held) || (isGiven(held) && !suppliesItself(held)))
      fields.set(key, heldField(binding, heldByClaim(held)));
  }
  const { kind, definitions, writtenEmpty } = value;
  return {
    kind,
    fields,
    role: "claim",
    ...(definitions ? { definitions } : {}),
    ...(writtenEmpty ? { writtenEmpty } : {}),
  };
}

/** `binding`'s field, holding `value` as a claim's data. */
function heldField({ key, span, expr, scope, docs, chain }: Binding, value: Value): Binding {
  return { state: "done", value, key, span, expr, scope, chain, ...(docs ? { docs } : {}) };
}

/** Data, which export writes (SPEC §12.1): no function or formula, though they answer; `known`, what was judged. */
export function isDatum(value: Value, known: Map<Value, boolean> = new Map()): boolean {
  switch (value.kind) {
    case "number":
    case "quantity":
    case "instant":
    case "tagged":
    case "string":
    case "boolean":
    case "null":
    case "key":
      return true;
    case "pattern":
      return value.datum === true;
    case "list":
    case "struct":
    case "sequence": {
      const judged = known.get(value);
      if (judged !== undefined) return judged;
      known.set(value, false);
      const datum = value.kind === "list" ? listIsDatum(value, known) : containerIsDatum(value, known);
      known.set(value, datum);
      return datum;
    }
    default:
      return false;
  }
}

const listIsDatum = (list: ValueOf<"list">, known: Map<Value, boolean>): boolean =>
  (list.items.length > 0 || !list.tail) && itemsOf(list).every((item) => isDatum(takeDefault(item), known));

/** A container holding data, every field it requires data: an optional field ⊥ already is left out of it, not its container (SPEC §12.1). */
function containerIsDatum(value: KeyedValue, known: Map<Value, boolean>): boolean {
  const demands = demanded(value, (field) => field?.value !== undefined && isDatum(takeDefault(field.value), known));
  let holdsOne = value.writtenEmpty === true;
  for (const [key, binding] of value.fields) {
    const held = binding.value;
    const required = demands.has(key);
    if (held !== undefined && ((!required && failed(held)) || isDatum(takeDefault(held), known))) holdsOne = true;
    else if (required) return false;
  }
  return holdsOne;
}
