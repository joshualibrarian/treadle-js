import { defineOwnField, getOrCreate, PathMemo } from "./collections.ts";
import {
  ANNOTATIONS,
  type Binding,
  type DeclarationStep,
  isDeclarationStep,
  type KeyStep,
  LIST_TAIL,
  type Path,
  writtenOnlyByMalformedEntries,
} from "./fields.ts";
import { withinHostStack } from "./host-stack.ts";
import { instantText } from "./instants.ts";
import {
  clipped,
  grouped,
  keyText,
  listed,
  MOST_ARMS,
  patternText,
  quoted,
  stringText,
  taggedText,
} from "./message-text.ts";
import { numberValueOf } from "./numbers.ts";
import {
  isKeyed,
  isOpen,
  type KeyedValue,
  type NumberValue,
  type QuantityValue,
  SCALAR_KINDS,
  type TypeName,
  type Value,
  type ValueOf,
} from "./value.ts";

/** A value as plain data for tests and logs, forcing nothing: a field not read yet shows as `<pending>`; no value is undefined; `…` past this host's stack. */
export const inspect = (value: Value | undefined): unknown =>
  value === undefined
    ? undefined
    : withinHostStack(
        () => inspected(value, new PathMemo<Value>(), new Map()),
        () => "…",
      );

/** `value` for `inspect`, each value worked out once. */
function inspected(value: Value, walk: PathMemo<Value>, shown: Map<Value, unknown>): unknown {
  const once = (work: () => unknown): unknown => walk.once(value, shown, () => "<cycle>", work);
  const text = (part: Value): string => {
    const data = inspected(part, walk, shown);
    return data !== null && typeof data === "object" ? keyedText(part) : String(data);
  };
  switch (value.kind) {
    case "number":
      return plainNumber(value);
    case "string":
    case "boolean":
      return value.value;
    case "null":
      return null;
    case "range":
      return `${value.low ? text(value.low) : ""}..${value.high ? text(value.high) : ""}`;
    case "struct":
    case "sequence":
      return once(() => {
        const object: Record<string, unknown> = {};
        const fieldShown = (binding: Binding): unknown =>
          binding.state === "done" && binding.value ? inspected(binding.value, walk, shown) : "<pending>";
        for (const [name, binding] of value.definitions ?? []) defineOwnField(object, `#${name}`, fieldShown(binding));
        for (const [key, binding] of value.fields) defineOwnField(object, key, fieldShown(binding));
        return object;
      });
    case "list":
      return once(() => value.items.map((item) => inspected(item, walk, shown)));
    case "disjunction":
      return once(() => value.arms.map((arm) => (arm.isDefault ? `*${text(arm.value)}` : text(arm.value))).join(" | "));
    case "conjunction":
      return once(() => value.parts.map(text).join(" & "));
    case "function":
      return `${value.name}(${value.parameters.join(", ")})`;
    case "formula":
      return "<formula>";
    case "deferred":
      return "<deferred>";
    case "bottom":
      return "<error>";
    case "pattern":
      return patternText(value.pattern.source);
    case "quantity":
    case "type":
    case "awaiting":
    case "instant":
    case "tagged":
    case "measure":
    case "key":
    case "keys":
      return valueText(value);
  }
}

/** `90s`, `3/2h`, `1.5min`, `90km/h`. */
function quantityText(quantity: QuantityValue): string {
  return `${canonicalNumberText(numberValueOf(quantity))}${quantity.unit}`;
}

/** A value as an error spells it: as a document would write it, and a container described. */
export function valueText(value: Value): string {
  switch (value.kind) {
    case "number":
      return clipped(canonicalNumberText(value));
    case "string":
      return stringText(value.value);
    case "boolean":
      return String(value.value);
    case "null":
      return "null";
    case "awaiting":
      return "_";
    case "quantity":
      return clipped(quantityText(value));
    case "instant":
      return instantText(value.ms);
    case "tagged":
      return taggedText(value.tag, value.text);
    case "type":
      return value.name === "top" ? "_" : `#${value.name}`;
    case "range":
      return `${value.low ? valueText(value.low) : ""}..${value.high ? valueText(value.high) : ""}`;
    case "disjunction":
    case "conjunction":
      return partsText(value, valueText);
    case "pattern":
      return patternText(value.pattern.source);
    case "struct":
      return "a struct";
    case "sequence":
      return "a sequence";
    case "list":
      return listValueText(value);
    case "function":
      return "a function";
    case "formula":
      return "a formula";
    case "measure":
      return quoted(`~${value.name}`);
    case "key":
      return quoted(`~${value.axis}.${keyText(value.key)}`);
    case "keys":
      return quoted(`~${value.axis}._`);
    case "deferred":
      return value.item?.state === "done" && value.item.value ? valueText(value.item.value) : "…";
    case "bottom":
      return "<error>";
  }
}

