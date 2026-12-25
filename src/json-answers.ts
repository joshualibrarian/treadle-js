import { Budget, type Budgets, budgetsOf } from "./budgets.ts";
import { ownEntry } from "./collections.ts";
import type { Declarations } from "./declarations.ts";
import type { Evaluation } from "./evaluation.ts";
import { Evaluator } from "./evaluator.ts";
import { readyBinding } from "./fields.ts";
import { withinHostStack } from "./host-stack.ts";
import { color, fromHost, instant, quantityOf, tagged } from "./import.ts";
import { demandedOf, demandsOn } from "./key-rules.ts";
import { Meet } from "./meet.ts";
import { clipped } from "./message-text.ts";
import { floatValue, integerValue } from "./numbers.ts";
import { entriesOf, JSONFloat } from "./ordered-json.ts";
import { readDocument } from "./parser.ts";
import { rangeKind } from "./scalar-meet.ts";
import type { Scope } from "./scope.ts";
import type { Fragment } from "./source.ts";
import { canonicalText } from "./tags.ts";
import { type LoadOptions, load } from "./treadle.ts";
import { type HostFunction, itemAt, madeByTreadle, type Value, type WrittenBody, writtenBodyOf } from "./value.ts";

interface Call {
  with: unknown[];
  answer?: unknown;
  fails?: string;
}

/** Why answers given as JSON cannot be read: a row of a function's answers that is no call. */
export class JSONAnswersProblem extends Error {}

/** A JSON object's members: as `JSON.parse` reads them, or in their written order, as `orderedJSON` does. */
export type JSONMembers = Readonly<Record<string, unknown>> | ReadonlyMap<string, unknown>;

/** A bundle loaded with its constants given as JSON, read by the bundle's own contracts, which a load without them declares; each fragment is parsed once. */
export function loadWithJSONConstants(
  fragments: readonly Fragment[],
  { constants: json, ...options }: Omit<LoadOptions, "constants"> & { readonly constants?: JSONMembers } = {},
): Evaluation {
  if (!json) return load(fragments, options);
  const budgets = budgetsOf(options.budgets);
  const parsed = fragments.map(
    (fragment): Fragment =>
      "document" in fragment ? fragment : { ...fragment, document: readDocument(fragment.source, budgets) },
  );
  const { declarations } = load(parsed, options);
  const constants = answersFromJSON(json, declarations, { budgets });
  return load(parsed, { ...options, constants });
}

/** How `answersFromJSON` reads its JSON. */
interface JSONAnswersOptions {
  /** The budgets of SPEC §11: JSON is read as answers to `depth`, and what nests past it is left to `fromHost`, which refuses it. */
  readonly budgets?: Partial<Budgets>;
}

/** Answers given as JSON, read by their contracts as the conformance suite writes them (SPEC §13): a number written with a fraction or an exponent a float, a number an instant, a string a colour, `{ value, unit }` a quantity, and a function's answers rows of its calls; an object as `orderedJSON` reads it keeps its members' order (SPEC §12.6). */
export function answersFromJSON(
  json: JSONMembers,
  declarations: Declarations,
  { budgets }: JSONAnswersOptions = {},
): Record<string, unknown> {
  const answers = new JSONAnswers(declarations, budgetsOf(budgets));
  return Object.fromEntries(
    entriesOf(json).map(([name, given]) => [name, answers.read(given, ownEntry(declarations.contracts, name)?.shape)]),
  );
}

/** A host call's arguments given as JSON, read by no contract (SPEC §13): a number written with a fraction or an exponent a float, any other exact. */
export function argumentsFromJSON(
  json: readonly unknown[],
  declarations: Declarations,
  { budgets }: JSONAnswersOptions = {},
): unknown[] {
  const answers = new JSONAnswers(declarations, budgetsOf(budgets));
  return json.map((given) => answers.read(given, undefined));
}

/** JSON read as answers by the shape each part answers to. */
class JSONAnswers {
  private readonly budget: Budget;

  constructor(
    private readonly declarations: Declarations,
    budgets: Budgets,
  ) {
    this.budget = new Budget(budgets);
  }

  /** `given` as the answer `shape` asks for; as it is, for `fromHost` to refuse, where it nests deeper than this host's stack allows (SPEC §11). */
  read(given: unknown, shape: Value | undefined): unknown {
    return withinHostStack(
      () => this.readPart(given, shape),
      () => given,
    );
  }

