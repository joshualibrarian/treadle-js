import { type Document, type Entry, type ExprOf, type Field, isPlainField } from "./ast.ts";
import type { NumberBudget } from "./budgets.ts";
import type { ErrorCode } from "./errors.ts";
import { exp, log, log10 } from "./fdlibm.ts";
import { quoted } from "./message-text.ts";
import { floatValue, isPositive, numberValueOf } from "./numbers.ts";
import { exactRatioOf } from "./ratio.ts";
import { unitTerms } from "./unit-text.ts";
import { quantityValue } from "./units.ts";
import type { Value, ValueOf } from "./value.ts";
import { valueText } from "./value-text.ts";

/** What a built-in of one argument gives: a value, an error, or an exact number past `numberBits`, which the budget reports. */
export type BuiltInOutcome = { value: Value } | { code: ErrorCode; message: string } | { exhausted: true };

/** `ln`, `log10` and `exp` (SPEC §5.4): fdlibm's doubles, of a number's nearest double; a logarithm's argument is positive. */
function primitive(
  name: string,
  compute: (x: number) => number,
  { logarithm }: { logarithm: boolean },
): (arg: Value) => BuiltInOutcome {
  const called = quoted(`math.${name}`);
  return (arg) => {
    if (arg.kind === "quantity") {
      const shown = valueText(arg);
      return {
        code: "type-mismatch",
        message: `${called} takes a number, and ${shown} is a quantity — take its ratio to a unit, as in ${quoted(`math.${name}(${shown} / 1${arg.unit})`)}`,
      };
    }
    if (arg.kind !== "number") {
      return { code: "type-mismatch", message: `${called} takes a number, not ${valueText(arg)}` };
    }
    const written = quoted(`math.${name}(${valueText(arg)})`);
    if (!Number.isFinite(arg.value)) {
      return { code: "out-of-range", message: `${written}: its argument is past what a double holds` };
    }
    if (logarithm && !(arg.value > 0)) {
      const refused = isPositive(arg) ? `, and ${valueText(arg)} converts to 0.0` : `, not ${valueText(arg)}`;
      return { code: "out-of-range", message: `${called} takes a positive number${refused}` };
    }
    const result = compute(arg.value);
    if (!Number.isFinite(result)) {
      return { code: "out-of-range", message: `${written} is past what a double holds` };
    }
    return { value: floatValue(result === 0 ? 0 : result) };
  };
}

/** `math.exact(x)` (SPEC §5.3): a float as the exact number every finite double is; an exact number as it is. */
function exact(arg: Value, budget: NumberBudget): BuiltInOutcome {
  if (arg.kind !== "number" && arg.kind !== "quantity") {
    return {
      code: "type-mismatch",
      message: `${quoted("math.exact")} takes a number or a quantity, not ${valueText(arg)}`,
    };
  }
  const ratio = arg.exact ?? exactRatioOf(arg.value);
  if (!budget.allowsExactNumber(ratio.numerator, ratio.denominator)) return { exhausted: true };
  const number = numberValueOf({ value: arg.value, exact: ratio });
  return { value: arg.kind === "number" ? number : quantityValue(number, unitTerms(arg)) };
}

/** The built-ins applied to one argument as it is, each with its doc: the primitives, fdlibm's so every implementation agrees, and `math.exact`. */
const BUILT_INS_OF_ONE = [
  ["ln", primitive("ln", log, { logarithm: true }), "The natural logarithm of x: a float, fdlibm's (SPEC §5.4)."],
  [
    "log10",
    primitive("log10", log10, { logarithm: true }),
    "The logarithm of x in base ten: a float, fdlibm's (SPEC §5.4).",
  ],
  ["exp", primitive("exp", exp, { logarithm: false }), "e raised to the power x: a float, fdlibm's (SPEC §5.4)."],
  [
    "exact",
    exact,
    "x as the exact number it is: a float to the ratio it holds, an exact number itself, a quantity in its unit (SPEC §5.3).",
  ],
] as const;

/** `math.sum(elements)`, `math.fold(elements, start, step)`, each with its doc: each element in order, added or carried through `step`. */
const ITERATING = [
  ["sum", ["elements"], "The elements added left to right, from the first; 0 for none (SPEC §7.5)."],
  [
    "fold",
    ["elements", "start", "step"],
    "start carried through step(carried, element) for each element in order (SPEC §7.5).",
  ],
] as const;

export type Iterating = (typeof ITERATING)[number][0];

interface MathBuiltIn {
  readonly function: ValueOf<"function">;
  readonly doc: string;
}

/** Each built-in member of the standard library's `math` struct, which a document calls as any function (SPEC §12.5). */
const MATH_BUILT_INS = new Map<string, MathBuiltIn>([
  ...BUILT_INS_OF_ONE.map(([name, builtIn, doc]): [string, MathBuiltIn] => [
    name,
    { function: { kind: "function", name: `math.${name}`, parameters: ["x"], applies: { builtIn } }, doc },
  ]),
  ...ITERATING.map(([name, parameters, doc]): [string, MathBuiltIn] => [
    name,
    {
      function: { kind: "function", name: `math.${name}`, parameters: [...parameters], applies: { iterates: name } },
      doc,
    },
  ]),
]);

/** The built-in a `builtIn` body names. */
export const mathBuiltIn = (name: string): ValueOf<"function"> | undefined => MATH_BUILT_INS.get(name)?.function;

/** Whether a struct holds the built-ins already. */
const holdsBuiltIns = (struct: ExprOf<"struct">): boolean =>
  struct.entries.some((entry) => isPlainField(entry) && entry.value.kind === "builtIn");

/** `document` with the built-ins added to its `math` struct, where the standard library's `math` holds them. */
export function withMathBuiltIns(document: Document): Document {
  const isMath = (entry: Entry): entry is Field => isPlainField(entry) && entry.name === "math";
  return {
    ...document,
    entries: document.entries.map((entry) => {
      if (!isMath(entry) || entry.value.kind !== "struct" || holdsBuiltIns(entry.value)) return entry;
      const span = entry.value.span;
      const builtIns: Field[] = [...MATH_BUILT_INS].map(([name, { doc }]) => ({
        kind: "field",
        name,
        definition: false,
        annotation: false,
        value: { kind: "builtIn", name, span },
        docs: [doc],
        keySpan: span,
        span,
      }));
      return { ...entry, value: { ...entry.value, entries: [...entry.value.entries, ...builtIns] } };
    }),
  };
}
