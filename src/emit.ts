import { hasNoVisibleForm } from "./characters.ts";
import { getOrCreate, pushAll } from "./collections.ts";
import { patternText, visibleText } from "./message-text.ts";
import type { SchemaDefinition, SchemaField, SchemaKeyRule, SchemaShape, SchemaType } from "./schema.ts";

/** How `emitTypeScript` writes its declarations. */
export interface EmitOptions {
  /** Text written after the generated header, such as a licence. */
  readonly banner?: string;
  /** The definitions to declare, by path, with every one they refer to; every one by default. */
  readonly only?: readonly string[];
  /** The type a quantity is declared as, where the host has its own; by default a `TreadleQuantity` is declared. */
  readonly quantityType?: string;
  /** Whether each declaration is exported; true by default. */
  readonly exported?: boolean;
}

/** A name TypeScript takes for a property unquoted. */
const IDENTIFIER = /^[\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*$/u;

/** TypeScript declarations for the definitions reflection describes: the document side, every locale unevaluated. */
export function emitTypeScript(definitions: ReadonlyMap<string, SchemaDefinition>, options: EmitOptions = {}): string {
  const wanted = options.only ? withReferenced(definitions, options.only) : [...definitions.values()];
  const exportKeyword = options.exported === false ? "" : "export ";
  const quantityType = options.quantityType ?? DECLARED_QUANTITY;
  const writer = new TypeScriptWriter({ quantityType, given: options.quantityType !== undefined }, definitions, wanted);
  const out: string[] = [
    "// Generated from a treadle schema — do not edit by hand.",
    "// The document side: every locale unevaluated, as toHost exports it; an integer outside ±(2^53 − 1), or a rational that is not an integer, crosses as its text.",
    "",
  ];
  if (options.banner) out.push(options.banner, "");
  if (!options.quantityType && wanted.some((definition) => uses(definition.type, "measure"))) {
    out.push(
      "/** A quantity, `90s`: its value, an exact one as export writes it, and its unit. */",
      `${exportKeyword}interface ${DECLARED_QUANTITY} { value: number | string; unit: string }`,
      "",
    );
  }
  const declare = (name: string, type: SchemaType, doc: string): void => {
    if (doc) out.push(doc);
    const body = writer.body(type);
    const declared = isShape(type)
      ? `interface ${name} ${body}`
      : `type ${name} =${body.startsWith("\n") ? "" : " "}${body};`;
    out.push(`${exportKeyword}${declared}`, "");
  };
  for (const definition of wanted) {
    const doc = docBlock(definition.docs, definition.annotations, definition.type);
    declare(writer.typeName(definition.path), definition.type, doc);
    for (const [type, name] of writer.sharedFirstIn(definition.path)) declare(name, type, docBlock([], {}, type));
  }
  return `${out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}

const isShape = (type: SchemaType): type is Extract<SchemaType, SchemaShape> =>
  type.kind === "struct" || type.kind === "sequence";

/** A shape that admits every struct, as what a reference's annotations say beside it does (SPEC §12.3): an intersection's part that adds nothing. */
const admitsEveryStruct = (type: SchemaType): boolean =>
  isShape(type) &&
  !type.closed &&
  !type.keyRules.length &&
  !type.conditionals.length &&
  type.fields.every((field) => !field.required && field.type.kind === "any");

/** A type one many places reach is declared once and named for: a container, or a union or intersection holding one. */
function nests(type: SchemaType): boolean {
  if (isShape(type) || type.kind === "list") return true;
  return (type.kind === "union" || type.kind === "all") && partsOf(type).some(nests);
}

/** The types written directly inside `type`, each with the step a generated name takes for it: none for a union's arm or an intersection's part. */
function stepsInto(type: SchemaType): [string | undefined, SchemaType][] {
  switch (type.kind) {
    case "struct":
    case "sequence":
      return [
        ...type.fields.map((field): [string, SchemaType] => [field.name, field.type]),
        ...type.keyRules.map((rule): [string, SchemaType] => ["each", rule.type]),
        ...type.conditionals.flatMap((conditional) =>
          conditional.requires.map((field): [string, SchemaType] => [field.name, field.type]),
        ),
      ];
    case "list":
      return [
        ...type.items.map((item, index): [string, SchemaType] => [String(index), item]),
        ...(type.tail ? [["each", type.tail] as [string, SchemaType]] : []),
      ];
    case "union":
      return type.arms.map((arm) => [undefined, arm]);
    case "all":
      return type.parts.filter((part) => !admitsEveryStruct(part)).map((part) => [undefined, part]);
    default:
      return [];
  }
}

/** The types written directly inside `type`. */
const partsOf = (type: SchemaType): SchemaType[] => stepsInto(type).map(([, part]) => part);

/** Where a nesting type is first reached, by the definition and the steps that reach it, and how many times it is reached below a definition's top. */
interface Reach {
  /** The path of the definition it is first reached in. */
  readonly definition: string;
  /** That definition's name. */
  readonly name: string;
  readonly steps: readonly string[];
  /** The definition's own type, which its name already declares. */
  readonly top: boolean;
  uses: number;
}

/** Each nesting type the definitions reach, by where it is first reached, each walked once (SPEC §11). */
function reaches(definitions: readonly SchemaDefinition[]): Map<SchemaType, Reach> {
  const reached = new Map<SchemaType, Reach>();
  for (const { path: definition, name, type } of definitions) {
    if (!reached.has(type)) reached.set(type, { definition, name, steps: [], top: true, uses: 0 });
  }
  for (const { path: definition, name, type } of definitions) {
    const unread: { type: SchemaType; steps: readonly string[] }[] = [];
    const reach = (from: SchemaType, steps: readonly string[]): void => {
      for (const [step, part] of stepsInto(from).reverse()) {
        if (nests(part)) unread.push({ type: part, steps: step === undefined ? steps : [...steps, step] });
      }
    };
    reach(type, []);
    for (let next = unread.pop(); next !== undefined; next = unread.pop()) {
      const known = reached.get(next.type);
      if (known) {
        known.uses++;
        continue;
      }
      reached.set(next.type, { definition, name, steps: next.steps, top: false, uses: 1 });
      reach(next.type, next.steps);
    }
  }
  return reached;
}

/** The definitions `only` names by path and each one they refer to, at any depth, in declaration order. */
function withReferenced(
  definitions: ReadonlyMap<string, SchemaDefinition>,
  only: readonly string[],
): SchemaDefinition[] {
  const named = new Set<string>();
  const unread = [...only];
  for (let path = unread.pop(); path !== undefined; path = unread.pop()) {
    const definition = definitions.get(path);
    if (!definition || named.has(path)) continue;
    named.add(path);
    for (const reference of referencesIn(definition.type)) unread.push(reference);
  }
  return [...definitions.values()].filter((definition) => named.has(definition.path));
}

/** Each definition `type` refers to, at any depth. */
function referencesIn(type: SchemaType): Set<string> {
  const references = new Set<string>();
  const seen = new Set<SchemaType>();
  const unread = [type];
  for (let part = unread.pop(); part !== undefined; part = unread.pop()) {
    if (seen.has(part)) continue;
    seen.add(part);
    if (part.kind === "reference") references.add(part.path);
    pushAll(unread, partsOf(part));
  }
  return references;
}

/** Whether `type` holds one of `kind` at any depth, a definition's by reference left to the definition. */
function uses(type: SchemaType, kind: SchemaType["kind"]): boolean {
  const seen = new Set<SchemaType>();
  const unread = [type];
  for (let part = unread.pop(); part !== undefined; part = unread.pop()) {
    if (part.kind === kind) return true;
    if (seen.has(part)) continue;
    seen.add(part);
    pushAll(unread, partsOf(part));
  }
  return false;
}

const TS_RESERVED = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
  "yield",
  "await",
  "any",
  "bigint",
  "boolean",
  "never",
  "number",
  "object",
  "string",
  "symbol",
  "undefined",
  "unknown",
  "as",
  "infer",
  "keyof",
  "readonly",
  "unique",
]);

/** The quantity type declared where the host names none of its own. */
const DECLARED_QUANTITY = "TreadleQuantity";

/** A definition's name as a TypeScript type's: `_` for each character a type's name cannot hold or no one can see, and a `_` after one the emitted text uses itself (`used`). */
function sanitizedTypeName(name: string, used: ReadonlySet<string>): string {
  const cleaned = name.replace(/./gsu, (character) =>
    /[\p{ID_Continue}$]/u.test(character) && !hasNoVisibleForm(character) ? character : "_",
  );
  const valid = /^[\p{ID_Start}_$]/u.test(cleaned) ? cleaned : `_${cleaned}`;
  return TS_RESERVED.has(valid) || used.has(valid) ? `${valid}_` : valid;
}

/** Each definition's type name by its path, two whose names spell one alike told apart by a number: `_x`, then `_x_2`. */
function typeNames(definitions: ReadonlyMap<string, SchemaDefinition>, used: ReadonlySet<string>): Map<string, string> {
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const { path, name } of definitions.values()) {
    const spelled = sanitizedTypeName(name, used);
    let unique = spelled;
    for (let count = 2; taken.has(unique); count++) unique = `${spelled}_${count}`;
    taken.add(unique);
    names.set(path, unique);
  }
  return names;
}

/** A property's name, bare where TypeScript takes it so and every character of it can be seen. */
const fieldName = (name: string): string =>
  IDENTIFIER.test(name) && visibleText(name) === name ? name : stringLiteral(name);

/** A string as TypeScript writes it, what cannot be seen escaped, so the source shows what it holds (SPEC §2.1). */
const stringLiteral = (text: string): string => visibleText(JSON.stringify(text));

const indent = (depth: number): string => "  ".repeat(depth);

function docBlock(
  docs: readonly string[],
  annotations: Readonly<Record<string, unknown>>,
  type: SchemaType,
  depth = 0,
): string {
  const lines = [...docs];
  for (const [key, value] of Object.entries(annotations)) {
    lines.push(`@${key} ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  pushAll(lines, constraintNotes(type));
  if (!lines.length) return "";
  const safe = lines.map((line) => visibleText(line).replace(/\*\//g, "*\\/"));
  if (safe.length === 1) return `${indent(depth)}/** ${safe[0]} */`;
  return [`${indent(depth)}/**`, ...safe.map((line) => `${indent(depth)} * ${line}`), `${indent(depth)} */`].join("\n");
}

function constraintNotes(type: SchemaType): string[] {
  const notes: string[] = [];
  const visit = (part: SchemaType): void => {
    if (part.kind === "pattern") notes.push(`Constrained: ${patternText(part.source)}`);
    else if (part.kind === "range") notes.push(`Constrained: ${part.low ?? ""}..${part.high ?? ""}`);
    else if (part.kind === "measure") notes.push(`Constrained: any quantity of ~${part.name}`);
    else if (part.kind === "all") for (const inner of part.parts) visit(inner);
  };
  visit(type);
  if (type.kind === "struct" || type.kind === "sequence") {
    for (const rule of testedRules(type)) {
      notes.push(
        rule.pattern === undefined
          ? `Keys of ~${rule.axis} are constrained.`
          : `Keys ${rule.negated ? "not matching" : "matching"} ${patternText(rule.pattern)} are constrained.`,
      );
    }
    const anyKey = anyKeyType(type);
    if (anyKey && anyKey.kind !== "any") {
      notes.push("Open: every field this shape does not name is of the type its `_` key rule gives.");
    } else if (anyKey || !type.closed) {
      notes.push("Open: the shape admits fields it does not name.");
    }
  }
  if (type.kind === "struct") {
    for (const { whenPresent, requires } of type.conditionals) {
      const names = requires.map((field) => `\`${field.name}\``).join(", ");
      notes.push(`Required when \`${whenPresent}\` is present: ${names}.`);
    }
  }
  return notes;
}

const isAnyKey = (rule: SchemaKeyRule): boolean => rule.pattern === undefined && rule.axis === undefined;

/** What the first `_` key rule gives every field a shape does not name. */
const anyKeyType = (shape: SchemaShape): SchemaType | undefined => shape.keyRules.find(isAnyKey)?.type;

/** The key rules that test a name: by a pattern, or by a facet's keys. */
const testedRules = (shape: SchemaShape): SchemaKeyRule[] => shape.keyRules.filter((rule) => !isAnyKey(rule));

/** A type as TypeScript writes it, and the arms of the union it is: one where it is no union. */
interface Written {
  readonly text: string;
  readonly arms: readonly string[];
}

const joined = (arms: readonly string[]): Written => ({ text: arms.join(" | "), arms });

const isMultiline = (text: string): boolean => text.includes("\n");

/** Writes schema types as TypeScript, a nesting type reached more than once by the name it is declared under. */
class TypeScriptWriter {
  /** The names the emitted text uses itself: the generics it writes and the quantity type's. */
  private readonly used: ReadonlySet<string>;
  private readonly names: ReadonlyMap<string, string>;
  /** Each nesting type reached more than once, by the name it is declared under. */
  private readonly shared = new Map<SchemaType, string>();
  /** The nesting types reached more than once that take a name of their own, by the definition they are first reached in. */
  private readonly sharedIn = new Map<string, [SchemaType, string][]>();

  constructor(
    private readonly quantity: { quantityType: string; given: boolean },
    definitions: ReadonlyMap<string, SchemaDefinition>,
    wanted: readonly SchemaDefinition[],
  ) {
    this.used = new Set(["Array", /^[^.<[\s]*/.exec(quantity.quantityType)![0]]);
    this.names = typeNames(definitions, this.used);
    const taken = new Set(this.names.values());
    for (const [type, { definition, name: definitionName, steps, top, uses }] of reaches(wanted)) {
      if (top ? uses === 0 : uses < 2) continue;
      if (top) {
        this.shared.set(type, this.typeName(definition));
        continue;
      }
      const spelled = sanitizedTypeName([definitionName, ...steps].join("_"), this.used);
      let name = spelled;
      for (let count = 2; taken.has(name); count++) name = `${spelled}_${count}`;
      taken.add(name);
      this.shared.set(type, name);
      getOrCreate(this.sharedIn, definition, () => []).push([type, name]);
    }
  }

  typeName(definition: string): string {
    return this.names.get(definition) ?? sanitizedTypeName(definition, this.used);
  }

  /** The nesting types first reached in `definition` that are declared under a name of their own, in the order they are reached. */
  sharedFirstIn(definition: string): readonly [SchemaType, string][] {
    return this.sharedIn.get(definition) ?? [];
  }

  /** `type` written out whole, as the body of its own declaration. */
  body(type: SchemaType): string {
    if (isShape(type)) return this.structBody(type, 0);
    return type.kind === "list" ? this.listText(type, 0) : this.written(type, 0, { whole: true }).text;
  }

  private typeText(type: SchemaType, depth: number): string {
    return this.written(type, depth).text;
  }

  private structBody(shape: SchemaShape, depth: number): string {
    const everyKey = this.indexSignature(shape, depth + 1);
    if (!shape.fields.length && !isMultiline(everyKey!)) return `{ [key: string]: ${everyKey} }`;
    const lines: string[] = ["{"];
    for (const field of shape.fields) pushAll(lines, this.fieldLines(field, depth + 1));
    if (everyKey !== undefined) lines.push(`${indent(depth + 1)}[key: string]: ${everyKey};`);
    lines.push(`${indent(depth)}}`);
    return lines.join("\n");
  }

  /** The one type every field of a shape is of: its `_` key rule's, which each named field shares; with none named, its one key rule's. */
  private indexSignature(shape: SchemaShape, depth: number): string | undefined {
    const anyKey = anyKeyType(shape);
    if (shape.fields.length) {
      if (!anyKey || !shape.fields.every((field) => field.type === anyKey)) return undefined;
      const written = this.written(anyKey, depth);
      return shape.fields.every((field) => field.required) ? written.text : orUndefined(written);
    }
    if (anyKey) return this.typeText(anyKey, depth);
    const tested = testedRules(shape);
    if (tested.length === 1 && !tested[0]!.negated) return this.typeText(tested[0]!.type, depth);
    return shape.closed ? "never" : "unknown";
  }

  /** A list as a tuple of its items, and its tail as their rest: `[number, ...Array<string>]`. */
  private listText(list: Extract<SchemaType, { kind: "list" }>, depth: number): string {
    const rest = list.tail && `Array<${this.typeText(list.tail, depth)}>`;
    if (!list.items.length) return rest ?? "[]";
    const items = list.items.map((item) => this.typeText(item, depth));
    return `[${[...items, ...(rest ? [`...${rest}`] : [])].join(", ")}]`;
  }

  private fieldLines(field: SchemaField, depth: number): string[] {
    const lines: string[] = [];
    const doc = docBlock(field.docs, field.annotations, field.type, depth);
    if (doc) lines.push(doc);
    // A function never crosses, so a field holding one is absent from every export (SPEC §12.1).
    const optional = field.required && field.type.kind !== "function" ? "" : "?";
    lines.push(`${indent(depth)}${fieldName(field.name)}${optional}: ${this.typeText(field.type, depth)};`);
    return lines;
  }

  /** `type` as TypeScript writes it: by its name where it is declared under one, unless written `whole` as its declaration's body. */
  private written(type: SchemaType, depth: number, { whole = false } = {}): Written {
    const name = whole ? undefined : this.shared.get(type);
    if (name !== undefined) return joined([name]);
    switch (type.kind) {
      case "any":
      case "formula":
      case "unknown":
        return joined(["unknown"]);
      case "function":
        return joined(["never"]);
      case "tag":
        return joined(["string"]);
      case "scalar":
        if (type.name === "int" || type.name === "rational") return joined(["number", "string"]);
        return joined(type.name === "float" || type.name === "instant" ? ["number"] : ["string"]);
      case "literal":
        return joined([typeof type.value === "string" ? stringLiteral(type.value) : String(type.value)]);
      case "quantity":
        if (this.quantity.given) return joined([this.quantity.quantityType]);
        return joined([`{ value: ${JSON.stringify(type.value)}; unit: ${stringLiteral(type.unit)} }`]);
      case "measure":
        return joined([this.quantity.quantityType]);
      case "key":
        return joined([stringLiteral(type.key)]);
      case "keys":
        return joined(["string"]);
      case "reference":
        return joined([this.typeName(type.path)]);
      case "struct":
      case "sequence":
        return joined([this.structBody(type, depth)]);
      case "list":
        return joined([this.listText(type, depth)]);
      case "union": {
        const arms = [
          ...new Set(
            type.arms.flatMap((arm) => {
              const inner = this.written(arm, depth + 1);
              return isMultiline(inner.text) ? [inner.text] : inner.arms;
            }),
          ),
        ];
        if (!arms.some(isMultiline)) return joined(arms);
        return { text: arms.map((arm) => `\n${indent(depth + 1)}| ${arm}`).join(""), arms };
      }
      case "all": {
        const parts = partsOf(type)
          .map((part) => this.written(part, depth))
          .filter((part) => part.text !== "unknown");
        const unique = [...new Map(parts.map((part) => [part.text, part])).values()];
        if (unique.length <= 1) return unique[0] ?? joined(["unknown"]);
        const grouped = unique.map((part) =>
          part.arms.length > 1 || part.text.startsWith("\n") ? `(${part.text})` : part.text,
        );
        return joined([grouped.join(" & ")]);
      }
      case "pattern":
        return joined(["string"]);
      case "range":
        return joined(["number", "string"]);
    }
  }
}

/** `written` with `undefined` as one more arm. */
function orUndefined({ text }: Written): string {
  const armIndent = /^\n( *)\| /.exec(text)?.[1];
  return armIndent === undefined ? `${text} | undefined` : `${text}\n${armIndent}| undefined`;
}
