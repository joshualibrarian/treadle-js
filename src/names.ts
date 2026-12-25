import { isPrimitiveType, PRIMITIVE_TYPES, RESERVED_NAMES } from "./ast.ts";
import { type Binding, readyBinding } from "./fields.ts";
import { lookup, lookupDefinition, type Scope } from "./scope.ts";
import type { TagParser } from "./tags.ts";
import type { TypeName } from "./value.ts";

/** The names the language declares itself: `_`, and each primitive type. */
const PREDECLARED: Scope = (() => {
  const scope: Scope = { fields: new Map() };
  const put = (name: string, type: TypeName): void => {
    scope.fields.set(name, readyBinding({ kind: "type", name: type }, scope, name));
  };
  put("_", "top");
  for (const name of PRIMITIVE_TYPES) put(name, name);
  return scope;
})();

/** The field a reference to `name` reads in `scope`: a reserved name the language's own, else the innermost in scope (SPEC §3.5). */
export const fieldNamed = (scope: Scope | undefined, name: string): Binding | undefined =>
  (RESERVED_NAMES.has(name) ? lookup(PREDECLARED, name) : undefined) ?? lookup(scope, name);

/** The definition `#name` reads in `scope`: a primitive type the language's own, else the innermost in scope (SPEC §4.4). */
export const definitionNamed = (scope: Scope | undefined, name: string): Binding | undefined =>
  (isPrimitiveType(name) ? lookup(PREDECLARED, name) : undefined) ?? lookupDefinition(scope, name);

/** The frame outside a bundle's root that binds each of its host's tags' types, `#sku` for `sku`, which a definition a fragment writes hides (SPEC §8.1). */
export function hostTagTypes(tags: Readonly<Record<string, TagParser>>): Scope | undefined {
  const names = Object.keys(tags);
  if (names.length === 0) return undefined;
  const scope: Scope = { fields: new Map(), definitions: new Map() };
  for (const name of names) scope.definitions!.set(name, readyBinding({ kind: "type", name }, scope, name));
  return scope;
}
