import {
  type ContainerLiteral,
  type Document,
  type Entry,
  type Expr,
  type ExprOf,
  type Field,
  isAnnotationEntry,
  isContainerLiteral,
  isGenerator,
  isPrimitiveType,
  RESERVED_NAMES,
  ungrouped,
} from "./ast.ts";
import type { Budgets } from "./budgets.ts";
import { getOrCreate, pushAll } from "./collections.ts";
import type { TreadleError } from "./errors.ts";
import { PatternError, tryCompilePattern } from "./pattern.ts";
import type { Span } from "./source.ts";

/** The sigil a field's key is written with: `#` for a definition, `@` for an annotation, none for a field. */
export const sigilOf = ({ definition, annotation }: Pick<Field, "definition" | "annotation">): string =>
  definition ? "#" : annotation ? "@" : "";

/** Whether a literal's entries may write one name twice: they write one so, or a computed key or a generator writes a name only binding knows (SPEC §2.2). */
export function mayWriteANameTwice(entries: readonly Entry[]): boolean {
  const named = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "computedField" || isGenerator(entry)) return true;
    if (entry.kind !== "field") continue;
    const key = `${sigilOf(entry)}${entry.name}`;
    if (named.has(key)) return true;
    named.add(key);
  }
  return false;
}

/** The entries of a literal that bind: every well-formed one, and of a name none writes well-formed, its first malformed one (SPEC §2.2, §12.2). */
export function bindingEntries(entries: readonly Entry[]): Entry[] {
  const keyOf = (field: Field): string => `${sigilOf(field)}${field.name}`;
  const named = new Set<string>();
  for (const entry of entries) if (entry.kind === "field" && !entry.malformed) named.add(keyOf(entry));
  return entries.filter((entry) => {
    if (entry.kind !== "field" || !entry.malformed) return true;
    if (named.has(keyOf(entry))) return false;
    named.add(keyOf(entry));
    return true;
  });
}

/** Braces or brackets that hold annotations and nothing else: what a field says of itself (SPEC §4.4). */
export function holdsOnlyAnnotations(expression: Expr): boolean {
  const literal = ungrouped(expression);
  return isContainerLiteral(literal) && literal.entries.length > 0 && literal.entries.every(isAnnotationEntry);
}

/** Whether `expression` makes its value where it is written, a literal or a meet: no field holds it (SPEC §3.5). */
const madeWhereWritten = (expression: Expr): boolean =>
  expression.kind === "struct" || expression.kind === "sequence" || expression.kind === "meet";

/** What a chain of reads, `a.b[0]`, reads from: `a`. */
export function readBase(expression: Expr): Expr {
  let read = ungrouped(expression);
  while (read.kind === "member" || read.kind === "index") read = ungrouped(read.base);
  return read;
}

/** Whether no field holds what `expression` reads: a literal or a meet written there, or a chain of reads from one (SPEC §3.5). */
export function heldByNoField(expression: Expr): boolean {
  const read = readBase(expression);
  return madeWhereWritten(read) || read.kind === "list";
}

/** Whether `expression` is a container written right there, or a chain of reads from one: what no other field holds. */
export function builtInPlace(expression: Expr): boolean {
  const read = readBase(expression);
  if (read.kind === "meet") return read.operands.every(builtInPlace);
  return read.kind === "struct" || read.kind === "sequence" || read.kind === "list";
}

/** A field's value as its terms: the braces of annotations a chain of `&` holds, and the `rest` of the chain. */
export interface Described {
  rest?: Expr;
  annotations: ContainerLiteral[];
}

const DESCRIBED = new WeakMap<Expr, Described>();

/** `expression` as its terms, each read once (SPEC §4.4). */
export function describedExpr(expression: Expr): Described {
  return getOrCreate(DESCRIBED, expression, () => {
    const terms = meetOperands(expression);
    const annotations = terms.filter((term): term is ContainerLiteral => holdsOnlyAnnotations(term));
    if (!annotations.length) return { rest: expression, annotations };
    const others = terms.filter((term) => !holdsOnlyAnnotations(term));
    const rest = others.length > 1 ? { kind: "meet" as const, operands: others, span: expression.span } : others[0];
    return rest ? { rest, annotations } : { annotations };
  });
}

