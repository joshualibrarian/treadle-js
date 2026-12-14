import {
  type ErrorCode,
  notesBeside,
  type RelatedNote,
  type Term,
  type TreadleError,
  withFault,
  withWhatIsWrong,
} from "./errors.ts";
import type { Path } from "./fields.ts";
import type { Meet } from "./meet.ts";
import { noPlace, type Span } from "./source.ts";
import { isShapeTerm, notedAt, stamped, statesData, type Value } from "./value.ts";
import { pathPrefix, pathText, valueText } from "./value-text.ts";

/** What a meet's error is about: the method's two operands, and its note on the side not judged (SPEC §12.2). */
export interface Clash {
  first: Value;
  second: Value;
  /** `second` is a value `first` constrains, and is the one judged; else the claim's side is, or the later. */
  valueJudged?: boolean;
  /** The other side's note, or the note its role takes. */
  note: string | ((other: Value) => string);
  /** The note the judged side's role takes; "the value" where none is given. */
  judgedNote?: (judged: Value) => string;
  /** Whether the judged side is noted; the shapes arms are composed with are not, as the arms are noted already (SPEC §12.2). */
  valueNoted?: boolean;
  /** Notes beyond the other side's. */
  more?: readonly RelatedNote[];
  /** Where the judged value is written, where it is no one written value: what an arm refuses of it. */
  refusedAt?: Span;
}

/** @internal The operand bringing a meet's later value, and whether it meets the earlier one between fragments. */
export interface Later {
  span: Span;
  betweenFragments?: boolean;
}

/** Whether `inner` begins inside `outer`, both written in one fragment of the load. */
export function within(inner: Span | undefined, outer: Span | undefined): inner is Span {
  return (
    inner !== undefined &&
    outer !== undefined &&
    inner.fragmentIndex !== undefined &&
    inner.fragmentIndex === outer.fragmentIndex &&
    inner.start >= outer.start &&
    inner.start < Math.max(outer.end, outer.start + 1)
  );
}

/** An error of `meet` about the field at `path`: what is wrong, then `more`, placed and noted as `clash` says, each told the value said at and where. */
export function worded(
  meet: Meet,
  code: ErrorCode,
  path: Path,
  message: (said: Value | undefined) => string,
  clash?: Clash,
  more?: (said: Value | undefined, at: Span) => string,
): TreadleError {
  const { span, related, said } = placeOf(meet, clash);
  const wrong = `${pathPrefix(path)}${message(said)}`;
  const error = {
    code,
    path: pathText(meet.about ?? path, { whole: true }),
    message: `${wrong}${more?.(said, span) ?? ""}`,
    span,
    ...notesBeside(span, related),
  };
  return withWhatIsWrong(withFault(error, clash ? { terms: [termOf(clash.first), termOf(clash.second)] } : {}), wrong);
}

/** `value` as a term of a fault about it: where it is written, and what it is (SPEC §12.2). */
export function termOf(value: Value): Term {
  const at = notedAt(value);
  return { ...(at ? { at } : {}), value: valueText(value) };
}

/** What an error about `clash` judges: a value a constraint refuses, else the claim's side, else the later. */
export function judgedOf(meet: Meet, clash: Clash): Value {
  if (clash.valueJudged) return clash.second;
  const [left, right] = meet.swapped ? [clash.second, clash.first] : [clash.first, clash.second];
  return claimsOf(meet, left, right) ?? right;
}

/** Of `first` and `second`, the one a claim contributed where it meets a shape's: the one a claim wrote, by itself or in a meet, else the one no shape term is; none for both or neither. */
export function claimsOf(meet: Meet, first: Value, second: Value): Value | undefined {
  const firstWritten = claimWrote(meet, notedAt(first));
  if (firstWritten !== claimWrote(meet, notedAt(second))) return firstWritten ? first : second;
  const firstStates = statesData(first);
  if (firstStates !== statesData(second)) return firstStates ? first : second;
  return undefined;
}

