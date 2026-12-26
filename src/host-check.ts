import { heldByClaim, isGiven, takeDefault } from "./answers.ts";
import type { Expr } from "./ast.ts";
import { getOrCreate, ownEntry } from "./collections.ts";
import type { ContractCheck, ContractDeclaration, Declarations } from "./declarations.ts";
import { type ErrorCode, type TreadleError, whatIsWrong } from "./errors.ts";
import type { Applying, Evaluator } from "./evaluator.ts";
import { type Binding, declarationStep, HOST_EXPRESSION, type Path, pathTo, readyBinding } from "./fields.ts";
import { admits } from "./key-rules.ts";
import { Meet } from "./meet.ts";
import { counted, grouped, quoted } from "./message-text.ts";
import { floatValue } from "./numbers.ts";
import type { Span } from "./source.ts";
import { BOTTOM, declarationsOf, isKeyed, isTop, itemAt, madeByTreadle, type Value, type ValueOf } from "./value.ts";
import { keyedText, pathText, valueText } from "./value-text.ts";

/** Whether a contract declares `name` an oracle, which the host answers (SPEC §10.3). */
export const isOracle = (declarations: Declarations, name: string): boolean =>
  ownEntry(declarations.contracts, name) !== undefined;

/** The whole of a `$name` contract, which the host's answer for `$name` answers to (SPEC §10.3). */
export function contractCheckFor(name: string, contract: ContractDeclaration): ContractCheck {
  return { shape: contract.shape, contractName: name, path: [declarationStep("$", name)], span: contract.span };
}

/** A binding's contract check, taken: it runs once. */
export function takeContractCheck(binding: Binding): ContractCheck | undefined {
  const check = binding.contractCheck;
  if (check) binding.contractCheck = undefined;
  return check;
}

/** A contract check whose shape is of one kind. */
type CheckOf<K extends Value["kind"]> = ContractCheck & { shape: ValueOf<K> };

/** Holds a host's answers to their contracts where they are read: a struct for its fields, each field when read. */
export class HostCheck {
  private readonly itemsChecked = new WeakMap<Value, Set<number>>();
  /** Each struct answer held, with the check that held it: what it is read under (SPEC §10.3). */
  private readonly checks = new WeakMap<Value, ContractCheck>();

  constructor(private readonly evaluator: Evaluator) {}

  /** The check a struct answer was held to, where `hold` held it. */
  checkOf(value: Value): ContractCheck | undefined {
    return this.checks.get(value);
  }

  /** What a meet of `operands` answers to: each one's contract, met with what the others write (SPEC §10.3). */
  checkOfMeet(operands: readonly Value[], span: Span): ContractCheck | undefined {
    const checks = operands.map((operand) =>
      operand.kind === "formula" ? operand.answersTo : this.checks.get(operand),
    );
    const first = checks.find((check) => check !== undefined);
    if (!first) return undefined;
    let shape: Value | undefined;
    for (const [index, operand] of operands.entries()) {
      // What a formula gives, past what its contract says of it, is not known until a run.
      const part = checks[index]?.shape ?? (this.evaluator.formulas.waits(operand) ? undefined : operand);
      shape = part && (shape ? this.evaluator.meets.tryMeet(shape, part, span) : part);
      if (!shape) return undefined;
    }
    return shape && { ...first, shape };
  }

  /** `met`, a meet of `operands`, read under what they answer to. */
  heldUnderMeet(met: Value, operands: readonly Value[], span: Span): Value {
    const check = isKeyed(met) ? this.checkOfMeet(operands, span) : undefined;
    if (check) this.checks.set(met, check);
    return met;
  }

  /** `value`, the host's, held to `check`; at a run, a shape reading an oracle is read first (SPEC §10.3, §10.4). */
  hold(value: Value, check: ContractCheck): Value {
    if (value.kind === "bottom") return value;
    const shape = this.evaluator.formulas.read(check.shape, "constraint", check.span);
    if (shape.kind === "bottom") return BOTTOM;
    if (isTop(shape)) return value;
    switch (shape.kind) {
      case "function":
        return this.holdFunction(value, { ...check, shape });
      case "struct":
        return this.holdStruct(value, { ...check, shape });
      case "list":
        return this.holdList(value, { ...check, shape });
      default:
        return this.holdScalar(value, { ...check, shape });
    }
  }

