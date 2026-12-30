import { answers, awaitsAnswer, isGiven, onlyDescribes } from "./answers.ts";
import { type ContainerLiteral, type Expr, type ExprOf, ungrouped } from "./ast.ts";
import { exactly, getOrCreate } from "./collections.ts";
import { isEmptyList, unionProvenance } from "./container-meet.ts";
import type { ContractCheck } from "./declarations.ts";
import { beneathOf, classified, constraintOf, writtenIn } from "./edits.ts";
import type { Evaluator } from "./evaluator.ts";
import type { FacetStamp } from "./facets.ts";
import {
  ANNOTATIONS,
  type Binding,
  ClaimFields,
  type ContainerReader,
  type Contribution,
  type Definition,
  definitionStep,
  describesOnly,
  type FieldOperand,
  type FieldOrders,
  fieldPath,
  firstWritten,
  fixesPlace,
  isDefinition,
  judgedByNoShape,
  literalWithin,
  loadOrder,
  type Operand,
  type Path,
  pathOf,
  pathTo,
  type RuleOperand,
  readsFields,
  reorderFields,
  type ShapeSlots,
  unreadCopy,
  type WrittenOperand,
  writtenInClaim,
  writtenOnlyByMalformedEntries,
  writtenOperands,
} from "./fields.ts";
import type { Formulas } from "./formulas.ts";
import { admits, isShaped, keyRulesClaiming, shapeNames } from "./key-rules.ts";
import type { Meet } from "./meet.ts";
import type { LaterEntry } from "./meet-context.ts";
import type { LoadMeetOptions } from "./meets.ts";
import { quoted } from "./message-text.ts";
import type { Place } from "./place.ts";
import { type Binds, lookupDefinition, readAsClaim, relocated, type Scope } from "./scope.ts";
import { noPlace, placedIn, type Span, spanKey } from "./source.ts";
import type { Aside } from "./sweep.ts";
import {
  decidesFields,
  describedExpr,
  meetOperands,
  namesReadFromOutside,
  namesReadOutsideLiterals,
} from "./syntax.ts";
import {
  annotationKeys,
  BOTTOM,
  claimSays,
  claimShapes,
  heldToDeclarations,
  inRole,
  isConstraint,
  isKeyed,
  isShapeTerm,
  isTop,
  type KeyedValue,
  type KeyRule,
  madeByTreadle,
  notedAt,
  type Role,
  readItem,
  roleOf,
  SCALAR_KINDS,
  type StructValue,
  syntaxOf,
  TOP,
  type Value,
  type ValueOf,
} from "./value.ts";
import { pathText } from "./value-text.ts";

/** A term of a chain: what one of its operands writes, through `&` and parentheses, read in that operand's text, or a value given to the chain (SPEC §3.3). */
type Term = WrittenTerm | GivenTerm;

/** A term written in the chain's own text, read where it is written. */
interface WrittenTerm {
  readonly kind: "written";
  readonly expr: Expr;
  readonly scope: Scope;
  readonly place: Place | undefined;
  readonly entry?: WrittenOperand;
  readonly beneath?: boolean;
}

/** A term given to the chain: a field met in, a key rule's shape, or a value handed over as it is (SPEC §3.5, §4.2, §9). */
interface GivenTerm {
  readonly kind: "given";
  readonly value?: Value;
  readonly entry?: FieldOperand | RuleOperand;
  readonly span: Span;
  /** A shape's, composed before the claims conform (SPEC §3.3). */
  readonly vocabulary?: boolean;
  readonly beneath?: boolean;
  /** The edit it is the value of: braces of annotations alone an edit writes give `_` (SPEC §4.4, §9). */
  readonly editing?: WrittenOperand;
}

/** A container a gather meets in, in chain order: its value, whether its fields' operands are the chain's own text, and whether it lies beneath an edit (SPEC §3.3, §9). */
export interface Gathered {
  readonly value: KeyedValue;
  readonly written: boolean;
  readonly beneath: boolean;
  /** A key rule's shape, part of the shape that gives the field: it orders a claim's fields first (SPEC §3.7). */
  readonly rule: boolean;
  /** The entry of its field it is written in, among the entries of that name in one literal (SPEC §2.2). */
  readonly contribution?: Contribution;
}

/** What a chain's terms come to: their value, none where they write only annotations, each one's value as read, and the last operand that edits the field, where one does. */
interface Folded {
  value: Value | undefined;
  operands: readonly Value[];
  edited?: Edited;
  /** A term was ⊥ already: the chain introduced no fault of its own. */
  given?: boolean;
}

/** An operand that edits its field: whether what it gives is described anew, and what it replaced (SPEC §4.4, §9). */
interface Edited {
  entry: WrittenOperand;
  anew: boolean;
  replaced: Value | undefined;
}

/** What a chain comes to where a term of it waits for a run: one formula over its terms, answering to `check`, at `at` (SPEC §10.4). */
type Waiting = (check: ContractCheck | undefined, operands: readonly Value[], at: Span) => Value;

/** How a chain is read: the field it is of, where it is written where no operand says, whether what decides its literals' fields waits, what it comes to where a term waits for a run, and the meet it is folded by, where one folds it now (SPEC §7.4, §10.4). */
interface Folding {
  field?: Binding;
  at?: Span;
  undecided?: boolean;
  /** What a formula among the terms makes of the chain; else the terms met at the run, each in turn (SPEC §10.4). */
  waiting?: Waiting;
  meet?: Meet;
  /** Where the chain is in the bundle, which the fields it gathers are below (SPEC §3.5). */
  place?: Place;
  /** Where the shapes it composes come together: a composition is one value there however often the fold reaches it (SPEC §3.2). */
  site?: string;
  /** Set where the chain's claims conflict among themselves: a ⊥ no arm's meet introduced (SPEC §12.2). */
  claimsOwn?: { bottom: boolean };
  /** Where the chain is cut, at its last edit (SPEC §9). */
  edit?: EditStep;
  /** The field's whole chain, where this one is an operand's own terms: its orders are the whole's, and what another operand could settle is not this one's (SPEC §3.7, §12.2). */
  of?: ChainReading;
}

/** A side of a chain of `&` as read: its value, and the terms it was met from, from the first to the last. */
interface ChainSide {
  value: Value;
  from: number;
  to: number;
}

/** A chain of `&` as one reading reads it: its terms, each read once, the orders they give, and how two of its sides meet. */
interface ChainReading {
  readonly terms: readonly Term[];
  readonly values: (Value | undefined)[];
  readonly read: (i: number) => Value;
  readonly hull: (from: number, to: number) => Span;
  readonly met: (left: ChainSide | undefined, right: ChainSide, claimsAt?: readonly Span[]) => ChainSide;
  readonly options: (left: ChainSide, right: ChainSide, claimsAt?: readonly Span[]) => LoadMeetOptions;
  readonly orders: (path: Path) => FieldOrders;
  readonly where: Path;
}

/** How a field is described: what each operand says, what was said before them, the edits its chain writes, and the operands whose own description stays where the field is ⊥ (SPEC §4.4, §9). */
/** What one operand says of a field, and declares of what is said of it (SPEC §4.4). */
interface Said {
  span: Span;
  annotations?: Value;
  declares?: Value;
}

interface Describing {
  said: readonly Said[];
  before?: Omit<Said, "span">;
  ownText: (field: Binding) => boolean;
  held: readonly Value[];
}

/** What key rules judged of what gives a field: the paths they judged it at, and what a shape's field alone came to, by how its terms read and the way of meeting, first held at `path` (SPEC §3.2, §4.2). */
interface Judging {
  readonly rules: readonly KeyRule[];
  readonly paths: Set<string>;
  readonly made: { read: readonly Value[]; reading: string; folded: Folded; path: string }[];
}

/** A field a gather meets, with the container it is in. */
interface Naming {
  readonly field: Binding;
  readonly term: Gathered;
}

/** A key rule of a container a gather meets, with that container. */
interface GatheredRule {
  readonly rule: KeyRule;
  readonly from: Gathered;
}

/** How a gather makes its fields: the container it makes, the key rules that may claim them, where it is, what is the chain's own text, its role, the meet that folds it now, and its containers in chain order (SPEC §3.3, §4.2). */
interface Gathering {
  readonly container: KeyedValue;
  readonly rules: readonly GatheredRule[];
  readonly path: Path;
  readonly place: Place | undefined;
  readonly ownText: ((field: Binding) => boolean) | undefined;
  readonly role: Role;
  readonly definition: boolean;
  readonly generated: boolean;
  readonly meet: Meet | undefined;
  readonly order: readonly Gathered[];
  /** The names the container binds, as the gather finds them: where a generator may bind more, none. */
  readonly binds?: Binds;
}

/** The one fold over a field's chain of operands, at every depth: cut at each edit in one pass, its disjunctions distributed, its shapes composed and its claims co-authored, then conformed to them once, its containers gathered in one pass; and a chain of `&` written in one expression (SPEC §2.7, §3.3, §3.4, §4.2, §9, §12.2). */
export class Fold {
  /** What key rules judged of each field's data, by what gives it: its first written entry, else a shape's field alone. */
  private readonly judged = new WeakMap<object, Judging[]>();
  /** What each key rule reads in each container it is read in. */
  private readonly rulesRead = new WeakMap<Map<string, Binding>, Map<KeyRule, Value>>();
  /** Each shape's term an edit keeps, read apart, by its scope. */
  private readonly readBeneathEdits = new WeakMap<Expr, WeakMap<Scope, Value>>();
  /** The fields a fold met a ⊥ an operand held already. */
  private readonly givenBottom = new WeakSet<Binding>();
  /** The base's fields a gather holds as the base has them. */
  private readonly basesHeld = new WeakSet<Binding>();
  /** The chain of each field a claim holds as it is given. */
  private readonly heldChains = new WeakMap<Binding, Operand[]>();
  /** The slot each shape's field read already is in every claim that holds it unanswered. */
  private readonly slots = new WeakMap<Binding, Binding>();
  /** Each shape's fields as the claims that wear it hold them unanswered, by its fields. */
  private readonly shapeSlots = new WeakMap<ReadonlyMap<string, Binding>, ShapeSlots>();
  /** The fields of the shapes each composition a gather made holds, at any depth, by its fields: meeting one again adds none. */
  private readonly shapesHeld = new WeakMap<ReadonlyMap<string, Binding>, readonly ReadonlyMap<string, Binding>[]>();

  constructor(private readonly evaluator: Evaluator) {}

  /** @internal The fields of the shapes the composition with `fields` holds, at any depth, as this load's gathers or its
   *  base's made it. */
  shapesHeldBy(fields: ReadonlyMap<string, Binding>): readonly ReadonlyMap<string, Binding>[] | undefined {
    return this.shapesHeld.get(fields) ?? this.evaluator.base?.shapesHeldBy(fields);
  }

  /** @internal A field's value from its chain, each operand read where it is written (SPEC §2.7). */
  fold(field: Binding, meet?: Meet): Value {
    const { chain } = field;
    const entry = chain[0];
    if (chain.length !== 1 || !entry || meet || entry.kind === "rule" || entry.beneath) {
      return this.folded(field, chain, { meet });
    }
    if (entry.kind !== "written") return this.foldOne(field, entry);
    // One written entry is its own chain, read directly: a chain of references nests a read for each (SPEC §11).
    const evaluator = this.evaluator;
    const { rest, annotations } = describedExpr(entry.expr);
    const read =
      rest &&
      evaluator.thunks.readingOperand(
        entry.span,
        () => evaluator.evaluate(rest, entry.scope, { place: field.place }),
        field,
      );
    const value =
      read && roleOf(read) === "vocabulary" && readAsClaim(entry.scope, entry.shape)
        ? this.claimed(read, { place: field.place, site: field.site, at: entry.span })
        : read;
    const said = [{ span: entry.span, ...this.annotationsOf(annotations, entry) }];
    return this.described(field, value, { said, ownText: writtenIn([entry.expr]), held: [] });
  }

  /** `chain` with each literal's entries of the field in no order: those of the entry that edits it first, where the first of them is, so what it replaces lies beneath it and the rest meet the replacement; where entries of one literal both edit it, the later's edit is ⊥ (`duplicate-name`) and replaces nothing (SPEC §2.2, §9). */
  private literalsUnordered<E extends Operand | { value: Value; span: Span }>(
    chain: readonly E[],
    path: Path,
  ): readonly E[] {
    let literals: Map<object, E[]> | undefined;
    let edits = false;
    for (const entry of chain) {
      const of = contributionOf(entry);
      if (!of) continue;
      literals ??= new Map();
      getOrCreate(literals, of.literal, () => []).push(entry);
      edits ||= isEdit(entry);
    }
    if (!literals || !edits) return chain;
    const reordered = new Map<object, E[]>();
    for (const [literal, own] of literals) {
      const entryOf = (entry: E): object => contributionOf(entry)!.entry;
      const editors = [...new Set(own.filter(isEdit).map(entryOf))];
      if (!editors.length) continue;
      const [first, ...later] = editors;
      const kept = own.find((entry) => isEdit(entry) && entryOf(entry) === first)!;
      const ordered = [
        ...editors.flatMap((editor) => own.filter((entry) => entryOf(entry) === editor)),
        ...own.filter((entry) => !editors.includes(entryOf(entry))),
      ].map((entry) => (isEdit(entry) && later.includes(entryOf(entry)) ? this.editedTwice(entry, kept, path) : entry));
      if (ordered.some((entry, i) => entry !== own[i])) reordered.set(literal, ordered);
    }
    if (!reordered.size) return chain;
    const placed = new Set<object>();
    return chain.flatMap((entry) => {
      const literal = contributionOf(entry)?.literal;
      const ordered = literal && reordered.get(literal);
      if (!ordered) return [entry];
      if (placed.has(literal)) return [];
      placed.add(literal);
      return ordered;
    });
  }

  /** `edit`, a second edit of its field in one literal beside `kept`, said and read as ⊥ (SPEC §2.2, §9). */
  private editedTwice<E extends Operand | { value: Value; span: Span }>(edit: E, kept: E, path: Path): E {
    const name = pathText(path.slice(path.at(-2) === ANNOTATIONS ? -2 : -1));
    this.evaluator.within({ path }, () =>
      this.evaluator.fail(
        "duplicate-name",
        `${quoted(name)} is edited twice in one literal — keep one edit`,
        edit.span,
        [{ message: "the other edit", span: kept.span }],
      ),
    );
    return { ...edit, expr: { kind: "error", span: edit.span } };
  }

