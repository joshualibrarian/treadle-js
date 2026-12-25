import {
  type Document,
  type Entry,
  type Expr,
  type ExprOf,
  type Field,
  isAnnotationEntry,
  isContainerLiteral,
  isDirective,
  isGenerator,
  isShapeOnly,
  ungrouped,
} from "./ast.ts";
import type { Budget, Budgets } from "./budgets.ts";
import { foldName } from "./characters.ts";
import { getOrCreate } from "./collections.ts";
import type { Declarations, FacetDeclaration } from "./declarations.ts";
import type { ErrorCode, RelatedNote } from "./errors.ts";
import { declarationStep, type Path } from "./fields.ts";
import { listed, quoted, stringText } from "./message-text.ts";
import { Pattern, PatternError, tryCompilePattern } from "./pattern.ts";
import { inFragment, noPlace, type Span, sourceStart } from "./source.ts";
import { describedExpr, mapExpressions, mapInner, meetOperands } from "./syntax.ts";
import type { KeyPredicate } from "./value.ts";

export const noAxisMessage = (name: string): string => `no fragment declares ${quoted(`~${name}`)}`;

/** Each declared facet's pattern, compiled once: a load's declarations are its own (SPEC §6.3). */
const FACET_PATTERNS = new WeakMap<FacetDeclaration, Pattern | PatternError>();

/** A facet the document declares by its pattern, compiled where it is written. */
export function facetOfPattern(pattern: Pattern): FacetDeclaration {
  const declared = { pattern: pattern.source };
  FACET_PATTERNS.set(declared, pattern);
  return declared;
}

/** A facet's pattern: the document's as its literal compiled it, the host's compiled within `budgets` on first need. */
function facetPattern(declared: FacetDeclaration, budgets: Budgets): Pattern | PatternError | undefined {
  const source = declared.pattern;
  return source === undefined
    ? undefined
    : getOrCreate(FACET_PATTERNS, declared, () => tryCompilePattern(source, budgets));
}

/** Whether a facet has `key`: one it lists, or one its pattern matches; a pattern that does not compile is said apart (SPEC §6.3). */
export function facetHasKey(declared: FacetDeclaration, key: string, budget: Budget): boolean {
  if (declared.keys) return declared.keys.includes(key);
  const pattern = facetPattern(declared, budget.budgets);
  return !(pattern instanceof Pattern) || pattern.test(key, budget) === true;
}

/** `(~f)`: a key rule's test that passes the facet's keys, those it lists or those its pattern matches (SPEC §6.3). */
export function facetKeys(facet: string, declared: FacetDeclaration, budget: Budget): KeyPredicate {
  if (declared.keys) return { kind: "facet", facet, keys: declared.keys };
  const pattern = facetPattern(declared, budget.budgets);
  return { kind: "facet", facet, ...(pattern instanceof Pattern ? { pattern } : {}) };
}

interface Reporter {
  readonly declarations: Pick<Declarations, "facets">;
  readonly budget: Budget;
  readonly axes: { isMeasure(name: string): boolean; readonly declaredAt: ReadonlyMap<string, Span> };
  fail(code: ErrorCode, message: string, span: Span, related?: readonly RelatedNote[]): unknown;
  within<T>(where: { path: Path }, body: () => T): T;
}

interface Facet {
  declared: FacetDeclaration;
  span?: Span;
}

/** A key a fragment selects of a facet, which its stamp marks what it writes with, and the keys the facet lists, where it does. */
export interface FacetStamp {
  readonly facet: string;
  readonly key: string;
  readonly order?: readonly string[];
}

/** Which facet keys each fragment selects (SPEC §6.3): by `~facet: "key"`, or by its directory, `locale/es`. */
export class FacetSelector {
  private readonly facets = new Map<string, Facet>();

  constructor(private readonly reporter: Reporter) {
    for (const [name, declared] of Object.entries(reporter.declarations.facets)) {
      const span = reporter.axes.declaredAt.get(name);
      this.reportUncompiled(name, declared);
      this.facets.set(name, { declared, ...(span ? { span } : {}) });
    }
  }

  /** The stamps in the facets' declared order, outermost first. */
  stampsSelectedBy(document: Document, name: string | undefined, fragmentIndex: number): FacetStamp[] {
    const selected = this.selectionsWritten(document);
    if (name !== undefined) this.selectByDirectory(document, name, fragmentIndex, selected);
    return [...this.facets].flatMap(([facet, { declared }]) => {
      const key = selected.get(facet);
      return key === undefined ? [] : [{ facet, key, ...(declared.keys ? { order: declared.keys } : {}) }];
    });
  }

