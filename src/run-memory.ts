import type { Expr } from "./ast.ts";
import type { Budget } from "./budgets.ts";
import { getOrCreate } from "./collections.ts";
import { EditsWritten } from "./edits.ts";
import type { Binding } from "./fields.ts";
import { ComputedNames } from "./place.ts";
import type { Ratio } from "./ratio.ts";
import type { Span } from "./source.ts";
import {
  type HostFunction,
  isKeyed,
  type KeyedValue,
  SCALAR_KINDS,
  type ShapeMark,
  type Value,
  writtenBodyOf,
} from "./value.ts";

/** A longer string argument keys a call by its identity. */
const LONGEST_STRING_KEY = 64;
/** The most values one run keeps, and the most the runs of a load keep in common, at once. */
const MOST_KEPT_BY_A_RUN = 1 << 16;
const MOST_KEPT_BY_A_LOAD = 1 << 14;
/** The steps a value must have cost to be worth keeping. */
const WORTH_KEEPING = 16;
const NO_ARGUMENTS: readonly Value[] = [];

/** A call that gave a container, whose fields are kept as the call is: by its function, arguments and path. */
export interface Giver {
  member: RunMember;
  args: readonly Value[];
  key: string;
}

/** What keeps values by key: a function's or formula's calls, a load's or a run's. */
interface Keeper {
  kept?: Map<string, Kept>;
}

/** A function or formula as the runs of a load know it: its body's bit, and its calls that read nothing of a run. */
interface LoadMember extends Keeper {
  bit: bigint;
}

/** A function or formula as one run knows it. */
interface RunMember extends Keeper {
  load?: LoadMember;
  /** A function the run made, which no other computation can reach, so nothing that applies it is kept. */
  local: boolean;
}

/** What computing a value read: the function bodies it entered, the run, a function the run made. */
interface Reads {
  /** A bit for each function body it entered. */
  entered: bigint;
  readsTheRun: boolean;
  local: boolean;
}

/** A value kept, which no function the run made computed. */
interface Kept extends Reads {
  value: Value;
  local: false;
  /** The steps computing it took, with those of what it read kept. */
  cost: number;
}

interface Computing extends Reads {
  member: RunMember;
  args: readonly Value[];
  /** How a call's body is read: inside a shape or not, and the shape its literals are in. */
  reading: string;
  key: string | undefined;
  field: Binding | undefined;
  bit: bigint;
  stepsBefore: number;
  saved: number;
  saidBefore: number;
}

/** Ids of the data arguments export to: one for equal data, by its kind and its parts' ids. */
export type DataIds = Map<string, number>;

/** What a load and its runs keep in common: calls that read no run, spans as placed, constant functions' answers. */
export class LoadMemory {
  /** What each key rule's pattern answered of each name, for the load and its runs: a pattern a base holds answers each
   *  load over it afresh. */
  readonly patternAnswers = new WeakMap<object, Map<string, boolean>>();
  /** The oracles the host handed over at load, which `$name` reads at the load and its runs (SPEC §10.2). */
  readonly constants = new Map<string, Binding>();
  /** What each host function handed over at load answered, by arguments, for the load and its runs (SPEC §10.2). */
  readonly constantAnswers = new WeakMap<HostFunction, Map<string, Value>>();
  /** Each kind of data an argument of a constant host function exports to, by an id the load and its runs share. */
  readonly constantDataIds: DataIds = new Map();
  readonly placedSpans = new WeakMap<Span, Span>();
  /** Where the load's edits are written: an error said inside one offers no `=` hint (SPEC §9). */
  readonly edits = new EditsWritten();
  /** The bodies of the functions a cycle of calls by name runs through, refused at load: a call of one is ⊥ (SPEC §7.1). */
  readonly recursiveBodies = new WeakSet<Expr>();
  /** What each computed key the load read gave, which its runs read as the load did (SPEC §3.5). */
  readonly computedNames = new ComputedNames();
  /** What the runs of the load keep in common. */
  readonly kept = new Keeping(MOST_KEPT_BY_A_LOAD);
  /** The claims whose ring, or none, a walk decided that forced nothing: a fact of what was already made, so every
   *  run of the load reads it as decided (SPEC §3.2). */
  readonly rings = { decided: new WeakSet<Value>(), ringed: new WeakSet<Value>() };
  /** The values the load read whole: data that is one value in every run, so a call taking one is the same call in each. */
  readonly readWhole = new WeakSet<Value>();
  private readonly members = new WeakMap<Value, LoadMember>();
  private readonly bodyBits = new WeakMap<Expr, bigint>();
  private readonly identities = new WeakMap<Value, number>();
  private nextBit = 1n;
  private nextIdentity = 0;

  memberOf(what: Value): LoadMember {
    return getOrCreate(this.members, what, () => ({ bit: this.bitOf(what) }));
  }

  /** A value the load read whole, by an id its runs share. */
  identityOf(value: Value): number {
    return getOrCreate(this.identities, value, () => this.nextIdentity++);
  }