/** Of a clash's two values, the one a claim wrote where a shape gave the other. */
function claimAgainstShape(meet: Meet, clash: Clash): Value | undefined {
  const claim = claimsOf(meet, clash.first, clash.second);
  const other = claim === clash.first ? clash.second : clash.first;
  return claim !== undefined && givenByShape(meet, other) ? claim : undefined;
}

/** Whether a shape gave `value`: it is a shape term no facet stamped, or is written where no claim wrote. */
const givenByShape = (meet: Meet, value: Value): boolean =>
  (isShapeTerm(value) && !stamped(value)) || (value.at !== undefined && !claimWrote(meet, value.at));

/** Whether the host built `value`: data no fragment wrote, nor any meet of what one wrote. */
const builtByHost = (value: Value): boolean => value.at === undefined && value.metAt === undefined && statesData(value);

/** Whether `at` lies in what a claim contributed: a chain's claims' operands, or a fragment's claim. */
function claimWrote(meet: Meet, at: Span | undefined): at is Span {
  return meet.claimSpans?.some((claimSpan) => within(at, claimSpan)) === true;
}

/** At the operand bringing what is judged, or at it; a claim's constraint that refuses a shape's value, at it. */
function placeOf(meet: Meet, clash?: Clash): { span: Span; related: RelatedNote[]; said?: Value } {
  if (!clash) return { span: meet.span, related: [] };
  const later = meet.later;
  const right = meet.swapped ? clash.first : clash.second;
  // Between fragments, a claim and a shape disagree at the claim's contribution; two claims or two shapes at the later.
  const claim = later?.betweenFragments && !meet.betweenShapes ? claimAgainstShape(meet, clash) : undefined;
  const judged = later?.betweenFragments && !claim && !clash.valueJudged ? right : judgedOf(meet, clash);
  const other = judged === clash.first ? clash.second : clash.first;
  const atConstraint = clash.valueJudged === true && claimsOf(meet, clash.first, clash.second) === clash.first;
  const [said, beside] = atConstraint ? [other, judged] : [judged, other];
  const operand = said === right ? later?.span : meet.earlier;
  // A value a meet made is written where the meet is (SPEC §12.2).
  const saidAt = meet.notedAt(said);
  let span: Span;
  if (later?.betweenFragments) {
    // What a shape refuses of a value several fragments wrote is said where it is first written (SPEC §12.2).
    const refusedElsewhere = clash.refusedAt && clash.refusedAt.fragmentIndex !== saidAt?.fragmentIndex;
    const written = refusedElsewhere ? clash.refusedAt : (saidAt ?? clash.refusedAt);
    if (claim === said) span = claimWrote(meet, written) ? written : (operand ?? later.span);
    else span = [meet.writtenAt(said), meet.writtenAt(beside)].find((at) => within(at, later.span)) ?? later.span;
  } else if (meet.byHost) {
    // A host's meet is written nowhere: it says what it finds where the value judged was written, and nowhere beside what the host built (SPEC §12.6).
    const saidWritten = meet.writtenAt(said);
    span = saidWritten !== undefined && !builtByHost(beside) ? saidWritten : noPlace();
  } else if (operand) {
    span = within(saidAt, operand) ? saidAt : operand;
  } else {
    span = [saidAt, meet.notedAt(beside)].find((at) => within(at, meet.span)) ?? meet.span;
  }
  const related: RelatedNote[] = [];
  const judgedAt = meet.writtenAt(judged);
  if (judgedAt && clash.valueNoted !== false) {
    related.push({ message: clash.judgedNote?.(judged) ?? "the value", span: judgedAt });
  }
  // A disjunction a meet narrowed or composed is noted at the arms it came from (SPEC §12.2).
  const otherAt = meet.notedAt(other);
  if (otherAt) {
    related.push({ message: typeof clash.note === "string" ? clash.note : clash.note(other), span: otherAt });
  }
  return { span, related: [...related, ...(clash.more ?? [])], said };
}
