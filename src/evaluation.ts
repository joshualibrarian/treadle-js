import type { BudgetSpent } from "./budgets.ts";
import type { Declarations } from "./declarations.ts";
import type { TreadleError } from "./errors.ts";
import type { Fragment } from "./source.ts";
import type { StructValue, ValueOf } from "./value.ts";

/** A loaded bundle (SPEC §3.6): its value, what the load said and what it declares, which runs and reflection read. */
export interface Evaluation {
  /** The bundle's value: ⊥ where a budget stopped the load, or its verification from then on (SPEC §11). */
  readonly root: StructValue | ValueOf<"bottom">;
  /** What the load found reading the bundle, in the order of their places: those said of another load's fragment first, then by fragment in load order, two at one place in field order (SPEC §12.2); `verify` gives these and every other error. */
  readonly found: readonly TreadleError[];
  /** The bundle's measures, facets and oracle contracts, with the host's; none where a budget stopped the load (SPEC §11, §12.3). */
  readonly declarations: Declarations;
  /** Each fragment the load read, in load order, the standard library's first, each the very object the host gave: what `span.fragmentIndex` indexes. */
  readonly fragments: readonly Fragment[];
  /** What the load spent of its budgets (SPEC §11). */
  readonly budget: BudgetSpent;
}