/** The operands of a chain of `&`, through the parentheses that group them. */
export const meetOperands = (expression: Expr): Expr[] => flattened(expression, "meet");

/** The arms of a chain of `|`, through the parentheses that group them. */
export const disjunctionArms = (expression: Expr): Expr[] => flattened(expression, "disjunction");

function flattened(expression: Expr, chain: "meet" | "disjunction"): Expr[] {
  const out: Expr[] = [];
  const stack: Expr[] = [expression];
  while (stack.length) {
    const term = ungrouped(stack.pop()!);
    const chained = term.kind !== chain ? undefined : term.kind === "meet" ? term.operands : term.arms;
    if (chained) for (let index = chained.length - 1; index >= 0; index--) stack.push(chained[index]!);
    else out.push(term);
  }
  return out;
}

const ENTRIES_WRITTEN = new WeakMap<Expr, ReadonlyMap<Expr, boolean>>();

/** The values of the entries `expression` writes as a chain's own text, each with whether it is an edit: in its literals and their `if` and `for` entries, through `&`, never in what a name, a call, a ternary or an arm gives (SPEC §9). */
export function entriesWrittenIn(expression: Expr): ReadonlyMap<Expr, boolean> {
  return getOrCreate(ENTRIES_WRITTEN, expression, () => {
    const entries = new Map<Expr, boolean>();
    const stack: Expr[] = [expression];
    for (let popped = stack.pop(); popped; popped = stack.pop()) {
      const term = ungrouped(popped);
      if (term.kind === "meet") pushAll(stack, term.operands);
      else if (term.kind === "list") pushAll(stack, term.tail ? [...term.items, term.tail] : term.items);
      else if (term.kind === "struct" || term.kind === "sequence") {
        for (const entry of term.entries) {
          if (entry.kind === "for" || entry.kind === "if") stack.push(entry.body);
          if (entry.kind !== "field" && entry.kind !== "computedField") continue;
          entries.set(entry.value, entry.edit === true);
          stack.push(entry.value);
        }
      }
    }
    return entries;
  });
}

/** A computed key that plainly tests names, a tagged literal, a `#definition` or an axis, binds with its literal. */
const testsNames = (written: Expr): boolean => {
  const key = ungrouped(written);
  return key.kind === "tagged" || key.kind === "axisType" || (key.kind === "reference" && key.definition);
};

/** A comprehension, a conditional entry, or a computed key that is no key rule a literal names. */
export const decidesFieldsWhereWhole = (entry: Entry): boolean =>
  isGenerator(entry) || (entry.kind === "computedField" && !testsNames(entry.key));

/** Whether a literal's fields are decided where it is whole: by a comprehension, a conditional entry or a computed key. */
export const decidesFields = (literal: ExprOf<"struct" | "sequence">): boolean =>
  literal.kind === "struct" && literal.entries.some(decidesFieldsWhereWhole);

/** The fields a literal's entries name, its computed keys left out, and its annotations unless `annotations` is false. */
export function namedKeys(entries: readonly Entry[], { annotations = true } = {}): string[] {
  return entries.flatMap((entry) =>
    entry.kind === "field" && !entry.definition && (annotations || !entry.annotation) ? [entry.name] : [],
  );
}

/** A reference to a name a document binds: not a predeclared type, and no reserved word. */
const readsName = (expression: Expr): expression is ExprOf<"reference"> =>
  expression.kind === "reference" &&
  (expression.definition ? !isPrimitiveType(expression.name) : !RESERVED_NAMES.has(expression.name));

const READS_A_NAME_OUTSIDE_LITERALS = new WeakMap<Expr, boolean>();
const READS_A_NAME_ANYWHERE = new WeakMap<Expr, boolean>();

/** Whether `expression` reads a name other than inside the struct and sequence literals it holds. */
export function readsNameOutsideLiterals(expression: Expr): boolean {
  return reading(expression, { intoLiterals: false }, READS_A_NAME_OUTSIDE_LITERALS);
}