  /** The shape a contract's function gives its answer to `args`: each declaration's body, read as the contract's, met (SPEC §10.3). */
  answerShape(fn: ValueOf<"function">, args: readonly Value[], at: Applying): Value {
    const written = args.map(() => at.call?.expr ?? HOST_EXPRESSION);
    const evaluator = this.evaluator;
    const [first, ...rest] = declarationsOf(fn).map((declared) =>
      evaluator.apply(declared, args, { ...at, written, shape: "open" }),
    );
    const { path } = evaluator.reading;
    return rest.reduce((shape, next) => evaluator.meets.meet(shape, next, at.span, { path }), first!);
  }

  /** A host list's item answers to its part of the contract the first time it is read. */
  listItem(list: ValueOf<"list">, index: number): Value {
    const item = itemAt(list, index)!;
    const check = list.contractCheck;
    if (check?.shape.kind !== "list") return item;
    const checked = getOrCreate(this.itemsChecked, list, () => new Set<number>());
    if (checked.has(index)) return item;
    checked.add(index);
    const part = check.shape.items[index] ?? check.shape.tail;
    if (part) list.items[index] = this.hold(item, { ...check, shape: part, path: pathTo(check.path, index) });
    if (checked.size === list.items.length) list.contractCheck = undefined;
    return list.items[index]!;
  }

  private holdFunction(value: Value, check: CheckOf<"function">): Value {
    if (value.kind !== "function" || value.host === undefined) {
      return this.refused(check, value, "type-mismatch", `${valueText(value)} is not a function`);
    }
    const { constant: _, ...answersTo } = check;
    return { ...value, name: check.shape.name, parameters: check.shape.parameters, answersTo };
  }

  /** What the answer lacks or its contract refuses is ⊥ where read, said once; the rest held when read (SPEC §10.3). */
  private holdStruct(value: Value, check: CheckOf<"struct">): Value {
    if (value.kind !== "struct") {
      return this.refused(check, value, "type-mismatch", `${valueText(value)} is not a struct`);
    }
    const { shape } = check;
    const contract = contractText(check);
    const fields = new Map(value.fields);
    const without = (key: string): void => {
      fields.set(key, readyBinding(BOTTOM, { fields: new Map() }, key));
    };
    // A constant takes what the load knows of what the contract gives; a field whose value reads a run waits for one (SPEC §10.2, §10.3).
    const { formulas, thunks } = this.evaluator;
    for (const [key, part] of shape.fields) {
      if (value.fields.has(key)) continue;
      const written = thunks.force(part);
      if (check.constant && givesFromRun(written)) {
        fields.set(key, this.waitingForRun(check, key));
        continue;
      }
      const given = this.evaluator.takenByClaim(formulas.read(written, "constraint", check.span));
      if (isGiven(given) && !formulas.waits(given))
        fields.set(key, readyBinding(heldByClaim(given), { fields: new Map() }, key));
    }
    for (const key of shape.required ?? []) {
      if (fields.has(key)) continue;
      if (check.constant) {
        fields.set(key, this.waitingForRun(check, key));
        continue;
      }
      this.missing(check, key);
      without(key);
    }
    for (const [key, field] of value.fields) {
      const part = this.partFor(shape, key);
      if (part === "refused") {
        const refusing = (whole: Value): boolean => isKeyed(whole) && !admits([whole], key, this.evaluator.budget);
        this.refusedField(
          { ...check, span: this.refusedAt(check, refusing) },
          key,
          "field-not-allowed",
          `the host's answer gives a field ${contract} does not admit`,
        );
        without(key);
      } else if (part) {
        // A part that reads a run checks the constant's field at each run (SPEC §10.3).
        const atRun = check.constant && holdsFormula(part);
        const path = pathTo(check.path, key);
        fields.set(
          key,
          atRun ? this.waitingForRun(check, key, field) : { ...field, contractCheck: { ...check, shape: part, path } },
        );
      }
    }
    const answer = madeByTreadle({ ...value, fields: inContractOrder(fields, shape) });
    this.checks.set(answer, check);
    return answer;
  }

