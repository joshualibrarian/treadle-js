import type { Budget } from "./budgets.ts";
import type { Path } from "./fields.ts";
import type { Span } from "./source.ts";
import { isKeyed, type Value } from "./value.ts";

/** Where a walk reaches a value: its path from where the walk began, and where what is said of it is said. */
export interface Reached {
  readonly path: Path;
  /** Worked out only where something is said there. */
  readonly span: () => Span;
}

/** Reaches a child, `at` working out where, which a walk asks only where it enters the child or something takes its place; answers what takes its place where something does. */
export type Reach<At extends Reached> = (child: Value, at: () => At) => Value | undefined;

/** A walk over a value graph, each value entered once, outermost first; `At`, what it carries on a path. */
export interface Walk<At extends Reached = Reached> {
  /** Reaches each value the walk goes on to below `holder`, putting in its place what `reach` answers. */
  children: (holder: Value, at: At, reach: Reach<At>) => void;
  /** A level for each value entered, a root's level `depth`, and a step for each that holds parts; spent, it goes no further (SPEC §11). */
  budget?: Budget;
  depth?: number;
  /** What takes a child's place before the walk reaches it. */
  replace?: (child: Value, at: () => At) => Value;
  /** What takes the place of a child the walk has entered already, reached again, where anything does. */
  again?: (child: Value, at: () => At) => Value | undefined;
  enter?: (value: Value, at: At) => void;
  leave?: (value: Value) => void;
}

/** A walk from roots, each call one root at its level of depth, no value entered twice across calls. */
export function walker<At extends Reached>(walk: Walk<At>): (root: Value, at: At, depth?: number) => void {
  const seen = new Set<Value>();
  let depth = 0;
  const visit = (current: Value, at: At, level: number): void => {
    const { budget } = walk;
    if (budget && ((holdsParts(current) && !budget.spendStep()) || !budget.allowsDepth(level))) return;
    seen.add(current);
    walk.enter?.(current, at);
    const outer = depth;
    depth = level;
    walk.children(current, at, reach);
    depth = outer;
    walk.leave?.(current);
  };
  const reach: Reach<At> = (child, at) => {
    const value = walk.replace ? walk.replace(child, at) : child;
    if (seen.has(value)) return walk.again?.(value, at) ?? (value === child ? undefined : value);
    visit(value, at(), depth + 1);
    return value === child ? undefined : value;
  };
  return (root, at, level = walk.depth ?? 1) => {
    if (!seen.has(root)) visit(root, at, level);
  };
}

/** Whether a walk could go on below `value`: fields, items, arms or parts, or a value deferred. */
export const holdsParts = (value: Value): boolean =>
  isKeyed(value) ||
  value.kind === "list" ||
  value.kind === "disjunction" ||
  value.kind === "conjunction" ||
  value.kind === "deferred";