/** A disjunction's arms or a conjunction's parts, each as `written` writes it: at most four. */
function partsText(value: ValueOf<"disjunction" | "conjunction">, written: (part: Value) => string): string {
  if (value.kind === "conjunction") {
    return listed(value.parts.slice(0, MOST_ARMS + 1).map(written), { most: MOST_ARMS, separator: " & " });
  }
  const number = numberTypeText(value, written);
  if (number) return number;
  const shown = value.arms.slice(0, MOST_ARMS + 1);
  const texts = toldApart(
    shown.map((arm) => arm.value),
    written,
  );
  const arms = shown.map((arm, index) => `${arm.isDefault ? "*" : ""}${texts[index]}`);
  return listed(arms, { most: MOST_ARMS, separator: " | " });
}

/** Each of `values` as `written` writes it, but containers written alike told apart by the scalar fields they differ in: `{ kind: "circle", … }`. */
export function toldApart(values: readonly Value[], written: (value: Value) => string): string[] {
  const texts = values.map(written);
  const containersByText = new Map<string, Value[]>();
  for (const [index, value] of values.entries())
    if (isKeyed(value)) getOrCreate(containersByText, texts[index]!, () => []).push(value);
  return values.map((value, index) => {
    const alike = containersByText.get(texts[index]!) ?? [];
    if (!isKeyed(value) || alike.length < 2) return texts[index]!;
    const scalarAt = (container: Value, key: string): Value | undefined => {
      const field = isKeyed(container) ? container.fields.get(key) : undefined;
      return field?.state === "done" && field.value && SCALAR_KINDS.has(field.value.kind) ? field.value : undefined;
    };
    const telling = [...value.fields.keys()].filter((key) => {
      const scalars = alike.map((other) => scalarAt(other, key)).filter((scalar) => scalar !== undefined);
      return scalars.length === alike.length && new Set(scalars.map(valueText)).size > 1;
    });
    if (!telling.length) return texts[index]!;
    const told = telling.map((key) => `${keyText(key)}: ${valueText(scalarAt(value, key)!)}`);
    const more = shownKeyCount(value) > telling.length ? ", …" : "";
    const [open, close] = value.kind === "sequence" ? ["[", "]"] : ["{", "}"];
    return `${open} ${told.join(", ")}${more} ${close}`;
  });
}

const NUMBER_TYPES: readonly TypeName[] = ["int", "rational", "float"];

/** `#int | #rational | #float` in any order, no arm a default, as `#number`; each met with the same parts, as `#number & 0..1` (SPEC §5.1). */
export function numberTypeText({ arms }: ValueOf<"disjunction">, written: (part: Value) => string): string | undefined {
  if (arms.length !== NUMBER_TYPES.length || arms.some((arm) => arm.isDefault)) return undefined;
  const named = new Set<string>();
  const texts = new Set(
    arms.map(({ value }) => {
      const parts = value.kind === "conjunction" ? value.parts : [value];
      const type = parts.find((part) => part.kind === "type" && NUMBER_TYPES.includes(part.name));
      if (type?.kind === "type") named.add(type.name);
      return parts.map((part) => (part === type ? "#number" : written(part))).join(" & ");
    }),
  );
  const [text] = texts;
  return named.size === NUMBER_TYPES.length && texts.size === 1 ? text : undefined;
}

/** The lists whose tails are being written. */
const listsBeingWritten = new Set<Value>();

/** A list by its fixed items and its tail, a container by its keys, as a demand names it; the tail `…` where it is ⊥ or the list recurs inside it. */
function listValueText(list: ValueOf<"list">): string {
  if (!list.tail) return listText(list.items.length);
  // A tail that admits anything adds nothing.
  if (isOpen(list.tail) && !list.items.length) return "a list";
  if (listsBeingWritten.has(list)) return "…";
  listsBeingWritten.add(list);
  try {
    return listText(list.items.length, list.tail.kind === "bottom" ? "…" : keyedText(list.tail));
  } finally {
    listsBeingWritten.delete(list);
  }
}

/** A list by its fixed items and its tail: `a list of 3`, `an empty list`, `a list of #string`, `a list of 1, then #int`. */
export function listText(items: number, tail?: string): string {
  if (tail === undefined) return items ? `a list of ${grouped(items)}` : "an empty list";
  return items ? `a list of ${grouped(items)}, then ${tail}` : `a list of ${tail}`;
}

/** A struct or a sequence by its keys, `{ kind, size }`, `[ a, b ]`, `{}`: definitions and annotations left out, a key rule `…`. */
export function keysText(value: KeyedValue): string {
  const shown = shownKeys(value);
  const [open, close] = value.kind === "sequence" ? ["[", "]"] : ["{", "}"];
  return shown ? `${open} ${shown} ${close}` : `${open}${close}`;
}