  /** One field met in, its own chain, read directly (SPEC §3.5). */
  private foldOne(field: Binding, entry: FieldOperand): Value {
    const evaluator = this.evaluator;
    const value = this.given(field, this.readOperand(entry));
    const held =
      value.kind === "bottom" ? value : evaluator.contracts.heldUnderMeet(value, [value], evaluator.placed(entry.span));
    const keeps = field.slot === true || !givesData(entry);
    return this.described(field, held, {
      said: [{ span: entry.span, ...this.saidBy(entry, keeps) }],
      ownText: NOTHING_WRITTEN,
      held: [],
    });
  }

  /** `operands` met into `value`, which the field holds already, as its chain meets them. */
  merge(field: Binding, value: Value, operands: readonly WrittenOperand[]): Value {
    const { annotations, declares } = field;
    return this.folded(field, [{ value, span: field.span }, ...operands], { before: { annotations, declares } });
  }

  /** A chain of `&` written in one expression, one meet (SPEC §3.3). */
  conjunction(chain: ExprOf<"meet">, scope: Scope, place: Place | undefined, { undecided = false } = {}): Value {
    const terms = meetOperands(chain).map((expr): Term => ({ kind: "written", expr, scope, place }));
    const waiting = (check: ContractCheck | undefined): Value => this.evaluator.formulas.of(chain, scope, check);
    const how: Folding = {
      field: undefined,
      at: chain.span,
      undecided,
      waiting,
      meet: undefined,
      place,
      site: undefined,
      claimsOwn: undefined,
      edit: undefined,
      of: undefined,
    };
    return this.cut(terms, how).value!;
  }

  /** A chain's term read for what it gives before the chain reaches it: what reading it says is taken back. */
  readApart(expr: Expr, scope: Scope): Value | undefined {
    const { thunks } = this.evaluator;
    return thunks.guarded(() => {
      const { value, probe } = thunks.probing(() => this.evaluator.evaluate(expr, scope));
      thunks.undoProbe(probe);
      return value;
    });
  }

  /** What `entries` give, one chain cut at each edit, each entry's description describing the field after what was said `before` (SPEC §3.3, §4.4, §9). */
  private folded(
    field: Binding,
    chain: readonly (Operand | { value: Value; span: Span })[],
    { before, meet }: { before?: Omit<Said, "span">; meet?: Meet },
  ): Value {
    const evaluator = this.evaluator;
    const path = pathOf(field);
    const entries = this.literalsUnordered(chain, path);
    const keeps = field.slot === true || !entries.some((entry) => "kind" in entry && givesData(entry));
    let edits = entries.length;
    while (edits > 0 && !isEdit(entries[edits - 1]!)) edits--;
    const terms = entries.flatMap((entry, index) => termsOf(entry, field.place, { cut: index < edits }));
    const how: Folding = {
      field,
      at: undefined,
      undecided: false,
      waiting: undefined,
      meet,
      place: field.place,
      site: field.site ?? pathText(path),
      claimsOwn: undefined,
      edit: undefined,
      of: undefined,
    };
    const folded = evaluator.within({ path }, () =>
      terms.some(isRuleTerm) ? this.ruled(field, entries, terms, how) : this.cut(terms, how),
    );
    if (folded.given) this.givenBottom.add(field);
    // What each operand says is read once the fold has read it, so a shape's field read first is described too (SPEC §4.4).
    const said = withoutMeetsBeforeOtherKinds(
      entries.map((entry) => ({ span: entry.span, ...this.saidBy(entry, keeps) })),
    );
    const { edited } = folded;
    // A container an edit gives is described anew; any other value keeps what was said of the field (SPEC §4.4, §9).
    const anew = edited?.anew === true;
    const replacedSaid = isKeyed(edited?.replaced) ? edited.replaced.annotations : undefined;
    const editedAt = edited ? entries.indexOf(edited.entry) : 0;
    // What the shapes declare holds through an edit, which replaces data and not shapes (SPEC §9).
    const declared = said.slice(0, anew ? editedAt : 0).map(({ span, declares }) => ({ span, declares }));
    return this.described(field, folded.value, {
      said: [...declared, ...said.slice(anew ? editedAt : 0)],
      before: {
        annotations: anew ? undefined : evaluator.meets.addAnnotations(before?.annotations, replacedSaid, field.span),
        declares: before?.declares,
      },
      ownText: writtenIn(entries.flatMap((entry) => ("kind" in entry && entry.kind === "written" ? [entry.expr] : []))),
      // What the operands said of themselves is still each one's say where their meet made the field ⊥ (SPEC §4.4).
      held: folded.value?.kind === "bottom" ? folded.operands : [],
    });
  }

  /** A field the key rules claim: their shapes composed with the shapes that name it, and its claims conformed to the composition once; what only shapes give, where it answers, the data a claim holds; what a shape's field alone gives judged once for every claim whose terms read alike (SPEC §3.3, §4.2). */
  private ruled(
    field: Binding,
    entries: readonly (Operand | { value: Value; span: Span })[],
    terms: readonly Term[],
    how: Folding,
  ): Folded {
    const rules = terms.filter(isRuleTerm);
    const { span } = field;
    const path = pathOf(field);
    const shape = soleShape(entries);
    const judging = this.judging(firstWritten(field.chain)?.expr ?? shape?.field, entries);
    // What gives the field, judged by the same rules below where they judged it, would give itself: the claim holds what it and the rules' shapes compose, shapes alone, which is no answer (SPEC §3.2, §4.2, §12.1).
    const held = judging !== undefined && judgedAbove(judging, path);
    if (!held && terms.some(claims)) return this.cut(terms, how);
    if (!held && judging && shape && !how.meet?.around.length) return this.once(judging, terms, how);
    const folded = this.cut(
      terms.filter((term) => !isRuleTerm(term)),
      how,
    );
    const { value } = folded;
    if (!value || value.kind === "bottom") return folded;
    const edited = folded.edited ? { edited: folded.edited } : {};
    if (held) {
      const shapes = rules.map((rule): Term => ({ kind: "given", value: this.readTerm(rule), span, vocabulary: true }));
      return { ...this.chain([{ kind: "given", value, span, vocabulary: true }, ...shapes], how), ...edited };
    }
    // A slot no claim fills is no data the rules judge (SPEC §4.2).
    const { thunks } = this.evaluator;
    if (!(value.kind === "function" || isGiven(value, (field: Binding) => thunks.force(field)))) return folded;
    if (!isKeyed(value) || value.role !== "vocabulary") return { ...this.cut(terms, how), ...edited };
    // What the shapes give is the claim's data, written where they write it: a claim of their kind takes it, and is conformed to the rules' shapes (SPEC §4.2).
    const at = termSpan(terms.find((term) => !isRuleTerm(term))!);
    const empty: KeyedValue = { kind: value.kind, fields: new Map(), role: "claim", at: this.evaluator.placed(at) };
    const taken = this.gather(
      [empty, value].map((each) => ({ value: each, written: false, beneath: false, rule: false })),
      path,
      { place: how.place, site: how.site },
    );
    return { ...this.chain([{ kind: "given", value: taken, span: at }, ...rules], how), ...edited };
  }

  /** What the key rules that judge a field's data, and nothing but `giver` gives it, have judged of it: none where no rule judges it (SPEC §4.2). */
  private judging(
    giver: object | undefined,
    entries: readonly (Operand | { value: Value; span: Span })[],
  ): Judging | undefined {
    const rules = entries.flatMap((entry) => ("kind" in entry && entry.kind === "rule" ? [entry.rule] : []));
    if (!giver || !rules.length) return undefined;
    const judgings = getOrCreate(this.judged, giver, () => []);
    const known = judgings.find((each) => sameItems(each.rules, rules));
    if (known) return known;
    const made: Judging = { rules, paths: new Set(), made: [] };
    judgings.push(made);
    return made;
  }

  /** A field only a shape's field and the key rules give, judged once for every claim whose terms read alike, where judging it said nothing and read nothing still being built: one value, each field that holds it linked in the registry (SPEC §4.2, §12.2). */
  private once(judging: Judging, terms: readonly Term[], how: Folding): Folded {
    const read = terms.map((term) => this.readTerm(term));
    const reading = how.meet?.reading ?? "fold";
    const path = pathText(pathOf(how.field!), { whole: true });
    const same = judging.made.find((each) => each.reading === reading && sameItems(each.read, read));
    const { errors, setAside, thunks } = this.evaluator;
    if (same) {
      thunks.heldAlike(same.path, path);
      return same.folded;
    }
    const said = [errors.offered, setAside.total, how.meet?.errors.length];
    const { value: folded, reachedOut } = thunks.readApart(() => this.ruled(how.field!, [], terms, how));
    const quiet =
      !reachedOut && sameItems(said, [errors.offered, setAside.total, how.meet?.errors.length]) && !folded.given;
    if (quiet && folded.value?.kind !== "bottom" && folded.value !== read[0]) {
      judging.made.push({ read, reading, folded, path });
      errors.link(path, path);
    }
    return folded;
  }

  /** What an entry says of the field and declares of what is said: braces it writes, or a field met in, a shape's description never where a claim writes the field (SPEC §4.4). */
  private saidBy(entry: Operand | { value: Value; span: Span }, keeps: boolean): Omit<Said, "span"> {
    if (!("kind" in entry) || entry.kind === "rule") return {};
    if (entry.kind !== "written") {
      const { annotations, declares } = entry.field;
      return { annotations: entry.kind === "template" && !keeps ? undefined : annotations, declares };
    }
    const evaluator = this.evaluator;
    return evaluator.within(evaluator.textOf(syntaxOf(entry)), () =>
      this.annotationsOf(describedExpr(entry.expr).annotations, entry),
    );
  }

  /** What `terms` come to, cut at each edit in one pass, left to right (SPEC §9): what is before an edit is read apart and judged where written, and keeps only what its shapes constrain; the rest meets that (SPEC §9, §12.2). */
  private cut(terms: readonly Term[], how: Folding): Folded {
    const steps = editSteps(terms);
    const last = steps.at(-1);
    if (!last) return this.chain(terms, how);
    const { field } = how;
    let replaced: Value | undefined;
    let claimed = false;
    for (const [index, step] of steps.entries()) {
      if (!field) break;
      // What a claim wrote before an edit is judged where it is written, with what the shapes gave it; shapes alone are judged as they compose (SPEC §9, §12.2).
      const before = terms.slice(0, step.at);
      claimed ||= terms
        .slice(steps[index - 1]?.at ?? 0, step.at)
        .some((term) => term.kind === "written" || term.entry?.kind === "handed" || !term.entry);
      if (!claimed) continue;
      // Reading what the edit replaces reads every term before it again, a step each (SPEC §11).
      if (!this.evaluator.budget.spendSteps(step.at)) break;
      const beneath = steps[index - 1];
      replaced = this.readBeneath(field, how, () =>
        beneath ? this.editedAt(before, beneath, how).value : this.chain(before, how).value,
      );
    }
    return this.editedAt(terms, last, how, replaced);
  }

  /** `terms` cut at `step`, the last edit among them: what is before it kept as it constrains, the rest meeting that, `replaced` what the edit replaces (SPEC §9). */
  private editedAt(terms: readonly Term[], step: EditStep, how: Folding, replaced?: Value): Folded {
    const beneath = terms.slice(0, step.at).map((term) => ({ ...term, beneath: true }));
    const met = this.chain([...beneath, ...terms.slice(step.at)], { ...how, edit: step });
    return { ...met, edited: { entry: step.entry, anew: met.edits === true, replaced } };
  }

  /** What an edit replaces, `read` apart, and judged where it is written: now, or once the field is where it reads what is being built (SPEC §9, §12.2). */
  private readBeneath(field: Binding, how: Folding, read: () => Value | undefined): Value | undefined {
    const evaluator = this.evaluator;
    const path = pathOf(field);
    const replaced = (): Value => read() ?? TOP;
    const value = evaluator.thunks.guarded(replaced);
    this.setAside(how, path, [value ?? (() => evaluator.within({ path }, replaced))]);
    if (isKeyed(value)) evaluator.places.replaced(value, field);
    return value;
  }

  /** A chain of `&` with no edit to cut, one meet: terms read in order, a ⊥ deciding it, a formula making it wait, its disjunctions distributed, then its shapes composed and its claims co-authored and conformed to them once, its containers gathered in one pass (SPEC §3.3, §3.4, §9, §10.4). */
  private chain(terms: readonly Term[], how: Folding): Folded & { edits?: boolean } {
    const [first] = terms;
    if (!first) return { value: undefined, operands: [] };
    if (terms.length === 1 && first.kind === "given" && first.value)
      return { value: first.value, operands: [first.value] };
    const evaluator = this.evaluator;
    const reading = this.reading(terms, how.of);
    this.decideRefused(reading, how);
    const live = this.kept(reading, how);
    if (live === undefined) return chained(reading, BOTTOM);
    const edits = how.edit !== undefined && live.some(({ index, value }) => index >= how.edit!.at && isKeyed(value));
    // A claim's answer for a field its shape computes from what the claim leaves missing is ⊥ with it, silently (SPEC §3.5).
    if (computedFromMissing(terms, live)) return { ...chained(reading, BOTTOM, true), edits };
    const said = evaluator.errors.length;
    const bottom = live.findIndex(({ value }) => value.kind === "bottom");
    if (bottom >= 0) {
      // What the terms before a ⊥ meet to is said, as the chain reads them in order; in shapes alone, a ⊥ only fields met in hold, said where they are, leaves the other terms to compose (SPEC §12.2).
      if (!this.operandsJudged(reading, live, how, said)) {
        const own = live.filter(({ value }) => value.kind !== "bottom");
        const givenOnly = live.every(({ index, value }) => value.kind !== "bottom" || terms[index]?.kind === "given");
        if (givenOnly && own.length > 1 && own.every(({ vocabulary }) => vocabulary)) this.metIn(reading, own, how);
        else if (bottom > 1) this.metIn(reading, live.slice(0, bottom), how);
      }
      const judged = this.eachJudged(reading, live.length === 1 ? live[0]!.value : BOTTOM, how, live);
      return { ...chained(reading, judged, true), edits };
    }
    if (!live.length) return { value: terms.some(({ beneath }) => beneath) ? TOP : undefined, operands: [], edits };
    // What the operands answer to judges what is read of the meet (SPEC §10.3).
    const { contracts } = evaluator;
    const operands = live.map(({ value }) => value);
    const at = how.at ?? writtenAt(terms.at(-1)!);
    const placed = evaluator.placed(at);
    if (operands.some((value) => waitsForRun(value, evaluator.formulas))) {
      // A formula among the terms joins the others, met at the run; what the load knows of them is judged at load where the chain is placed in the bundle or is an operator's operand, as its field's chain is (SPEC §3.3, §10.4).
      const path = how.field ? pathOf(how.field) : reading.where;
      const met = (): Value =>
        operands.reduce((met, operand) =>
          how.meet ? how.meet.meetAt(met, operand, [...path]) : evaluator.meets.meet(met, operand, at, { path }),
        );
      const waited = !how.waiting
        ? met()
        : (how.place || how.undecided) && met().kind === "bottom"
          ? BOTTOM
          : how.waiting(contracts.checkOfMeet(operands, placed), operands, at);
      return { ...chained(reading, waited), edits };
    }
    const claimsOwn = how.meet ? { bottom: false } : undefined;
    const value = this.metIn(reading, live, { ...how, claimsOwn });
    if (value.kind === "bottom") this.operandsJudged(reading, live, how, said);
    return {
      ...chained(
        reading,
        this.eachJudged(reading, contracts.heldUnderMeet(value, operands, placed), how, live),
        claimsOwn?.bottom,
      ),
      edits,
    };
  }

