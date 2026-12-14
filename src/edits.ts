import { isGiven } from "./answers.ts";
import { type Expr, ungrouped } from "./ast.ts";
import { firstIndexAtOrAfter, getOrCreate } from "./collections.ts";
import { type Binding, isDefinition } from "./fields.ts";
import { lookupDefinition, type Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import { entriesWrittenIn, namesReadOutsideLiterals } from "./syntax.ts";
import {
  defaultsOf,
  isClaimsDisjunction,
  isShape,
  isTop,
  notedAt,
  roleOf,
  TOP,
  type Value,
  type ValueOf,
} from "./value.ts";

/** What a term beneath an edit keeps (SPEC §9): of a claim's term, the definitions it names; of a shape's, what it constrains, its data dropped, a term reading a field of the claim it is in dropped; none where it keeps nothing. `read` reads the term, none where it reads what is still being built. */
export function classified(
  term: Expr,
  scope: Scope,
  inShape: boolean,
  read: () => Value | undefined,
): Value | undefined {
  if (inShape ? readsClaim(term, scope) : !namesDefinitions(term)) return undefined;
  const value = read();
  return value && broughtBy(term, scope, constraintOf(value));
}

/** What a definition `term` names constrains, `_` bringing the definition where it constrains nothing else, so what meets it was written against it (SPEC §4.5, §12.6). */
function broughtBy(written: Expr, scope: Scope, constraint: Value): Value {
  const term = ungrouped(written);
  if (!isTop(constraint) || term.kind !== "reference" || !term.definition) return constraint;
  const definition = lookupDefinition(scope, term.name);
  return definition && isDefinition(definition) ? { kind: "type", name: "top", provenance: [definition] } : constraint;
}

/** Whether `term` names definitions alone, `#A`, `*#A | #B`, whose shapes an edit keeps (SPEC §9). */
function namesDefinitions(written: Expr): boolean {
  const term = ungrouped(written);
  return (
    (term.kind === "reference" && term.definition) ||
    (term.kind === "defaultMark" && namesDefinitions(term.operand)) ||
    (term.kind === "disjunction" && term.arms.every(namesDefinitions))
  );
}

/** Whether `term` reads a field of the shape it is written in, which a claim holds once the shape lands in it (SPEC §3.5). */
function readsClaim(term: Expr, scope: Scope): boolean {
  for (const name of namesReadOutsideLiterals(term)) {
    for (let frame: Scope | undefined = scope; frame?.isShape; frame = frame.parent) {
      if (frame.fields.has(name)) return true;
    }
  }
  return false;
}

/** Shapes beneath an edit, each with the shape it is: a gather meets it as what its fields constrain, their data dropped (SPEC §9). */
const BENEATH = new WeakMap<Value, Value>();

/** The shape `value` is beneath an edit, where it is one. */
export const beneathOf = (value: Value): Value | undefined => BENEATH.get(value);

/** What a value constrains without the data an edit replaces (SPEC §9): a shape beneath the edit, a list's items and tail a shape gives, a ⊥, or `_`. */
export function constraintOf(value: Value): Value {
  if (isShape(value)) {
    const beneath = { ...value };
    BENEATH.set(beneath, value);
    return beneath;
  }
  // A disjunction a claim wrote is the claim's, which an edit replaces whole, its default too; a shape's offers its choices (SPEC §3.2, §9).
  if (value.kind === "disjunction" && isClaimsDisjunction(value)) return TOP;
  if (value.kind === "disjunction" && defaultsOf(value).length) {
    const arms = value.arms.map(({ value }) => ({ value, isDefault: false }));
    const metAt = notedAt(value);
    return { kind: "disjunction", arms, ...(metAt ? { metAt } : {}) };
  }
  if (value.kind === "list" && holdsShapes(value)) return strippedList(value);
  if (value.kind === "bottom") return value;
  return isGiven(value) || roleOf(value) === "claim" ? TOP : value;
}

/** Whether a shape's list holds a shape among its items or as its tail: its length and its shapes constrain, not its data. */
const holdsShapes = (list: ValueOf<"list">): boolean =>
  roleOf(list) === "vocabulary" &&
  [...list.items, ...(list.tail ? [list.tail] : [])].some((item) => isShape(readPart(item)) || isShapeList(item));

/** Whether `value`, read, is a shape's list that holds a shape: a list's tail may be one, `[...[...#item]]`. */
const isShapeList = (value: Value): boolean => {
  const read = readPart(value);
  return read.kind === "list" && holdsShapes(read);
};

/** A list's item or tail, read where it is still to be read. */
const readPart = (value: Value): Value => (value.kind === "deferred" ? value.get() : value);

/** A shape's list without its data: each item and the tail as what it constrains (SPEC §9). */
function strippedList(list: ValueOf<"list">): Value {
  const items = list.items.map((item) => constraintOf(readPart(item)));
  const tail = list.tail && constraintOf(readPart(list.tail));
  return { ...list, items, ...(tail ? { tail } : {}) };
}

/** Whether a chain whose operands write `expressions` writes `field` in its own text, which a value handed over never is: the entries they write gathered once (SPEC §9). */
export function writtenIn(expressions: readonly Expr[]): (field: Binding) => boolean {
  const [only] = expressions;
  if (expressions.length < 2) return (field) => only !== undefined && entriesWrittenIn(only).has(field.expr);
  let written: Set<Expr> | undefined;
  return (field) => {
    written ??= new Set(expressions.flatMap((expression) => [...entriesWrittenIn(expression).keys()]));
    return written.has(field.expr);
  };
}

/** Where a load's edits are written, each fragment's outermost apart: what is said inside one is said in its replacement (SPEC §9). */
export class EditsWritten {
  private readonly byFragment = new Map<number, Span[]>();

  /** Notes the edit written at `span`. */
  add(span: Span): void {
    if (span.fragmentIndex === undefined) return;
    const spans = getOrCreate(this.byFragment, span.fragmentIndex, () => []);
    const index = firstStartingAfter(spans, span.start);
    if (inside(span, spans[index - 1])) return;
    let end = index;
    while (end < spans.length && spans[end]!.start < span.end) end++;
    spans.splice(index, end - index, span);
  }

  /** Whether `at` lies inside an edit. */
  holds(at: Span): boolean {
    const spans = at.fragmentIndex === undefined ? undefined : this.byFragment.get(at.fragmentIndex);
    return spans !== undefined && inside(at, spans[firstStartingAfter(spans, at.start) - 1]);
  }
}

/** Whether `span` begins inside `edit`, which begins no later. */
const inside = (span: Span, edit: Span | undefined): boolean => edit !== undefined && span.start < edit.end;

/** The index of the first of `spans`, in order, that starts after `start`. */
const firstStartingAfter = (spans: readonly Span[], start: number): number =>
  firstIndexAtOrAfter(spans.length, (index) => spans[index]!.start <= start);
