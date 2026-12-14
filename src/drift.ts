import { ownEntry } from "./collections.ts";
import { quoted } from "./message-text.ts";
import type { SchemaDefinition, SchemaType } from "./schema.ts";
import { pathText } from "./value-text.ts";

/** Where a host's mirror of the schema differs from it, about a definition, or about one of its fields. */
export interface DriftFinding {
  readonly definition: string;
  readonly field?: string;
  readonly kind:
    | "definition-missing-in-host"
    | "definition-missing-in-schema"
    | "field-missing-in-host"
    | "field-missing-in-schema"
    | "optionality";
  readonly message: string;
}

/** Whether a field must hold a value, or may be left out. */
export type Presence = "required" | "optional";

/** A host's mirror of the schema: each definition it mirrors, by path, and each of its fields, by name. */
export type HostShapes = Readonly<Record<string, Readonly<Record<string, Presence>>>>;

/** Which definitions `compareShapes` compares. */
export interface DriftOptions {
  /** The definitions to compare; by default, those the host mirrors. */
  readonly only?: readonly string[];
  /** Every definition the schema declares is compared, so one the host does not mirror is drift. */
  readonly requireHostToMirrorEverything?: boolean;
}

/** Where a host's own mirror of the schema — each struct or sequence definition's fields, and whether each is required — has drifted. */
export function compareShapes(
  schema: ReadonlyMap<string, SchemaDefinition>,
  host: HostShapes,
  options: DriftOptions = {},
): DriftFinding[] {
  const wanted = options.only ?? [
    ...new Set([...Object.keys(host), ...(options.requireHostToMirrorEverything ? schema.keys() : [])]),
  ];
  const out: DriftFinding[] = [];
  for (const definition of [...wanted].sort()) {
    const declared = schema.get(definition);
    const mirrored = ownEntry(host, definition);
    const named = quoted(definition);
    if (!declared) {
      out.push({
        definition,
        kind: "definition-missing-in-schema",
        message: `the host mirrors ${named}, but the schema declares no ${named}`,
      });
      continue;
    }
    if (!mirrored) {
      out.push({
        definition,
        kind: "definition-missing-in-host",
        message: `the schema declares ${named}, and the host does not mirror it`,
      });
      continue;
    }
    const fields = fieldsOf(declared.type);
    if (!fields) continue;
    for (const field of [...new Set([...fields.keys(), ...Object.keys(mirrored)])].sort()) {
      const inSchema = fields.get(field);
      const inHost = ownEntry(mirrored, field);
      const at = `${definition}.${pathText([field])}`;
      if (inSchema === undefined) {
        out.push({
          definition,
          field,
          kind: "field-missing-in-schema",
          message: `${at}: the host has it, the schema does not`,
        });
      } else if (inHost === undefined) {
        out.push({
          definition,
          field,
          kind: "field-missing-in-host",
          message: `${at}: the schema has it, the host does not`,
        });
      } else if (inSchema !== inHost) {
        out.push({
          definition,
          field,
          kind: "optionality",
          message: `${at}: the schema says ${inSchema}, the host says ${inHost}`,
        });
      }
    }
  }
  return out;
}

function fieldsOf(type: SchemaType): Map<string, Presence> | undefined {
  if (type.kind !== "struct" && type.kind !== "sequence") return undefined;
  return new Map(type.fields.map((field) => [field.name, field.required ? "required" : "optional"]));
}