  /** @internal `value`, read where a claim writes it: as it is where it only describes, waiting as a type does, and otherwise as that claim (SPEC §3.2). */
  claimed(value: Value, where: { place?: Place; site?: string; meet?: Meet; at: Span }): Value {
    const { thunks } = this.evaluator;
    const read = (field: Binding): Value | undefined => thunks.guarded(() => thunks.force(field));
    return onlyDescribes(value, read) ? value : this.claimOf(value, where);
  }

  /** `value` as the claim of where it is read: a shape gives it its data, its demands and what describes it, as to a field the claim leaves out; a disjunction's arms and a list's items are each `claimed`, and a datum is the claim's (SPEC §3.2, §3.4, §4.4, §12.1). */
  private claimOf(
    value: Value,
    { place, site, meet, at }: { place?: Place; site?: string; meet?: Meet; at: Span },
  ): Value {
    const evaluator = this.evaluator;
    if (isKeyed(value)) {
      if (value.role === "claim") return value;
      const { annotations } = value;
      const empty: KeyedValue = {
        kind: value.kind,
        fields: new Map(),
        role: "claim",
        at: evaluator.placed(at),
        ...(annotations ? { annotations } : {}),
      };
      return this.gather(
        [empty, value].map((each) => ({ value: each, written: false, beneath: false, rule: false })),
        [...evaluator.reading.path],
        { meet, place, site },
      );
    }
    if (value.kind === "disjunction") {
      const arms = value.arms.map((arm) => {
        const claim = this.claimed(arm.value, { place, site, meet, at });
        return claim === arm.value ? arm : { ...arm, value: claim };
      });
      return arms.every((arm, i) => arm === value.arms[i]) ? value : { ...value, arms };
    }
    if (value.kind === "list") return roleOf(value) === "claim" ? value : this.claimedList(value, at);
    return isConstraint(value) ? value : inRole(value, "claim");
  }

  /** A shape's list as a claim of it, its tail still the shape's: each item claimed when it is read, at its index where the claim is, but a list among those `giving` it, which gives nothing through itself (SPEC §3.2, §12.1). */
  private claimedList(list: ValueOf<"list">, at: Span, giving: ReadonlySet<Value> = new Set()): Value {
    const evaluator = this.evaluator;
    const path = evaluator.reading.path;
    const within = new Set(giving).add(list);
    const claimedItem = (item: Value): Value => {
      if (within.has(item)) return item;
      return item.kind === "list" && roleOf(item) !== "claim"
        ? this.claimedList(item, at, within)
        : this.claimed(item, { at });
    };
    const items = list.items.map((item, index): Value => {
      const written = item.kind === "deferred" ? item.item : undefined;
      if (!written) return claimedItem(item);
      const where = pathTo(path, index);
      const compute = (): Value => evaluator.within({ path: where }, () => claimedItem(readItem(item)));
      const claim = unreadCopy(written, { path: where, compute });
      return { kind: "deferred", get: () => evaluator.thunks.force(claim), item: claim };
    });
    const { role: _role, ...claim } = list;
    return { ...claim, items };
  }

  /** `sides` met as one chain: its disjunctions distributed, else partitioned; a name a claim among them reads at their place before the container there is built, which a shape among them declares, is ⊥ with nothing said, and what reads it is read anew once the container is built (SPEC §3.3, §3.4, §3.5). */
  private metIn(reading: ChainReading, sides: readonly ChainSideOf[], how: Folding): Value {
    const meet = (): Value =>
      sides.some(({ value }) => value.kind === "disjunction")
        ? this.grouped(reading, sides, how)
        : this.partition(reading, sides, how);
    const { place } = how;
    const shapes = sides.flatMap(({ value, vocabulary }) => (vocabulary ? [value] : []));
    const read =
      place && shapes.length > 0 && shapes.length < sides.length
        ? this.evaluator.thunks.readingBeforeBuilt()
        : undefined;
    return place && read ? place.whileMet(shapes, read, meet) : meet();
  }

  /** Where a ⊥ chain's terms are more than one operand's and an operand writes several: what its meet said of the field taken back, each operand's own faults said, and the first conflict among the operands before the first one ⊥ by itself; whether they are (SPEC §12.2). */
  private operandsJudged(reading: ChainReading, live: readonly ChainSideOf[], how: Folding, said: number): boolean {
    const operands = operandsOf(reading.terms, live);
    if (operands.length < 2 || !operands.some(writesSeveral)) return false;
    const { errors } = this.evaluator;
    const taken = errors.rollback(said);
    const own = new Map<readonly ChainSideOf[], Value>();
    const ownOf = (sides: readonly ChainSideOf[]): Value =>
      getOrCreate(own, sides, () => {
        const terms = sides.map(({ index }) => reading.terms[index]!);
        return this.chain(terms, { ...how, edit: undefined, of: reading }).value ?? TOP;
      });
    const first = operands.findIndex(
      (sides) =>
        sides.some(({ value }) => value.kind === "bottom") || (writesSeveral(sides) && ownOf(sides).kind === "bottom"),
    );
    const field = pathText(reading.where, { whole: true });
    for (const error of taken) if (first < 0 || error.path !== field) errors.say(error);
    if (first < 0) return true;
    const before = operands.slice(0, first).flat();
    if (before.length > 1) this.metIn(reading, before, how);
    for (const sides of operands.slice(first + 1)) if (writesSeveral(sides)) ownOf(sides);
    return true;
  }

  /** Each term's value as the chain keeps it: beneath an edit a claim's gives nothing and a shape's its constraints, a container's whole, to be gathered as beneath; none where what is kept beneath shares no value (SPEC §9). */
  private kept(reading: ChainReading, how: Folding): ChainSideOf[] | undefined {
    const { terms } = reading;
    const out: ChainSideOf[] = [];
    let constraint: Value = TOP;
    for (const [index, term] of terms.entries()) {
      if (!term.beneath) {
        const value = reading.read(index);
        out.push({ index, value, beneath: false, vocabulary: this.isVocabulary(term, value), given: false });
        continue;
      }
      for (const value of this.beneath(term, reading, index)) {
        if (isKeyed(value)) out.push({ index, value, beneath: true, vocabulary: true, given: false });
        else if (!isTop(value) || isProvenanced(value)) {
          out.push({ index, value, beneath: true, vocabulary: true, given: false });
          constraint =
            isTop(constraint) && !isProvenanced(constraint)
              ? value
              : how.meet
                ? how.meet.meetAt(constraint, value, [...reading.where])
                : this.evaluator.meets.meet(constraint, value, termSpan(term), { path: reading.where });
          if (constraint.kind === "bottom") {
            // What an edit keeps shares no value: the field is ⊥, and the replacement is judged by itself (SPEC §9, §12.2).
            const path = how.field ? pathOf(how.field) : reading.where;
            this.setAside(
              how,
              path,
              terms.flatMap((later, i) => (later.beneath ? [] : [() => reading.read(i)])),
            );
            return undefined;
          }
        }
      }
    }
    // A claim's `_` holds nothing: met with the shapes beneath, it is their claim, every demand unanswered (SPEC §9).
    const shaped = out.find(({ beneath, value }) => beneath && isKeyed(value));
    if (shaped && how.field && how.field.shape === undefined) {
      for (const each of out) {
        if (!each.beneath && isTop(each.value) && !isProvenanced(each.value)) {
          each.value = { kind: (shaped.value as KeyedValue).kind, fields: new Map(), role: "claim" };
          each.vocabulary = false;
        }
      }
    }
    // What a claim's term reads is that claim's: a shape, where nothing else in the chain claims (SPEC §3.2).
    const claiming = out.some(({ vocabulary }) => !vocabulary);
    const { shape } = this.evaluator.reading;
    for (const each of out) {
      const term = terms[each.index]!;
      if (each.beneath || (claiming && each.vocabulary) || term.kind !== "written") continue;
      if (roleOf(each.value) === "claim" || !readAsClaim(term.scope, term.entry ? term.entry.shape : shape)) continue;
      each.value = this.claimed(each.value, { place: how.place, site: how.site, meet: how.meet, at: termSpan(term) });
      each.vocabulary = this.isVocabulary(term, each.value);
    }
    return out;
  }

  /** What a term beneath an edit keeps: a claim's term the definitions it names, a shape's what it constrains, a field a shape gives its own terms', a claim's field nothing, a key rule's shape what it constrains (SPEC §9). */
  private beneath(term: Term, reading: ChainReading, index: number): Value[] {
    if (term.kind === "written") {
      const read = (): Value | undefined => this.evaluator.thunks.guarded(() => reading.read(index));
      const kept = classified(term.expr, term.scope, term.entry?.shape !== undefined, read);
      return kept === undefined ? [] : [kept];
    }
    const { entry } = term;
    if (!entry) return term.vocabulary && term.value ? [constraintOf(term.value)] : [];
    if (entry.kind === "handed") return [];
    if (entry.kind === "rule") {
      const shape = this.readOperand(entry);
      return [isKeyed(shape) ? shape : constraintOf(shape)];
    }
    return this.keptOfField(entry, pathText(reading.where, { whole: true }));
  }

  /** What a shape's field at `path` keeps beneath an edit: each of its terms as it constrains, read where it lands where it reads the container (SPEC §9). */
  private keptOfField({ field, landed }: FieldOperand, path: string): Value[] {
    if (field.readInContainer && landed && readsFields(field) && field.value?.kind !== "bottom") {
      const { errors } = this.evaluator;
      const said = errors.length;
      const read = field.readInContainer(landed, this.evaluator);
      // What the field computes is data the edit replaces, ⊥ or not; what the read says of another field, as a cycle the replacement closes, stays said. A container it reads constrains no fields of its own (SPEC §3.5, §9).
      for (const error of errors.rollback(said)) if (error.path !== path) errors.say(error);
      return read.kind === "bottom" || isKeyed(read) ? [] : [constraintOf(read)];
    }
    return field.chain.flatMap((operand): Value[] => {
      if (operand.kind === "rule") return [];
      if (operand.kind !== "written") return this.keptOfField(operand, path);
      const written = describedExpr(operand.expr).rest;
      if (!written) return [];
      return meetOperands(written).flatMap((expr) => {
        const kept = classified(expr, operand.scope, operand.shape !== undefined, () => this.keptApart(expr, operand));
        return kept === undefined ? [] : [kept];
      });
    });
  }

  /** A shape's term read apart beneath an edit: one value however often an edit keeps it, so a shape that holds itself comes back to it (SPEC §3.2, §9). */
  private keptApart(expr: Expr, operand: WrittenOperand): Value | undefined {
    const read = getOrCreate(this.readBeneathEdits, expr, () => new WeakMap<Scope, Value>());
    const known = read.get(operand.scope);
    if (known) return known;
    const evaluator = this.evaluator;
    const value = evaluator.within(evaluator.textOf(syntaxOf(operand)), () => this.readApart(expr, operand.scope));
    if (value) read.set(operand.scope, value);
    return value;
  }

  /** Whether a term is a shape's, composed before the claims conform: one written as a shape term, a shape's field, a key rule's shape, or a constraint a claim's field holds (SPEC §3.3). */
  private isVocabulary(term: Term, value: Value): boolean {
    if (term.kind === "written") return isShapeTerm(value);
    if (term.entry?.kind === "template" || term.entry?.kind === "rule") return true;
    if (term.entry?.kind === "handed") return isShapeTerm(value);
    return term.vocabulary === true;
  }

  /** `sides`, a disjunction among them, met: its shapes composed up to their first disjunction, every one where an edit keeps some, and its claims co-authored, a disjunction among them distributing what is met before it, and the rest of them, over its arms where it is reached, a conflict before it the chain's; then the claims conformed to the shapes, each arm of a shape's disjunction meeting them whole (SPEC §3.3, §3.4, §9). */
  private grouped(reading: ChainReading, sides: readonly ChainSideOf[], how: Folding): Value {
    const met = (group: readonly ChainSideOf[], around: readonly Value[] = []): ChainSideOf | undefined => {
      const [first, ...more] = group;
      if (!first) return undefined;
      if (!more.length) return first;
      const parts = (): Value => this.partition(reading, group, how);
      const value = group.some(({ value }) => value.kind === "disjunction")
        ? this.distributed(reading, group, how, around)
        : (how.meet?.conformingAfter(around, parts) ?? parts());
      return sideOver(group, 0, more.length, value);
    };
    const split = (group: readonly ChainSideOf[]): [ChainSideOf[], ChainSideOf[]] => {
      const at = group.findIndex(({ value }) => value.kind === "disjunction");
      return at < 0 ? [[...group], []] : [group.slice(0, at), group.slice(at)];
    };
    // What an edit keeps composes with every shape after it before a claim meets them: the replacement meets the arms they leave, and no arm beneath the edit is chosen beside a claim (SPEC §9).
    const vocabulary = sides.filter((side) => side.vocabulary);
    const [shapes, laterShapes] = sides.some(({ beneath }) => beneath) ? [vocabulary, []] : split(vocabulary);
    const composed = met(shapes);
    if (composed?.value.kind === "bottom") return composed.value;
    // Each choice of arms is the chain it spells: its claims co-author, then conform to every shape, those outside them too (SPEC §3.3, §3.4).
    const offered = [...(composed ? [composed] : []), ...laterShapes];
    const around = offered.map(({ value }) => value);
    const [claims, laterClaims] = split(sides.filter(({ vocabulary }) => !vocabulary));
    const before = met(claims, around);
    if (before?.value.kind === "bottom") return before.value;
    const coauthored = laterClaims.length ? met([...(before ? [before] : []), ...laterClaims], around) : before;
    if (coauthored?.value.kind === "bottom") return coauthored.value;
    const all = !coauthored ? offered : sides[0]!.vocabulary ? [...offered, coauthored] : [coauthored, ...offered];
    return met(all)!.value;
  }

