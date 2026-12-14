/** Whether `thrown` is this host's stack running out, which a walk deeper than it allows meets (SPEC §11). */
export const isStackOverflow = (thrown: unknown): boolean =>
  thrown instanceof Error && /maximum call stack|stack overflow|too much recursion/i.test(thrown.message);

/** What `what` says where it nests within its budgets but deeper than this host's stack allows: `budget-depth` (SPEC §11). */
export const nestedTooDeep = (what: string): string => `${what} nests deeper than this host's stack allows`;

/** What `attempt` gives, or what `overflowed` gives where it nests deeper than this host's stack allows (SPEC §11). */
export function withinHostStack<T>(attempt: () => T, overflowed: () => T): T {
  try {
    return attempt();
  } catch (thrown) {
    if (isStackOverflow(thrown)) return overflowed();
    throw thrown;
  }
}
