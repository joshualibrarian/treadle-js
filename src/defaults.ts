import type { MarkedArm } from "./arm-comparison.ts";
import type { TreadleError } from "./errors.ts";
import type { Arm, ValueOf } from "./value.ts";

/** One way meets made an arm: how many times it carries each written disjunction's `*` (SPEC §3.4). */
export type Way = ReadonlyMap<number, number>;

/** Every way meets made an arm; none for an arm no `*` marks. */
export type Marks = readonly Way[];

// Marks need only be told apart, so one count serves every load.
let markings = 0;

/** A written disjunction's `*`: every arm it marks carries it, however the arm is met. */
export const newMarking = (): Marks => [new Map([[markings++, 1]])];

const wayKey = (way: Way): string =>
  [...way]
    .sort(([a], [b]) => a - b)
    .map(([marking, times]) => `${marking}:${times}`)
    .join(",");

function distinct(ways: readonly Way[]): Marks {
  const seen = new Set<string>();
  return ways.filter((way) => {
    const key = wayKey(way);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Two sets of ways as one, each way once. */
export function mergedMarks(a: Marks | undefined, b: Marks | undefined): Marks | undefined {
  if (!a?.length) return b?.length ? b : undefined;
  if (!b?.length) return a;
  return distinct([...a, ...b]);
}

/** The marks of a meet of arms: each way of making one with each way of making the others, counted together. */
export function marksOfMeeting(marks: readonly (Marks | undefined)[]): Marks | undefined {
  let ways: Way[] = [new Map()];
  for (const more of marks) {
    if (!more?.length) continue;
    ways = ways.flatMap((way) =>
      more.map((other) => {
        const sum = new Map(way);
        for (const [marking, times] of other) sum.set(marking, (sum.get(marking) ?? 0) + times);
        return sum;
      }),
    );
  }
  const made = ways.filter((way) => way.size > 0);
  return made.length ? distinct(made) : undefined;
}

/** `arms`, each the default where it carries every surviving mark as often as any arm does, else any (SPEC §3.4). */
function withDefaultsDecided(arms: readonly MarkedArm[]): Arm[] {
  const most = new Map<number, number>();
  for (const { marks } of arms) {
    for (const way of marks ?? []) {
      for (const [marking, times] of way) most.set(marking, Math.max(most.get(marking) ?? 0, times));
    }
  }
  const carriesAll = (ways: Marks | undefined): boolean =>
    (ways ?? []).some((way) => [...most].every(([marking, times]) => way.get(marking) === times));
  const together = most.size > 0 && arms.some(({ marks }) => carriesAll(marks));
  return arms.map(({ value, marks, via }) => ({
    value,
    isDefault: together ? carriesAll(marks) : Boolean(marks?.length),
    ...(marks?.length ? { marks } : {}),
    ...(via ? { via } : {}),
  }));
}

/** A disjunction of `arms`, its default decided by their marks; more than one keeps `ambiguity` to say when read. */
export function disjunctionOf(arms: readonly MarkedArm[], ambiguity?: TreadleError): ValueOf<"disjunction"> {
  const decided = withDefaultsDecided(arms);
  const ambiguous = decided.filter((arm) => arm.isDefault).length > 1;
  return { kind: "disjunction", arms: decided, ...(ambiguous && ambiguity ? { ambiguity } : {}) };
}
