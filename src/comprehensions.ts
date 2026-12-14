import { markUndecided } from "./answers.ts";
import type { Expr } from "./ast.ts";
import { awaiting } from "./awaiting.ts";
import { getOrCreate } from "./collections.ts";
import type { Evaluator } from "./evaluator.ts";
import { type Binding, type FieldGenerator, type Path, pathOf, readyBinding, writtenSpans } from "./fields.ts";
import { grouped } from "./message-text.ts";
import { integerValue, isInteger } from "./numbers.ts";
import { instead, notABool, ShortCircuit } from "./operators.ts";
import { isInsideShape, type Scope, visibleFields } from "./scope.ts";
import type { Span } from "./source.ts";
import { BOTTOM, isKeyed, isOpen, type KeyedValue, type Value } from "./value.ts";
import { valueText } from "./value-text.ts";

/** A generator as it is written: `for k, v in source if guard`, or an `each`. */
interface WrittenGenerator {
  variables: readonly string[];
  source: Expr;
  guard?: Expr;
  span: Span;
}

/** How a generator is read: source and guard in `readIn`, body in `bodyIn`, named `iterator` in a message. */
interface Generating {
  readIn: Scope;
  bodyIn: Scope;
  iterator: string;
  /** What it gives must be known at load: fields it names, not a list's items (SPEC §10.4). */
  atLoad: boolean;
}

/** How a generator's source, guard or computed key is read. */
interface Reading {
  atLoad: boolean;
  /** What is read, as an error says it must be known at load. */
  what: string;
  iterating?: boolean;
  /** A condition, which refuses a container written in it by its kind, deciding none of its fields (SPEC §7.4). */
  condition?: boolean;
  /** Where an error says it must be known at load. */
  at?: Span;
}

/** Why `what`, which decides a container's fields at load, cannot read an oracle (SPEC §10.4). */
const mustBeKnownAtLoad = (what: string): string => `${what} must be known at load, and this one reads an oracle`;

/** What a container's generators could give: a field of any name a computed key may yield, or one they name. */
export type Gives = Pick<FieldGenerator, "mayGive" | "names">;

/** A container whose generators are deciding its fields, and the field holding it while they run. */
export interface Deciding extends Gives {
  fields: Map<string, Binding>;
  holder?: Binding;
  container?: KeyedValue;
}

/** Whether `arm` has fields still to decide where it is: what its generators give, or a claim's field that reads a name (SPEC §3.5). */
const decidesWhereItStands = (arm: Value): boolean =>
  isKeyed(arm) &&
  (arm.generators !== undefined ||
    (arm.role === "claim" &&
      [...arm.fields.values()].some((field) => field.readInContainer && field.value === undefined)));

/** `for`, `each`, and the containers whose generators are deciding their fields (SPEC §3.5, §7.2). */
export class Comprehensions {
  /** The containers whose generators are deciding their fields, innermost last. */
  private readonly decidingNow: Deciding[] = [];
  /** Each container's generators whose deciding closed a cycle: a name one could give is that cycle (SPEC §3.5). */
  private readonly undecidable = new WeakMap<Map<string, Binding>, Gives[]>();

  constructor(private readonly evaluator: Evaluator) {}

  /** What an `each` gives a list: `give` called in each round its guard admits; what stopped them, if anything. */
  eachGives(each: WrittenGenerator, scope: Scope, give: (frame: Scope) => void): ShortCircuit | undefined {
    return this.forEachRound(each, { readIn: scope, bodyIn: scope, iterator: "an `each`", atLoad: false }, give);
  }

  /** `give` called in each round of `generator` its guard admits, in order, once every guard is read; what stops one gives none (SPEC §7.2, §12.2). */
  forEachRound(generator: WrittenGenerator, how: Generating, give: (frame: Scope) => void): ShortCircuit | undefined {
    const { readIn, bodyIn, iterator, atLoad } = how;
    const reading = { atLoad, iterating: true, what: `${iterator}'s source` };
    const source = this.read(generator.source, readIn, reading);
    if (source instanceof ShortCircuit) return source;
    const rounds = this.elementsOf(
      this.evaluator.readPast(generator.source, source),
      this.evaluator.placed(generator.source.span),
      iterator,
      generator.source,
    );
    if (!rounds) return new ShortCircuit(BOTTOM);
    const admittedRounds: Scope[] = [];
    for (const [key, element] of rounds) {
      if (!this.evaluator.budget.spendStep()) return new ShortCircuit(BOTTOM);
      const frame = this.frame(generator.variables, key, element, bodyIn, generator.span);
      const guardScope = readIn === bodyIn ? frame : { fields: frame.fields, parent: readIn };
      const admitted = this.admits(generator.guard, guardScope, { atLoad });
      if (admitted instanceof ShortCircuit) return admitted;
      if (admitted) admittedRounds.push(frame);
    }
    for (const frame of admittedRounds) give(frame);
    return undefined;
  }