  /** `sides` with each disjunction among them distributed: each choice of an arm in each disjunction's place folded as one chain, probed; what survives merged, its default decided by its marks (SPEC §3.4). */
  private distributed(
    reading: ChainReading,
    sides: readonly ChainSideOf[],
    how: Folding,
    around: readonly Value[],
  ): Value {
    const meet =
      how.meet ?? this.evaluator.meets.made(reading.hull(0, reading.terms.length - 1), this.options(reading));
    const value = meet.conformingAfter(around, () =>
      meet.disjunctions.distributed(
        sides.map(({ value }) => value),
        [...reading.where],
        (chosen) =>
          this.partition(
            reading,
            chosen.map(({ value, from, to }) => sideOver(sides, from, to, value)),
            { ...how, meet },
          ),
        { whole: how.field !== undefined && !how.of, beneath: sides.map(({ beneath }) => beneath) },
      ),
    );
    if (!how.meet) this.evaluator.say(meet.errors);
    return value;
  }

  /** `sides`, none a disjunction, met: containers of one kind gathered in one pass, anything else its shapes composed and its claims co-authored, each role's structs gathered in one pass where the first of them is, then the claims conformed to the shapes once (SPEC §3.3, §12.2). */
  private partition(reading: ChainReading, sides: readonly ChainSideOf[], how: Folding): Value {
    // A value met with itself is itself (SPEC §3.3).
    const seen = [new Set<Value>(), new Set<Value>()];
    const structs = sides.filter(({ value, beneath }) => {
      const met = seen[Number(beneath)]!;
      if (value.kind !== "struct" || met.has(value)) return false;
      met.add(value);
      return true;
    });
    if (
      structs.length &&
      sides.every(({ value }) => value.kind === "struct" || (isTop(value) && !hasDeclares(value)))
    ) {
      return this.containersMet(reading, sides, structs, how);
    }
    const gathered = new Map<ChainSideOf, Value>();
    for (const vocabulary of [true, false]) {
      const own = structs.filter((side) => side.vocabulary === vocabulary);
      if (own.length) gathered.set(own[0]!, this.gathered(reading, own, how));
    }
    const shapes: ChainSide[] = [];
    const claims: ChainSide[] = [];
    const claimsAt: Span[] = [];
    for (const side of sides) {
      const { index, vocabulary } = side;
      if (!vocabulary) {
        const term = reading.terms[index];
        if (term) claimsAt.push(this.evaluator.placed(termSpan(term)));
      }
      const value = side.value.kind === "struct" ? gathered.get(side) : side.value;
      if (value) (vocabulary ? shapes : claims).push({ value, from: Math.max(index, 0), to: Math.max(index, 0) });
    }
    const composed = foldSides(reading, shapes, how.meet);
    if (composed?.value.kind === "bottom") return composed.value;
    const coauthored = foldSides(reading, claims, how.meet);
    if (coauthored?.value.kind === "bottom" && claims.length > 1 && how.claimsOwn) how.claimsOwn.bottom = true;
    if (coauthored?.value.kind === "bottom" || !composed || !coauthored) return (coauthored ?? composed)!.value;
    const [left, right] = sides[0]!.vocabulary ? [composed, coauthored] : [coauthored, composed];
    return (how.meet ? metBy(how.meet, left, right, reading.where) : reading.met(left, right, claimsAt)).value;
  }

  /** `sides`, containers of one kind, `structs` each once, and what only names, met: the containers gathered in one pass, what only names meeting them where it is in the chain (SPEC §3.3, §4.5). */
  private containersMet(
    reading: ChainReading,
    sides: readonly ChainSideOf[],
    structs: readonly ChainSideOf[],
    how: Folding,
  ): Value {
    const gathered = this.gathered(reading, structs, how);
    const first = sides.findIndex(({ value }) => value.kind === "struct");
    return sides.reduce((met, { value }, at) => {
      if (!isTop(value) || met.kind === "bottom") return met;
      return at < first ? this.met(reading, value, met, how) : this.met(reading, met, value, how);
    }, gathered);
  }

  /** `structs`, each once, gathered in one pass in chain order; one container met with nothing else is itself (SPEC §3.3). */
  private gathered(reading: ChainReading, structs: readonly ChainSideOf[], how: Folding): Value {
    const only = structs.length === 1 ? structs[0]! : undefined;
    if (only && !only.beneath) return only.value;
    return this.gather(
      structs.map(({ index, value, beneath, given }) => {
        const term = reading.terms[index];
        const contribution = term?.entry?.contribution;
        return {
          value: value as StructValue,
          written: !given && term?.kind === "written" && term.expr.kind === "struct",
          beneath,
          rule: isRuleTerm(term),
          ...(contribution ? { contribution } : {}),
        };
      }),
      [...reading.where],
      { meet: how.meet, place: how.place, site: how.site },
    );
  }

  /** Two values the chain made, met in chain order, as the chain's meet would. */
  private met(reading: ChainReading, earlier: Value, later: Value, how: Folding): Value {
    if (how.meet) return how.meet.meetAt(earlier, later, [...reading.where]);
    return this.evaluator.meets.meet(earlier, later, reading.hull(0, reading.terms.length - 1), {
      path: reading.where,
    });
  }

  /** @internal Containers of one kind met in one pass, in chain order: each key's operands those of every container that names it, and the key rules that claim it, among them; what describes, demands, admits and decides them unioned; a claim's fields its shapes' first, then each where it is first named. Folded by `meet` now where it judges at once; else each field folds when read (SPEC §3.3, §3.7, §4.2, §9). */
  gather(
    given: readonly Gathered[],
    path: Path,
    { meet, place, site }: { meet?: Meet; place?: Place; site?: string } = {},
  ): Value {
    const evaluator = this.evaluator;
    const terms = given.map((term) => {
      const shape = beneathOf(term.value);
      return shape ? { value: shape as KeyedValue, written: term.written, beneath: true, rule: term.rule } : term;
    });
    const [first] = terms;
    if (!first) return TOP;
    const kind = first.value.kind;
    const claims = terms.filter(({ value }) => value.role === "claim");
    const role: Role = claims.length ? "claim" : "vocabulary";
    const adding = role === "claim" ? this.adding(terms) : terms;
    const dropped = terms.filter((term) => !adding.includes(term));
    // A claim met with shapes it met already is itself (SPEC §3.3).
    const [claim] = claims;
    if (claims.length === 1 && !claim!.beneath && adding.length === 1) {
      this.readNow(claim!.value, dropped, meet);
      return claim!.value;
    }
    const shapes = shapesOf(terms);
    const fields = role === "claim" ? new ClaimFields() : new Map<string, Binding>();
    const container = { kind, fields, role } as KeyedValue;
    const at = site ?? (meet ? spanKey(meet.span) : pathText(path));
    const composed =
      role === "vocabulary" && !terms.some(({ written }) => written)
        ? evaluator.meets.memory.composedAgain(terms, `${at} ${meet?.reading ?? "fold"}`, container)
        : undefined;
    if (composed) return composed;
    const names = this.namesOf(adding);
    if (!names) return BOTTOM;
    const { named, definitions } = names;
    const strict = meet !== undefined && !meet.defersClosedness;
    if (strict && role === "claim" && !this.admitted(named, shapes, path, meet, container)) return BOTTOM;
    const rules = role === "claim" ? rulesOf(terms) : [];
    const ownText = meet?.writes;
    const fresh: Binding[] = [];
    // What its fields read anew finds the container's definitions, as it finds its fields (SPEC §3.5).
    const held = new Map<string, Binding>();
    if (definitions.size) container.definitions = held;
    // Each key's field, made where a field beside it asks what a name it reads finds here.
    const made = new Map<string, Binding>();
    const fieldAt = (key: string): Binding | undefined => {
      const known = made.get(key);
      const naming = named.get(key);
      if (known || !naming) return known;
      made.set(key, ANOTHER);
      const child = this.child(key, naming, gathering);
      made.set(key, child);
      return child;
    };
    const gathering: Gathering = {
      container,
      rules,
      path,
      place,
      ownText,
      role,
      definition: false,
      generated: false,
      meet,
      order: terms,
      binds: terms.some(({ value }) => value.generators?.length)
        ? undefined
        : { fields: { get: fieldAt }, definitions: { get: (name) => soleField(definitions.get(name)) } },
    };
    for (const [key, naming] of named) {
      const child = fieldAt(key)!;
      fields.set(key, child);
      if (!this.madeBefore(child, naming)) fresh.push(child);
    }
    for (const child of fresh) child.site = at;
    for (const [name, naming] of definitions) {
      const child = this.child(name, naming, {
        container,
        rules: [],
        path: pathTo(path, definitionStep(name)),
        place: undefined,
        ownText,
        role: "vocabulary",
        definition: true,
        generated: false,
        meet: undefined,
        order: terms,
      });
      held.set(name, child);
      if (!this.madeBefore(child, naming)) fresh.push(child);
    }
    this.unioned(terms, container, { meet, path, shapes });
    this.orderFields(container, terms, shapes);
    if (role === "claim") evaluator.settling.place(container, path);
    // Folded now, each once every field is in its container (SPEC §3.5).
    if (meet && !meet.meetsWhenRead && this.foldedNowAll(fresh, meet, role) && meet.probing) return BOTTOM;
    this.readNow(container, dropped, meet);
    if (fields instanceof ClaimFields) {
      evaluator.settling.settle(container, container.kind === "struct" ? container.requirements : undefined, path);
      this.holdSlots(fields, adding);
    } else if (!terms.some(({ beneath, rule }) => beneath || rule)) {
      const held = terms.flatMap(({ value, written }) =>
        written ? [] : [value.fields, ...(this.shapesHeldBy(value.fields) ?? [])],
      );
      if (held.length) this.shapesHeld.set(fields, held);
    }
    return madeByTreadle(container);
  }

  /** The terms whose fields a gather names: a shape whose fields a term before it has, a shape another composes, or one its claim met already, adds none (SPEC §3.3). */
  private adding(terms: readonly Gathered[]): readonly Gathered[] {
    const held = new Set<ReadonlyMap<string, Binding>>();
    for (const { value, written, beneath } of terms) {
      if (beneath) continue;
      const shapes = value.role === "claim" ? claimShapes(value) : written ? [] : [value];
      for (const shape of shapes) {
        if (value.role === "claim") held.add(shape.fields);
        for (const fields of this.shapesHeldBy(shape.fields) ?? []) held.add(fields);
      }
    }
    const named = new Set<ReadonlyMap<string, Binding>>();
    return terms.filter(({ value, written, beneath }) => {
      if (value.role === "claim" || written || beneath) return true;
      const adds = !held.has(value.fields) && !named.has(value.fields);
      named.add(value.fields);
      return adds;
    });
  }

  /** `container` read whole now where `meet` folds now and `dropped`, shapes adding none of its fields, would have folded them, as far as it is built (SPEC §3.4). */
  private readNow(container: KeyedValue, dropped: readonly Gathered[], meet: Meet | undefined): void {
    if (!dropped.length || !meet || meet.meetsWhenRead) return;
    const { thunks } = this.evaluator;
    thunks.guarded(() => {
      thunks.forceWhole(container);
      return container;
    });
  }

  /** Each key `terms` name, with its fields in chain order, and each definition; none where the budget is spent. A key held only by braces of annotations fixes no place: one written later places it (SPEC §3.7, §11). */
  private namesOf(
    terms: readonly Gathered[],
  ): { named: Map<string, Naming[]>; definitions: Map<string, Naming[]> } | undefined {
    const { budget } = this.evaluator;
    const named = new Map<string, Naming[]>();
    const definitions = new Map<string, Naming[]>();
    // Each key named twice: whether a field of it named it substantively, not by braces of annotations alone.
    const placed = new Map<string, boolean>();
    for (const term of terms) {
      for (const [key, field] of term.value.fields) {
        if (!budget.spendStep()) return undefined;
        const each = named.get(key);
        if (!each) {
          named.set(key, [{ field, term }]);
          continue;
        }
        const placing = placed.get(key) ?? fixesPlace(each[0]!.field);
        each.push({ field, term });
        const placesNow = placing || fixesPlace(field);
        if (!placing && placesNow) {
          named.delete(key);
          named.set(key, each);
        }
        placed.set(key, placesNow);
      }
      for (const [name, definition] of term.value.definitions ?? []) {
        getOrCreate(definitions, name, () => []).push({ field: definition, term });
      }
    }
    return { named, definitions };
  }

  /** Puts a gathered container's first fields first: a key rule's shape is part of the shape that gives the field, so its fields come first, then a claim's shapes', then its facets' keys (SPEC §3.7). */
  private orderFields(container: KeyedValue, terms: readonly Gathered[], shapes: readonly KeyedValue[]): void {
    const claim = container.role === "claim";
    const ruling = shapesOf(terms.filter(({ rule }) => rule));
    const ordering = claim ? [...ruling, ...shapes.filter((shape) => !ruling.includes(shape))] : ruling;
    const foremost = keysFirst(ordering, claim ? (container.stamps ?? []) : [], claim ? container.keyRules : undefined);
    if (foremost.length) reorderFields(container.fields, foremost);
  }

  /** `fresh`, the fields a gather made, each folded now by `meet`: whether any is ⊥ by a fault its operands did not hold (SPEC §3.2, §12.2). */
  private foldedNowAll(fresh: readonly Binding[], meet: Meet, role: Role): boolean {
    let poisoned = false;
    for (const child of fresh) {
      poisoned = this.foldedNow(child, meet, role === "vocabulary" || child.definition === true) || poisoned;
    }
    return poisoned;
  }

  /** The field `key` of `container` holds once what its generators made joins it: their operands in chain order, judged by the key rules that claim it (SPEC §3.3, §4.2, §9). */
  joined(
    container: KeyedValue,
    key: string,
    { held, made, after }: { held: Binding | undefined; made: Binding; after: boolean },
    path: Path,
  ): Binding {
    const term: Gathered = { value: container, written: true, beneath: false, rule: false };
    const rules =
      container.role === "claim" && !shapeNames(container, key)
        ? claimingRules(rulesOf([term]), key, [], this.evaluator)
        : undefined;
    if (!held && !rules) return made;
    // What generators made is where its literal is in the chain: an edit replaces what comes before it, and what comes after meets it (SPEC §3.7, §9).
    const chain = [...(held?.chain ?? [])];
    const order = firstWritten(made.chain)?.order;
    const comes = (operand: Operand): boolean => {
      if (operand.kind !== "written" || order === undefined) return !after;
      return operand.order > order || (operand.order === order && !after);
    };
    const at = chain.findIndex(comes);
    chain.splice(at < 0 ? chain.length : at, 0, ...made.chain);
    const field: Binding = held ? { ...held, chain } : made;
    return this.child(key, [{ field, term }], {
      container,
      rules: rules ?? [],
      path,
      place: undefined,
      ownText: undefined,
      role: container.role,
      definition: false,
      generated: true,
      meet: undefined,
      order: [term],
    });
  }

