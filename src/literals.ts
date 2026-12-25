import { type Expr, type ExprOf, TAGS } from "./ast.ts";
import { ownEntry } from "./collections.ts";
import { COLOR_HINT } from "./colors.ts";
import type { Evaluator } from "./evaluator.ts";
import { type Binding, LIST_TAIL, type Path, pathTo, writtenOperand } from "./fields.ts";
import { reasonOf } from "./host-functions.ts";
import { holdsInstant, INSTANT_RANGE_TEXT, instantValue, parseInstant } from "./instants.ts";
import { clipped, listed, quoted, taggedText, withArticle } from "./message-text.ts";
import { floatValue, integerValue, numberValueOf } from "./numbers.ts";
import { ShortCircuit } from "./operators.ts";
import { PatternError, tryCompilePattern } from "./pattern.ts";
import { itemPlace, type Place } from "./place.ts";
import { definitionReferenced, readAsClaim, type Scope } from "./scope.ts";
import { patternRefusalAt } from "./syntax.ts";
import { canonicalText, taggedValue } from "./tags.ts";
import { singleUnitName, unitTerms } from "./unit-text.ts";
import { unknownUnit } from "./units.ts";
import { BOTTOM, isKeyed, roleOf, type Syntax, type Value, type ValueOf } from "./value.ts";
import { readerNumberText, valueText } from "./value-text.ts";

/** Literals: numbers, quantities, strings, tagged literals and lists (SPEC §5, §6.2, §7.4, §8). */
export class Literals {
  constructor(private readonly evaluator: Evaluator) {}

  number(number: ExprOf<"number">): Value {
    return this.evaluator.withinBudgetsOf(number, () => this.numberOf(number));
  }

  /** A number literal's value, or a quantity literal's number, its digits sized before it is built (SPEC §11). */
  private numberOf(literal: ExprOf<"number" | "quantity">): Value {
    const { arithmetic, budget } = this.evaluator;
    if (literal.integer === undefined) return arithmetic.withinLimits(floatValue(literal.value), literal.span);
    if (!budget.allowsLiteralDigits(literal.integer.significantDigits)) return BOTTOM;
    return arithmetic.withinLimits(integerValue(BigInt(literal.integer.text)), literal.span);
  }

  quantity(quantity: ExprOf<"quantity">): Value {
    return this.evaluator.withinBudgetsOf(quantity, () => this.quantityOf(quantity));
  }

  private quantityOf(quantity: ExprOf<"quantity">): Value {
    const evaluator = this.evaluator;
    const parts = unitTerms(quantity);
    for (const [at, part] of parts.entries()) {
      const unit = evaluator.units.unitOf(part.name, quantity.span);
      if (unit?.kind === "bottom") return unit;
      if (unit) continue;
      const literal = clipped(evaluator.sourceOf(quantity) ?? `${quantity.value}${quantity.unit}`);
      const slash = literal.indexOf("/");
      const glued = part.power < 0 && at === parts.findIndex((term) => term.power < 0) && slash > 0;
      const { wrong, hint } = unknownUnit(part.name);
      if (!glued) return evaluator.fail("unknown-unit", `${wrong}${hint}`, quantity.span);
      const divided = `${literal.slice(0, slash)} / ${literal.slice(slash + 1)}`;
      const message = `${wrong}, so ${quoted(literal)} has no unit — to divide, write ${quoted(divided)}`;
      return evaluator.fail("unknown-unit", message, quantity.span);
    }
    const pointOrLevel = parts
      .map((part) => ({ part, unit: ownEntry(evaluator.declarations.units, part.name) }))
      .find(({ unit }) => unit !== undefined && unit.kind !== "linear");
    if (pointOrLevel && singleUnitName(parts) === undefined) {
      const what = pointOrLevel.unit?.kind === "offset" ? "points" : "levels";
      return evaluator.fail(
        "unit-mismatch",
        `${quoted(quantity.unit)} puts ${quoted(pointOrLevel.part.name)}, a unit of ${what}, in a compound unit`,
        quantity.span,
      );
    }
    const number = this.numberOf(quantity);
    return number.kind === "number"
      ? evaluator.arithmetic.quantities.product(number, [], parts, quantity.span)
      : number;
  }

