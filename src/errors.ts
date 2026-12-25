import { getOrCreate } from "./collections.ts";
import { displayWidth } from "./display-width.ts";
import type { Path } from "./fields.ts";
import type { Template } from "./function-paths.ts";
import { visibleText } from "./message-text.ts";
import { type Fragment, isPlaced, placeText, type Span, spanKey, writtenInFragment } from "./source.ts";

/** Every error code, as SPEC Appendix C lists them. */
export const ERROR_CODES = Object.freeze([
  "unterminated-string",
  "bad-escape",
  "bidi-control",
  "unexpected-character",
  "syntax",
  "reserved-name",
  "unknown-name",
  "duplicate-name",
  "recursion",
  "arity",
  "reference-cycle",
  "unresolved-import",
  "self-import",
  "conflict",
  "field-not-allowed",
  "missing-required",
  "host-failure",
  "type-mismatch",
  "out-of-range",
  "pattern-mismatch",
  "no-disjunct",
  "undecided",
  "ambiguous-default",
  "sequence-order",
  "unknown-unit",
  "unit-mismatch",
  "unknown-axis",
  "bad-axis",
  "conflicting-stamp",
  "pattern-syntax",
  "pattern-refused",
  "instant-syntax",
  "color-syntax",
  "unknown-tag",
  "tag-syntax",
  "vocabulary-in-claim",
  "budget-steps",
  "budget-string-length",
  "budget-depth",
  "budget-fields",
  "budget-pattern-steps",
  "budget-pattern-program",
  "budget-number-bits",
  "schema-mismatch",
] as const);

/** An error's code: with its path, what is normative of it (SPEC §12.2). */
export type ErrorCode = (typeof ERROR_CODES)[number];

/** The codes of an error in a source text itself — a character, a literal or the grammar — which is about no field (SPEC §8.2, §11, §12.2). */
export const IN_SOURCE_TEXT: ReadonlySet<ErrorCode> = new Set([
  "unterminated-string",
  "bad-escape",
  "bidi-control",
  "unexpected-character",
  "syntax",
  "reserved-name",
  "pattern-syntax",
  "pattern-refused",
  "instant-syntax",
  "color-syntax",
  "unknown-tag",
  "tag-syntax",
  "budget-depth",
  "budget-pattern-program",
]);

/** What a load, a run or a parse says is wrong, and where. */
export interface TreadleError {
  /** Its kind, as SPEC Appendix C names it. */
  readonly code: ErrorCode;
  /** The field it is about, as a reference writes it: `x.a`, `#recipe.serves`, `x.@label`, `""` for the root; absent for an error in a source text, whose fragment stands in for it, and for an exhausted budget, a schema check and what is wrong with a call the host makes (SPEC §12.2). */
  readonly path?: string;
  /** What is wrong, in the words CONTRIBUTING sets. */
  readonly message: string;
  /** Where it is said; a line of 0 where it has no place. */
  readonly span: Span;
  /** Other places the author may need to visit, each named by what is there; absent where there are none. */
  readonly related?: readonly RelatedNote[];
}

/** A second place an error points to: "the other value", and where it is written. */
export interface RelatedNote {
  readonly message: string;
  readonly span: Span;
}

/** `code: fragment:line:column: message` on one line, or `code: message` with no place. */
export function formatError(error: TreadleError): string {
  const { code, message, span } = error;
  return isPlaced(span) ? `${code}: ${placeText(span)}: ${message}` : `${code}: ${message}`;
}

/** A source line as a code frame shows it: each tab four spaces, and what cannot be seen by its escape. */
const framed = (text: string): string => visibleText(text.replaceAll("\t", "    "));