  /** A constant's field at a run: the load's, or for one it left out the run's, held to its part of the contract; or what the contract gives it at the run (SPEC §10.2, §10.3). */
  answerAtRun({ within, key, kept }: { within: ContractCheck; key: string; kept?: Binding }): Value {
    const { formulas, thunks } = this.evaluator;
    const { constant: _, ...struct } = within;
    if (struct.shape.kind !== "struct") return BOTTOM;
    const part = this.partFor(struct.shape, key);
    const path = pathTo(within.path, key);
    const check = part && part !== "refused" ? { ...struct, shape: part, path } : undefined;
    if (kept) {
      const value = thunks.force(kept);
      return check ? this.hold(value, check) : value;
    }
    const steps = [...within.path.slice(1), key];
    const read = this.evaluator.answerFor(within.contractName);
    let answer: Value | undefined = read && thunks.force(read);
    let held = false;
    for (const [index, step] of steps.entries()) {
      if (answer === undefined) break;
      const at = { ...struct, path: within.path.slice(0, index + 1) };
      if (typeof step === "string") {
        if (!isKeyed(answer)) return this.refused(at, answer, "type-mismatch", `${valueText(answer)} is not a struct`);
        const field = answer.fields.get(step);
        // The field the run answers is held to its part when it is read, under its path, as a run's answer is.
        held = field?.state === "pending" && index === steps.length - 1 && check !== undefined;
        if (held) field!.contractCheck = check;
        answer = field && thunks.force(field);
      } else if (typeof step === "number") {
        if (answer.kind !== "list")
          return this.refused(at, answer, "type-mismatch", `${valueText(answer)} is not a list`);
        answer = answer.items[step];
      }
    }
    if (answer !== undefined) return held || !check ? answer : this.hold(answer, check);
    const written = struct.shape.fields.get(key);
    const given =
      written && this.evaluator.takenByClaim(formulas.read(thunks.force(written), "constraint", within.span));
    if (given && isGiven(given)) return formulas.read(heldByClaim(given), "default", within.span);
    this.missing({ ...struct, shape: struct.shape }, key);
    return BOTTOM;
  }

  /** A constant's field that waits for a run: one it leaves out, which the run answers, or one `kept` that its part checks there (SPEC §10.2, §10.3). */
  private waitingForRun(check: CheckOf<"struct">, key: string, kept?: Binding): Binding {
    const { constant: _, ...within } = check;
    const part = this.partFor(check.shape, key);
    const path = pathTo(check.path, key);
    const formula: Value = {
      kind: "formula",
      body: readOf(check.contractName, path.slice(1), check.span),
      scope: { fields: new Map() },
      path,
      ...(part && part !== "refused" ? { answersTo: { ...within, shape: part, path } } : {}),
      answeredAtRun: { within: check, key, ...(kept ? { kept } : {}) },
    };
    return readyBinding(formula, { fields: new Map() }, key);
  }

  /** A field `check`'s answer lacks, which its contract requires and gives no value (SPEC §10.3). */
  private missing(check: CheckOf<"struct">, key: string): void {
    const { formulas, thunks } = this.evaluator;
    const demand = check.shape.fields.get(key);
    const required = demand && formulas.read(thunks.force(demand), "constraint", check.span);
    // A demand that is ⊥ said why where it is written: no more of it here (SPEC §12.2).
    const requires = required && required.kind !== "bottom" ? keyedText(required) : "a value";
    const requiring = (part: Value): boolean => isKeyed(part) && part.required?.has(key) === true;
    this.refusedField(
      { ...check, span: this.refusedAt(check, requiring) },
      key,
      "missing-required",
      `the host's answer gives it no value — ${contractText(check)} requires ${requires}`,
    );
  }

  private holdList(value: Value, check: CheckOf<"list">): Value {
    if (value.kind !== "list") return this.refused(check, value, "type-mismatch", `${valueText(value)} is not a list`);
    const { shape } = check;
    const count = value.items.length;
    if (count < shape.items.length || (count > shape.items.length && !shape.tail)) {
      const described = `${shape.tail ? "at least " : ""}${grouped(shape.items.length)}`;
      return this.refused(
        check,
        value,
        "conflict",
        `it has ${counted(count, "item")}, and the contract describes ${described}`,
      );
    }
    return madeByTreadle({ ...value, items: [...value.items], contractCheck: check });
  }

  private holdScalar(value: Value, check: ContractCheck): Value {
    this.evaluator.thunks.forceWhole(value);
    const verdict = this.judged(check.shape, value, check.span);
    if (verdict.holds) return value;
    if (value.kind === "number" && value.fromHostNumber) {
      const asFloat = floatValue(value.value);
      if (this.judged(check.shape, asFloat, check.span).holds) return asFloat;
    }
    const why = verdict.errors[0];
    if (why) this.refused(check, value, why.code, whatIsWrong(why));
    return BOTTOM;
  }

