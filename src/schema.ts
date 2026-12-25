import type { ScalarType } from "./ast.ts";
import type { UnitKind } from "./units.ts";

/** Why a type has no description: a shape met again inside itself, a range of quantities or instants, or ⊥, which a value nested past this host's stack reads as. */
export type UnknownNote = "cyclic" | "range" | "error";

/** A value's shape as a host-neutral type (SPEC §12.3), tagged by `kind`; one value's type is one object, wherever it is reached. */
export type SchemaType =
  | { readonly kind: "any" }
  | { readonly kind: "scalar"; readonly name: ScalarType }
  /** `#function`, or a function a shape gives: never data (SPEC §7.1). */
  | { readonly kind: "function" }
  /** The type of a host's own tag, `#sku`, named by the tag (SPEC §8.1). */
  | { readonly kind: "tag"; readonly name: string }
  | { readonly kind: "literal"; readonly value: string | number | boolean | null }
  | { readonly kind: "quantity"; readonly value: number | string; readonly unit: string }
  | { readonly kind: "range"; readonly low?: number | string; readonly high?: number | string }
  | { readonly kind: "pattern"; readonly source: string }
  | { readonly kind: "measure"; readonly name: string }
  | { readonly kind: "key"; readonly axis: string; readonly key: string }
  | { readonly kind: "keys"; readonly axis: string }
  | { readonly kind: "formula" }
  | { readonly kind: "reference"; readonly path: string }
  | ({ readonly kind: "struct" } & SchemaShape)
  | ({ readonly kind: "sequence" } & SchemaShape)
  | { readonly kind: "list"; readonly items: readonly SchemaType[]; readonly tail?: SchemaType }
  | { readonly kind: "union"; readonly arms: readonly SchemaType[]; readonly defaultIndex?: number }
  | { readonly kind: "all"; readonly parts: readonly SchemaType[] }
  | { readonly kind: "unknown"; readonly note: UnknownNote };

/** A struct's or a sequence's shape: what it declares, admits and demands (SPEC §4.2, §4.3); a sequence's order is data (SPEC §2.4). */
export interface SchemaShape {
  /** Each field it declares, in order. */
  readonly fields: readonly SchemaField[];
  /** A field the shape does not admit is ⊥; a key rule admits fields and does not undo it (SPEC §4.2). */
  readonly closed: boolean;
  /** In written order, since the first rule a name passes decides (SPEC §4.2). */
  readonly keyRules: readonly SchemaKeyRule[];
  /** `?name: { … }`: what it demands while a field holds an answer (SPEC §4.3); none for a sequence. */
  readonly conditionals: readonly SchemaConditional[];
  /** What it says of itself, written in place, as data (SPEC §4.4); a definition's own are the definition's. */
  readonly annotations: SchemaAnnotations;
}

/** Annotations as data, each as export writes it; one that exports to nothing is left out (SPEC §4.4, §12.1). */
export type SchemaAnnotations = Readonly<Record<string, unknown>>;

/** A field of a struct or a sequence: its name, whether it must hold a value, its type, its `///` comments and its annotations. */
export interface SchemaField {
  readonly name: string;
  /** False where `?` released the demand (SPEC §4.3). */
  readonly required: boolean;
  readonly type: SchemaType;
  readonly docs: readonly string[];
  readonly annotations: SchemaAnnotations;
}

/** A test on the name of a field the shape does not name, and what the field's value must satisfy (SPEC §4.2). */
export interface SchemaKeyRule {
  /** The pattern the name is tested by; none for `_`, which every name passes, or for an axis's keys. */
  readonly pattern?: string;
  /** `(~f)`: the axis whose keys the name must be one of, a facet's or a measure's units (SPEC §6.3). */
  readonly axis?: string;
  /** `` !pattern`…` ``: the name must not match. */
  readonly negated: boolean;
  /** `any` for `_: _`. */
  readonly type: SchemaType;
}

/** The fields a shape requires while the field `whenPresent` holds an answer (SPEC §4.3). */
export interface SchemaConditional {
  readonly whenPresent: string;
  readonly requires: readonly SchemaField[];
}

/** A definition: where it is written, its name, its `///` comments, what it says of itself, and its type. */
export interface SchemaDefinition {
  /** Its path, as an error names it (SPEC §12.2): `#recipe`, `menu.#course`. */
  readonly path: string;
  /** The path of the container it is written in, empty at the root: it is visible there and wherever that container is met (SPEC §4.1). */
  readonly scope: string;
  /** Its name, without the `#`. */
  readonly name: string;
  readonly docs: readonly string[];
  readonly annotations: SchemaAnnotations;
  readonly type: SchemaType;
}

/** A unit of a measure and its size in the measure's base unit, written as export writes a number; an offset unit's zero, a logarithmic one's decade. */
export interface SchemaUnit {
  readonly name: string;
  readonly kind: UnitKind;
  readonly size: number | string;
  readonly zero?: number | string;
  readonly decade?: { readonly number: number | string; readonly unit: string };
}

/** A measure: its units in declaration order, the dimension it measures, whether that is derived from others, and its base unit. */
export interface SchemaMeasure {
  readonly kind: "measure";
  readonly name: string;
  readonly units: readonly SchemaUnit[];
  /** Each base measure to its power: `~speed` is `{ length: 1, duration: -1 }`. */
  readonly dimension: Readonly<Record<string, number>>;
  readonly derived: boolean;
  /** The linear unit of size 1 every size counts in; none where the measure declares no linear unit of size 1. */
  readonly base?: string;
}

/** A facet: the keys it lists, or the pattern its keys match, one or the other. */
export interface SchemaFacet {
  readonly kind: "facet";
  readonly name: string;
  readonly keys?: readonly string[];
  readonly pattern?: string;
}

/** An axis a bundle declares (SPEC §6.1). */
export type SchemaAxis = SchemaMeasure | SchemaFacet;

/** The schema a host reads, as a bundle names it in its `@schema` annotation (SPEC §12.4). */
export interface SchemaVersion {
  readonly id: string;
  /** A whole number, 0 or more; `checkSchema` throws a `RangeError` for any other. */
  readonly version: number;
}
