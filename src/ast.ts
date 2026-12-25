import type { TreadleError } from "./errors.ts";
import type { Span } from "./source.ts";
import type { UnitTerm } from "./unit-text.ts";
import { PARSE_TREE_FORMAT, ParseTreeFormatError } from "./version.ts";

export const RESERVED_NAMES: ReadonlySet<string> = new Set(["true", "false", "null", "_"]);

export const PRIMITIVE_TYPES = [
  "int",
  "rational",
  "float",
  "string",
  "pattern",
  "instant",
  "color",
  "function",
] as const;
/** A primitive type's name, `int` in `#int` (SPEC §3.1). */
export type PrimitiveType = (typeof PRIMITIVE_TYPES)[number];
const PRIMITIVE_TYPE_NAMES: ReadonlySet<string> = new Set(PRIMITIVE_TYPES);
export const isPrimitiveType = (name: string): name is PrimitiveType => PRIMITIVE_TYPE_NAMES.has(name);
/** A primitive type of data: every one but `#function` (SPEC §7.1). */
export type ScalarType = Exclude<PrimitiveType, "function">;
export const isScalarType = (name: string): name is ScalarType => name !== "function" && isPrimitiveType(name);

/** The tags the language gives a parser (SPEC §8.1). */
export const TAGS: readonly string[] = ["pattern", "instant", "color"];

export function assertCurrentTreeFormat(document: Document): void {
  if (document.treeFormat !== PARSE_TREE_FORMAT) throw new ParseTreeFormatError(document.treeFormat);
}

/** What every entry writes: its `///` doc comment, a line each, and where it is. */
interface EntryParts {
  readonly docs?: readonly string[];
  readonly span: Span;
}

/** What every field writes beside its key: its value and its marks. */
interface FieldParts extends EntryParts {
  readonly value: Expr;
  /** `name = value`, an edit (SPEC §9). */
  readonly edit?: boolean;
  /** `name?: value`, which releases a demand (SPEC §4.3). */
  readonly optional?: boolean;
  /** Its text left the grammar, so its value is an `error`, ⊥, and the document's errors say why (SPEC §12.2). */
  readonly malformed?: boolean;
  /** Where its key is written: a name past its sigil, a quoted name with its quotes, a computed key with its parentheses. */
  readonly keySpan: Span;
}

/** `name: value`, `#name: value` or `@name: value`: a field by the name its key writes. */
export interface Field extends FieldParts {
  readonly kind: "field";
  readonly name: string;
  /** `#name`, a definition, which is another namespace (SPEC §3.2). */
  readonly definition: boolean;
  /** `@name`, which says something of its container rather than being a field of it (SPEC §4.4). */
  readonly annotation: boolean;
}

/** `(key): value`: a field whose name is computed when it binds (SPEC §2.3). */
export interface ComputedField extends FieldParts {
  readonly kind: "computedField";
  readonly key: Expr;
}

/** `for k, v in source if guard { … }`: its body's fields, once for each element its guard admits (SPEC §7.2). */
export interface ForEntry extends EntryParts {
  readonly kind: "for";
  readonly variables: readonly string[];
  readonly source: Expr;
  readonly guard?: Expr;
  readonly body: ExprOf<"struct">;
}

/** `if condition { … }`: its body's fields where the condition holds (SPEC §7.3). */
export interface IfEntry extends EntryParts {
  readonly kind: "if";
  readonly condition: Expr;
  readonly body: ExprOf<"struct">;
}

/** A `for` or an `if`, whose body's fields are generated where it is. */
export type GeneratorEntry = ForEntry | IfEntry;

/** What every `~name: …` writes: its name, and where. */
interface AxisParts extends EntryParts {
  readonly kind: "axis";
  readonly name: string;
  readonly nameSpan: Span;
}

/** `~name: value`: declares an axis, a measure or a facet (SPEC §6.1). */
export interface AxisDeclaration extends AxisParts {
  readonly selection: false;
  readonly value: Expr;
}

/** `~facet: "key"`: the fragment selects a facet's key (SPEC §6.3). */
export interface AxisSelection extends AxisParts {
  readonly selection: true;
  readonly key: string;
}