  /** Whether `guard`, read in `scope`, admits a round; none admits every round. */
  admits(guard: Expr | undefined, scope: Scope, { atLoad }: { atLoad: boolean }): boolean | ShortCircuit {
    if (!guard) return true;
    const condition = this.read(guard, scope, { atLoad, what: "a condition", condition: true });
    if (condition instanceof ShortCircuit) return condition;
    if (condition.kind === "boolean") return condition.value;
    return new ShortCircuit(this.evaluator.fail("type-mismatch", notABool(condition), guard.span));
  }

  /** A generator's source, guard or computed key, its default taken, or what settles what it decides (SPEC §3.5, §10.4). */
  read(
    expression: Expr,
    scope: Scope,
    { atLoad, what, iterating = false, condition = false, at = expression.span }: Reading,
  ): Value | ShortCircuit {
    const evaluator = this.evaluator;
    // What decides a container's entries is no value of its own, so what it says names no field; a claim it reads is judged for the container (SPEC §3.5).
    const value = evaluator.within({ path: [], decidingAt: evaluator.reading.path }, () =>
      condition
        ? evaluator.operators.operandOf(expression, scope)
        : evaluator.operand(expression, scope, { iterating }),
    );
    if (value.kind === "bottom") return new ShortCircuit(BOTTOM);
    if (!atLoad && isOpen(value) && isInsideShape(scope)) return new ShortCircuit(awaiting([expression, value]));
    if (this.isDeciding(value)) return new ShortCircuit(this.refuseWholeRead(expression.span));
    if (!evaluator.formulas.waits(value)) return value;
    if (!atLoad) return new ShortCircuit(value);
    return new ShortCircuit(evaluator.fail("type-mismatch", mustBeKnownAtLoad(what), at));
  }

  /** A list's (index, item), a container's (key, value), a range's (index, integer), as `iterator` iterates them; `written`, where the source is written. */
  elementsOf(source: Value, span: Span, iterator: string, written?: Expr): Iterable<[Value, Value]> | undefined {
    const evaluator = this.evaluator;
    if (written) evaluator.judgeHeldByNoField(source, written, span);
    switch (source.kind) {
      case "list":
        return (function* (): Generator<[Value, Value]> {
          for (const index of source.items.keys()) {
            const item = evaluator.contracts.listItem(source, index);
            // An item of a list no field holds is a claim no field holds, judged as it is read (SPEC §3.5).
            if (written) evaluator.judgeHeldByNoField(item, written, span);
            yield [integerValue(BigInt(index)), item];
          }
        })();
      case "struct":
      case "sequence":
        return (function* (): Generator<[Value, Value]> {
          for (const [key, value] of evaluator.fieldsIterated(source, span)) {
            yield [{ kind: "string", value: key }, value];
          }
        })();
      case "range": {
        const { low, high } = source;
        if (low?.kind !== "number" || high?.kind !== "number" || !isInteger(low) || !isInteger(high)) {
          evaluator.fail("type-mismatch", `a range iterates between two #ints, not ${valueText(source)}`, span);
          return undefined;
        }
        const from = low.exact!.numerator;
        const to = high.exact!.numerator;
        if (to - from >= BigInt(evaluator.budget.stepsLeft)) {
          evaluator.budget.exhaust(
            "budget-steps",
            `${iterator}'s range of ${grouped(to - from + 1n)} integers is longer than the steps left`,
          );
          return undefined;
        }
        return (function* (): Generator<[Value, Value]> {
          for (let integer = from, i = 0n; integer <= to; integer++, i++) {
            yield [integerValue(i), integerValue(integer)];
          }
        })();
      }
      case "formula":
        evaluator.fail("type-mismatch", mustBeKnownAtLoad(`${iterator}'s source`), span);
        return undefined;
      case "bottom":
        return undefined;
      default:
        evaluator.fail(
          "type-mismatch",
          `${iterator} iterates a struct, a sequence, a list or a range, ${instead(source)}`,
          span,
        );
        return undefined;
    }
  }

  /** A generator's round: its variables bound to an element, or to its key and the element. */
  private frame(variables: readonly string[], key: Value, element: Value, parent: Scope, span: Span): Scope {
    const frame: Scope = { fields: new Map(), parent };
    const at = this.evaluator.placed(span);
    const bind = (name: string, value: Value): void => {
      frame.fields.set(name, readyBinding(value, frame, undefined, { span: at }));
    };
    // `for v in` binds the element; `for k, v in`, the key and the element.
    for (const [i, name] of variables.entries()) bind(name, i === variables.length - 1 ? element : key);
    return frame;
  }

  /** `value`, `holder`'s, whole where `holder` is read: what decides its fields runs (SPEC §3.5). */
  runGenerators(holder: Binding, value: Value): Value {
    if (value.kind === "disjunction") {
      const decidesInPlace = value.arms.some((arm) => decidesWhereItStands(arm.value));
      // Each arm is a container of its own: what is wrong in one is said, as it makes the disjunction ⊥ (SPEC §12.2).
      for (const arm of value.arms) this.runGenerators(holder, arm.value);
      // Arms are one where the fields they give, read where they are, are the same (SPEC §3.4, §3.5).
      return decidesInPlace ? this.evaluator.meets.mergedAgain(value) : value;
    }
    if (!isKeyed(value) || !value.generators || this.landsElsewhere(holder, value)) return value;
    const spanFor = (s: Span): Span => writtenSpans(holder).find((w) => w.fragmentIndex === s.fragmentIndex) ?? s;
    return this.generateIn(value, { spanFor, path: pathOf(holder) }, { holder });
  }

