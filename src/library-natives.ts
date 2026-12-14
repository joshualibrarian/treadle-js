import type { Arithmetic } from "./arithmetic.ts";
import type { ExprOf } from "./ast.ts";
import { fieldNamed } from "./names.ts";
import { integerValue, negate } from "./numbers.ts";
import type { Scope } from "./scope.ts";
import type { Span } from "./source.ts";
import type { NumberValue, Value } from "./value.ts";

/** Where a native form computes: the arithmetic its text's operators do, the call's place, and the scope its text reads names in. */
export interface NativeAt {
  readonly arithmetic: Arithmetic;
  readonly span: Span;
  readonly scope: Scope;
}

/** A standard library function computed as its text computes it, by the same operations, of plain numbers, where the library's functions its text reads are the library's own; undefined where only its text can say (SPEC §11, Appendix B). */
export type Native = (args: readonly Value[], at: NativeAt) => Value | undefined;

const ZERO = integerValue(0n);
const ONE = integerValue(1n);

const isPlainNumber = (value: Value | undefined): value is NumberValue =>
  value?.kind === "number" && value.role === undefined;

const isZero = (number: NumberValue): boolean => (number.exact ? number.exact.numerator === 0n : number.value === 0);

const holds = (answer: Value): boolean => answer.kind === "boolean" && answer.value;

/** `-x`, as the unary minus makes it. */
function negated(x: Value | undefined, { arithmetic, span }: NativeAt): NumberValue | undefined {
  if (!isPlainNumber(x)) return undefined;
  const value = arithmetic.withinLimits(negate(x), span);
  return isPlainNumber(value) ? value : undefined;
}

/** Whether `name`, read where the text reads it, is the library's function computed by `native`. */
function reads(name: string, native: Native, { scope }: NativeAt): boolean {
  const field = fieldNamed(scope, name);
  const value = field?.state === "done" ? field.value : undefined;
  return value?.kind === "function" && value.applies !== undefined && "body" in value.applies
    ? value.applies.native === native
    : false;
}

const abs: Native = ([x], at) => {
  const minus = negated(x, at);
  if (!isPlainNumber(x) || !minus) return undefined;
  return holds(at.arithmetic.operate("<", x, minus, at.span)) ? minus : x;
};

const min: Native = ([a, b], { arithmetic, span }) => {
  if (!isPlainNumber(a) || !isPlainNumber(b)) return undefined;
  return holds(arithmetic.operate("<", a, b, span)) ? a : b;
};

const max: Native = ([a, b], { arithmetic, span }) => {
  if (!isPlainNumber(a) || !isPlainNumber(b)) return undefined;
  return holds(arithmetic.operate("<", a, b, span)) ? b : a;
};

const clamp: Native = ([x, low, high], at) => {
  if (!x || !low || !high || !reads("min", min, at) || !reads("max", max, at)) return undefined;
  const raised = max([x, low], at);
  return raised && min([raised, high], at);
};

const floor: Native = ([x], { arithmetic, span }) => {
  if (!isPlainNumber(x)) return undefined;
  const fraction = arithmetic.operate("%", x, ONE, span);
  if (!isPlainNumber(fraction)) return undefined;
  if (holds(arithmetic.operate("==", fraction, ZERO, span))) return x;
  const truncated = arithmetic.operate("-", x, fraction, span);
  if (!isPlainNumber(truncated)) return undefined;
  if (!holds(arithmetic.operate("<", x, ZERO, span))) return truncated;
  const below = arithmetic.operate("-", truncated, ONE, span);
  return isPlainNumber(below) ? below : undefined;
};

const ceil: Native = ([x], at) => {
  const minus = negated(x, at);
  if (!minus || !reads("floor", floor, at)) return undefined;
  return negated(floor([minus], at), at);
};

const floorDiv: Native = ([a, b], at) => {
  if (!isPlainNumber(a) || !isPlainNumber(b) || isZero(b) || !reads("floor", floor, at)) return undefined;
  const quotient = at.arithmetic.operate("/", a, b, at.span);
  return isPlainNumber(quotient) ? floor([quotient], at) : undefined;
};

/** Each function as `math` writes it, and what computes it so. */
const NATIVES: ReadonlyMap<string, Native> = new Map([
  ["abs(x): x < -x ? -x : x", abs],
  ["min(a, b): a < b ? a : b", min],
  ["max(a, b): a < b ? b : a", max],
  ["clamp(x, low, high): min(max(x, low), high)", clamp],
  ["floor(x): x % 1 == 0 ? x : (x < 0 ? x - (x % 1) - 1 : x - (x % 1))", floor],
  ["ceil(x): -floor(-x)", ceil],
  ["floorDiv(a, b): floor(a / b)", floorDiv],
]);

const NATIVE_OF = new WeakMap<ExprOf<"function">, Native>();

/** Gives each of the library's functions in `source` its native form, where its text is the one that form computes. */
export function bindNatives(functions: readonly ExprOf<"function">[], source: string): void {
  for (const fn of functions) {
    const native = NATIVES.get(source.slice(fn.span.start, fn.span.end));
    if (native) NATIVE_OF.set(fn, native);
  }
}

/** The native form of the library's function `fn`, where it has one. */
export const nativeOf = (fn: ExprOf<"function">): Native | undefined => NATIVE_OF.get(fn);