/** The error with its source line and a caret under it, for a terminal; `fragments` are the load's, which its span indexes. */
export function renderError(error: TreadleError, fragments: readonly Fragment[]): string {
  const { span } = error;
  const lines = [`error[${error.code}]: ${error.message}`];
  const fragment = span.fragmentIndex === undefined ? undefined : fragments[span.fragmentIndex];
  const source = fragment && "source" in fragment ? fragment.source : "";
  const lineStart = source.lastIndexOf("\n", span.start - 1) + 1;
  const lineEnd = source.indexOf("\n", span.start);
  const text = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd).replace(/\r$/, "");
  if (isPlaced(span)) lines.push(`  --> ${placeText(span)}`);
  if (isPlaced(span) && text) {
    const gutter = String(span.line);
    const margin = " ".repeat(gutter.length + 1);
    const before = displayWidth(framed(source.slice(lineStart, span.start)));
    const marked = source.slice(span.start, Math.min(span.end, lineStart + text.length));
    const under = Math.max(displayWidth(framed(marked)), 1);
    lines.push(`${margin}|`, `${gutter} | ${framed(text)}`, `${margin}| ${" ".repeat(before)}${"^".repeat(under)}`);
  }
  for (const note of error.related ?? []) lines.push(`  note: ${note.message} (${placeText(note.span)})`);
  return lines.join("\n");
}

/** `errors` in the order of their places: by fragment in load order, then by where in it; those with no place last. */
export function inPlaceOrder(errors: readonly TreadleError[]): TreadleError[] {
  const fragmentOf = ({ span }: TreadleError) =>
    isPlaced(span) ? (span.fragmentIndex ?? Number.MAX_SAFE_INTEGER) : Infinity;
  return [...errors].sort((left, right) => {
    const [first, second] = [fragmentOf(left), fragmentOf(right)];
    return first === second ? left.span.start - right.span.start : first < second ? -1 : 1;
  });
}

/** `error` at `span`, with the notes `related`, its fault carried with it. */
export function placedAt(error: TreadleError, span: Span, related = error.related): TreadleError {
  const { related: _, ...rest } = error;
  return carryingFacts(error, { ...rest, span, ...(related ? { related } : {}) });
}

/** `error`, its message led by `lead`: what it is said of. */
export function ledBy(error: TreadleError, lead: string): TreadleError {
  return carryingFacts(error, { ...error, message: `${lead}: ${error.message}` });
}

/** `error` about the field at `path`, its message led by that path where it was led by its own: its fault's place (SPEC §12.2). */
export function about(error: TreadleError, path: string): TreadleError {
  const lead = error.path ? `${error.path}: ` : "";
  const message =
    lead && error.message.startsWith(lead) ? `${path}: ${error.message.slice(lead.length)}` : error.message;
  return carryingFacts(error, { ...error, path, message });
}

/** `remade`, made from `error`, with what it carries of its fault. */
function carryingFacts(error: TreadleError, remade: TreadleError): TreadleError {
  const fault = FAULTS.get(error);
  if (fault) FAULTS.set(remade, fault);
  const wrong = WHAT_IS_WRONG.get(error);
  if (wrong !== undefined) WHAT_IS_WRONG.set(remade, wrong);
  return remade;
}

/** What an error carries of its fault beside its code and path: where what disagrees is written, the field it was made at, and the fields whose text it read. */
interface FaultFacts {
  /** Each value that disagrees: where it is written, and what it is. */
  readonly terms?: readonly Term[];
  /** The field it was made at, where a meet made it. */
  readonly field?: Path;
  /** The fields whose text it was made reading, where that is not its own: a claim's field read by name, a definition's read in a claim (SPEC §3.5). */
  readonly readFrom?: readonly string[];
  /** That text was read as written, apart from the container it is given to: what a shape gives as data (SPEC §3.4). */
  readonly asWritten?: true;
  /** Found judging a claim no field holds, where it is read: each read is its place (SPEC §3.5). */
  readonly atRead?: true;
  /** What makes it one fault: its code, its terms and where it is said, fixed when it is made (SPEC §12.2). */
  readonly identity?: string;
  /** What it is wherever it is said: its code and its terms. */
  readonly kind?: string;
  /** The faults it echoes: said no more where one is said, or given way to one said later (SPEC §12.2). */
  readonly echoes?: Echoes;
}

const FAULTS = new WeakMap<TreadleError, FaultFacts>();

