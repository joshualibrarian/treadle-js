import { awaitsAnswer } from "./answers.ts";
import { awaiting } from "./awaiting.ts";
import { getOrCreate } from "./collections.ts";
import type { ContractCheck } from "./declarations.ts";
import type { Applying, Evaluator } from "./evaluator.ts";
import { type ExportOptions, exportNumber, exportSize, toArgument } from "./export.ts";
import { type Binding, type Path, pathOf } from "./fields.ts";
import { hostValue } from "./import.ts";
import { numberValueOf, rationalValue } from "./numbers.ts";
import type { DataIds } from "./run-memory.ts";
import { isInsideShape } from "./scope.ts";
import type { Span } from "./source.ts";
import { BOTTOM, type HostFunction, type HostFunctionValue, type Value, type ValueOf } from "./value.ts";
import { pathText, valueText } from "./value-text.ts";

const exactText = (numerator: bigint, denominator: bigint): string => `${numerator}/${denominator}`;

/** Arguments as a host function's answers are kept by: each kind of value told apart, as the host's data tells it. */
const ANSWER_KEY: ExportOptions = {
  exact: (numerator, denominator) => ({ exact: exactText(numerator, denominator) }),
  quantity: (quantity) => ({ quantity: exportNumber(numberValueOf(quantity), exactText), unit: quantity.unit }),
  instant: (ms) => ({ instant: ms }),
  struct: (entries) => ({ struct: entries }),
  sequence: (entries) => ({ sequence: entries }),
};

/** An exact integer past a safe integer crosses as a `bigint`, which `fromHost` reads back; others as exported. */
const exactAsData = (numerator: bigint, denominator: bigint): unknown =>
  denominator === 1n && !Number.isSafeInteger(Number(numerator))
    ? numerator
    : exportNumber(rationalValue(numerator, denominator));

/** What the host says of what it answers, after the path it answers at where there is one. */
const saying = (said: string | undefined, text: string): string => (said ? `${said}: ${text}` : text);

/** Why a host's throw says it could not answer: its message, or its text; none where it throws nothing or reading either throws too. */
export function reasonOf(thrown: unknown): string {
  if (thrown === undefined || thrown === null) return "";
  try {
    return String(thrown instanceof Error ? thrown.message : thrown);
  } catch {
    return "";
  }
}

/** An argument as it crosses to a host: its data, whether it waits for the run, and the id its answers are kept by in `ids`. */
interface Crossing {
  readonly data: unknown;
  readonly waits: boolean;
  readonly idIn: (ids: DataIds) => number;
}

/** The id answers to `data` are kept by in `ids`: one for equal data, each object worked out once (SPEC §11). */
function dataId(data: unknown, ids: DataIds, worked: Map<object, number>): number {
  if (typeof data !== "object" || data === null) {
    return getOrCreate(ids, `${typeof data} ${String(data)}`, () => ids.size);
  }
  const known = worked.get(data);
  if (known !== undefined) return known;
  const parts = Array.isArray(data)
    ? `[${data.map((item) => dataId(item, ids, worked)).join(",")}]`
    : `{${Object.entries(data)
        .map(([key, item]) => `${JSON.stringify(key)}:${dataId(item, ids, worked)}`)
        .join(",")}}`;
  const id = getOrCreate(ids, parts, () => ids.size);
  worked.set(data, id);
  return id;
}

/** Takes any arguments and does nothing: a call of it passes what a call of a host function passes. */
const passing = (..._: unknown[]): void => {};

/** Whether `arg` crosses to a host as data once the run answers what it waits for (SPEC §10.3, §10.4). */
const crossesAtRun = (arg: Value): boolean => toArgument(arg, { formula: () => true }) !== undefined;