/** `~name: …` at a fragment's root: a string selects that key of a facet; anything else declares the axis (SPEC §6). */
export type AxisEntry = AxisDeclaration | AxisSelection;

/** `$name: shape`: an oracle the host answers, and what its answer must satisfy (SPEC §10.3). */
export interface ContractEntry extends EntryParts {
  readonly kind: "contract";
  readonly name: string;
  readonly nameSpan: Span;
  readonly shape: Expr;
}

/** `use bundle` (SPEC §2.8). */
export interface UseEntry extends EntryParts {
  readonly kind: "use";
  readonly bundle: string;
  /** Where the bundle's name is written, quotes and all. */
  readonly bundleSpan: Span;
}

/** `?name: { … }`: a shape that applies when the field `whenPresent` holds an answer (SPEC §4.3). */
export interface RequirementEntry extends EntryParts {
  readonly kind: "requirement";
  readonly whenPresent: string;
  readonly whenPresentSpan: Span;
  readonly shape: Expr;
}

/** What a key rule tests a name by: `_`, every name; `` pattern`p` ``, a name it matches; `` !pattern`p` ``, one it does not. */
export type KeyRulePredicate =
  | { readonly kind: "any" }
  | { readonly kind: "matching" | "excluding"; readonly pattern: Expr };

/** `_: T`, `` pattern`p`: T `` or `` !pattern`p`: T ``: what a shape admits beyond the names it writes (SPEC §4.2). */
export interface KeyRuleEntry extends EntryParts {
  readonly kind: "keyRule";
  readonly predicate: KeyRulePredicate;
  /** What an admitted field must satisfy; none for `_`, anything. */
  readonly shape?: Expr;
}

/** One entry of a struct, a sequence or a fragment's root. */
export type Entry =
  | Field
  | ComputedField
  | GeneratorEntry
  | AxisEntry
  | ContractEntry
  | UseEntry
  | RequirementEntry
  | KeyRuleEntry;

/** An integer literal's digits, judged by their count before the number is built (SPEC §11). */
export interface IntegerLiteral {
  readonly text: string;
  readonly significantDigits: number;
}

/** `!` and `-` before an operand. */
export type UnaryOperator = "!" | "-";
/** An operator between two operands; `&` and `|` read as chains, `..` as a range. */
export type BinaryOperator = "||" | "&&" | "==" | "!=" | "<" | ">" | "<=" | ">=" | "+" | "-" | "*" | "/" | "%" | "^";