  /** Whether another field holds `field`'s place, `value` met into that one's container, which decides its fields: a claim's, or a shape's where that container is a shape's too (SPEC §3.5). */
  private landsElsewhere(field: Binding, value: KeyedValue): boolean {
    const { place } = field;
    const holder = place && this.evaluator.places.holderAt(place);
    if (holder === undefined || holder === field) return false;
    const landed = place?.parent?.read();
    return value.role === "claim" || (isKeyed(landed) && landed.role === "vocabulary");
  }

  /** Runs what decides `container`'s fields, read where they land; what it says is placed as `report` says. */
  generateIn(
    container: KeyedValue,
    report: { spanFor: (written: Span) => Span; path: Path },
    { landed = container, holder }: { landed?: KeyedValue; holder?: Binding } = {},
  ): Value {
    const generators = container.generators ?? [];
    delete container.generators;
    const deciding: Deciding = {
      fields: container.fields,
      mayGive: (name) => generators.some((generator) => generator.mayGive(name)),
      names: (name) => generators.some((generator) => generator.names(name)),
      ...(holder ? { holder } : {}),
      container,
    };
    const given = new Set<string>();
    this.deciding(deciding, () => {
      for (const [i, generator] of generators.entries()) {
        try {
          for (const key of generator.generate(container, { before: generator.before, given }, report, landed)) {
            given.add(key);
          }
        } catch (thrown) {
          container.generators = generators.slice(i);
          throw thrown;
        }
      }
      return [];
    });
    // What it gave a container already read whole (an arm read as far as it was built) is read as it joins it (SPEC §3.5).
    this.evaluator.thunks.readGivenWhole(container, given);
    if (container.role === "claim") {
      this.evaluator.settling.settle(
        container,
        container.kind === "struct" ? container.requirements : undefined,
        report.path,
      );
    }
    return container;
  }

  /** `decide`, while `deciding`'s container decides its fields; what the generators `decide` gives back could give, a ⊥ source or guard left deciding nothing, so a name they could give is ⊥ where it is read, with nothing more said (SPEC §12.2). */
  deciding(deciding: Deciding, decide: () => readonly Gives[]): void {
    this.decidingNow.push(deciding);
    try {
      const undecided = decide();
      if (undecided.length) {
        getOrCreate(this.undecidable, deciding.fields, () => []).push(...undecided);
        markUndecided(deciding.fields);
      }
    } finally {
      this.decidingNow.pop();
    }
  }

  /** Whether `value` is a container whose generators are deciding its fields, which a read of it whole would need. */
  isDeciding(value: Value): boolean {
    return isKeyed(value) && this.decidingNow.some((d) => d.fields === value.fields);
  }

  /** A read of a container whole while what decides its fields runs: a cycle (SPEC §3.5). */
  refuseWholeRead(span: Span): Value {
    return this.evaluator.fail("reference-cycle", "this reads its whole container, whose fields it is deciding", span);
  }

  /** The container `holder` holds while its generators decide its fields. */
  containerOf(holder: Binding): KeyedValue | undefined {
    return this.decidingNow.find((d) => d.holder === holder)?.container;
  }

  /** Whether a generator still deciding the container whose fields are `fields` could give `key`. */
  mayGive(fields: Map<string, Binding>, key: string): boolean {
    return this.decidingNow.some((d) => d.fields === fields && d.mayGive(key));
  }

  /** Whether `key`, read in `scope`, could come from a generator deciding a container `scope` reads all of. */
  closesCycle(scope: Scope, key: string): boolean {
    for (const container of this.decidingNow) {
      if (!container.mayGive(key)) continue;
      for (let frame: Scope | undefined = scope; frame; frame = frame.parent) {
        if (visibleFields(frame) !== container.fields) continue;
        if (frame.writtenOnly) break;
        return true;
      }
    }
    return false;
  }

  /** Whether an entry a generator of a container whose written fields `scope` sees generates names `key`, after the reading. */
  givesLater(scope: Scope, key: string): boolean {
    for (let frame: Scope | undefined = scope; frame; frame = frame.parent) {
      if (!frame.writtenOnly) continue;
      const fields = visibleFields(frame);
      if (this.decidingNow.some((d) => (d.fields === fields || d.fields === frame.fields) && d.names(key))) {
        return true;
      }
    }
    return false;
  }

  /** Whether a generator of the container of `fields` that could give `key` closed a cycle deciding it. */
  undecidableGives(fields: Map<string, Binding>, key: string): boolean {
    return this.undecidable.get(fields)?.some((g) => g.mayGive(key)) === true;
  }
}