/** `error`, with `facts` about its fault. */
export function withFault(error: TreadleError, facts: FaultFacts): TreadleError {
  FAULTS.set(error, { ...FAULTS.get(error), ...facts });
  return error;
}

/** What `error` carries of its fault. */
export const faultFacts = (error: TreadleError): FaultFacts => FAULTS.get(error) ?? {};

/** A value a fault is about: where it is written, where a fragment writes it, and what it is. */
export interface Term {
  readonly at?: Span;
  readonly value?: string;
}

const written = (at: Span | undefined): Span | undefined => (at && writtenInFragment(at) ? at : undefined);

const termKey = ({ at, value }: Term): string | undefined => {
  const place = written(at);
  return place || value !== undefined ? `${place ? spanKey(place) : ""}=${value ?? ""}` : undefined;
};

/** What disagrees in `error`: its terms, else where it points and its notes. */
const termsGiven = (error: TreadleError): readonly Term[] =>
  FAULTS.get(error)?.terms ?? [error.span, ...(error.related ?? []).map((note) => note.span)].map((at) => ({ at }));

/** What `error` says disagrees, each term told by its key. */
export function termsOf(error: TreadleError): readonly string[] {
  return [
    ...new Set(
      termsGiven(error)
        .map(termKey)
        .filter((term) => term !== undefined),
    ),
  ].sort();
}

/** Where each value `error` says disagrees is written; none where it names no values, or one is no fragment's text. */
export function writtenTerms(error: TreadleError): readonly Span[] | undefined {
  const places = FAULTS.get(error)?.terms?.map(({ at }) => written(at));
  return places?.every((at) => at !== undefined) ? (places as Span[]) : undefined;
}

/** The codes of a fault whose path is a rule of placement, not part of what it is: a cycle, a disjunction left undecided (SPEC §3.4, §3.5). */
const UNPLACED: ReadonlySet<ErrorCode> = new Set(["reference-cycle", "undecided"]);

/** The innermost template whose text holds a span: a definition, or a body read again for each round or call. */
export type TemplateAt = (at: Pick<Span, "fragmentIndex" | "start">) => Template | undefined;

/** `error` as the fault it is, fixed as it is made: a claim no field holds at each read; a cycle or an undecided disjunction by its code and terms alone; a body's by its text, at the round that first says it; one made reading a definition's text alone, as it is written, every term of it that text, at the definition; else at its path, said no more where a field whose text it read says it, and the definition's own where the definition whose text it points to says it (SPEC §12.2). */
export function identified(error: TreadleError, templateAt?: TemplateAt): TreadleError {
  const facts = FAULTS.get(error);
  if (facts?.identity) return error;
  const terms = termsOf(error);
  const at = (place: string | null): string => JSON.stringify([error.code, place, terms]);
  const as = (place: string | null, said = error, echoes?: Echoes): TreadleError =>
    withFault(said, { identity: at(place), kind: JSON.stringify([error.code, terms]), ...(echoes ? { echoes } : {}) });
  if (facts?.atRead) return as(error.path ?? "");
  if (UNPLACED.has(error.code)) return as(null);
  const template = templateAt?.(error.span);
  if (template && template.own === undefined) return as(`body ${template.id}`);
  const { readFrom = [], asWritten } = facts ?? {};
  const [origin] = readFrom;
  if (origin !== undefined && readFrom.length === 1 && asWritten && definitionsOwn(origin, error, templateAt))
    return as(origin, about(error, origin));
  const own = template?.own;
  const of = own !== undefined && error.path !== undefined && !inDefinition(error.path, own) ? { of: own } : {};
  return as(error.path ?? "", error, { at: readFrom.map(at), ...of });
}

/** The faults one made at a field echoes: at the fields whose text it read, and of its code and terms in `of`, the definition whose text it points to. */
interface Echoes {
  readonly at: readonly string[];
  readonly of?: string;
}

/** Whether every term `error` names is the text of the definition `origin` is in. */
const definitionsOwn = (origin: string, error: TreadleError, templateAt: TemplateAt | undefined): boolean =>
  writtenTerms(error)?.every((term) => {
    const within = templateAt?.(term)?.within;
    return within !== undefined && inDefinition(origin, within);
  }) === true;

