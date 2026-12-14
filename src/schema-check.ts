import { takeDefault } from "./answers.ts";
import type { TreadleError } from "./errors.ts";
import type { Evaluation } from "./evaluation.ts";
import { quoted, stringText } from "./message-text.ts";
import { isInteger, wholeValueOf } from "./numbers.ts";
import type { SchemaVersion } from "./schema.ts";
import { noPlace, type Span } from "./source.ts";
import { verify } from "./treadle.ts";
import { isKeyed, type Value } from "./value.ts";
import { keyedText, valueText } from "./value-text.ts";

/** The schema check (SPEC §12.4): one `schema-mismatch` where the bundle's `@schema` does not name the schema id and version a host reads, or none. */
export function checkSchema(evaluation: Evaluation, expected: SchemaVersion): TreadleError[] {
  if (!Number.isSafeInteger(expected.version) || expected.version < 0) {
    throw new RangeError(`the version this host reads is ${expected.version} — a version is a whole number, 0 or more`);
  }
  const mismatch = (message: string, span: Span): TreadleError[] => [{ code: "schema-mismatch", message, span }];
  const written = quoted(`@schema: { id: ${stringText(expected.id)}, version: ${expected.version} }`);
  verify(evaluation);
  const { root } = evaluation;
  if (root.kind === "bottom") return mismatch("this bundle's `@schema` was not read — its load stopped", noPlace());
  const block = isKeyed(root.annotations) ? root.annotations.fields.get("schema") : undefined;
  const asField = root.fields.get("schema");
  if (!block && asField) {
    return mismatch(
      `\`schema\` is a field here, and the schema is an annotation — write ${written}`,
      asField.value?.at ?? asField.span,
    );
  }
  if (!block?.value) return mismatch(`this bundle has no \`@schema\` — add ${written}`, noPlace());
  const schema = takeDefault(block.value);
  const at = schema.at ?? block.span;
  if (schema.kind === "bottom") {
    return mismatch(
      `this bundle's \`@schema\` is in error, and this host reads version ${expected.version} of ${stringText(expected.id)}`,
      at,
    );
  }
  const part = (name: string): Value | undefined => {
    const field = schema.kind === "struct" ? schema.fields.get(name)?.value : undefined;
    return field && takeDefault(field);
  };
  const [id, version] = [part("id"), part("version")];
  if (!id || !version) return mismatch(`@schema: ${keyedText(schema)} is not { id, version } — write ${written}`, at);
  if (id.kind === "bottom") {
    return mismatch(`this bundle's schema id is in error, and this host reads ${stringText(expected.id)}`, at);
  }
  if (id.kind !== "string" || id.value !== expected.id) {
    return mismatch(
      `this bundle is for the schema ${valueText(id)}, and this host reads ${stringText(expected.id)}`,
      at,
    );
  }
  if (version.kind === "bottom") {
    return mismatch(
      `this bundle's version of ${stringText(expected.id)} is in error, and this host reads version ${expected.version}`,
      at,
    );
  }
  // Compared exact: `1.0` is a float, and 2^64 + 1 is not version 1.
  const same = version.kind === "number" && isInteger(version) && wholeValueOf(version) === BigInt(expected.version);
  if (!same) {
    return mismatch(
      `this bundle is version ${valueText(version)} of ${stringText(expected.id)}, and this host reads version ${expected.version}`,
      at,
    );
  }
  return [];
}