  /** Whether a claim's keys are each admitted by the closed shapes it meets, refusing those that are not, where a meet judges closedness at once (SPEC §3.3, §4.2). */
  private admitted(
    named: ReadonlyMap<string, readonly Naming[]>,
    shapes: readonly KeyedValue[],
    path: Path,
    meet: Meet,
    container: KeyedValue,
  ): boolean {
    if (!shapes.length) return true;
    let admitted = true;
    for (const [key, naming] of named) {
      const claimed = naming.find(
        ({ field, term }) =>
          term.value.role === "claim" && !judgedByNoShape(field) && !writtenOnlyByMalformedEntries(field),
      );
      if (!claimed || admits([...shapes, ...meet.around], key, this.evaluator.budget)) continue;
      meet.refuse(key, claimed.field.span, shapes, path, container);
      admitted = false;
    }
    return admitted;
  }

  /** The field a gather makes of `naming`: the one field where it alone writes the key as it is held, else a field of their operands, each written entry's kept as written (SPEC §3.3, §9). */
  private child(key: string, naming: readonly Naming[], gathering: Gathering): Binding {
    const ruling = this.claiming(key, naming, gathering);
    const alone = naming.length === 1 && !ruling ? this.alone(key, naming[0]!, gathering) : undefined;
    if (alone) return alone;
    const operands = this.operandsOf(key, naming, ruling, gathering);
    const fields = naming.map(({ field }) => field);
    // A malformed entry's field is ⊥ whatever else writes it but an edit; what is beside it is judged by itself (SPEC §9, §12.2).
    const malformed = fields.find(writtenOnlyByMalformedEntries);
    const edited = operands.some((operand) => operand.kind === "written" && operand.edit && !operand.malformed);
    if (malformed && !edited) {
      const { path, container, definition, meet } = gathering;
      const at = definition ? path : fieldPath(path, key, container);
      const { thunks } = this.evaluator;
      const beside = fields.filter((field) => field !== malformed).map((field) => () => thunks.force(field));
      this.setAside({ meet }, at, beside);
      return malformed;
    }
    return (!ruling && this.fromBase(key, operands, gathering)) || this.made(key, naming, operands, ruling, gathering);
  }

  /** The base's field where this one is, where the base writes it as this load does, no key rule claims it and its text
   *  reads no name from outside it: the base's value itself, read once. */
  private fromBase(
    key: string,
    operands: readonly Operand[],
    { container, path, role, definition, generated }: Gathering,
  ): Binding | undefined {
    const { base } = this.evaluator;
    if (!base || definition || generated) return undefined;
    const at = fieldPath(path, key, container);
    if (at.at(-1) !== key) return undefined;
    const held = base.fieldAt(at, role);
    if (held?.state !== "done" || held.readInContainer || held.chain.length !== operands.length) return undefined;
    const alike = operands.every((mine, index) => {
      const theirs = held.chain[index]!;
      return (
        mine.kind === "written" &&
        theirs.kind === "written" &&
        mine.expr === theirs.expr &&
        !mine.edit === !theirs.edit &&
        !mine.malformed === !theirs.malformed &&
        mine.shape === theirs.shape &&
        readsNothingOutside(mine.expr)
      );
    });
    if (!alike) return undefined;
    this.basesHeld.add(held);
    return held;
  }

  /** The key rules of a gather that claim `key`: none where a shape names it, or only annotations, or malformed entries, do (SPEC §4.2). */
  private claiming(
    key: string,
    naming: readonly Naming[],
    { rules, definition, generated }: Gathering,
  ): readonly GatheredRule[] | undefined {
    if (!rules.length || definition || naming.some(({ term }) => shapeNames(term.value, key))) return undefined;
    if (
      naming.every(({ field }) => field.annotationsOnly || describesOnly(field) || writtenOnlyByMalformedEntries(field))
    )
      return undefined;
    return claimingRules(rules, key, generated ? [] : naming, this.evaluator);
  }

  /** A key one field met in alone names is that field, built once: a claim's handed over as it is, a composition's in a composition of shapes, and a shape's held as a slot with its value shared; a shape's field that reads a name, where it reads alike there (SPEC §3.5, §4.3). */
  private alone(
    key: string,
    { field, term }: Naming,
    { role, ownText, binds, path, container, definition }: Gathering,
  ): Binding | undefined {
    if (term.beneath || term.written || ownText?.(field)) return undefined;
    const reads = field.readInContainer !== undefined;
    // A claim's field that reads a name is read at its place, which may be the container its arm makes (SPEC §3.5).
    if (reads && (term.value.role === "claim" || !binds || this.evaluator.places.readsAnewIn(field, term.value, binds)))
      return undefined;
    // An `=` a claim's field writes is no edit where the claim is handed over (SPEC §9).
    const handsEdit = field.chain.some((operand) => operand.kind === "written" && operand.edit);
    // A field a shape writes is a slot wherever it is held, a composition of shapes included.
    if (term.value.role === role && (role === "claim" || definition || field.slot !== undefined))
      return handsEdit ? undefined : field;
    // A field that reads a name is read where it lands, at the claim's path (SPEC §3.5).
    return this.held(field, term.value, key, reads ? fieldPath(path, key, container) : field.path);
  }

  /** Each container's operands for `key` where it is in the chain, a key rule's shape at its literal's place (SPEC §4.2, §9). */
  private operandsOf(
    key: string,
    naming: readonly Naming[],
    ruling: readonly GatheredRule[] | undefined,
    { container, path, ownText, role, order }: Gathering,
  ): Operand[] {
    const operands: Operand[] = [];
    // A key rule's shape judges what the rest gives a field; a field it alone names, it gives (SPEC §4.2).
    const judged = naming.some(({ term }) => !term.rule);
    const named = new Map<Gathered, Naming[]>();
    for (const each of naming) getOrCreate(named, each.term, () => []).push(each);
    const ruled = new Map<Gathered, GatheredRule[]>();
    for (const each of ruling ?? []) getOrCreate(ruled, each.from, () => []).push(each);
    const terms =
      naming.length === 1 && !ruling ? [naming[0]!.term] : inChainOrder(order, [...named.keys(), ...ruled.keys()]);
    for (const term of terms) {
      const beneath = term.beneath ? true : undefined;
      // The entries of `key` in blocks of one name in one literal are of one literal too (SPEC §2.2).
      const of = term.contribution;
      const contribution = of && { literal: literalWithin(of.literal, key), entry: of.entry };
      for (const { field } of named.get(term) ?? []) {
        if (term.written || ownText?.(field)) {
          for (const operand of field.chain) {
            // What the term's literal writes keeps its own entry; what a gather placed before keeps its place (SPEC §2.2, §9).
            const entry = operand.contribution?.entry ?? contribution?.entry;
            const within = term.written && contribution && entry ? { ...contribution, entry } : undefined;
            operands.push(spliced(operand, field, term.value, container, { beneath, contribution: within }));
          }
          continue;
        }
        operands.push({
          ...(contribution ? { contribution } : {}),
          kind: term.value.role === "vocabulary" ? "template" : "handed",
          field,
          home: term.value,
          landed: role === "claim" ? container : undefined,
          order: firstWritten(field.chain)?.order ?? loadOrder(field.span.fragmentIndex),
          span: field.span,
          origin: pathOf(field),
          beneath,
          judges: term.rule && judged ? true : undefined,
        });
      }
      for (const { rule } of ruled.get(term) ?? []) {
        operands.push({
          kind: "rule",
          rule: rule as RuleOperand["rule"],
          landed: container,
          order: loadOrder(rule.span.fragmentIndex),
          span: rule.span,
          origin: pathTo(path, key),
          beneath,
        });
      }
    }
    return exactly(operands);
  }

  /** The field `operands` make of the fields that name `key`, carrying what those fields say of it: a slot where none gives data, read anew where any reads where it lands (SPEC §3.5, §4.4). */
  private made(
    key: string,
    naming: readonly Naming[],
    operands: Operand[],
    ruling: readonly GatheredRule[] | undefined,
    { container, path, place, role, definition }: Gathering,
  ): Binding {
    const head = firstWritten(operands);
    const lead = naming[0]!.field;
    let data = false;
    let stamped = false;
    let annotationsOnly = true;
    let generatedOnly = true;
    let readsAnew = false;
    let docs: readonly string[] | undefined;
    let requiredAt: Span | undefined;
    let siblingsRead: Set<string> | undefined;
    for (const { field, term } of naming) {
      data ||= term.value.role === "claim" ? field.slot !== true : field.slot === false;
      stamped ||= term.value.stamps?.some((stamp) => stamp.key === key) === true;
      docs ??= field.docs;
      requiredAt ??= field.requiredAt;
      if (field.siblingsRead?.size) siblingsRead = new Set([...(siblingsRead ?? []), ...field.siblingsRead]);
      annotationsOnly &&= field.annotationsOnly === true;
      generatedOnly &&= field.generated === true;
      readsAnew ||= field.readInContainer !== undefined;
    }
    readsAnew ||= ruling?.some(({ rule }) => rule.readInContainer !== undefined) === true;
    // Each field a gather makes holds every property it may come to hold from the start: one form for all of them.
    const child: Binding = {
      state: "pending",
      value: undefined,
      compute: undefined,
      key,
      path: definition || stamped ? path : fieldPath(path, key, container),
      chain: operands,
      expr: head?.expr ?? lead.expr,
      scope: head?.scope ?? lead.scope,
      span: head?.span ?? lead.span,
      slot: !data,
      shape: head?.shape ?? lead.shape,
      definition: definition || undefined,
      docs,
      requiredAt,
      annotations: undefined,
      annotationsOnly: annotationsOnly || undefined,
      generated: generatedOnly || undefined,
      declares: undefined,
      decidingAt: lead.decidingAt,
      siblingsRead,
      place: place && !definition ? this.evaluator.places.child(place, key) : lead.place,
      readInContainer: undefined,
      site: undefined,
    };
    if (readsAnew) child.readInContainer = this.readerOf(child, container, role);
    return child;
  }

  /** `fields` holding the slots that the first shape among `terms` gives unanswered as the shape has them (SPEC §4.3). */
  private holdSlots(fields: ClaimFields, terms: readonly Gathered[]): void {
    const shape = terms.find(
      ({ value, written, beneath, rule }) => value.role === "vocabulary" && !written && !beneath && !rule,
    );
    if (!shape) return;
    const declared = shape.value.fields;
    const slots = getOrCreate(this.shapeSlots, declared, () => {
      const keys = [...declared.keys()];
      return { keys, declared: new Set(keys), slots: new Map() };
    });
    fields.holdSlots(slots, (key, field) => field === this.slots.get(declared.get(key)!));
  }

  /** Whether a gather holds `child` as it was made before it: the one field `naming` met in, or the slot that field is wherever it is held. */
  private madeBefore(child: Binding, naming: readonly Naming[]): boolean {
    const { field } = naming[0]!;
    return child === field || child === this.slots.get(field) || this.basesHeld.has(child);
  }

  /** A shape's field a container holds as the shape gives it, a slot no claim answered: one slot in every claim that holds it, where the shape's field is read already, at the shape's path; else the container's own, at `path`, where its text is read (SPEC §3.5, §4.3, §12.2). */
  private held(field: Binding, home: KeyedValue, key: string, path: Path | undefined): Binding {
    if (field.state === "done" && field.value && field.key === key) {
      return getOrCreate(this.slots, field, () => this.slotOf(field, home, key, field.path));
    }
    return this.slotOf(field, home, key, path);
  }

  /** The slot `field` is, held at `path`. */
  private slotOf(field: Binding, home: KeyedValue, key: string, path: Path | undefined): Binding {
    const chain = getOrCreate(this.heldChains, field, (): Operand[] => [
      {
        kind: home.role === "vocabulary" ? "template" : "handed",
        field,
        home,
        order: firstWritten(field.chain)?.order ?? loadOrder(field.span.fragmentIndex),
        span: field.span,
        origin: pathOf(field),
      },
    ]);
    const held: Binding = {
      state: "pending",
      value: undefined,
      compute: undefined,
      key,
      path,
      chain,
      expr: field.expr,
      scope: field.scope,
      span: field.span,
      slot: true,
      shape: field.shape,
      definition: field.definition,
      docs: field.docs,
      requiredAt: field.requiredAt,
      annotations: field.annotations,
      annotationsOnly: field.annotationsOnly || undefined,
      generated: field.generated || undefined,
      declares: field.declares,
      decidingAt: field.decidingAt,
      siblingsRead: field.siblingsRead,
      place: undefined,
      readInContainer: field.readInContainer,
      site: undefined,
    };
    if (field.state === "done" && field.value) {
      held.state = "done";
      held.value = this.given(held, field.value);
    } else held.compute = () => this.given(held, this.evaluator.thunks.force(field));
    return held;
  }

  /** `value`, which `field` holds as an operand gives it: a ⊥ there is the operand's. */
  private given(field: Binding, value: Value): Value {
    if (value.kind === "bottom") this.givenBottom.add(field);
    return value;
  }

  /** How a field a gather made reads in a container it lands in: each operand that reads where it lands read there, a claim's at its place where that is built (SPEC §3.5). */
  private readerOf(child: Binding, home: KeyedValue, role: Role): ContainerReader {
    return (landed, evaluator) =>
      evaluator.places.readRelocated(child, home, landed, { atPlace: false, handed: role === "claim" });
  }

  /** `child`, a field a gather made, folded now by `meet`, its reads stopping where they reach what is still being built but in a probe's claims, which close the cycle: whether it is ⊥ by a fault its operands did not hold (SPEC §3.2, §12.2). */
  private foldedNow(child: Binding, meet: Meet, inShapes: boolean): boolean {
    const { thunks } = this.evaluator;
    child.compute = (field) => this.foldedWhereRead(field, meet);
    try {
      const guarded = inShapes || (!meet.probing && meet.hooks.report !== undefined);
      const value = meet.atField(child.definition ? undefined : child.key, () =>
        guarded ? thunks.guarded(() => thunks.force(child)) : thunks.force(child),
      );
      return value?.kind === "bottom" && !this.givenBottom.has(child) && !writtenOnlyByMalformedEntries(child);
    } finally {
      // Read again, it folds as when it is read: the meet that folded it now is done (SPEC §7.4).
      child.compute = this.foldedWhereRead;
    }
  }