/** Whether the field at `path` is the definition at `definition`, or in it. */
const inDefinition = (path: string, definition: string): boolean =>
  path === definition || path.startsWith(`${definition}.`) || path.startsWith(`${definition}[`);

/** What a registry holds of one error it said: the error, the fault it is, what it is wherever it is said, and the definition whose own fault it gives way to. */
interface Held {
  error: TreadleError;
  identity: string;
  kind: string;
  of?: string;
}

/** Paths that hold one value, and each error said at or below one of them, with where it is held. */
interface Alike {
  readonly paths: string[];
  readonly said: [number, Held][];
}

/** `path`, or the nearest field above it, that `holds`. */
function holderIn(path: string, holds: (path: string) => boolean): string | undefined {
  for (let end = path.length; end > 0; end = Math.max(path.lastIndexOf(".", end - 1), path.lastIndexOf("[", end - 1))) {
    const at = path.slice(0, end);
    if (holds(at)) return at;
  }
  return undefined;
}

/** The errors said again at another path that holds the value. */
const COPIES = new WeakSet<TreadleError>();

/** `error` said of the value at `from`, said of it at `to`; none where it is no path's own: a cycle, a body's, a definition's. */
function rerooted(error: TreadleError, from: string, to: string): TreadleError | undefined {
  const facts = FAULTS.get(error);
  const terms = termsOf(error);
  if (facts?.identity !== JSON.stringify([error.code, error.path, terms])) return undefined;
  const path = `${to}${error.path!.slice(from.length)}`;
  const copy = about(error, path);
  FAULTS.set(copy, { ...facts, identity: JSON.stringify([error.code, path, terms]) });
  COPIES.add(copy);
  return copy;
}

/** What a load, a run or a host's question says, each fault once: one it holds, or the registry it answers to holds, is said no more, nor an echo of one; a claim's fault reading a definition's text is said only where the definition says no fault of its code and terms of its own (SPEC §12.2). */
export class Errors {
  private readonly held: Held[] = [];
  private readonly faults = new Set<string>();
  /** The errors held, by what each is wherever it is said. */
  private readonly kinds = new Map<string, number[]>();
  /** How many errors it was offered, said or not: what tells that a computation said something. */
  offered = 0;
  /** The paths that hold one value, by each of them, and what is said at or below them. */
  private readonly alike = new Map<string, Alike>();

  /** `parent`, the registry it answers to: a fault that holds is said no more, or, `byTerms`, any of its code and terms. */
  constructor(private readonly parent?: { errors: Errors; byTerms?: boolean }) {}

  /** Says `error`, unless its fault is said already, or one it echoes. */
  say(error: TreadleError): void {
    this.offered++;
    const facts = FAULTS.get(error);
    const identity = facts?.identity ?? JSON.stringify([error.code, error.path ?? "", termsOf(error)]);
    const kind = facts?.kind ?? JSON.stringify([error.code, termsOf(error)]);
    const { parent } = this;
    if (this.faults.has(identity) || (parent?.byTerms ? parent.errors.holdsKind(kind) : parent?.errors.holds(identity)))
      return;
    const echoes = facts?.echoes;
    if (echoes?.at.some((echo) => this.holds(echo))) return;
    const held: Held = { error, identity, kind, ...(echoes?.of !== undefined ? { of: echoes.of } : {}) };
    this.faults.add(identity);
    getOrCreate(this.kinds, kind, () => []).push(this.held.length);
    this.held.push(held);
    if (this.links && error.path !== undefined && !COPIES.has(error)) this.mirrored(this.held.length - 1, held);
  }

  /** Says at `path`, and below it, what is said at `holder` and below, from when `holder` was linked, to itself or another, and from now on: the two hold one value (SPEC §12.2). */
  link(holder: string, path: string): void {
    const group = getOrCreate(this.alike, holder, () => ({ paths: [holder], said: [] }));
    if (holder === path || this.alike.has(path)) return;
    this.alike.set(path, group);
    group.paths.push(path);
    for (const [index, held] of group.said) {
      if (this.held[index] !== held) continue;
      const copy = rerooted(held.error, holderIn(held.error.path!, (each) => group.paths.includes(each))!, path);
      if (copy) this.say(copy);
    }
  }