/** A host's functions, called with data, and answering once for each set of arguments (SPEC §10.2, §12.1). */
export class HostFunctions {
  /** What this load or run read of each function it asked, by its arguments; a constant's answers are its load's. */
  private readonly asked = new WeakMap<HostFunction, Map<string, Value>>();
  /** Each answer as each contract that reads it holds it, so that it is judged once. */
  private readonly held = new WeakMap<Value, WeakMap<ContractCheck, Value>>();
  /** Where the document read the host's datum each field read later is in, which is where it is said refused. */
  private readonly readSites = new WeakMap<Binding, Span>();
  /** Each argument as it crossed to the host, by identity: a value crosses once however many calls pass it. */
  private readonly crossings = new WeakMap<Value, Crossing>();
  /** The ids this load's or run's own answers are kept by; a constant function's are the load's. */
  private readonly dataIds: DataIds = new Map();

  constructor(private readonly evaluator: Evaluator) {}

  /** What the host answers `fn` for `args`, as data, once for each set, held to its contract (SPEC §10.3, §10.5). */
  answer(fn: HostFunctionValue, args: readonly Value[], at: Applying): Value {
    const evaluator = this.evaluator;
    const path = fn.answersTo?.path ?? [];
    const crossings: Crossing[] = [];
    for (const arg of args) {
      // A shape cannot know the data its claims give the call, so the host is not asked (SPEC §10.2).
      if (this.leftOpen(arg, at)) return awaiting(...args.map((given, index) => [at.written[index], given] as const));
      const crossing = this.crossingOf(arg);
      if (!crossing) return BOTTOM;
      if (crossing.waits && at.call) {
        return this.refusedArgument(args, path, at) ?? evaluator.formulas.of(at.call.expr, at.call.scope);
      }
      if (crossing.data === undefined) return this.notData(arg, path, at);
      crossings.push(crossing);
    }
    const constant = evaluator.loadMemory.constantAnswers.get(fn.host);
    const answers = constant ?? getOrCreate(this.asked, fn.host, () => new Map<string, Value>());
    // A constant function's answers are the load's, kept by ids its runs share; any other's are this run's own (SPEC §10.2).
    const ids = constant ? evaluator.loadMemory.constantDataIds : this.dataIds;
    const key = crossings.map((crossing) => crossing.idIn(ids)).join(",");
    let read = answers.get(key);
    if (!read) {
      if (!evaluator.budget.spendStep()) return BOTTOM;
      const data = crossings.map((crossing) => crossing.data);
      // Passing the arguments is this host's work: past its stack, `budget-depth`, never the host's failure (SPEC §11).
      passing(...data);
      read = this.answerOf(() => fn.host(...data), { path, span: at.span, constant: constant !== undefined });
      answers.set(key, read);
    }
    return this.heldTo(fn.answersTo, read, args, at);
  }

  /** Why an argument of a call of the function at `path` cannot cross to the host, whatever it answers (SPEC §10.3). */
  refusedArgument(args: readonly Value[], path: Path, at: Applying): Value | undefined {
    for (const arg of args) {
      this.evaluator.thunks.forceWhole(arg);
      if (this.leftOpen(arg, at) || crossesAtRun(arg)) continue;
      return this.notData(arg, path, at);
    }
    return undefined;
  }

  /** Whether `arg`, read in a shape, awaits what its claims give: a constraint the shape leaves open, or a container it writes that does not answer (SPEC §4.3, §10.2). */
  private leftOpen(arg: Value, at: Applying): boolean {
    if (!isInsideShape(at.call?.scope)) return false;
    this.evaluator.thunks.forceWhole(arg);
    return awaitsAnswer(arg);
  }

  private notData(arg: Value, path: Path, at: Applying): Value {
    const refused = saying(pathText(path), `the host takes data, and ${valueText(arg)} is not data`);
    return this.evaluator.within({ path }, () => this.evaluator.fail("type-mismatch", refused, at.span));
  }