  /** `field` folded where it is read, by `meet` where one folds it now: in its own text, at its path. */
  private readonly foldedWhereRead = (field: Binding, meet?: Meet): Value =>
    this.evaluator.within(this.evaluator.fieldText(field), () => this.fold(field, meet));

  /** Gives the container a gather makes what its containers say of it, and what they union: closedness, demands, key rules, the shapes a claim met, stamps, provenance, requirements, what decides its fields, and where it is written (SPEC §3.3, §4.2, §4.4, §4.5). */
  private unioned(
    terms: readonly Gathered[],
    container: KeyedValue,
    { meet, path, shapes }: { meet: Meet | undefined; path: Path; shapes: readonly KeyedValue[] },
  ): void {
    const { role } = container;
    const values = terms.map(({ value }) => value);
    const required = new Set(values.flatMap((value) => [...(value.required ?? [])]));
    const keyRules = [...new Set(values.flatMap((value) => value.keyRules ?? []))];
    const stamps = [
      ...new Map(
        values.flatMap((value) => value.stamps ?? []).map((stamp) => [`${stamp.facet}~${stamp.key}`, stamp]),
      ).values(),
    ];
    const structs = values.filter((value): value is StructValue => value.kind === "struct");
    const provenance = structs.reduce<readonly Definition[] | undefined>(
      (union, value) => unionProvenance(union, value.provenance),
      undefined,
    );
    const requirements = structs.flatMap((value) => value.requirements ?? []);
    const generators = terms.flatMap(({ value }, index) =>
      role === "claim" && value.role === "vocabulary"
        ? []
        : (value.generators ?? []).map((generator) =>
            index === 0 || generator.before !== undefined ? generator : { ...generator, before: before(values, index) },
          ),
    );
    const declares = values.reduce<Value | undefined>(
      (met, value) => this.annotationsAt(met, value.declares, { meet, path }),
      undefined,
    );
    const annotations = this.annotationsMet(values, role, declares, { meet, path });
    const saidByClaim =
      role === "vocabulary" ? new Set(values.flatMap((value) => [...(value.saidByClaim ?? [])])) : undefined;
    const claimsOnly = values.every((value) => value.role === "claim");
    const at = claimsOnly ? values.find((value) => value.at)?.at : undefined;
    const metAt = at ? undefined : values.map(notedAt).find((noted) => noted !== undefined);
    if (generators.length) container.generators = generators;
    if (values.some((value) => value.closed)) container.closed = true;
    if (required.size) container.required = required;
    if (annotations) container.annotations = annotations;
    if (saidByClaim?.size) container.saidByClaim = saidByClaim;
    if (keyRules.length) container.keyRules = keyRules;
    if (role === "claim" && shapes.length) container.shapesMet = exactly(shapes);
    if (declares) container.declares = declares;
    if (stamps.length) container.stamps = stamps;
    if (values.some((value) => value.writtenEmpty)) container.writtenEmpty = true;
    if (container.kind === "struct") {
      if (provenance) container.provenance = provenance;
      if (requirements.length) container.requirements = requirements;
      // The bodies a definition's literals write for one field compose where they are written, judged once the load is whole (SPEC §4.3).
      if (role === "vocabulary" && requirements.length > 1 && terms.every(({ written }) => written)) {
        const settling = this.evaluator.settling;
        const composed = (): Value => {
          settling.composeBodies(requirements, path);
          return TOP;
        };
        this.setAside({ meet }, path, [composed]);
      }
    }
    if (at) container.at = at;
    if (metAt) container.metAt = metAt;
  }

  /** What describes the containers, met: shapes' together; a claim's, each what a claim says held to what the shapes declare (SPEC §4.4). */
  private annotationsMet(
    values: readonly KeyedValue[],
    role: Role,
    declarations: Value | undefined,
    how: { meet: Meet | undefined; path: Path },
  ): Value | undefined {
    if (role === "vocabulary")
      return heldToDeclarations(
        values.reduce<Value | undefined>((met, value) => this.annotationsAt(met, value.annotations, how), undefined),
        declarations,
        (declared, said) => this.annotationsAt(declared, said, how),
      );
    return values.reduce<Value | undefined>(
      (met, value) =>
        this.annotationsAt(
          met,
          heldToDeclarations(claimsSay(value), declarations, (declared, claim) =>
            this.annotationsAt(declared, claim, how),
          ),
          how,
        ),
      undefined,
    );
  }

  /** What two say of a container, met at once. */
  private annotationsAt(
    a: Value | undefined,
    b: Value | undefined,
    { meet, path }: { meet: Meet | undefined; path: Path },
  ): Value | undefined {
    if (!a || !b) return a ?? b;
    if (meet) return meet.meetAnnotations(a, b, pathTo(path, ANNOTATIONS));
    return this.evaluator.meets.meetAnnotations(a, b, notedAt(b) ?? notedAt(a) ?? noPlace(), { path });
  }

  /** `terms` as one reading reads them: each read once, in its own text, the orders they give, or `of` gives where they are its operand's, and its sides met as written. */
  private reading(terms: readonly Term[], of?: ChainReading): ChainReading {
    return new Reading(
      this.evaluator,
      terms,
      (term) => this.readTerm(term),
      (expr, scope) => this.readApart(expr, scope),
      of,
    );
  }

  /** The options of a meet made for the whole of `reading`. */
  private options(reading: ChainReading): LoadMeetOptions {
    const last = reading.terms.length - 1;
    return reading.options({ value: TOP, from: 0, to: 0 }, { value: TOP, from: last, to: last });
  }

  /** A term's value, read in its own text; one of a field's entries reads as that entry, a cycle closing there (SPEC §3.5, §12.2). */
  private readTerm(term: Term, { undecided = false } = {}): Value {
    if (term.kind === "given") return term.value ?? this.readOperand(term.entry!);
    const evaluator = this.evaluator;
    const { entry, expr, scope, place } = term;
    if (!entry) return evaluator.evaluate(expr, scope, { place, undecided });
    return evaluator.within(evaluator.textOf(syntaxOf(entry)), () =>
      evaluator.thunks.readingOperand(entry.span, () => evaluator.evaluate(expr, scope, { place, undecided })),
    );
  }

  /** A field met in, read where it lands, or a key rule's shape read in the container it claims a field of (SPEC §3.5, §4.2). */
  private readOperand(operand: FieldOperand | RuleOperand): Value {
    const { thunks } = this.evaluator;
    if (operand.kind === "rule") {
      const { rule, landed } = operand;
      const readIn = rule.readInContainer;
      if (!readIn) return rule.shape.get();
      const read = getOrCreate(this.rulesRead, landed.fields, () => new Map<KeyRule, Value>());
      return getOrCreate(read, rule, () => readIn(landed, this.evaluator));
    }
    const { field, landed } = operand;
    return thunks.readingOperand(field.span, () =>
      field.readInContainer && landed ? field.readInContainer(landed, this.evaluator) : thunks.force(field),
    );
  }

  /** Values at `path` no field holds, judged where written once the load is whole; in a meet that folds now, by its own set-aside, which a probe holds back for its arm (SPEC §12.2). */
  private setAside(how: Folding, path: Path, values: readonly Aside[]): void {
    const evaluator = this.evaluator;
    const read = values.map(
      (value): Aside => (typeof value === "function" ? (held) => evaluator.within({ path }, () => value(held)) : value),
    );
    if (how.meet) how.meet.setAside(path, read);
    else evaluator.setAside.add(path, read);
  }

  /** A literal refused by its kind, or read anew at a run, decides no field: each of `reading`'s literals is read undecided where one is, or `undecided` (SPEC §7.4, §10.4). */
  private decideRefused(reading: ChainReading, { undecided = false }: Folding): void {
    const { terms, values } = reading;
    const deciding = terms.map(
      (term) =>
        term.kind === "written" &&
        (term.expr.kind === "struct" || term.expr.kind === "sequence") &&
        decidesFields(term.expr),
    );
    if (!deciding.some(Boolean)) return;
    const { formulas } = this.evaluator;
    const refused = (): boolean =>
      terms.some((_, i) => {
        if (deciding[i]) return false;
        const value = reading.read(i);
        return value.kind === "bottom" || refusesContainers(value, formulas);
      });
    if (!undecided && !refused()) return;
    for (const [i, term] of terms.entries()) {
      if (deciding[i]) values[i] = this.readTerm(term, { undecided: true });
    }
  }

  /** `out`, what a chain comes to; where it is ⊥, each term is judged by itself once the load is whole, a claim against every shape of the chain, a name only another term gives ⊥ there with nothing said, but a claim's container a shape or a constraint refuses by its kind, which is read no further (SPEC §7.4, §12.2). */
  private eachJudged(reading: ChainReading, out: Value, how: Folding, sides: readonly ChainSideOf[]): Value {
    const { terms, where } = reading;
    if (out.kind !== "bottom" || terms.length < 2) return out;
    const evaluator = this.evaluator;
    const { meets } = evaluator;
    const context = evaluator.reading;
    const live = terms.flatMap((term, i) => (term.beneath ? [] : [i]));
    // What an edit keeps beneath judges its replacement still (SPEC §9).
    const kept = sides.flatMap(({ beneath, value }) => (beneath && value.kind !== "bottom" ? [value] : []));
    const read = (): Value[] => evaluator.within(context, () => live.map((i) => reading.read(i)));
    // Each claim is judged against every shape of the field, and what an edit keeps, however the chain is grouped: the shapes but their disjunctions composed, and each disjunction met arm by arm (SPEC §3.4, §9, §12.2).
    let composition: Value[] | null | undefined;
    const composed = (all: readonly Value[]): Value[] | undefined => {
      if (composition === undefined) {
        const shapes = [...kept, ...all.filter((value) => value.kind !== "bottom" && isShapeOf(value))];
        const shape = shapes
          .filter((each) => each.kind !== "disjunction")
          .reduce<Value>((met, each) => meets.tryMeet(met, each, reading.hull(0, 0)) ?? BOTTOM, TOP);
        composition = shape.kind === "bottom" ? null : [shape, ...shapes.filter((each) => each.kind === "disjunction")];
      }
      return composition ?? undefined;
    };
    // No claim refuses itself or is a shape: what refuses one by its kind, and the shapes beside it, are each claim's alike.
    const refusing = new Map<Value["kind"], boolean>();
    let beside: Value[] | undefined;
    const judged = (all: readonly Value[], i: number): Value => {
      const value = all[i]!;
      const term = terms[live[i]!]!;
      if (value.kind === "bottom" || isShapeOf(value)) return value;
      // A claim's disjunction was read arm by arm where the chain met it, and a value handed to the chain as it is was judged where it was made (SPEC §3.4, §12.2).
      if (value.kind === "disjunction" || (term.kind === "given" && !term.entry)) return TOP;
      const refused = getOrCreate(refusing, value.kind, () =>
        all.some((other) => other.kind !== "bottom" && refusesByKind(other, value)),
      );
      if (refused) return TOP;
      if (!isKeyed(value)) return value;
      beside ??= all.flatMap((other) =>
        other.kind === "bottom" ? [] : armsOf(other).filter((arm) => roleOf(arm) === "vocabulary"),
      );
      // A name only a shape beside it gives is ⊥ in the claim read by itself, with nothing said (SPEC §12.2).
      const claim = evaluator.places.apart(value, [...kept, ...beside]);
      const shapes = composed(all);
      const at = reading.hull(live[i]!, live[i]!);
      const conformed = (meet: (met: Value, shape: Value) => Value): Value =>
        shapes!.reduce((met, shape) => (met.kind === "bottom" ? met : meet(met, shape)), claim);
      if (
        !shapes ||
        conformed((met, shape) => meets.meetSilently(met, shape, at, { path: where }).value).kind === "bottom"
      )
        return claim;
      return evaluator.within(context, () => conformed((met, shape) => meets.meet(met, shape, at, { path: where })));
    };
    // Each term is read now, a cycle through the field closing there (SPEC §3.5).
    const all = read();
    this.setAside(
      how,
      where,
      live.map((_, i) => () => judged(all, i)),
    );
    return out;
  }

  /** `value`, described by what is said of the field: of the container it is, else of the field (SPEC §4.4). */
  private described(field: Binding, value: Value | undefined, { said, before, ownText, held }: Describing): Value {
    const meets = this.evaluator.meets;
    const byClaim = writtenInClaim(field);
    const adding = { path: pathOf(field), ownText };
    // What the operands declare of what is said describes the container, else the field, before anything said is held to it (SPEC §4.4).
    let declares = said.reduce<Value | undefined>(
      (met, { span, declares: own }) => meets.addAnnotations(met, own, span, adding),
      before?.declares,
    );
    let out =
      isKeyed(value) && declares
        ? { ...value, declares: meets.addAnnotations(value.declares, declares, field.span, adding) }
        : value;
    if (isKeyed(out)) declares = undefined;
    let about = before?.annotations;
    for (const own of held) {
      if (isKeyed(own)) about = meets.addAnnotations(about, own.annotations, own.at ?? field.span, adding);
    }
    for (const { span, annotations } of said) {
      if (!annotations) continue;
      if (isKeyed(out)) {
        const described = meets.addAnnotations(out.annotations, annotations, span, adding);
        out = meets.described(out, described, byClaim ? annotationKeys(annotations) : [], span);
      } else {
        about = meets.addAnnotations(about, annotations, span, adding);
      }
    }
    if (isKeyed(out) && about) {
      const described = meets.addAnnotations(about, out.annotations, field.span, adding);
      out = meets.described(out, described, byClaim ? annotationKeys(about) : [], field.span);
      about = undefined;
    }
    return this.withAnnotations(field, out, about, declares);
  }

  /** What braces say of a field; none while the axes are declared: a unit's size reads a definition's value, and what it says of itself waits for the stamps (SPEC §6.2, §6.3). */
  private annotationsOf(
    braces: readonly ContainerLiteral[] | undefined,
    { scope, span, shape }: Pick<WrittenOperand, "scope" | "span" | "shape">,
  ): Omit<Said, "span"> {
    if (this.evaluator.axes.declaring || !braces?.length) return {};
    const { meets, binder } = this.evaluator;
    let annotations: Value | undefined;
    let declares: Value | undefined;
    for (const brace of braces) {
      // Read when the load reads the field whole: an annotation may hold the definition it describes (SPEC §3.2, §4.4).
      const written = binder.literal(brace, scope, { shape });
      annotations = meets.addAnnotations(annotations, written.annotations, span);
      declares = meets.addAnnotations(declares, written.declares, span);
    }
    return { annotations, declares };
  }