/** An expression of the parse tree, tagged by `kind`. */
export type Expr =
  | { readonly kind: "string"; readonly value: string; readonly span: Span }
  | { readonly kind: "number"; readonly value: number; readonly integer?: IntegerLiteral; readonly span: Span }
  | {
      readonly kind: "quantity";
      readonly value: number;
      readonly unit: string;
      readonly terms?: readonly UnitTerm[];
      readonly integer?: IntegerLiteral;
      /** Where its digits are written, and then its unit. */
      readonly numberSpan: Span;
      readonly unitSpan: Span;
      readonly span: Span;
    }
  | { readonly kind: "boolean"; readonly value: boolean; readonly span: Span }
  | { readonly kind: "null"; readonly span: Span }
  | { readonly kind: "reference"; readonly name: string; readonly definition: boolean; readonly span: Span }
  /** `$name`: what the host answers for `name` (SPEC §10.2). */
  | { readonly kind: "oracle"; readonly name: string; readonly span: Span }
  /** The body of a function the implementation supplies, `math.ln`: made by `withMathBuiltIns`, never parsed. */
  | { readonly kind: "builtIn"; readonly name: string; readonly span: Span }
  | {
      readonly kind: "member";
      readonly base: Expr;
      readonly name: string;
      readonly nameSpan: Span;
      readonly span: Span;
    }
  | { readonly kind: "index"; readonly base: Expr; readonly index: Expr; readonly span: Span }
  | { readonly kind: "call"; readonly base: Expr; readonly arguments: readonly Expr[]; readonly span: Span }
  | { readonly kind: "unary"; readonly operator: UnaryOperator; readonly operand: Expr; readonly span: Span }
  /** `*x`: the default arm of a disjunction (SPEC §3.4). */
  | { readonly kind: "defaultMark"; readonly operand: Expr; readonly span: Span }
  | {
      readonly kind: "binary";
      readonly operator: BinaryOperator;
      readonly left: Expr;
      readonly right: Expr;
      readonly span: Span;
    }
  | { readonly kind: "meet"; readonly operands: readonly Expr[]; readonly span: Span }
  | { readonly kind: "disjunction"; readonly arms: readonly Expr[]; readonly span: Span }
  | {
      readonly kind: "conditional";
      readonly condition: Expr;
      readonly ifTrue: Expr;
      readonly ifFalse: Expr;
      readonly span: Span;
    }
  | { readonly kind: "range"; readonly low?: Expr; readonly high?: Expr; readonly span: Span }
  | {
      readonly kind: "function";
      readonly name: string;
      readonly parameters: readonly string[];
      readonly body: Expr;
      readonly span: Span;
    }
  | { readonly kind: "interpolation"; readonly parts: readonly (string | Expr)[]; readonly span: Span }
  | { readonly kind: "struct"; readonly entries: readonly Entry[]; readonly span: Span }
  | { readonly kind: "sequence"; readonly entries: readonly Entry[]; readonly span: Span }
  | { readonly kind: "list"; readonly items: readonly Expr[]; readonly tail?: Expr; readonly span: Span }
  /** A list's items, one for each element of `source` its guard admits (SPEC §7.2): written only as a list's item. */
  | {
      readonly kind: "each";
      readonly variables: readonly string[];
      readonly source: Expr;
      readonly guard?: Expr;
      readonly body: Expr;
      readonly span: Span;
    }
  | {
      readonly kind: "tagged";
      readonly tag: string;
      /** Where its tag is written: its payload spans the rest, backticks included. */
      readonly tagSpan: Span;
      readonly payload: Expr;
      readonly span: Span;
    }
  | { readonly kind: "axisType"; readonly name: string; readonly span: Span }
  /** `( … )`: what its parentheses hold, which is what it means; its span is the parentheses'. */
  | { readonly kind: "group"; readonly inner: Expr; readonly span: Span }
  /** Text that left the grammar; for braces of only malformed entries, those entries, whose names they still write (SPEC §12.2). */
  | { readonly kind: "error"; readonly span: Span; readonly entries?: readonly Entry[] };

/** The expression of kind `K`. */
export type ExprOf<K extends Expr["kind"]> = Extract<Expr, { kind: K }>;
export type FunctionExpr = ExprOf<"function">;
export type ContainerLiteral = ExprOf<"struct" | "sequence">;

/** A parsed fragment, stamped with its tree format: `load` refuses one of another format. */
export interface Document {
  readonly entries: readonly Entry[];
  /** Its syntax errors and its whole patterns' refusals, in the order of their places. */
  readonly errors: readonly TreadleError[];
  readonly treeFormat: number;
}

export const isDirective = (entry: Entry): entry is AxisEntry | ContractEntry | UseEntry =>
  entry.kind === "axis" || entry.kind === "contract" || entry.kind === "use";

export const isGenerator = (entry: Entry): entry is GeneratorEntry => entry.kind === "for" || entry.kind === "if";

export const isShapeOnly = (entry: Entry): entry is RequirementEntry | KeyRuleEntry =>
  entry.kind === "requirement" || entry.kind === "keyRule";

/** An expression that is no group: what parentheses hold. */
export type Ungrouped = Exclude<Expr, ExprOf<"group">>;

/** What `expression` holds inside the parentheses written around it: itself where there are none. */
export function ungrouped(expression: Expr): Ungrouped {
  let held = expression;
  while (held.kind === "group") held = held.inner;
  return held;
}

export const isContainerLiteral = (expression: Expr): expression is ContainerLiteral =>
  expression.kind === "struct" || expression.kind === "sequence";

/** A field of its container by a name as written: no annotation, no definition, no computed key. */
export const isPlainField = (entry: Entry): entry is Field =>
  entry.kind === "field" && !entry.definition && !entry.annotation;

export const isAnnotationEntry = (entry: Entry): entry is Field => entry.kind === "field" && entry.annotation;

/** A field, its key written or computed. */
export const isAnyField = (entry: Entry): entry is Field | ComputedField =>
  entry.kind === "field" || entry.kind === "computedField";
