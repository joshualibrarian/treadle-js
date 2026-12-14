import type { ExportOptions } from "./export.ts";

/** Export options under which structs and sequences cross as maps, their keys in order, even keys that look like integers (SPEC §12.1). */
export const IN_ORDER: ExportOptions = {
  struct: (entries) => new Map(entries),
  sequence: (entries) => new Map(entries),
};

/** JSON as `JSON.stringify(value, null, 2)` writes it, a map as an object of its entries in their order. */
export function orderedJSONText(value: unknown, indent = ""): string | undefined {
  const held = hasToJSON(value) ? value.toJSON() : value;
  if (held === undefined || typeof held === "function" || typeof held === "symbol") return undefined;
  if (held === null || typeof held !== "object") return JSON.stringify(held);
  const inner = `${indent}  `;
  const [open, close, lines] = Array.isArray(held)
    ? ["[", "]", held.map((item) => orderedJSONText(item, inner) ?? "null")]
    : ["{", "}", entriesOf(held).flatMap(([key, item]) => memberText(key, orderedJSONText(item, inner)))];
  return lines.length ? `${open}\n${inner}${lines.join(`,\n${inner}`)}\n${indent}${close}` : `${open}${close}`;
}

const hasToJSON = (value: unknown): value is { toJSON(): unknown } =>
  value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function";

/** A JSON object's members in order: a map's, or a plain object's own. */
export const entriesOf = (object: object): [string, unknown][] =>
  object instanceof Map ? [...object] : Object.entries(object);

/** A JSON object as `orderedJSON` reads it: its members in their written order, keys that look like integers among them. */
export type JSONObject = Map<string, unknown>;

/** A JSON container being read: its members so far, and the key of the member read next. */
interface OpenJSON {
  readonly container: JSONObject | unknown[];
  readonly start: number;
  key?: string;
}

/** A JSON number written with a fraction or an exponent, `2.0` or `1e3`, which the conformance suite reads as a float (SPEC §13): its double. */
export class JSONFloat {
  constructor(readonly value: number) {}

  toJSON(): number {
    return this.value;
  }
}

/** How `orderedJSON` reads its text. */
export interface OrderedJSONOptions {
  /** Learns where each array is in the text. */
  readonly spans?: Map<unknown, [number, number]>;
  /** Reads a number written with a fraction or an exponent as a `JSONFloat`, so that it is a float whatever its value. */
  readonly writtenFloats?: boolean;
}

const JSON_SPACE = /[ \t\n\r]*/y;
const JSON_STRING = /"(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_LITERAL = /true|false|null/y;

/** JSON read with every object's members in order, each object a `JSONObject`. It refuses what `JSON.parse` refuses, in its words. */
export function orderedJSON(text: string, { spans, writtenFloats = false }: OrderedJSONOptions = {}): unknown {
  let at = 0;
  const place = (position: number): string => {
    const lines = text.slice(0, position).split("\n");
    return `at position ${position} (line ${lines.length} column ${lines.at(-1)!.length + 1})`;
  };
  const refuse = (what: string, position = at): never => {
    throw new SyntaxError(`${what} in JSON ${place(position)}`);
  };
  const matched = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match) at = pattern.lastIndex;
    return match?.[0];
  };
  const space = (): void => {
    matched(JSON_SPACE);
  };
  const scalar = (): unknown => {
    const start = at;
    const number = matched(JSON_NUMBER);
    if (number !== undefined) {
      return writtenFloats && /[.eE]/.test(number) ? new JSONFloat(Number(number)) : Number(number);
    }
    const written = matched(JSON_STRING) ?? matched(JSON_LITERAL);
    if (written !== undefined && ![...written].some(isControl)) return JSON.parse(written);
    if (text[start] === '"') return refuseString(text, start, refuse);
    if (text[at] === "-") return refuse("No number after minus sign", at + 1);
    if (at >= text.length) throw new SyntaxError("Unexpected end of JSON input");
    return refuse(`Unexpected token '${String.fromCodePoint(text.codePointAt(at)!)}'`);
  };
  const open: OpenJSON[] = [];
  /** A value begun at `at`: a scalar, or a container opened, whose members come next. */
  const begin = (): { value: unknown } | undefined => {
    space();
    const character = text[at];
    if (character !== "{" && character !== "[") return { value: scalar() };
    open.push({ container: character === "{" ? new Map() : [], start: at++ });
    return undefined;
  };
  /** The innermost container closed, where its closer comes next. */
  const closed = (): { value: unknown } | undefined => {
    const { container, start } = open.at(-1)!;
    space();
    if (text[at] !== (container instanceof Map ? "}" : "]")) return undefined;
    at++;
    open.pop();
    if (Array.isArray(container)) spans?.set(container, [start, at]);
    return { value: container };
  };
  /** The key of the member read next, where `first` says whether a `}` may be in its place. */
  const key = (first: boolean): string => {
    space();
    if (text[at] !== '"')
      return refuse(first ? "Expected property name or '}'" : "Expected double-quoted property name");
    const name = scalar() as string;
    space();
    if (text[at] !== ":") return refuse("Expected ':' after property name");
    at++;
    return name;
  };
  let read = begin();
  for (;;) {
    if (read === undefined) {
      const top = open.at(-1)!;
      read = closed();
      if (read) continue;
      if (top.container instanceof Map) top.key = key(true);
    } else {
      const top = open.at(-1);
      if (!top) break;
      if (top.container instanceof Map) top.container.set(top.key!, read.value);
      else top.container.push(read.value);
      read = closed();
      if (read) continue;
      if (text[at] !== ",") {
        return refuse(
          top.container instanceof Map
            ? "Expected ',' or '}' after property value"
            : "Expected ',' or ']' after array element",
        );
      }
      at++;
      if (top.container instanceof Map) top.key = key(false);
    }
    read = begin();
  }
  space();
  if (at < text.length) throw new SyntaxError(`Unexpected non-whitespace character after JSON ${place(at)}`);
  return read.value;
}

/** A character JSON writes in a string only by its escape. */
const isControl = (character: string): boolean => character < " ";

/** Why the string at `start` is no JSON string, in `JSON.parse`'s words. */
function refuseString(text: string, start: number, refuse: (what: string, position: number) => never): never {
  for (let position = start + 1; position < text.length; position++) {
    const character = text[position]!;
    if (isControl(character)) return refuse("Bad control character in string literal", position);
    if (character !== "\\") continue;
    position++;
    if (text[position] === "u") {
      const digits = /^[0-9a-fA-F]{0,4}/.exec(text.slice(position + 1))![0].length;
      if (digits < 4) return refuse("Bad Unicode escape", position + 1 + digits);
      position += 4;
    } else if (!'"\\/bfnrt'.includes(text[position] ?? "")) {
      return refuse("Bad escaped character", position);
    }
  }
  return refuse("Unterminated string", text.length);
}

const memberText = (key: string, text: string | undefined): string[] =>
  text === undefined ? [] : [`${JSON.stringify(key)}: ${text}`];