/** The fields' names `expression` reads outside the struct and sequence literals and the functions it holds. */
export function namesReadOutsideLiterals(expression: Expr): ReadonlySet<string> {
  return getOrCreate(NAMES_READ_OUTSIDE_LITERALS, expression, () => {
    const names = new Set<string>();
    const stack: Expr[] = [expression];
    for (let term = stack.pop(); term; term = stack.pop()) {
      if (readsName(term) && !term.definition) names.add(term.name);
      if (!isContainerLiteral(term) && term.kind !== "function") pushAll(stack, children(term));
    }
    return names;
  });
}

const NAMES_READ_OUTSIDE_LITERALS = new WeakMap<Expr, ReadonlySet<string>>();

/** Whether `expression` reads a name anywhere, inside the struct and sequence literals it holds too. */
export function readsNameAnywhere(expression: Expr): boolean {
  return reading(expression, { intoLiterals: true }, READS_A_NAME_ANYWHERE);
}

function reading(expression: Expr, { intoLiterals }: { intoLiterals: boolean }, memo: WeakMap<Expr, boolean>): boolean {
  const known = memo.get(expression);
  if (known !== undefined) return known;
  let reads = false;
  const stack: Expr[] = [expression];
  while (stack.length && !reads) {
    const term = stack.pop()!;
    if (readsName(term)) reads = true;
    else if (intoLiterals || !isContainerLiteral(term)) pushAll(stack, children(term));
  }
  memo.set(expression, reads);
  return reads;
}

/** Whether `expression` is a constant as written: literals, types and tags, joined by unary operators, default marks, ranges and chains alone. */
export function isLiteralConstant(expression: Expr): boolean {
  const stack: Expr[] = [expression];
  while (stack.length) {
    const term = stack.pop()!;
    switch (term.kind) {
      case "string":
      case "number":
      case "quantity":
      case "boolean":
      case "null":
      case "axisType":
        continue;
      case "reference":
        if (readsName(term)) return false;
        continue;
      case "tagged":
        stack.push(term.payload);
        continue;
      case "unary":
      case "defaultMark":
        stack.push(term.operand);
        continue;
      case "range":
        if (term.low) stack.push(term.low);
        if (term.high) stack.push(term.high);
        continue;
      case "meet":
        pushAll(stack, term.operands);
        continue;
      case "disjunction":
        pushAll(stack, term.arms);
        continue;
      case "group":
        stack.push(term.inner);
        continue;
      default:
        return false;
    }
  }
  return true;
}

/** The names an expression reads: of fields, and of definitions. */
export interface NamesRead {
  fields: ReadonlySet<string>;
  definitions: ReadonlySet<string>;
}

/** The names `expression` reads, anywhere in it. */
export function namesRead(expression: Expr): NamesRead {
  const fields = new Set<string>();
  const definitions = new Set<string>();
  const stack: Expr[] = [expression];
  while (stack.length) {
    const term = stack.pop()!;
    if (readsName(term)) (term.definition ? definitions : fields).add(term.name);
    pushAll(stack, children(term));
  }
  return { fields, definitions };
}

/** The names `expression` reads from outside it: each read that no literal, parameter or variable around it in
 *  `expression` binds. A comprehension's or a conditional's keys bind no name, and an annotation reads outside its literal. */