  /** A function body's bit, which what enters it carries, so the document's text bounds the bits; a formula has none, a cycle among formulas being `Formulas.running`'s to find. */
  private bitOf(what: Value): bigint {
    const body = what.kind === "function" ? writtenBodyOf(what)?.body : undefined;
    if (!body) return 0n;
    return getOrCreate(this.bodyBits, body, () => {
      const bit = this.nextBit;
      this.nextBit <<= 1n;
      return bit;
    });
  }
}

/** Values kept by keeper and key, at most `most` at once: past it, the cheaper half is forgotten, so what cost most is kept longest. */
class Keeping {
  private keptInOrder: { keeper: Keeper; key: string; cost: number }[] = [];

  constructor(private readonly most: number) {}

  keep(keeper: Keeper, key: string, kept: Kept): void {
    if (this.keptInOrder.length >= this.most) this.forgetTheCheaperHalf();
    keeper.kept ??= new Map();
    if (!keeper.kept.has(key)) this.keptInOrder.push({ keeper, key, cost: kept.cost });
    keeper.kept.set(key, kept);
  }

  /** The earlier kept goes first between two that cost the same. */
  private forgetTheCheaperHalf(): void {
    const byCost = [...this.keptInOrder].sort((a, b) => a.cost - b.cost);
    const forgotten = new Set(byCost.slice(0, byCost.length >> 1));
    for (const { keeper, key } of forgotten) keeper.kept?.delete(key);
    this.keptInOrder = this.keptInOrder.filter((entry) => !forgotten.has(entry));
  }
}

/** What one run keeps of what it computes: formulas' values and calls' by their arguments (SPEC §10.4). */
export class RunMemory {
  private readonly members = new WeakMap<Value, RunMember>();
  private readonly kept = new Keeping(MOST_KEPT_BY_A_RUN);
  private readonly computing: Computing[] = [];
  private depth = 0;
  private readonly identities = new WeakMap<object, number>();
  private readonly givers = new WeakMap<Map<string, Binding>, Giver>();
  /** What computing each field of a call's container read, for whatever reads the field once it is done. */
  private readonly fieldReads = new WeakMap<Binding, Reads>();
  private nextIdentity = 0;
  /** The bits of what is being computed. */
  private active = 0n;

  constructor(
    private readonly load: LoadMemory,
    /** How many errors the run was offered so far: what tells that computing a value said something. */
    private readonly said: () => number,
    private readonly budget: Budget,
  ) {}

  /** What was kept of a formula, or a call with `args`, entering nothing being computed; else computed until `end`. */
  begin(
    what: Value,
    {
      args = NO_ARGUMENTS,
      inShape = false,
      shape,
    }: { args?: readonly Value[]; inShape?: boolean; shape?: ShapeMark | undefined } = {},
  ): Value | undefined {
    const member = this.memberOf(what);
    const reading = `${inShape ? "s" : ""}${shape ?? ""}|`;
    let key: string | undefined;
    if (member.load?.kept || member.kept) {
      key = this.keyOf(args, reading);
      const kept = this.keptAt(member, key);
      if (kept) return kept.value;
    }
    this.push({
      member,
      args,
      reading,
      key,
      field: undefined,
      bit: member.load?.bit ?? 0n,
      readsTheRun: what.kind === "formula",
    });
    return undefined;
  }

  /** The call that gave the container `binding` is a field of, where the container still holds it as it was given. */
  giverOf(binding: Binding): Giver | undefined {
    const fields = binding.scope.fields;
    const giver = this.givers.get(fields);
    return giver && binding.key !== undefined && fields.get(binding.key) === binding ? giver : undefined;
  }

  /** What was kept of the field `binding` of what `giver` gave, as `begin` does for a call. */
  beginField(giver: Giver, binding: Binding): Value | undefined {
    const key = `${giver.key}.${binding.key!.length}:${binding.key}`;
    const kept = this.keptAt(giver.member, key);
    if (kept) {
      this.fieldReads.set(binding, kept);
      return kept.value;
    }
    this.push({
      member: giver.member,
      args: giver.args,
      reading: "",
      key,
      field: binding,
      bit: 0n,
      readsTheRun: false,
    });
    return undefined;
  }

  /** A field `beginField` began, read again once done: what is being computed reads what computing the field read. */
  readAgain(binding: Binding): void {
    const reads = this.depth > 0 ? this.fieldReads.get(binding) : undefined;
    if (reads) this.readByOuter(reads);
  }

  private keptAt(member: RunMember, key: string): Kept | undefined {
    const kept = member.load?.kept?.get(key) ?? member.kept?.get(key);
    if (!kept || (kept.entered & this.active) !== 0n) return undefined;
    if (this.depth > 0) {
      this.readByOuter(kept);
      this.computing[this.depth - 1]!.saved += kept.cost;
    }
    return kept;
  }

  private readByOuter(reads: Reads): void {
    const outer = this.computing[this.depth - 1]!;
    outer.entered |= reads.entered;
    if (reads.readsTheRun) outer.readsTheRun = true;
    if (reads.local) outer.local = true;
  }