  /** `given` as the answer `shape` asks for, read to `depth` levels in from `level`; past them, as it is. */
  private readPart(given: unknown, shape: Value | undefined, level = 0): unknown {
    const body = shape?.kind === "function" ? writtenBodyOf(shape) : undefined;
    if (shape?.kind === "function" && body && Array.isArray(given)) {
      const contract = { parameters: shape.parameters, ...body };
      return answering(callsOf(given), contract, this.declarations, (answer, part) => this.read(answer, part));
    }
    if (typeof given === "number" || given instanceof JSONFloat) {
      const number = numberOf(given);
      // A number where the contract asks for an instant is that instant's POSIX milliseconds; one past a double is `fromHost`'s to refuse.
      const instantOnly =
        Number.isFinite(number) &&
        shape !== undefined &&
        this.wantsInstant(shape) &&
        !this.admits(shape, integerValue(BigInt(Math.trunc(number)))) &&
        !this.admits(shape, floatValue(number));
      return instantOnly ? instant(number) : handedNumber(given);
    }
    if (typeof given === "string") {
      // A string where the contract asks for a tag's values, admitting no string, is the value it writes, read as a payload of the tag is.
      const tags = this.tagsAsked(shape);
      if (tags.length === 0 || this.admits(shape!, { kind: "string", value: given })) return given;
      return this.taggedOf(tags, given);
    }
    if (given === null || typeof given !== "object" || level >= this.budget.budgets.depth) return given;
    if (Array.isArray(given)) {
      return given.map((item, index) => this.readPart(item, this.partOf(shape, index), level + 1));
    }
    const value = memberOf(given, "value");
    const unit = memberOf(given, "unit");
    if (
      this.wantsQuantity(shape) &&
      (typeof value === "number" || value instanceof JSONFloat) &&
      typeof unit === "string"
    ) {
      return quantityOf(fromHost(handedNumber(value)), unit);
    }
    return new Map(
      entriesOf(given).map(([key, part]) => [key, this.readPart(part, this.partOf(shape, key), level + 1)]),
    );
  }

  private admits(shape: Value, value: Value): boolean {
    return this.quietMeet().meetAt(shape, value).kind !== "bottom";
  }

  /** A meet that says nothing, on these answers' budget. */
  private quietMeet(): Meet {
    return new Meet({ declarations: this.declarations, budget: this.budget, quiet: true });
  }

  /** What `shape` asks of its part at `key`. */
  private partOf(shape: Value | undefined, key: string | number): Value | undefined {
    if (!shape) return undefined;
    if (shape.kind === "struct" && typeof key === "string") {
      return demandedOf(demandsOn(shape, key, this.budget), (demanded, value) => {
        const meet = this.quietMeet();
        const met = meet.meetAt(demanded, value);
        return meet.errors.length ? undefined : met;
      });
    }
    if (shape.kind === "list" && typeof key === "number") return itemAt(shape, key) ?? shape.tail;
    if (shape.kind === "disjunction") {
      for (const arm of shape.arms) {
        const part = this.partOf(arm.value, key);
        if (part) return part;
      }
    }
    return undefined;
  }

  /** Whether `shape`, or an arm or part of it, passes `test`. */
  private asks(shape: Value | undefined, test: (part: Value) => boolean): boolean {
    return (
      shape !== undefined &&
      (shape.kind === "conjunction"
        ? shape.parts.some((part) => this.asks(part, test))
        : shape.kind === "disjunction"
          ? shape.arms.some((arm) => this.asks(arm.value, test))
          : test(shape))
    );
  }

  private wantsInstant(shape: Value): boolean {
    return this.asks(
      shape,
      (part) =>
        (part.kind === "type" && part.name === "instant") || (part.kind === "range" && rangeKind(part) === "instant"),
    );
  }

  /** The tags whose values `shape` asks for, a colour's or a host's, in the order it writes them. */
  private tagsAsked(shape: Value | undefined): string[] {
    const tags: string[] = [];
    this.asks(shape, (part) => {
      if (part.kind === "type" && (part.name === "color" || Object.hasOwn(this.declarations.tags, part.name))) {
        tags.push(part.name);
      }
      return false;
    });
    return tags;
  }