  /** Whether it, or the registry it answers to, holds paths that hold one value. */
  private get links(): boolean {
    return this.alike.size > 0 || this.parent?.errors.links === true;
  }

  /** The paths that hold the value `path` holds, here or in the registry it answers to. */
  private alikeAt(path: string): Alike | undefined {
    return this.alike.get(path) ?? this.parent?.errors.alikeAt(path);
  }

  /** What `held`, at `index`, is said at each other path that holds the value it is about. */
  private mirrored(index: number, held: Held): void {
    const path = held.error.path!;
    const at = holderIn(path, (each) => this.alikeAt(each) !== undefined);
    if (at === undefined) return;
    const group = this.alikeAt(at)!;
    if (this.alike.get(at) === group) group.said.push([index, held]);
    for (const other of group.paths) {
      const copy = other === at ? undefined : rerooted(held.error, at, other);
      if (copy) this.say(copy);
    }
  }

  /** Whether the fault `identity` names is said here, or by the registry this one answers to. */
  holds(identity: string): boolean {
    return this.faults.has(identity) || this.parent?.errors.holds(identity) === true;
  }

  private holdsKind(kind: string): boolean {
    return (this.kinds.get(kind)?.length ?? 0) > 0 || this.parent?.errors.holdsKind(kind) === true;
  }

  /** Whether `definition` said a fault of `kind` of its own, here or in the registry this one answers to. */
  private saidByDefinition(kind: string, definition: string): boolean {
    return (
      this.kinds.get(kind)?.some((index) => {
        const path = this.held[index]!.error.path;
        return path !== undefined && inDefinition(path, definition);
      }) === true || this.parent?.errors.saidByDefinition(kind, definition) === true
    );
  }

  /** What it has said, in the order it said it. */
  get list(): readonly TreadleError[] {
    return this.since(0);
  }

  /** How many errors it has said: a mark to take back to. */
  get length(): number {
    return this.held.length;
  }

  /** What it said from `mark` on, but a claim's echo of a fault the definition says of its own. */
  since(mark: number): TreadleError[] {
    return this.held
      .slice(mark)
      .flatMap(({ error, kind, of }) => (of !== undefined && this.saidByDefinition(kind, of) ? [] : [error]));
  }

  /** What it said from `mark` on, taken back: said no more, and given to the caller to keep or drop. */
  rollback(mark: number): TreadleError[] {
    const taken = this.held.splice(mark);
    for (const { identity, kind } of taken) {
      this.faults.delete(identity);
      this.kinds.get(kind)!.pop();
    }
    return taken.map(({ error }) => error);
  }

  /** What `body` gives, and what it said, taken back; taken back too where `body` throws. */
  taken<T>(body: () => T): { value: T; said: TreadleError[] } {
    const mark = this.length;
    try {
      const value = body();
      return { value, said: this.rollback(mark) };
    } catch (thrown) {
      this.rollback(mark);
      throw thrown;
    }
  }
}

const WHAT_IS_WRONG = new WeakMap<TreadleError, string>();

/** `error`, whose message begins with `wrong`, what is wrong, apart from what it says of it after. */
export function withWhatIsWrong(error: TreadleError, wrong: string): TreadleError {
  WHAT_IS_WRONG.set(error, wrong);
  return error;
}

/** What an error says is wrong, without what it says of it after. */
export const whatIsWrong = (error: TreadleError): string => WHAT_IS_WRONG.get(error) ?? error.message;

/** `notes` an error at `span` carries: those written in a fragment, at a place other than its own (SPEC §12.2). */
export function notesBeside(span: Span, notes: readonly RelatedNote[] = []): { related?: RelatedNote[] } {
  const kept = notes.filter(
    (note) =>
      writtenInFragment(note.span) &&
      (note.span.fragmentIndex !== span.fragmentIndex || note.span.start !== span.start),
  );
  return kept.length ? { related: kept } : {};
}
