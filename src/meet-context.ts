import type { ArmReader } from "./arm-comparison.ts";
import type { Budget } from "./budgets.ts";
import type { Declarations } from "./declarations.ts";
import type { Refutation } from "./disjunction-meet.ts";
import type { TreadleError } from "./errors.ts";
import type { Binding, FieldOrders, Path } from "./fields.ts";
import type { Gathered } from "./fold.ts";
import type { Meet, MeetMemory } from "./meet.ts";
import type { Later } from "./placement.ts";
import type { Span } from "./source.ts";
import type { Aside } from "./sweep.ts";
import type { KeyedValue, Value, ValueOf } from "./value.ts";

/** Whether an arm of a disjunction lands where it is met; one that does not is read as written (SPEC §3.5). */
export type Landing = (arm: Value) => boolean;

/** @internal How a load's evaluator takes part in a meet; a host's meet, without them, reads and judges at once. */
export interface MeetHooks {
  /** The orders the other operands of a chain give two sequences that meet at `path`. */
  orders?: (path: Path) => FieldOrders;
  /** How arms compared for equality read a field or a definition not yet read. */
  readToCompare?: ArmReader;
  /** Containers of one kind gathered in one pass, each field folded from those that name it (SPEC §3.3). */
  gather?: (meet: Meet, terms: readonly Gathered[], path: Path) => Value;
  /** A read that stops where it reaches a shape still being built. */
  guard?: (read: () => Value) => Value | undefined;
  /** Each arm of a disjunction read whole, as far as built, what each says of itself said; a claim's arm that `lands` decides its fields where it lands (SPEC §3.5, §12.2). */
  readArms?: (disjunction: ValueOf<"disjunction">, lands: Landing) => void;
  /** A field's value, forced where it is not yet read. */
  read?: (field: Binding) => Value;
  /** `body`, read as a probe reads: what the load's folds say while it runs, kept with what it read, or taken back (SPEC §3.4). */
  probe?: <T>(body: () => T) => { value: T; kept: (keeps: boolean) => void };
  /** Where a conflict an arm's own meet introduced makes it ⊥ in the container it makes: a ⊥ no operand held. */
  refutes?: (arm: Value, operands: readonly Value[]) => Refutation | undefined;
  /** Values at `path` no field holds, judged where they are written once the load is whole (SPEC §12.2). */
  setAside?: (path: Path, values: readonly Aside[]) => void;
  /** Where what a meet made when a field was first read says is said: a load's meet says it to the load. */
  report?: (errors: readonly TreadleError[]) => void;
  /** Whether `at` lies in an edit, whose replacement no `=` written inside it would change (SPEC §9). */
  writtenInEdit?: (at: Span) => boolean;
}

/** @internal Where a meet is: its `hooks`, where it and its operands are written, and how it judges. */
export interface MeetContext {
  hooks?: MeetHooks;
  /** The units the conversion law reads, `1h & 60min` one point, and the facets a stamp names. */
  declarations?: Partial<Pick<Declarations, "units" | "facets">>;
  /** Where the meet is written: what its conflicts are reported at. */
  span?: Span;
  /** The load's or the run's budget, which the meet spends. */
  budget?: Budget;
  /** Where the operand that brings the later value is written: a conflict points into it, or at it (SPEC §12.2). */
  later?: Later;
  /** Where the operand that brings the earlier value is written. */
  earlier?: Span;
  /** Where the claims' contributions are written, a chain's or a fragment's: what is written there is the claim's. */
  claimSpans?: readonly Span[];
  /** The first operand is the one the later operand brings. */
  swapped?: boolean;
  /** Closedness is judged at the end of the load, so a claim is checked against every shape it meets together. */
  deferClosedness?: boolean;
  /** Only whether the meet says anything is read, never what it says. */
  quiet?: boolean;
  /** Each field is met as the meet is made, but where a read reaches what is still being built: what no sweep visits. */
  atOnce?: boolean;
  /** What `=` at the later operand's entry would make of it (SPEC §9). */
  laterEntry?: LaterEntry;
  /** Both operands are shapes' contributions, whatever a formula of theirs reads: neither is a claim's (SPEC §12.2). */
  betweenShapes?: boolean;
  /** What the load's other meets learned of its values. */
  memory?: MeetMemory;
  /** The host meets two values of a load: what it finds is said where its values were written, and offers no edit (SPEC §12.6). */
  byHost?: boolean;
  /** The container what decides its fields is read for, which what the meet says is about, at whatever path it meets (SPEC §12.2). */
  about?: Path;
  /** Whether the chain the meet is made for writes `field` in its own text, which a value handed over never is (SPEC §9). */
  ownText?: (field: Binding) => boolean;
}

/** @internal What `=` at the later of two operands' entries would make of it: an edit of the earlier, where the chain writes both apart; no edit, where the chain is handed it; or nothing to say (SPEC §9). */
export type LaterEntry = "separate" | "handed-edit" | "none";

/** @internal Where a meet is as it meets: each changes for what a method meets, and back after (SPEC §12.2). */
export interface MeetState {
  /** Where the meet is written, or the field a fault of a field's meet is said at. */
  span: Span;
  /** The operands a method meets are in the other order than in the written meet. */
  swapped: boolean;
  /** What `=` at the later operand's entry would make of it (SPEC §9). */
  laterEntry: LaterEntry;
  /** An arm is probed: what the meet says is read only for whether it says anything (SPEC §3.4). */
  probing: boolean;
  /** What two sides say of themselves meets: closedness is judged at once (SPEC §4.4). */
  annotating: boolean;
  /** Both operands are shapes' contributions, whatever a formula of theirs reads: neither is a claim's (SPEC §12.2). */
  betweenShapes: boolean;
  /** The shapes the claims being met conform to after, beside their own: a key one of them admits is refused by none yet (SPEC §3.3). */
  around: readonly KeyedValue[];
}