  interpolation(interpolation: ExprOf<"interpolation">, scope: Scope): Value {
    const evaluator = this.evaluator;
    let text = "";
    for (const part of interpolation.parts) {
      let piece: string;
      if (typeof part === "string") {
        piece = part;
      } else {
        const operand = evaluator.operators.readOperand(part, interpolation, scope);
        if (operand instanceof ShortCircuit) return operand.result;
        const written = interpolatedText(operand);
        if (written === undefined) {
          return evaluator.fail(
            "type-mismatch",
            `interpolation writes numbers, quantities, strings, booleans and keys, not ${valueText(operand)}`,
            part.span,
          );
        }
        piece = written;
      }
      if (!evaluator.budget.allowsString(text.length + piece.length)) return BOTTOM;
      text += piece;
    }
    return { kind: "string", value: text };
  }

  tagged(tagged: ExprOf<"tagged">, scope: Scope): Value {
    const evaluator = this.evaluator;
    const hostTags = evaluator.declarations.tags;
    if (!TAGS.includes(tagged.tag) && !Object.hasOwn(hostTags, tagged.tag)) {
      // An unknown tag is ⊥ before its payload is read, at load whatever the payload waits for (SPEC §8.1, §10.4).
      return evaluator.fail(
        "unknown-tag",
        `${quoted(tagged.tag)} names no tag — the tags are ${listed(
          [...TAGS, ...Object.keys(hostTags)].map((tag) => `\`${tag}\``),
          { last: " and " },
        )}`,
        tagged.span,
      );
    }
    const payload = evaluator.evaluate(tagged.payload, scope);
    if (payload.kind === "bottom") return BOTTOM;
    // A payload read from what a shape leaves open has no value there, and is no error (SPEC §3.5, §8.1).
    if (payload.kind === "awaiting") return payload;
    if (evaluator.formulas.waits(payload)) return evaluator.formulas.of(tagged, scope);
    if (payload.kind !== "string") {
      return evaluator.fail(
        "type-mismatch",
        `${withArticle(`${tagged.tag}\`…\``)} payload must be a string, not ${valueText(payload)}`,
        tagged.span,
      );
    }
    const source = payload.value;
    if (tagged.tag === "pattern") {
      const pattern = evaluator.withinBudgetsOf(tagged, () => tryCompilePattern(source, evaluator.budget.budgets));
      if (pattern instanceof PatternError) {
        return evaluator.fail(
          pattern.code,
          pattern.message,
          patternRefusalAt(tagged, evaluator.sourceOf(tagged.payload), pattern),
        );
      }
      return { kind: "pattern", pattern };
    }
    if (tagged.tag !== "instant") return this.heldByText(tagged, source);
    const read = parseInstant(source);
    if ("why" in read) return evaluator.fail("instant-syntax", read.why, tagged.span);
    if (!holdsInstant(read.ms)) {
      return evaluator.fail(
        "out-of-range",
        `${clipped(`instant\`${source}\``)} is past the instants treadle holds, ${INSTANT_RANGE_TEXT}`,
        tagged.span,
      );
    }
    return instantValue(read.ms);
  }

  /** A colour, or a value of a host's tag, read from its payload: ⊥ where the payload is none of the tag's, or its parser cannot answer (SPEC §8.1, §8.4). */
  private heldByText(tagged: ExprOf<"tagged">, source: string): Value {
    const { tag, span } = tagged;
    const evaluator = this.evaluator;
    const written = taggedText(tag, source);
    let text: unknown;
    try {
      text = canonicalText(tag, source, evaluator.declarations.tags);
    } catch (thrown) {
      const why = reasonOf(thrown);
      return evaluator.fail("host-failure", `the host could not read ${written}${why ? ` — ${why}` : ""}`, span);
    }
    if (typeof text === "string") return taggedValue(tag, text);
    if (tag === "color") return evaluator.fail("color-syntax", `${written} is not a colour — ${COLOR_HINT}`, span);
    if (text === undefined || text === null) {
      return evaluator.fail("tag-syntax", `${written} is no payload of the host's tag ${quoted(tag)}`, span);
    }
    return evaluator.fail("host-failure", `the host's tag ${quoted(tag)} gives no text for ${written}`, span);
  }

  list(list: ExprOf<"list">, scope: Scope, place: Place | undefined): Value {
    const evaluator = this.evaluator;
    const { shape, path } = evaluator.reading;
    const vocabulary = shape !== undefined;
    if (list.tail && list.tail.kind !== "error" && !vocabulary) {
      evaluator.fail("vocabulary-in-claim", "a claim holds no list tail — write it in a definition", list.tail.span);
    }
    const written = evaluator.syntax(shape);
    const items: Value[] = [];
    const add = (item: Expr, within = scope): void => {
      const index = items.length;
      items.push(this.lazyItem(item, pathTo(path, index), within, written, place && itemPlace(place, index)));
    };
    // Each item is its own place, read when asked for: one that is ⊥ leaves the list a list (SPEC §7.4, §12.2).
    for (const item of list.items) {
      if (item.kind === "error") return BOTTOM;
      if (item.kind !== "each") {
        add(item);
        continue;
      }
      const stopped = evaluator.comprehensions.eachGives(item, scope, (frame) => add(item.body, frame));
      if (stopped) {
        return evaluator.formulas.waits(stopped.result) ? evaluator.formulas.of(list, scope) : stopped.result;
      }
    }
    if (list.tail?.kind === "error") return BOTTOM;
    const lazyTail =
      list.tail && vocabulary ? this.lazyItem(list.tail, pathTo(path, LIST_TAIL), scope, written) : undefined;
    // A shape's tail is read with its list, where it reads nothing still being built (SPEC §3.2).
    const tail = lazyTail && (evaluator.thunks.guarded(() => lazyTail.get()) ?? lazyTail);
    if (tail && evaluator.formulas.waits(tail)) return evaluator.formulas.of(list, scope);
    return { kind: "list", items, ...(tail ? { tail } : {}), at: evaluator.placed(list.span) };
  }

  /** A list's item, read when first asked for, as written where it is (SPEC §7.4). */
  private lazyItem(expression: Expr, path: Path, within: Scope, written: Syntax, place?: Place): ValueOf<"deferred"> {
    const evaluator = this.evaluator;
    const own = { expr: expression, scope: within, span: evaluator.placed(expression.span) };
    const item: Binding = {
      state: "pending",
      ...own,
      chain: [writtenOperand(own, path)],
      path,
      compute: () => {
        // An item a read selects is named where the read lands; one read with its list, at its index (SPEC §3.5).
        const at = evaluator.reading.landing ?? path;
        return evaluator.within({ ...evaluator.textOf(written), path: at, landing: undefined }, () => {
          const read = evaluator.evaluate(expression, within, { place });
          const value =
            roleOf(read) === "vocabulary" && readAsClaim(within, written.shape)
              ? evaluator.fold.claimed(read, { place, at: expression.span })
              : read;
          return isKeyed(value) && value.generators
            ? evaluator.comprehensions.generateIn(value, { spanFor: (s) => s, path: at })
            : value;
        });
      },
    };
    return {
      kind: "deferred",
      get: () => evaluator.thunks.force(item),
      item,
      definition: () => definitionReferenced(expression, within),
    };
  }
}

function interpolatedText(value: Value): string | undefined {
  switch (value.kind) {
    case "number":
      return readerNumberText(value);
    case "quantity":
      return `${readerNumberText(numberValueOf(value))}${value.unit}`;
    case "boolean":
      return String(value.value);
    case "string":
      return value.value;
    case "key":
      return value.key;
    default:
      return undefined;
  }
}