  /** `arg` as it crosses to a host, charged as an export is: each value once, unless it waits for the run (SPEC §10.4, §11). */
  private crossingOf(arg: Value): Crossing | undefined {
    const kept = this.crossings.get(arg);
    if (kept) return kept;
    const evaluator = this.evaluator;
    evaluator.thunks.forceWhole(arg);
    let waits = false;
    const atRun = new Map<Value, Value>();
    const valueAtRun = (formula: ValueOf<"formula">): Value =>
      getOrCreate(atRun, formula, () => {
        const value = evaluator.formulas.valueAtRun(formula);
        evaluator.thunks.forceWhole(value);
        return value;
      });
    const asData: ExportOptions = {
      exact: exactAsData,
      instant: (ms) => new Date(ms),
      // An argument that holds a formula crosses with it evaluated, so the call waits for the run (SPEC §10.4).
      formula: (formula) => {
        if (evaluator.formulas.waits(formula)) {
          waits = true;
          return undefined;
        }
        return toArgument(valueAtRun(formula), asData);
      },
    };
    const asKey: ExportOptions = { ...ANSWER_KEY, formula: (f) => toArgument(valueAtRun(f), asKey) };
    const data = toArgument(arg, asData);
    const idsIn = new Map<DataIds, number>();
    const idIn = (ids: DataIds): number =>
      getOrCreate(idsIn, ids, () => dataId(toArgument(arg, asKey), ids, new Map()));
    const crossing: Crossing = { data, waits, idIn };
    if (waits) return crossing;
    if (!evaluator.budget.spendExport(exportSize(arg, { argument: true }))) return undefined;
    this.crossings.set(arg, crossing);
    return crossing;
  }

  /** `read`, an answer to `args`, as the contract `check` holds it: the shape its function gives it (SPEC §10.3). */
  private heldTo(check: ContractCheck | undefined, read: Value, args: readonly Value[], at: Applying): Value {
    if (!check || read.kind === "bottom") return read;
    const { shape } = check;
    if (shape.kind !== "function") return read;
    const byCheck = getOrCreate(this.held, read, () => new WeakMap<ContractCheck, Value>());
    return getOrCreate(byCheck, check, () => {
      const contracts = this.evaluator.contracts;
      return contracts.hold(read, { ...check, shape: contracts.answerShape(shape, args, at) });
    });
  }

  /** The document reads `field` at `readAt`, said refused there if the host's datum has no value (SPEC §12.6). */
  fieldAnswer(field: Binding, read: () => unknown, { check, readAt }: { check?: ContractCheck; readAt?: Span }): Value {
    const evaluator = this.evaluator;
    const span = check?.span ?? (readAt && evaluator.placed(readAt)) ?? this.readSites.get(field) ?? field.span;
    const constant = field.hostConstant === true || !evaluator.atRun;
    return this.answerOf(read, { path: check?.path ?? pathOf(field), span, constant, field: true });
  }

  /** What the host answers when `read`, as treadle reads it, or ⊥ where it cannot answer (SPEC §10.2, §12.6). */
  private answerOf(
    read: () => unknown,
    reading: { path: Path; span: Span; constant: boolean; field?: boolean },
  ): Value {
    let raw: unknown;
    try {
      raw = read();
    } catch (thrown) {
      const why = reasonOf(thrown);
      const said = saying(pathText(reading.path), `the host could not answer${why ? ` — ${why}` : ""}`);
      return this.evaluator.within({ path: reading.path }, () =>
        this.evaluator.fail("host-failure", said, reading.span),
      );
    }
    return this.hostData(raw, reading);
  }

  /** `raw`, host data, as this load or run reads it, refused at `span` after `said`; functions kept (SPEC §10.2). */
  hostData(
    raw: unknown,
    {
      path = [],
      span,
      said = pathText(path),
      constant = false,
      field = false,
    }: { path?: Path; span: Span; said?: string; constant?: boolean; field?: boolean },
  ): Value {
    const evaluator = this.evaluator;
    const kept = evaluator.loadMemory.constantAnswers;
    return hostValue(raw, {
      budget: evaluator.budget,
      path,
      unitOf: (name) => evaluator.units.unitOf(name, span),
      force: (item) => evaluator.thunks.force(item),
      onRefusal: ({ reason, code }) =>
        evaluator.within({ path }, () => evaluator.fail(code, saying(said, reason), span)),
      deferred: (binding) => this.readSites.set(binding, span),
      field,
      ...(constant ? { constant: { keep: (host) => getOrCreate(kept, host, () => new Map()) } } : {}),
    });
  }
}
