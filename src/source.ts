import type { Document } from "./ast.ts";

/** Where a text is written: from `start` to `end` in a fragment's source, in UTF-16 units, and its line and column. */
export interface Span {
  readonly start: number;
  readonly end: number;
  /** From 1, as `column` is; 0 for an error that has no place (SPEC §12.2). */
  readonly line: number;
  readonly column: number;
  /** The name of the fragment the span is in, when it has one: an imported fragment's with its bundle's, `B:main` (SPEC §2.8). */
  readonly fragment?: string;
  /** The fragment's place in the load, an index into `Evaluation.fragments`: a label for a fragment with no name. */
  readonly fragmentIndex?: number;
}

/** A span's `fragmentIndex` in a fragment of another load, whose value was handed over: none of this load's. */
export const HOST_FRAGMENT_INDEX = -1;

/** Spans no fragment wrote, which a load leaves outside every fragment. */
const UNWRITTEN = new WeakSet<Span>();

/** The start of a text no fragment wrote: a host's value, or a fragment as a whole. */
export function sourceStart(): Span {
  const span = { start: 0, end: 0, line: 1, column: 1 };
  UNWRITTEN.add(span);
  return span;
}

/** The span of an error that has no place: a budget exhausted by evaluation, or a bundle's missing `@schema` (SPEC §12.2). */
export function noPlace(): Span {
  const span = { start: 0, end: 0, line: 0, column: 0 };
  UNWRITTEN.add(span);
  return span;
}

export const isPlaced = (span: Span): boolean => span.line > 0;

/** Whether a fragment of the load wrote the span. */
export const writtenInFragment = (span: Span): boolean =>
  isPlaced(span) && !UNWRITTEN.has(span) && span.fragmentIndex !== undefined && span.fragmentIndex >= 0;

/** What tells one written place from another: its fragment, and where in it it begins and ends. */
export const spanKey = ({ fragmentIndex, start, end }: Span): string => `${fragmentIndex}:${start}:${end}`;

/** Whether two spans are one written place. */
export const sameSpan = (span: Span, other: Span): boolean =>
  span.fragmentIndex === other.fragmentIndex && span.start === other.start && span.end === other.end;

/** `fragment:line:column`, or `line:column` in a text with no name. */
export const placeText = ({ fragment, line, column }: Span): string =>
  `${fragment === undefined ? "" : `${fragment}:`}${line}:${column}`;

/** Where a name written after a one-character sigil begins: `a` in `#a`, `theme` in `~theme`. */
export const pastSigil = (span: Span): Span => ({ ...span, start: span.start + 1, column: span.column + 1 });

/** From where `first` begins through where `last` ends: an operation's span, from its first operand through its last. */
export const through = (first: Span, last: Span): Span => ({ ...first, end: last.end });

/** The span in a fragment of a load. */
export function inFragment(span: Span, fragmentIndex: number, fragment: string | undefined): Span {
  const { start, end, line, column } = span;
  return fragment === undefined
    ? { start, end, line, column, fragmentIndex }
    : { start, end, line, column, fragmentIndex, fragment };
}

/** A parse tree's span, in the fragment its tree was read as; one already placed, or that no fragment wrote, as it is. */
export function placedIn(span: Span, fragmentIndex: number, fragment: string | undefined): Span {
  return span.fragmentIndex !== undefined || UNWRITTEN.has(span) ? span : inFragment(span, fragmentIndex, fragment);
}

/** One source text of a bundle. Its name orders it and may select facet keys (`locale/es`, SPEC §2.7). */
export type Fragment = {
  readonly name?: string;
  /** The file it was read from, which orders two fragments of one name (SPEC §2.7). */
  readonly path?: string;
} & ({ readonly source: string } | { readonly document: Document });