  /** The value `given` writes as a payload of the first of `tags` it is one of; refused, as a colour, where it is none. */
  private taggedOf(tags: readonly string[], given: string): unknown {
    for (const tag of tags) {
      const text = canonicalText(tag, given, this.declarations.tags);
      if (typeof text === "string") return tag === "color" ? color(text) : tagged(tag, text);
    }
    return tags.includes("color") ? color(given) : given;
  }

  /** A measure's quantities, admitting no struct (SPEC §13). */
  private wantsQuantity(shape: Value | undefined): boolean {
    return (
      this.asks(
        shape,
        (part) => part.kind === "measure" || (part.kind === "range" && rangeKind(part) === "quantity"),
      ) && !this.asks(shape, (part) => part.kind === "struct")
    );
  }
}

/** `rows` as a function's answers: each a call, its arguments `with` and its `answer`, or the reason it `fails`. */
function callsOf(rows: readonly unknown[]): Call[] {
  return rows.map((row) => {
    const call = callOf(row);
    if (call) return call;
    const written = clipped(
      JSON.stringify(row, (_, part) => (part instanceof Map ? Object.fromEntries(part) : part)) ?? String(row),
    );
    throw new JSONAnswersProblem(`${written} is no call — write { "with": [ … ], "answer": … }`);
  });
}

function callOf(row: unknown): Call | undefined {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return undefined;
  const args = memberOf(row, "with");
  const fails = memberOf(row, "fails");
  if (!Array.isArray(args) || (fails !== undefined && typeof fails !== "string")) return undefined;
  const answered = row instanceof Map ? row.has("answer") : Object.hasOwn(row, "answer");
  return {
    with: args,
    ...(answered ? { answer: memberOf(row, "answer") } : {}),
    ...(fails === undefined ? {} : { fails }),
  };
}

const numberOf = (given: number | JSONFloat): number => (given instanceof JSONFloat ? given.value : given);

/** A JSON number as the conformance suite hands it over: written with a fraction or an exponent, a float, as one that is not whole already is; any other as `fromHost` reads it (SPEC §13). */
const handedNumber = (given: number | JSONFloat): unknown =>
  given instanceof JSONFloat && Number.isInteger(given.value)
    ? madeByTreadle(floatValue(given.value))
    : numberOf(given);

/** A JSON object's member, as `orderedJSON` or `JSON.parse` reads it. */
const memberOf = (object: object, key: string): unknown =>
  object instanceof Map ? object.get(key) : (object as Record<string, unknown>)[key];

/** A function that answers each call by the first row of `calls` with its arguments not yet taken, read by its contract; a call no row answers, or whose row fails, the host cannot answer. */
function answering(
  calls: readonly Call[],
  contract: { parameters: readonly string[] } & WrittenBody,
  declarations: Declarations,
  read: (answer: unknown, shape: Value) => unknown,
): HostFunction {
  const taken = new Set<number>();
  return (...args: unknown[]) => {
    const written = canonical(args.map(asWritten));
    const row = calls.findIndex((call, i) => !taken.has(i) && canonical(call.with) === written);
    if (row < 0) throw new Error(`no call answers ${written}`);
    taken.add(row);
    const call = calls[row]!;
    if (call.fails !== undefined) throw new Error(call.fails);
    const frame: Scope = { fields: new Map(), parent: contract.scope };
    for (const [i, name] of contract.parameters.entries()) {
      frame.fields.set(name, readyBinding(fromHost(args[i]), frame, name));
    }
    const evaluator = new Evaluator({ declarations, budget: new Budget() });
    return read(call.answer, evaluator.evaluate(contract.body, frame));
  };
}

/** An argument as a conformance case's `with` writes it: an instant as its POSIX milliseconds. */
function asWritten(arg: unknown): unknown {
  if (arg instanceof Date) return arg.getTime();
  if (typeof arg === "bigint") return Number(arg);
  if (Array.isArray(arg)) return arg.map(asWritten);
  if (arg !== null && typeof arg === "object") {
    return Object.fromEntries(Object.entries(arg).map(([key, value]) => [key, asWritten(value)]));
  }
  return arg;
}

/** JSON text with every object's keys sorted and a space after each `,` and `:`, as the conformance suite's runners write an argument list: two values are equal exactly when their texts are. */
function canonical(value: unknown): string {
  if (value instanceof JSONFloat) return JSON.stringify(value.value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(", ")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const members = entriesOf(value).sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0));
  return `{${members.map(([key, member]) => `${JSON.stringify(key)}: ${canonical(member)}`).join(", ")}}`;
}