  private withAnnotations(
    field: Binding,
    value: Value | undefined,
    said: Value | undefined,
    declares: Value | undefined,
  ): Value {
    if (value === undefined) {
      if (!field.definition) field.annotationsOnly = true;
      value = TOP;
    }
    // A container's meets hold what is said of it to what its shapes declare (SPEC §4.4).
    if (isKeyed(value)) return value;
    if (declares) field.declares = declares;
    if (!said) return value;
    // An annotation is what its declarations judge it, the field's own and those of the definitions it is written against: one they refuse describes nothing (SPEC §4.4, §12.3).
    const meets = this.evaluator.meets;
    const held = (declared: Value | undefined, under: Value | undefined): Value | undefined =>
      heldToDeclarations(under, declared, (shape, claim) => meets.meetAnnotations(shape, claim, field.span));
    const named = value.kind === "bottom" ? [] : this.definitionsBeneath(this.definitionsNamed(field, value), field);
    field.annotations = named.reduce(
      (under, { definition, shape }) =>
        held((isKeyed(shape) ? shape.declares : undefined) ?? definition.declares, under),
      held(declares, said),
    );
    return value;
  }

  /** The definitions a field's value was written against: those it names, `5 & #d`, read in its scope, and those its value carries (SPEC §4.5). */
  private definitionsNamed(field: Binding, value: Value): Definition[] {
    const written = writtenOperands(field).flatMap(({ expr: expression }) =>
      meetOperands(describedExpr(expression).rest ?? expression).flatMap((term) => {
        const definition = term.kind === "reference" && term.definition && lookupDefinition(field.scope, term.name);
        return definition && isDefinition(definition) ? [definition] : [];
      }),
    );
    return [...written, ...carriedDefinitions(value)];
  }
  /** `named` and the definitions each carries or its text names, each once and after those, `field` aside: a worklist, however long the chain. */
  /** `named` and the definitions each carries, each once and after the definitions it carries, `field` aside: a worklist, however long the chain. */
  private definitionsBeneath(named: readonly Definition[], field: Binding): { definition: Binding; shape: Value }[] {
    const seen = new Set<Definition>();
    const beneath: { definition: Binding; shape: Value }[] = [];
    const path: { definition: Binding; shape: Value; carried: readonly Definition[]; next: number }[] = [];
    const enter = (definition: Definition): void => {
      if (seen.has(definition) || definition === field) return;
      seen.add(definition);
      const shape = this.evaluator.thunks.force(definition);
      path.push({ definition, shape, carried: this.definitionsNamed(definition, shape), next: 0 });
    };
    for (const definition of named) {
      enter(definition);
      for (let top = path.at(-1); top; top = path.at(-1)) {
        const carried = top.carried[top.next++];
        if (carried !== undefined) {
          enter(carried);
        } else {
          path.pop();
          beneath.push(top);
        }
      }
    }
    return beneath;
  }
}

/** A term the chain keeps, by its index in the reading, beneath an edit or not, and whether it is a shape's. */
interface ChainSideOf {
  index: number;
  value: Value;
  beneath: boolean;
  vocabulary: boolean;
  /** What the chain's own terms met to, handed to the next meet as it is. */
  given: boolean;
}

/** The side `sides` from `from` to `to` make, met into `value`: one of them as it is, else what they met to, handed on as given. */
/** Whether `expr` reads no name from outside its text. */
function readsNothingOutside(expr: Expr): boolean {
  const { fields, definitions } = namesReadFromOutside(expr);
  return fields.size === 0 && definitions.size === 0;
}

function sideOver(sides: readonly ChainSideOf[], from: number, to: number, value: Value): ChainSideOf {
  const first = sides[from]!;
  if (from === to) return { ...first, value };
  return { index: first.index, value, beneath: false, vocabulary: first.vocabulary, given: true };
}

/** `live`, grouped by the operand each is a term of: one entry's terms together, each other term its own (SPEC §12.2). */
function operandsOf(terms: readonly Term[], live: readonly ChainSideOf[]): ChainSideOf[][] {
  const operands: ChainSideOf[][] = [];
  let last: unknown;
  for (const side of live) {
    const term = terms[side.index]!;
    const of = term.kind === "written" ? (term.entry ?? terms) : (term.editing ?? term);
    if (operands.length && of === last) operands.at(-1)!.push(side);
    else operands.push([side]);
    last = of;
  }
  return operands;
}

/** Whether an operand writes several terms joined by `&`, none beneath an edit. */
const writesSeveral = (sides: readonly ChainSideOf[]): boolean => sides.length > 1 && !sides[0]!.beneath;

/** Where a chain is cut: the first term of an operand that edits the field, where a term is before it. */
interface EditStep {
  at: number;
  entry: WrittenOperand;
}

/** Whether a shape's field among `live` computes from a field the claim it lands in leaves missing, which a claim's term beside it answers (SPEC §3.5). */
function computedFromMissing(terms: readonly Term[], live: readonly ChainSideOf[]): boolean {
  const readsMissing = live.some(({ index }) => {
    const term = terms[index];
    const entry = term?.kind === "given" ? term.entry : undefined;
    if (entry?.kind !== "template" || !isKeyed(entry.landed as Value | undefined)) return false;
    const landed = entry.landed as KeyedValue;
    const { field } = entry;
    if (!field.siblingsRead?.size) return false;
    const computedFrom = new Set(writtenOperands(field).flatMap(({ expr }) => [...namesReadOutsideLiterals(expr)]));
    return [...field.siblingsRead].some(
      (name) =>
        computedFrom.has(name) && landed.required?.has(name) === true && awaitsAnswer(landed.fields.get(name)?.value),
    );
  });
  return (
    readsMissing &&
    live.some(({ index, value }) => {
      const term = terms[index];
      const data = term?.kind === "written" ? term.entry?.shape === undefined : term?.entry?.kind === "handed";
      return data && answers(value);
    })
  );
}

/** Whether a term is a key rule's shape (SPEC §4.2). */
const isRuleTerm = (term: Term | undefined): boolean =>
  term?.kind === "given" && (term.entry?.kind === "rule" || term.entry?.judges === true);

/** The entry of its name in one literal an entry is, where it is written in one (SPEC §2.2). */
const contributionOf = (entry: Operand | { value: Value; span: Span }): Contribution | undefined =>
  "kind" in entry ? entry.contribution : undefined;

/** Whether an entry is a written operand that edits its field (SPEC §9). */
const isEdit = (entry: Operand | { value: Value; span: Span }): boolean =>
  "kind" in entry && entry.kind === "written" && entry.edit === true;

/** Whether an operand gives its field data: a claim's entry or field, never a shape's or a key rule's. */
const givesData = (operand: Operand): boolean =>
  operand.kind === "written" ? operand.shape === undefined : operand.kind === "handed" && operand.field.slot !== true;

/** The terms an entry writes, through `&` and parentheses, read in its text where its literal is; of one that writes only annotations, `_` where an edit `cut`s the chain at it or after it, else none. A field met in, a key rule, or a value handed over is its own term (SPEC §3.3, §4.4, §9). */
function termsOf(
  entry: Operand | { value: Value; span: Span },
  place: Place | undefined,
  { cut }: { cut: boolean },
): Term[] {
  if (!("kind" in entry)) return [{ kind: "given", value: entry.value, span: entry.span }];
  const beneath = entry.beneath ? { beneath: true } : {};
  if (entry.kind !== "written") return [{ kind: "given", entry, span: entry.span, ...beneath }];
  const written = describedExpr(entry.expr).rest;
  if (!written) return cut ? [{ kind: "given", value: TOP, span: entry.span, editing: entry, ...beneath }] : [];
  return meetOperands(written).map((expr) => ({ kind: "written", expr, scope: entry.scope, place, entry, ...beneath }));
}

/** Where the chain is cut: at the first term of each operand that edits the field with a term before it, in order. */
function editSteps(terms: readonly Term[]): EditStep[] {
  const steps: EditStep[] = [];
  for (const [at, term] of terms.entries()) {
    const entry = writtenBy(term);
    if (at > 0 && entry?.edit && writtenBy(terms[at - 1]!) !== entry) steps.push({ at, entry });
  }
  return steps;
}

/** The entry of the chain's own text a term is written by, where it is. */
const writtenBy = (term: Term): WrittenOperand | undefined => (term.kind === "written" ? term.entry : term.editing);

/** Where a term is written: an entry's term placed in the entry's fragment. */
function termSpan(term: Term): Span {
  if (term.kind === "given") return term.span;
  const fragment = term.entry?.span.fragmentIndex;
  return fragment === undefined ? term.expr.span : placedIn(term.expr.span, fragment, term.entry!.span.fragment);
}

/** Where the operand that writes `term` is written. */
const writtenAt = (term: Term): Span => (term.kind === "given" ? term.span : (term.entry?.span ?? term.expr.span));

/** Each prefix of `path` as one key, from the empty one to the whole. */
function pathPrefixes(path: Path): string[] {
  const keys = [""];
  let key = "";
  for (const step of path) {
    const text =
      typeof step === "string"
        ? step
        : typeof step === "number"
          ? `[${step}]`
          : typeof step === "symbol"
            ? `@${step.description}`
            : JSON.stringify(step);
    key += `\u0000${text}`;
    keys.push(key);
  }
  return keys;
}

/** Whether a term is the claim's: what a claim writes, or hands over as data (SPEC §3.3, §4.2). */
const claims = (term: Term): boolean =>
  term.kind === "written"
    ? term.entry?.shape === undefined
    : term.entry === undefined
      ? term.vocabulary !== true
      : term.entry.kind === "handed" && givesData(term.entry);

/** What a chain writes in its own text where it writes none. */
const NOTHING_WRITTEN = writtenIn([]);

/** `sides` met in order, by `meet` where one folds now, stopping at a ⊥. */
function foldSides(reading: ChainReading, sides: readonly ChainSide[], meet: Meet | undefined): ChainSide | undefined {
  let out: ChainSide | undefined;
  for (const side of sides) {
    out = meet ? metBy(meet, out, side, reading.where) : reading.met(out, side);
    if (out.value.kind === "bottom") return out;
  }
  return out;
}

/** What a chain comes to: `value`, and each term's value as read; `given`, where a ⊥ an operand held decides it. */
function chained({ values }: ChainReading, value: Value, given = false): Folded {
  return { value, operands: values.filter((read) => read !== undefined), ...(given ? { given } : {}) };
}

/** A chain's terms as one reading reads them: each read once, in its own text, the orders they give, and its sides met as written. */
class Reading implements ChainReading {
  readonly values: (Value | undefined)[] = [];
  readonly where: Path;
  private readonly spans: Span[];
  /** What a term the chain has not reached gives, read apart: the chain says what it says only once it reaches it. */
  private apart?: Map<number, Value>;
  private ownText?: (field: Binding) => boolean;
  private entries?: ChainEntries;

  constructor(
    private readonly evaluator: Evaluator,
    readonly terms: readonly Term[],
    private readonly readTerm: (term: Term) => Value,
    private readonly readApart: (expr: Expr, scope: Scope) => Value | undefined,
    private readonly of?: ChainReading,
  ) {
    this.where = evaluator.reading.path;
    this.spans = terms.map(termSpan);
  }

  read(i: number): Value {
    this.values[i] ??= this.readTerm(this.terms[i]!);
    return this.values[i];
  }

  hull(from: number, to: number): Span {
    const [first, last] = [this.spans[Math.max(from, 0)]!, this.spans[Math.max(to, 0)]!];
    return first.fragmentIndex === last.fragmentIndex ? { ...first, end: last.end } : last;
  }

  options(left: ChainSide, right: ChainSide, claimsAt?: readonly Span[]): LoadMeetOptions {
    const { evaluator, terms, where } = this;
    this.ownText ??= writtenIn(terms.flatMap((term) => (term.kind === "written" ? [term.expr] : [])));
    this.entries ??= new ChainEntries(terms);
    return {
      path: where,
      orders: (path) => this.orders(path),
      ownText: this.ownText,
      laterEntry: laterEntry(terms, this.entries, left, right),
      later: { span: evaluator.placed(this.hull(right.from, right.to)) },
      earlier: evaluator.placed(this.hull(left.from, left.to)),
      claimSpans: claimsAt,
    };
  }

  met(left: ChainSide | undefined, right: ChainSide, claimsAt?: readonly Span[]): ChainSide {
    if (left === undefined) return right;
    const from = Math.min(left.from, right.from);
    const to = Math.max(left.to, right.to);
    const value = this.evaluator.meets.meet(
      left.value,
      right.value,
      this.hull(from, to),
      this.options(left, right, claimsAt),
    );
    return { value, from, to };
  }

  orders(path: Path): FieldOrders {
    if (this.of) return this.of.orders(path);
    const { formulas } = this.evaluator;
    const read = this.terms.map((_, i) => this.ordering(i));
    return this.evaluator.meets.fieldOrdersAt(
      read.filter((value) => value.kind !== "bottom" && !formulas.waits(value)),
      path.slice(this.where.length),
    );
  }

  private ordering(i: number): Value {
    const known = this.values[i];
    if (known) return known;
    this.apart ??= new Map();
    let value = this.apart.get(i);
    if (!value) {
      const term = this.terms[i]!;
      value = (term.kind === "written" ? this.readApart(term.expr, term.scope) : term.value) ?? BOTTOM;
      this.apart.set(i, value);
    }
    return value;
  }
}

/** What `=` at the later side's entry would make of the earlier: an edit where separate entries write them as literals; none where the chain is handed an `=` entry (SPEC §9). */
function laterEntry(terms: readonly Term[], entries: ChainEntries, left: ChainSide, right: ChainSide): LaterEntry {
  if (entries.separate(left, right)) return "separate";
  const handsEdit = terms
    .slice(right.from, right.to + 1)
    .some(
      (term) =>
        term.kind === "given" &&
        term.entry !== undefined &&
        term.entry.kind !== "rule" &&
        term.entry.field.edit === true,
    );
  return handsEdit ? "handed-edit" : "none";
}

/** A chain's literal terms by the entry that writes each and by the literal of its name, in order: what tells two sides apart, counted (SPEC §2.2, §9). */
class ChainEntries {
  /** How many terms before each index are no literal an entry writes. */
  private readonly unwrittenBefore: number[] = [0];
  private readonly byEntry = new Map<WrittenOperand, number[]>();
  private readonly byLiteral = new Map<object, { all: number[]; byEntry: Map<object, number[]> }>();