  /** Whether `answer` meets `shape`, and what the meet says where it does not. */
  private judged(shape: Value, answer: Value, span: Span): { holds: boolean; errors: readonly TreadleError[] } {
    const meet = new Meet({ span, declarations: this.evaluator.declarations, budget: this.evaluator.budget });
    return { holds: meet.meetAt(shape, answer).kind !== "bottom", errors: meet.errors };
  }

  /** The host's answer `value` against its contract says the contract's first clause (SPEC §10.3). */
  private refused(check: ContractCheck, value: Value, code: ErrorCode, why: string): Value {
    const said = `${pathText(check.path)}: the host's answer does not satisfy ${contractText(check)} — ${why}`;
    const refusing = (part: Value): boolean => !this.judged(part, value, check.span).holds;
    return this.evaluator.within({ path: check.path, decidingAt: undefined }, () =>
      this.evaluator.fail(code, said, this.refusedAt(check, refusing)),
    );
  }

  /** Where the contract that `refuses` is written: of several fragments' for the name, the first that does (SPEC §12.2). */
  private refusedAt(check: ContractCheck, refuses: (part: Value) => boolean): Span {
    const parts = ownEntry(this.evaluator.declarations.contracts, check.contractName)?.parts;
    if (!parts || parts.length < 2) return check.span;
    const refusing = parts.find((part) => {
      const asked = this.partAt(part.shape, check.path.slice(1), check.span);
      return asked !== undefined && refuses(asked);
    });
    return refusing?.span ?? check.span;
  }

  /** What one fragment's contract asks of the value at `path` inside the name, where it asks anything. */
  private partAt(shape: Value, path: Path, span: Span): Value | undefined {
    let asked: Value | undefined = this.evaluator.formulas.read(shape, "constraint", span);
    for (const step of path) {
      const part = asked && takeDefault(asked);
      if (isKeyed(part) && typeof step === "string") asked = this.evaluator.meets.requirementOf(part, step);
      else if (part?.kind === "list" && typeof step === "number") asked = part.items[step] ?? part.tail;
      else return undefined;
      asked = asked && this.evaluator.formulas.read(asked, "constraint", span);
    }
    return asked;
  }

  private refusedField(check: ContractCheck, key: string, code: ErrorCode, why: string): void {
    const path = pathTo(check.path, key);
    this.evaluator.within({ path, decidingAt: undefined }, () =>
      this.evaluator.fail(code, `${pathText(path)}: ${why}`, check.span),
    );
  }

  /** What a contract struct asks of its field `key`, or that it refuses it (SPEC §4.2, §10.3). */
  private partFor(shape: ValueOf<"struct">, key: string): Value | "refused" | undefined {
    return (
      this.evaluator.meets.requirementOf(shape, key) ??
      (admits([shape], key, this.evaluator.budget) ? undefined : "refused")
    );
  }
}

const contractText = (check: ContractCheck): string => quoted(`$${check.contractName}`);

/** Whether what a contract gives reads a run: a formula that is no range, or a default or a part that is one. */
function givesFromRun(value: Value): boolean {
  if (value.kind === "formula") return value.body.kind !== "range";
  if (value.kind === "disjunction") return value.arms.some((arm) => arm.isDefault && givesFromRun(arm.value));
  return value.kind === "conjunction" && value.parts.some(givesFromRun);
}

/** Whether `value` reads a run: a formula, or a disjunction or a conjunction that holds one. */
function holdsFormula(value: Value): boolean {
  if (value.kind === "formula") return true;
  if (value.kind === "disjunction") return value.arms.some((arm) => holdsFormula(arm.value));
  return value.kind === "conjunction" && value.parts.some(holdsFormula);
}

/** `$name` and the steps of `path` past it, written as a read of them. */
function readOf(name: string, path: Path, span: Span): Expr {
  let read: Expr = { kind: "oracle", name, span };
  for (const step of path) {
    if (typeof step === "string") read = { kind: "member", base: read, name: step, nameSpan: span, span };
    else if (typeof step === "number")
      read = { kind: "index", base: read, index: { kind: "number", value: step, span }, span };
  }
  return read;
}

/** An answer's fields, those its contract names first, in the contract's order, as a shape orders a claim's (SPEC §3.7). */
function inContractOrder(fields: Map<string, Binding>, shape: ValueOf<"struct">): Map<string, Binding> {
  const ordered = new Map<string, Binding>();
  for (const key of shape.fields.keys()) {
    const field = fields.get(key);
    if (field) ordered.set(key, field);
  }
  for (const [key, field] of fields) if (!ordered.has(key)) ordered.set(key, field);
  return ordered;
}