export function namesReadFromOutside(expression: Expr): NamesRead {
  return getOrCreate(NAMES_READ_FROM_OUTSIDE, expression, () => {
    const fields = new Set<string>();
    const definitions = new Set<string>();
    const stack: { term: Expr; bound: Bound | undefined }[] = [{ term: expression, bound: undefined }];
    // What a comprehension or a conditional writes binds no name its body reads, whatever its keys.
    const pushEntry = (entry: Entry, inside: Bound, outside: Bound | undefined): void => {
      if (entry.kind === "for") {
        stack.push({ term: entry.source, bound: inside });
        const each = variables(entry.variables, inside);
        if (entry.guard) stack.push({ term: entry.guard, bound: each });
        for (const written of entry.body.entries) pushEntry(written, each, outside);
      } else if (entry.kind === "if") {
        stack.push({ term: entry.condition, bound: inside });
        for (const written of entry.body.entries) pushEntry(written, inside, outside);
      } else {
        const bound = isAnnotationEntry(entry) ? outside : inside;
        for (const term of expressionsOf(entry)) stack.push({ term, bound });
      }
    };
    for (let next = stack.pop(); next; next = stack.pop()) {
      const { term, bound } = next;
      if (term.kind === "reference") {
        if (!(term.definition && isPrimitiveType(term.name)) && !isBound(bound, term.name, term.definition))
          (term.definition ? definitions : fields).add(term.name);
      } else if (term.kind === "function") {
        stack.push({ term: term.body, bound: variables(term.parameters, bound) });
      } else if (term.kind === "each") {
        stack.push({ term: term.source, bound });
        const each = variables(term.variables, bound);
        for (const inner of term.guard ? [term.guard, term.body] : [term.body])
          stack.push({ term: inner, bound: each });
      } else if (term.kind === "struct" || term.kind === "sequence") {
        const inside: Bound = {
          fields: keysWritten(term.entries, false),
          definitions: keysWritten(term.entries, true),
          outer: bound,
        };
        for (const entry of term.entries) pushEntry(entry, inside, bound);
      } else {
        for (const inner of children(term)) stack.push({ term: inner, bound });
      }
    }
    return { fields, definitions };
  });
}

const NAMES_READ_FROM_OUTSIDE = new WeakMap<Expr, NamesRead>();

/** The names bound around a read: a literal's keys, or a function's parameters or a comprehension's variables. */
interface Bound {
  fields: ReadonlySet<string>;
  definitions: ReadonlySet<string>;
  outer: Bound | undefined;
}

const NO_NAMES: ReadonlySet<string> = new Set();

const variables = (names: readonly string[], outer: Bound | undefined): Bound => ({
  fields: new Set(names),
  definitions: NO_NAMES,
  outer,
});

function isBound(bound: Bound | undefined, name: string, definition: boolean): boolean {
  for (let at = bound; at; at = at.outer) if ((definition ? at.definitions : at.fields).has(name)) return true;
  return false;
}

/** The names a literal's entries write under their own keys, its definitions' or its fields'. */
const keysWritten = (entries: readonly Entry[], definition: boolean): ReadonlySet<string> =>
  new Set(
    entries.flatMap((entry) =>
      entry.kind === "field" && !entry.annotation && entry.definition === definition ? [entry.name] : [],
    ),
  );

/** The oracles `expression` reads, anywhere in it: `$site.port` reads `site`. */
export function oraclesRead(expression: Expr): Set<string> {
  const oracles = new Set<string>();
  const stack: Expr[] = [expression];
  for (let term = stack.pop(); term; term = stack.pop()) {
    if (term.kind === "oracle") oracles.add(term.name);
    pushAll(stack, children(term));
  }
  return oracles;
}

/** A name an expression reads: a field's or a definition's, the members it selects of it, and where the name is written. */
export interface ReferenceRead {
  name: string;
  definition: boolean;
  members: string[];
  span: Span;
}

/** Each name `expression` reads outside the struct and sequence literals and the functions it holds, in source order, with
 *  the members it selects of it: `oven.value.temp + offset` reads `oven`, selecting `value` and `temp`, then
 *  `offset`. What a literal or a function inside it reads is read where its own fields are. */
export function referencesRead(expression: Expr): ReferenceRead[] {
  const reads: ReferenceRead[] = [];
  const stack: Expr[] = [expression];
  while (stack.length) {
    const members: string[] = [];
    let base = ungrouped(stack.pop()!);
    while (base.kind === "member") {
      members.unshift(base.name);
      base = ungrouped(base.base);
    }
    if (readsName(base)) reads.push({ name: base.name, definition: base.definition, members, span: base.span });
    else if (!isContainerLiteral(base) && base.kind !== "function") stack.push(...children(base).reverse());
  }
  return reads;
}

/** Each field's name `expression` reads, with the members it selects of it: `site.port` reads `site`, selecting `port`. */
export function memberPathsRead(expression: Expr): { name: string; members: string[] }[] {
  const reads: { name: string; members: string[] }[] = [];
  const stack: Expr[] = [expression];
  while (stack.length) {
    const members: string[] = [];
    let base = ungrouped(stack.pop()!);
    while (base.kind === "member") {
      members.unshift(base.name);
      base = ungrouped(base.base);
    }
    if (base.kind === "reference" && !base.definition) reads.push({ name: base.name, members });
    else pushAll(stack, children(base));
  }
  return reads;
}