/** Whether `keysText` names anything of `value`: a field, or a key rule. */
export const namesKeys = (value: KeyedValue): boolean => shownKeys(value) !== "";

/** The keys a message shows of a container: its fields but those only annotations or malformed entries write. */
const shownKeyList = (value: KeyedValue): string[] =>
  [...value.fields]
    .filter(([, binding]) => binding.annotationsOnly !== true && !writtenOnlyByMalformedEntries(binding))
    .map(([key]) => key);

const shownKeyCount = (value: KeyedValue): number => shownKeyList(value).length + (value.keyRules?.length ? 1 : 0);

function shownKeys(value: KeyedValue): string {
  return listed(
    shownKeyList(value).map((key) => keyText(key)),
    { more: Boolean(value.keyRules?.length) },
  );
}

/** A value whose keys are the point: a struct or a sequence by its keys, in an arm or a part too, anything else as `valueText` writes it. */
export function keyedText(value: Value): string {
  if (isKeyed(value)) return keysText(value);
  if (value.kind === "disjunction" || value.kind === "conjunction") return partsText(value, keyedText);
  return valueText(value);
}

/** A step of a path as it is spelled: a definition `#name`, a contract `$name`, an axis `~name`, a field's name. */
function stepText(step: KeyStep | DeclarationStep, whole: { whole: boolean }): string {
  if (isDeclarationStep(step)) return `${step.sigil}${keyText(step.declared, whole)}`;
  return typeof step === "string" ? keyText(step, whole) : `#${keyText(step.definition, whole)}`;
}

/** `pancakes.steps[0].time`, `#recipe.tags[…]`, `x.@name`, `n."en-us"`, each key clipped as a message quotes it unless `whole`. */
export function pathText(path: Path, { whole = false } = {}): string {
  let out = "";
  let annotation = false;
  for (const step of path) {
    if (step === ANNOTATIONS) {
      annotation = true;
    } else if (step === LIST_TAIL) {
      out += "[…]";
    } else if (typeof step === "number") {
      out += `[${step}]`;
    } else {
      out += `${out ? "." : ""}${annotation ? "@" : ""}${stepText(step, { whole })}`;
      annotation = false;
    }
  }
  return out;
}

/** `a.b: `, or nothing at the top. */
export const pathPrefix = (path: Path): string => (path.length ? `${pathText(path)}: ` : "");

/** A number as a document spells it (SPEC §5.2): `1/3`, or a float with its point and no exponent. */
function canonicalNumberText(value: NumberValue): string {
  if (value.exact) {
    return value.exact.denominator === 1n
      ? String(value.exact.numerator)
      : `${value.exact.numerator}/${value.exact.denominator}`;
  }
  return canonicalFloatText(value.value);
}

function canonicalFloatText(float: number): string {
  if (!Number.isFinite(float)) return String(float);
  if (Object.is(float, -0)) return "-0.0";
  const shortest = String(float);
  const plain = shortest.includes("e") ? withoutExponent(shortest) : shortest;
  return plain.includes(".") ? plain : `${plain}.0`;
}

/** A number as interpolation writes it: a whole float without its point. */
export function readerNumberText(value: NumberValue): string {
  if (value.exact) return canonicalNumberText(value);
  const text = canonicalFloatText(value.value === 0 ? 0 : value.value);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

function withoutExponent(text: string): string {
  const [mantissa, exponent] = text.split("e") as [string, string];
  const negative = mantissa.startsWith("-");
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const dot = unsigned.indexOf(".");
  const digits = unsigned.replace(".", "");
  const point = (dot < 0 ? unsigned.length : dot) + Number(exponent);
  const body =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length
        ? digits + "0".repeat(point - digits.length)
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${body}` : body;
}

const LARGEST_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER);

/** A number as plain data: a JavaScript number where one holds it exactly, else its canonical text (SPEC §12.1). */
export function plainNumber(value: NumberValue): number | string {
  if (!value.exact) return value.value;
  const { numerator, denominator } = value.exact;
  const safe = denominator === 1n && numerator >= -LARGEST_SAFE_INTEGER && numerator <= LARGEST_SAFE_INTEGER;
  return safe ? Number(numerator) : canonicalNumberText(value);
}

/** What a name read finds where a shape declares it and nothing fills it: `serves` here is `#recipe.serves`, which nothing fills (SPEC §3.5). */
export const nothingFills = (name: string, declaration: Binding): string =>
  `${quoted(name)} here is ${quoted(pathText(declaration.path ?? [], { whole: true }))}, which nothing fills`;