  /** A facet's pattern, which only a host declares unchecked: one it cannot compile is said of the facet. */
  private reportUncompiled(facet: string, declared: FacetDeclaration): void {
    const pattern = facetPattern(declared, this.reporter.budget.budgets);
    if (pattern instanceof PatternError) this.refuse(facet, pattern.code, `~${facet}: ${pattern.message}`, noPlace());
  }

  private selectionsWritten(document: Document): Map<string, string> {
    const selected = new Map<string, string>();
    const selections = new Map<string, Span>();
    for (const entry of document.entries) {
      if (entry.kind !== "axis" || !entry.selection) continue;
      const key = foldName(entry.key);
      if (!this.facets.has(entry.name)) {
        const message = this.reporter.axes.isMeasure(entry.name)
          ? `${quoted(`~${entry.name}`)} is a measure, and has no keys to select`
          : noAxisMessage(entry.name);
        this.refuse(entry.name, "unknown-axis", message, entry.span);
      } else if (this.admits(entry.name, key, entry.span)) {
        const earlier = selected.get(entry.name);
        if (earlier === undefined) {
          selected.set(entry.name, key);
          selections.set(entry.name, entry.span);
        } else {
          this.refuse(
            entry.name,
            "conflicting-stamp",
            `this fragment already selects ${quoted(`~${entry.name}: ${stringText(earlier)}`)} — select each facet once`,
            entry.span,
            [{ message: "the other selection", span: selections.get(entry.name)! }],
          );
        }
      }
    }
    return selected;
  }

  private selectByDirectory(
    document: Document,
    name: string,
    fragmentIndex: number,
    selected: Map<string, string>,
  ): void {
    const normalized = name.normalize("NFC");
    const cut = normalized.lastIndexOf("/");
    const facet = normalized.slice(0, Math.max(cut, 0));
    if (cut < 0 || !this.facets.has(facet)) return;
    const key = foldName(normalized.slice(cut + 1));
    // A directory selects its key as a written selection does: a key the facet has not is no selection (SPEC §2.7, §6.3).
    if (!this.admits(facet, key, inFragment(sourceStart(), fragmentIndex, name))) return;
    const written = selected.get(facet);
    if (written === undefined) {
      selected.set(facet, key);
    } else if (written !== key) {
      const selection = document.entries.find((e) => e.kind === "axis" && e.selection && e.name === facet)!;
      this.refuse(
        facet,
        "conflicting-stamp",
        `${quoted(`~${facet}: ${stringText(written)}`)} disagrees with the fragment's directory, ${quoted(normalized)} — make them agree`,
        selection.span,
      );
    }
  }

  private admits(facetName: string, key: string, span: Span): boolean {
    const facet = this.facets.get(facetName)!;
    if (facetHasKey(facet.declared, key, this.reporter.budget)) return true;
    const keys = facet.declared.keys;
    const tail = keys ? ` — its keys are ${listed(keys.map((key) => stringText(key)))}` : "";
    this.refuse(
      facetName,
      "unknown-axis",
      `${quoted(`~${facetName}`)} has no key ${stringText(key)}${tail}`,
      span,
      facet.span ? [{ message: "the facet", span: facet.span }] : undefined,
    );
    return false;
  }

  /** What is wrong with a selection of `facet`, or its declaration, said of the axis (SPEC §6.3, §12.2). */
  private refuse(facet: string, code: ErrorCode, message: string, span: Span, related?: readonly RelatedNote[]): void {
    this.reporter.within({ path: [declarationStep("~", facet)] }, () =>
      this.reporter.fail(code, message, span, related),
    );
  }
}

/** What a facet's stamp marks, each with its stamp: the structs it made, and the definitions described claims are written against (SPEC §3.3, §6.3). */
const STAMPED = new WeakMap<Expr, FacetStamp>();

const WRAPPED = new WeakMap<object, Map<string, object>>();

/** `wrap(written, stamps)`, made once for each text and stamps alike: every load reads a faceted fragment's text as one. */
export function stamped<T extends object>(
  written: T,
  stamps: readonly FacetStamp[],
  wrap: (written: T, stamps: readonly FacetStamp[]) => T,
): T {
  const wrapped = getOrCreate(WRAPPED, written, () => new Map<string, object>());
  return getOrCreate(wrapped, JSON.stringify(stamps), () => wrap(written, stamps)) as T;
}