/** The expressions written directly inside `expression`, in source order. */
export function children(expression: Expr): Expr[] {
  switch (expression.kind) {
    case "member":
      return [expression.base];
    case "function":
      return [expression.body];
    case "index":
      return [expression.base, expression.index];
    case "call":
      return [expression.base, ...expression.arguments];
    case "unary":
    case "defaultMark":
      return [expression.operand];
    case "binary":
      return [expression.left, expression.right];
    case "meet":
      return [...expression.operands];
    case "disjunction":
      return [...expression.arms];
    case "conditional":
      return [expression.condition, expression.ifTrue, expression.ifFalse];
    case "range":
      return [expression.low, expression.high].filter((bound) => bound !== undefined);
    case "interpolation":
      return expression.parts.filter((part) => typeof part !== "string");
    case "tagged":
      return [expression.payload];
    case "group":
      return [expression.inner];
    case "list":
      return expression.tail ? [...expression.items, expression.tail] : [...expression.items];
    case "each":
      return expression.guard
        ? [expression.source, expression.guard, expression.body]
        : [expression.source, expression.body];
    case "struct":
    case "sequence":
      return expression.entries.flatMap(expressionsOf);
    default:
      return [];
  }
}

/** `expression` with `map` applied to each expression written directly in it, a container's entries left its own to map: itself where `map` changed none. */
export const mapInner = (expression: Expr, map: (child: Expr) => Expr): Expr =>
  mappedOrSame(expression, withChildren, map);

/** `entry` with `map` applied to each expression it holds: itself where `map` changed none. */
export const mapExpressions = (entry: Entry, map: (held: Expr) => Expr): Entry =>
  mappedOrSame(entry, withExpressions, map);

/** What `apply` makes of `value` with `map` given each expression in it: `value` itself where `map` changed none. */
function mappedOrSame<T>(value: T, apply: (value: T, map: ChildMap) => T, map: (held: Expr) => Expr): T {
  let changed = false;
  const copy = apply(value, <Held extends Expr>(held: Held): Held => {
    const result = map(held);
    if (result !== held) changed = true;
    return result as Held;
  });
  return changed ? copy : value;
}

type ChildMap = <T extends Expr>(child: T) => T;

function withChildren(expression: Expr, map: ChildMap): Expr {
  switch (expression.kind) {
    case "member":
      return { ...expression, base: map(expression.base) };
    case "function":
      return { ...expression, body: map(expression.body) };
    case "index":
      return { ...expression, base: map(expression.base), index: map(expression.index) };
    case "call":
      return { ...expression, base: map(expression.base), arguments: expression.arguments.map(map) };
    case "unary":
    case "defaultMark":
      return { ...expression, operand: map(expression.operand) };
    case "binary":
      return { ...expression, left: map(expression.left), right: map(expression.right) };
    case "meet":
      return { ...expression, operands: expression.operands.map(map) };
    case "disjunction":
      return { ...expression, arms: expression.arms.map(map) };
    case "conditional": {
      const { condition, ifTrue, ifFalse } = expression;
      return { ...expression, condition: map(condition), ifTrue: map(ifTrue), ifFalse: map(ifFalse) };
    }
    case "range": {
      const { low, high } = expression;
      return { ...expression, ...(low ? { low: map(low) } : {}), ...(high ? { high: map(high) } : {}) };
    }
    case "interpolation":
      return { ...expression, parts: expression.parts.map((part) => (typeof part === "string" ? part : map(part))) };
    case "tagged":
      return { ...expression, payload: map(expression.payload) };
    case "group":
      return { ...expression, inner: map(expression.inner) };
    case "list":
      return {
        ...expression,
        items: expression.items.map(map),
        ...(expression.tail ? { tail: map(expression.tail) } : {}),
      };
    case "each":
      return {
        ...expression,
        source: map(expression.source),
        ...(expression.guard ? { guard: map(expression.guard) } : {}),
        body: map(expression.body),
      };
    default:
      return expression;
  }
}