  constructor(private readonly terms: readonly Term[]) {
    terms.forEach((term, i) => {
      const written = isLiteralTerm(term);
      this.unwrittenBefore.push(this.unwrittenBefore[i]! + (written ? 0 : 1));
      if (!written) return;
      getOrCreate(this.byEntry, term.entry, () => []).push(i);
      const { contribution } = term.entry;
      if (!contribution) return;
      const literal = getOrCreate(this.byLiteral, contribution.literal, () => ({ all: [], byEntry: new Map() }));
      literal.all.push(i);
      getOrCreate(literal.byEntry, contribution.entry, () => []).push(i);
    });
  }

  /** Whether two sides are separate entries where different entries of different literals write them, as literals: an edit of the later would replace the earlier (SPEC §2.2, §9). */
  separate(left: ChainSide, right: ChainSide): boolean {
    if (this.unwritten(left) || this.unwritten(right)) return false;
    const [each, among] = left.to - left.from <= right.to - right.from ? [left, right] : [right, left];
    for (let i = each.from; i <= each.to; i++) {
      const { entry } = this.terms[i] as WrittenTerm & { entry: WrittenOperand };
      if (countIn(this.byEntry.get(entry)!, among)) return false;
      // Different entries of one name in one literal replace nothing of each other.
      const { contribution } = entry;
      if (!contribution) continue;
      const literal = this.byLiteral.get(contribution.literal)!;
      if (countIn(literal.all, among) > countIn(literal.byEntry.get(contribution.entry)!, among)) return false;
    }
    return true;
  }

  private unwritten({ from, to }: ChainSide): boolean {
    return this.unwrittenBefore[to + 1]! > this.unwrittenBefore[from]!;
  }
}

/** How many of these ascending indices a side spans. */
const countIn = (indices: readonly number[], { from, to }: ChainSide): number =>
  atOrAfter(indices, to + 1) - atOrAfter(indices, from);

function atOrAfter(indices: readonly number[], index: number): number {
  let [low, high] = [0, indices.length];
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (indices[middle]! < index) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Whether a term is a literal one of a field's entries writes: what an edit of that entry would replace (SPEC §9). */
const isLiteralTerm = (term: Term): term is WrittenTerm & { entry: WrittenOperand } =>
  term.kind === "written" && term.entry !== undefined && LITERAL_KINDS.has(term.expr.kind);

/** The kinds of expression that write a value of their own, no name, call, ternary or arm handing one over. */
const LITERAL_KINDS: ReadonlySet<Expr["kind"]> = new Set([
  "struct",
  "sequence",
  "list",
  "number",
  "quantity",
  "string",
  "interpolation",
  "boolean",
  "null",
  "tagged",
]);

/** Two sides met by `meet` now, as a fold it makes now meets them. */
function metBy(meet: Meet, left: ChainSide | undefined, right: ChainSide, where: Path): ChainSide {
  if (left === undefined) return right;
  return { value: meet.meetAt(left.value, right.value, [...where]), from: left.from, to: right.to };
}

/** Whether a term waits for a run: a formula, or a disjunction one of whose arms is, which a run narrows as any (SPEC §3.4, §10.4). */
const waitsForRun = (value: Value, formulas: Formulas): boolean =>
  formulas.waits(value) || (value.kind === "disjunction" && value.arms.some((arm) => formulas.waits(arm.value)));

/** The kinds that refuse any container by their kind, beside a scalar and a type (SPEC §3.3). */
const REFUSING_CONTAINERS: ReadonlySet<Value["kind"]> = new Set(["range", "pattern", "measure", "keys", "list"]);

/** Whether `value` refuses any container by its kind, or waits for a run, which reads the chain anew (SPEC §3.3, §10.4). */
function refusesContainers(value: Value, formulas: Formulas): boolean {
  if (formulas.waits(value)) return true;
  return (
    SCALAR_KINDS.has(value.kind) || REFUSING_CONTAINERS.has(value.kind) || (value.kind === "type" && !isTop(value))
  );
}

/** Whether a value is a shape's: vocabulary, or a disjunction every arm of which is (SPEC §3.2, §3.4). */
const isShapeOf = (value: Value): boolean =>
  value.kind === "disjunction"
    ? value.arms.every(({ value: arm }) => roleOf(arm) === "vocabulary")
    : roleOf(value) === "vocabulary";

/** A value, or the arms of a disjunction: what gives the names a claim beside it may read (SPEC §3.4, §3.5). */
const armsOf = (value: Value): Value[] =>
  value.kind === "disjunction" ? value.arms.map(({ value: arm }) => arm) : [value];

/** Whether `other` refuses `container` by its kind, reading none of its fields: a shape's or a constraint's kind, or a disjunction's each arm of which is of another kind, whoever wrote it (SPEC §3.3, §3.4, §7.4). */
function refusesByKind(other: Value, container: Value, { arm = false } = {}): boolean {
  if (!isKeyed(container) && container.kind !== "list") return false;
  if (other.kind === "disjunction")
    return other.arms.every((each) => refusesByKind(each.value, container, { arm: true }));
  if (!arm && roleOf(other) !== "vocabulary") return false;
  if (isKeyed(other) || other.kind === "list") {
    return other.kind !== container.kind && !(isEmptyList(other) && container.kind === "sequence");
  }
  return (
    SCALAR_KINDS.has(other.kind) || REFUSING_CONTAINERS.has(other.kind) || (other.kind === "type" && !isTop(other))
  );
}

/** The definitions a value carries (SPEC §4.5). */
const carriedDefinitions = (value: Value): readonly Definition[] =>
  (value.kind === "struct" || value.kind === "type" ? value.provenance : undefined) ?? [];

/** `_` bringing the definitions it was written as, which a container it meets records (SPEC §4.5). */
const isProvenanced = (value: Value): boolean => value.kind === "type" && (value.provenance?.length ?? 0) > 0;

/** `_` bringing what a definition of annotations alone declares, which a container it meets takes (SPEC §4.4). */
const hasDeclares = (value: Value): boolean => value.kind === "type" && value.declares !== undefined;

/** Where each container of a gather is in its chain order, worked out once for each gather. */
const ORDER_INDEX = new WeakMap<readonly Gathered[], Map<Gathered, number>>();

/** `terms`, each once, in `order`, those it lacks left out. */
function inChainOrder(order: readonly Gathered[], terms: readonly Gathered[]): Gathered[] {
  const index = getOrCreate(ORDER_INDEX, order, () => new Map(order.map((term, at) => [term, at])));
  return [...new Set(terms)].filter((term) => index.has(term)).sort((a, b) => index.get(a)! - index.get(b)!);
}

/** What a name finds where its field is still being made, or where several fields name it: a field no other is. */
const ANOTHER = { chain: [] } as unknown as Binding;

/** The field one naming gives; another where several do. */
const soleField = (naming: readonly Naming[] | undefined): Binding | undefined =>
  naming && (naming.length === 1 ? naming[0]!.field : ANOTHER);

/** An operand of a written entry's field, spliced into a gathered field's chain: written text read in the gathered container where it reads a name there, a field met in landing there too (SPEC §3.5, §9). */
function spliced(
  operand: Operand,
  field: Binding,
  home: KeyedValue,
  landed: KeyedValue,
  { beneath, contribution }: { beneath: true | undefined; contribution: Contribution | undefined },
): Operand {
  const within = contribution ? { contribution } : {};
  if (operand.kind === "written") {
    if (!field.readInContainer && !beneath && !contribution) return operand;
    const scope = field.readInContainer
      ? relocated(operand.scope, home.fields, landed, { atPlace: field.shape === undefined })
      : operand.scope;
    return { ...operand, scope, beneath: beneath ?? operand.beneath, ...within };
  }
  const lands = operand.landed === home || (operand.kind === "template" && !operand.landed && landed.role === "claim");
  if (!lands && !beneath && !contribution) return operand;
  return { ...operand, ...(lands ? { landed } : {}), beneath: beneath ?? operand.beneath, ...within };
}

/** The shapes a gather's containers are or met, each once, in chain order: what closes a claim, and orders its fields first (SPEC §3.3, §3.7). */
function shapesOf(terms: readonly Gathered[]): KeyedValue[] {
  const shapes: KeyedValue[] = [];
  for (const { value } of terms) {
    for (const shape of value.role === "vocabulary" ? [value] : claimShapes(value)) {
      if (!shapes.includes(shape)) shapes.push(shape);
    }
  }
  return shapes;
}

/** The key rules a gather's containers carry, each once, with the first that carries it (SPEC §4.2). */
function rulesOf(terms: readonly Gathered[]): GatheredRule[] {
  const rules = new Map<KeyRule, Gathered>();
  // A rule the replacement holds is its own, though a shape beneath the edit holds it too (SPEC §9).
  for (const term of terms) {
    for (const rule of term.value.keyRules ?? []) {
      const from = rules.get(rule);
      if (!from || (from.beneath && !term.beneath)) rules.set(rule, term);
    }
  }
  return [...rules].map(([rule, from]) => ({ rule, from }));
}

/** The key rules that claim `key` and give it a shape, but those every container naming it, a claim's, met already; none where no rule does (SPEC §4.2). */
function claimingRules(
  rules: readonly GatheredRule[],
  key: string,
  naming: readonly Naming[],
  evaluator: Evaluator,
): GatheredRule[] | undefined {
  if (!rules.length) return undefined;
  const claiming = new Set(
    keyRulesClaiming(
      rules.map(({ rule }) => rule),
      key,
      evaluator.budget,
    ),
  );
  const ruling = rules.filter(
    ({ rule }) =>
      claiming.has(rule) &&
      isShaped(rule) &&
      !(
        naming.length &&
        naming.every(({ term }) => term.value.role === "claim" && term.value.keyRules?.includes(rule) === true)
      ),
  );
  return ruling.length ? ruling : undefined;
}

/** A claim's first fields: those its shapes name, each arm's of a disjunction of shapes, then a facet's keys by its stamps or by `(~f)` (SPEC §3.3). */
function keysFirst(
  shapes: readonly Value[],
  stamps: readonly FacetStamp[],
  keyRules: readonly KeyRule[] | undefined,
): string[] {
  const named = (shape: Value): string[] =>
    shape.kind === "disjunction"
      ? shape.arms.flatMap(({ value }) => named(value))
      : isKeyed(shape)
        ? [...shape.fields.keys()]
        : [];
  const facetKeys = (keyRules ?? []).flatMap((rule) =>
    rule.predicate.kind === "facet" && rule.predicate.keys ? rule.predicate.keys : [],
  );
  return [...shapes.flatMap(named), ...stamps.flatMap((stamp) => stamp.order ?? []), ...facetKeys];
}

/** What the containers before the `index`th named, which a generator met after them follows (SPEC §3.3, §3.7). */
function before(values: readonly KeyedValue[], index: number): KeyedValue {
  const fields = new Map<string, Binding>();
  for (const value of values.slice(0, index))
    for (const [key, field] of value.fields) if (!fields.has(key)) fields.set(key, field);
  return { kind: values[0]!.kind, fields, role: values[0]!.role } as KeyedValue;
}

/** What a side declares of a claim's annotations: a shape in its own, a claim by the shapes it met (SPEC §4.4). */
/** What claims say of a side: a claim's own annotations, or what claims say of a shape they hold (SPEC §4.4). */
const claimsSay = (side: KeyedValue): Value | undefined =>
  side.role === "vocabulary" ? claimSays(side) : side.annotations;

/** Annotations several operands write, in load order, each container that a later one of another kind makes ⊥ met no more: a field ⊥ at itself says no conflict between its operands' fields (SPEC §12.2). */
export function withoutMeetsBeforeOtherKinds<T extends { annotations?: Value | undefined }>(said: readonly T[]): T[] {
  // What a meet drops lies between a container and a later kind, past another container: three say it at least.
  if (said.filter(({ annotations }) => isKeyed(annotations)).length < 3) return [...said];
  const unmet = said.map(() => new Set<string>());
  const keys = new Set(said.flatMap(({ annotations }) => (isKeyed(annotations) ? [...annotations.fields.keys()] : [])));
  for (const key of keys) {
    const holders = said.flatMap(({ annotations }, index) => {
      const kind = kindAt(annotations, key);
      return kind === undefined ? [] : [{ index, kind }];
    });
    const [first] = holders;
    if (!first || !CONTAINER_KINDS.has(first.kind)) continue;
    const otherKind = holders.findIndex(({ kind }) => kind !== first.kind);
    if (otherKind < 0) continue;
    for (const { index } of holders.slice(1, otherKind)) unmet[index]!.add(key);
  }
  return said.map((each, index) => {
    const { annotations } = each;
    const dropped = unmet[index]!;
    if (!dropped.size || !isKeyed(annotations)) return each;
    const fields = new Map([...annotations.fields].filter(([key]) => !dropped.has(key)));
    return { ...each, annotations: { ...annotations, fields } };
  });
}

const CONTAINER_KINDS: ReadonlySet<string> = new Set(["struct", "sequence", "list"]);

/** The kind of what annotations hold at `key`: its value where read, else the kind its literal writes; none where neither says. */
function kindAt(annotations: Value | undefined, key: string): string | undefined {
  const field = isKeyed(annotations) ? annotations.fields.get(key) : undefined;
  if (!field) return undefined;
  return field.state === "done"
    ? field.value?.kind
    : WRITTEN_KINDS.get(ungrouped(firstWritten(field.chain)?.expr ?? field.expr).kind);
}

/** The kind of value each literal writes. */
const WRITTEN_KINDS: ReadonlyMap<Expr["kind"], Value["kind"]> = new Map([
  ["struct", "struct"],
  ["sequence", "sequence"],
  ["list", "list"],
  ["number", "number"],
  ["quantity", "quantity"],
  ["string", "string"],
  ["interpolation", "string"],
  ["boolean", "boolean"],
  ["null", "null"],
]);

/** Whether the rules of `judging` judged what gives the field at a path above `path`; notes that they judge it at `path`. */
function judgedAbove(judging: Judging, path: Path): boolean {
  const prefixes = pathPrefixes(path);
  const above = prefixes.slice(0, path.length).some((prefix) => judging.paths.has(prefix));
  judging.paths.add(prefixes[path.length]!);
  return above;
}

/** The one shape's field `entries` hold beside key rules, none beneath an edit, nor reading a field beside it. */
function soleShape(entries: readonly (Operand | { value: Value; span: Span })[]): FieldOperand | undefined {
  const [shape, ...more] = entries.filter((entry) => !("kind" in entry) || entry.kind !== "rule");
  if (more.length || !shape || !("kind" in shape) || shape.kind !== "template" || shape.judges) return undefined;
  if (shape.field.siblingsRead?.size || entries.some((entry) => "kind" in entry && entry.beneath)) return undefined;
  return shape;
}

/** Whether two lists hold the same items in the same order. */
const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((item, at) => item === b[at]);