/** A faceted fragment's claim, its values moved under the keys it selects: `x: 1` in `locale/es` is `x: { es: 1 }`. */
export function wrapClaims(entry: Entry, stamps: readonly FacetStamp[]): Entry {
  if (isDirective(entry) || isShapeOnly(entry)) return entry;
  if (isGenerator(entry)) {
    return { ...entry, body: { ...entry.body, entries: entry.body.entries.map((f) => wrapClaims(f, stamps)) } };
  }
  // A malformed entry writes ⊥, and a definition does not translate, nor what a `#reference` gives: none is stamped (SPEC §6.3, §12.2).
  const definition = entry.kind === "field" && entry.definition;
  if (entry.malformed || entry.value.kind === "error" || definition || namesOnlyDefinitions(entry.value)) {
    return entry;
  }
  const written = ungrouped(entry.value);
  if (isContainerLiteral(written)) {
    return { ...entry, value: { ...written, entries: written.entries.map((f) => wrapClaims(f, stamps)) } };
  }
  if (isLiteralMeetingDefinitions(entry.value)) {
    return { ...entry, value: describedClaim(wrapLiteralsIn(entry.value, stamps), stamps) };
  }
  // What braces beside a value say of the field is stamped as the value is: each annotation's value under the keys (SPEC §4.4, §6.3).
  const { rest, annotations } = describedExpr(entry.value);
  if (annotations.length && rest && !isContainerLiteral(rest)) {
    const stampedRest = wrapClaims({ ...entry, value: rest }, stamps);
    if (stampedRest.kind !== "field" || stampedRest.value === rest) return entry;
    const braces = annotations.map((brace) => wrapAnnotations(brace, stamps));
    const operands = [stampedRest.value, ...braces];
    return { ...entry, edit: stampedRest.edit, value: { kind: "meet", operands, span: entry.value.span } };
  }
  let value: Expr = entry.value;
  let edit = entry.edit;
  for (const stamp of [...stamps].reverse()) {
    const inner: Field = {
      kind: "field",
      name: stamp.key,
      definition: false,
      annotation: false,
      edit,
      value,
      keySpan: entry.value.span,
      // The edit is written at its own entry, as a stamp adds no step to it (SPEC §6.3, §9).
      span: edit ? entry.span : entry.value.span,
    };
    value = { kind: "struct", entries: [inner], span: entry.value.span };
    STAMPED.set(value, stamp);
    edit = undefined;
  }
  return { ...entry, edit: undefined, value };
}

/** A claim written against one definition and described, the fragment's text all the same: the definition marked with the innermost stamp (SPEC §6.3). */
function describedClaim(claim: ExprOf<"meet">, stamps: readonly FacetStamp[]): Expr {
  const { rest, annotations } = describedExpr(claim);
  const innermost = stamps.at(-1);
  if (!innermost || !annotations.length || rest?.kind !== "reference" || !rest.definition) return claim;
  const marked = { ...rest };
  STAMPED.set(marked, innermost);
  return { ...claim, operands: claim.operands.map((term) => (term === rest ? marked : term)) };
}

/** The stamp that marks `written`, where one does. */
export const stampOf = (written: Expr): FacetStamp | undefined => STAMPED.get(written);

/** `#A`, or `#A & #B`: definitions alone, which give every key alike (SPEC §6.3). */
const namesOnlyDefinitions = (expression: Expr): boolean => meetOperands(expression).every(namesADefinition);

const namesADefinition = (term: Expr): boolean => term.kind === "reference" && term.definition;

/** `#A & #B & { … }`: definitions met with at least one container literal. */
function isLiteralMeetingDefinitions(expression: Expr): boolean {
  const terms = meetOperands(expression);
  return (
    terms.length > 1 &&
    terms.some(isContainerLiteral) &&
    terms.every((t) => isContainerLiteral(t) || namesADefinition(t))
  );
}

/** A claim of definitions and literals as one chain, each literal's claims stamped. */
const wrapLiteralsIn = (claim: Expr, stamps: readonly FacetStamp[]): ExprOf<"meet"> => ({
  kind: "meet",
  operands: meetOperands(claim).map((term) =>
    isContainerLiteral(term) ? { ...term, entries: term.entries.map((f) => wrapClaims(f, stamps)) } : term,
  ),
  span: claim.span,
});

/** A faceted fragment's definition: each annotation's value under its selected keys, no declaration (SPEC §6.3). */
export function wrapAnnotations(expression: Expr, stamps: readonly FacetStamp[]): Expr {
  const wrapped = (held: Expr): Expr => wrapAnnotations(held, stamps);
  if (!isContainerLiteral(expression)) return mapInner(expression, wrapped);
  const entries = expression.entries.map((entry) =>
    isAnnotationEntry(entry) && !entry.optional ? wrapClaims(entry, stamps) : mapExpressions(entry, wrapped),
  );
  return entries.every((entry, index) => entry === expression.entries[index]) ? expression : { ...expression, entries };
}