function withExpressions(entry: Entry, map: ChildMap): Entry {
  switch (entry.kind) {
    case "field":
      return { ...entry, value: map(entry.value) };
    case "computedField":
      return { ...entry, key: map(entry.key), value: map(entry.value) };
    case "for":
      return {
        ...entry,
        source: map(entry.source),
        ...(entry.guard ? { guard: map(entry.guard) } : {}),
        body: map(entry.body),
      };
    case "if":
      return { ...entry, condition: map(entry.condition), body: map(entry.body) };
    case "keyRule": {
      const { predicate, shape } = entry;
      return {
        ...entry,
        ...(predicate.kind === "any" ? {} : { predicate: { ...predicate, pattern: map(predicate.pattern) } }),
        ...(shape ? { shape: map(shape) } : {}),
      };
    }
    case "axis":
      return entry.selection ? entry : { ...entry, value: map(entry.value) };
    case "requirement":
    case "contract":
      return { ...entry, shape: map(entry.shape) };
    case "use":
      return entry;
  }
}

export function expressionsOf(entry: Entry): Expr[] {
  switch (entry.kind) {
    case "field":
      return [entry.value];
    case "computedField":
      return [entry.key, entry.value];
    case "for":
      return [entry.source, ...(entry.guard ? [entry.guard] : []), entry.body];
    case "if":
      return [entry.condition, entry.body];
    case "keyRule":
      return [
        ...(entry.predicate.kind === "any" ? [] : [entry.predicate.pattern]),
        ...(entry.shape ? [entry.shape] : []),
      ];
    case "axis":
      return entry.selection ? [] : [entry.value];
    case "requirement":
    case "contract":
      return [entry.shape];
    case "use":
      return [];
  }
}

/** Where a pattern literal's refusal is written: the payload's character it names, found in the payload's text `written`, backticks included, else the whole literal (SPEC §8.2). */
export function patternRefusalAt(literal: ExprOf<"tagged">, written: string | undefined, refusal: PatternError): Span {
  const payload = literal.payload;
  if (refusal.offset === undefined || payload.kind !== "string" || written === undefined) return literal.span;
  const at = payloadOffset(written.slice(1, -1), payload.value, refusal.offset);
  if (at === undefined) return literal.span;
  const before = written.slice(0, 1 + at);
  const lineBreak = before.lastIndexOf("\n");
  const start = payload.span.start + before.length;
  return {
    ...literal.span,
    start,
    end: start + 1,
    line: payload.span.line + countLineBreaks(before),
    column: (lineBreak < 0 ? payload.span.column : 1) + [...before.slice(lineBreak + 1)].length,
  };
}

const countLineBreaks = (text: string): number => text.split("\n").length - 1;

/** Where `payload`'s character at `offset` is written in `text`, past each escape's `\` and a line end's `\r`; undefined where `text` does not write it. */
function payloadOffset(text: string, payload: string, offset: number): number | undefined {
  let at = 0;
  let found = offset === payload.length ? text.length : undefined;
  for (let index = 0; index < payload.length; index++) {
    const character = payload[index];
    if (text[at] !== character && (text[at] === "\\" || text[at] === "\r")) at++;
    if (text[at] !== character) return undefined;
    if (index === offset) found = at;
    at++;
  }
  return at === text.length ? found : undefined;
}

/** What each pattern literal of `document` that interpolates nothing refuses within `budgets`, said where a load says it (SPEC §8.2). */
export function patternRefusals(document: Document, source: string, budgets: Budgets): TreadleError[] {
  const refusals: TreadleError[] = [];
  const unread: Expr[] = document.entries.flatMap(expressionsOf).reverse();
  while (unread.length) {
    const expression = unread.pop()!;
    if (expression.kind === "tagged" && expression.tag === "pattern" && expression.payload.kind === "string") {
      const refusal = tryCompilePattern(expression.payload.value, budgets);
      if (refusal instanceof PatternError) {
        const written = source.slice(expression.payload.span.start, expression.payload.span.end);
        refusals.push({
          code: refusal.code,
          message: refusal.message,
          span: patternRefusalAt(expression, written, refusal),
        });
      }
    }
    pushAll(unread, children(expression).reverse());
  }
  return refusals;
}
