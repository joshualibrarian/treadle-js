import type { Expr } from "./ast.ts";
import { readBase } from "./syntax.ts";
import { isConstraint, type Value } from "./value.ts";

/** A shape's value read from what it leaves open: none yet, awaiting the names `reads` await. */
export function awaiting(...reads: readonly (readonly [expression: Expr | undefined, value: Value])[]): Value {
  const names = new Set<string>();
  for (const [expression, value] of reads) for (const name of awaitedBy(expression, value)) names.add(name);
  return { kind: "awaiting", names: [...names] };
}

/** Where `value` is open, the field `expression` reads, or its receiver's, else what `value` awaits. */
function awaitedBy(expression: Expr | undefined, value: Value): readonly string[] {
  if (!isConstraint(value)) return [];
  const read = expression && readBase(expression);
  if (read?.kind === "reference" && !read.definition) return [read.name];
  return value.kind === "awaiting" ? value.names : [];
}