  private push({
    member,
    args,
    reading,
    key,
    field,
    bit,
    readsTheRun,
  }: Pick<Computing, "member" | "args" | "reading" | "key" | "field" | "bit" | "readsTheRun">): void {
    const nested = (this.active & bit) !== 0n;
    this.active |= bit;
    this.computing[this.depth++] = {
      member,
      args,
      reading,
      key,
      field,
      bit: nested ? 0n : bit,
      entered: bit,
      readsTheRun,
      local: member.local,
      stepsBefore: this.budget.stepsTaken,
      saved: 0,
      saidBefore: this.said(),
    };
  }

  /** The end of what `begin` began: `value`, if it came, kept where it may be. */
  end(value: Value | undefined): void {
    const done = this.computing[--this.depth]!;
    if (done.bit !== 0n) this.active &= ~done.bit;
    const cost = this.budget.stepsTaken - done.stepsBefore + done.saved;
    if (this.depth > 0) {
      this.readByOuter(done);
      this.computing[this.depth - 1]!.saved += done.saved;
    }
    if (done.field) {
      this.fieldReads.set(done.field, { entered: done.entered, readsTheRun: done.readsTheRun, local: done.local });
    }
    if (isKeyed(value)) this.gave(done, value);
    if (value === undefined || done.local || cost < WORTH_KEEPING || !SCALAR_KINDS.has(value.kind)) return;
    if (this.said() !== done.saidBefore || this.budget.exhausted) return;
    let shared = !done.readsTheRun;
    for (const arg of done.args) {
      if (arg === value || (arg.at !== undefined && arg.at === value.at)) return;
      if (!this.sameInEveryRun(arg)) shared = false;
    }
    const kept: Kept = { value, entered: done.entered, readsTheRun: done.readsTheRun, local: false, cost };
    const key = done.key ?? this.keyOf(done.args, done.reading);
    if (shared && done.member.load) this.load.kept.keep(done.member.load, key, kept);
    else this.kept.keep(done.member, key, kept);
  }

  /** A container a call gave, where the runs of its load may share what its fields come to. */
  private gave(done: Computing, value: KeyedValue): void {
    if (done.readsTheRun || done.local || !done.args.every((arg) => this.sameInEveryRun(arg))) return;
    if (this.givers.has(value.fields)) return;
    this.givers.set(value.fields, {
      member: done.member,
      args: done.args,
      key: done.key ?? this.keyOf(done.args, done.reading),
    });
  }

  /** What is being computed reads an oracle's answer. */
  readsTheRun(): void {
    if (this.depth > 0) this.computing[this.depth - 1]!.readsTheRun = true;
  }

  /** A function this run made, which only this run can apply. */
  madeAtRun(value: Value): void {
    this.members.set(value, { local: true });
  }

  private memberOf(what: Value): RunMember {
    return getOrCreate(this.members, what, () => ({ load: this.load.memberOf(what), local: false }));
  }

  /** Each argument a scalar by its value, anything else by its identity, the load's where the load read it whole, after how the body is read. */
  private keyOf(args: readonly Value[], reading: string): string {
    let key = reading;
    for (const arg of args) key += this.argumentKey(arg);
    return key;
  }

  private argumentKey(value: Value): string {
    const role = "role" in value && value.role === "vocabulary" ? "v" : "";
    switch (value.kind) {
      case "number":
        return `${role}n${numberKey(value)}${value.fromHostNumber ? "h" : ""};`;
      case "quantity":
        return `${role}q${numberKey(value)}${value.unit};`;
      case "string":
        if (value.value.length > LONGEST_STRING_KEY) break;
        return `${role}s${value.value.length}:${value.value};`;
      case "boolean":
        return `${role}${value.value ? "t" : "f"};`;
      case "null":
        return `${role}z;`;
      case "instant":
        return `${role}i${value.ms};`;
      case "tagged":
        if (value.text.length > LONGEST_STRING_KEY) break;
        return `${role}c${value.tag}.${value.text.length}:${value.text};`;
      case "key":
        return value.terms
          ? `${role}u${value.key.length}:${value.key};`
          : `${role}k${value.axis}.${value.key.length}:${value.key};`;
    }
    if (this.load.readWhole.has(value)) return `w${this.load.identityOf(value)};`;
    return `#${getOrCreate(this.identities, value, () => this.nextIdentity++)};`;
  }

  /** An argument every run of the load reads as one value: a scalar, or what the load read whole. */
  private sameInEveryRun(value: Value): boolean {
    return isScalar(value) || this.load.readWhole.has(value);
  }
}

const isScalar = (value: Value): boolean =>
  SCALAR_KINDS.has(value.kind) && (value.kind !== "string" || value.value.length <= LONGEST_STRING_KEY);

const numberKey = (number: { value: number; exact?: Ratio }): string => {
  if (!number.exact) return `f${number.value}`;
  return number.exact.denominator === 1n && Number.isSafeInteger(number.value)
    ? `${number.value}`
    : `${number.exact.numerator}/${number.exact.denominator}`;
};
