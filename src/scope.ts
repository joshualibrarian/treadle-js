import { type Expr, isPrimitiveType, ungrouped } from "./ast.ts";
import { type Binding, type Container, isDefinition } from "./fields.ts";
import type { Place } from "./place.ts";
import type { NamesRead } from "./syntax.ts";
import { isKeyed, type ShapeMark } from "./value.ts";

/** A container's fields and definitions, chained to the container around it: names resolve outward (SPEC §3.5). */
export interface Scope {
  fields: Map<string, Binding>;
  definitions?: Map<string, Binding>;
  parent?: Scope;
  /** Names are found in the container at this place, once it is built. */
  place?: Place;
  /** Only fields written under a literal name: what generators added is passed over. */
  writtenOnly?: boolean;
  /** A shape is evaluated here, where an operator on no value yet gives none, not an error; false, a claim in one. */
  isShape?: boolean;
  /** What annotates a shape is read here: a claim, whose references are the shape's vocabulary (SPEC §3.2, §4.4). */
  annotatesShape?: true;
  /** The frame a shape's field was written in, where this one reads it in another container. */
  writtenAs?: Scope;
  /** A contract reads here: definitions, axes and oracles, and never a claim (SPEC §10.3). */
  readByContract?: true;
}

/** A name's binding, innermost first; ⊥ where only what is written answers it: a malformed entry, or another contribution to a container that is ⊥ (SPEC §12.2). */
export function lookup(scope: Scope | undefined, name: string): Binding | undefined {
  for (let frame = scope; frame; frame = frame.parent) {
    const binding = visibleFields(frame).get(name) ?? boundAtPlace(frame, name);
    if (binding && !(frame.writtenOnly && binding.generated)) return binding;
  }
  return undefined;
}

/** `name` as `frame`'s place has it beside its container: ⊥ where a malformed entry writes it, or any contribution where the container, or one around it, is ⊥ (SPEC §12.2); where the shapes the field is met with declare it, as built so far before the container is built (SPEC §3.5). */
function boundAtPlace(frame: Scope, name: string): Binding | undefined {
  const { place } = frame;
  if (!place) return undefined;
  return place.written?.writtenAsBottom(name, { containerIsBottom: isBottomAt(place) }) ?? place.declaredWhileMet(name);
}

/** Whether the container at `place` is ⊥, or no container is there because one around it is. */
function isBottomAt(place: Place): boolean {
  for (let at: Place | undefined = place; at; at = at.parent) {
    const container = at.read();
    if (container !== undefined) return container.kind === "bottom";
  }
  return false;
}

/** The fields a name is found among in `scope`: the container at its place where that is built, else its own. */
export function visibleFields(scope: Scope): Map<string, Binding> {
  const atPlace = scope.place?.read();
  return isKeyed(atPlace) ? atPlace.fields : scope.fields;
}

/** The definition `#name`'s binding, innermost first: a frame's own, or its place's container's (SPEC §3.5). */
export function lookupDefinition(scope: Scope | undefined, name: string): Binding | undefined {
  for (let frame = scope; frame; frame = frame.parent) {
    const atPlace = frame.place?.read();
    const binding = (isKeyed(atPlace) ? atPlace.definitions?.get(name) : undefined) ?? frame.definitions?.get(name);
    if (binding) return binding;
  }
  return undefined;
}

/** The definition `expression` names where it is one reference `#name`, found in `scope` without reading it. */
export function definitionReferenced(expression: Expr, scope: Scope): Binding | undefined {
  const read = ungrouped(expression);
  if (read.kind !== "reference" || !read.definition || isPrimitiveType(read.name)) return undefined;
  const binding = lookupDefinition(scope, read.name);
  return binding && isDefinition(binding) ? binding : undefined;
}

/** Whether a shape is evaluated in `scope`: the innermost frame that says decides. */
export function isInsideShape(scope: Scope | undefined): boolean {
  for (let frame = scope; frame; frame = frame.parent) if (frame.isShape !== undefined) return frame.isShape;
  return false;
}

/** Whether a value read in `scope`, of text written in `shape`, is a claim's, which claims what it names: in no shape, nor in what annotates one, the innermost frame that says deciding (SPEC §3.2). */
export function readAsClaim(scope: Scope, shape: ShapeMark | undefined): boolean {
  if (shape !== undefined) return false;
  for (let frame: Scope | undefined = scope; frame; frame = frame.parent) {
    if (frame.isShape !== undefined) return !frame.isShape && frame.annotatesShape !== true;
  }
  return true;
}

/** `scope`, with the container whose fields are `container.fields` seen as written only. */
export const writtenIn = (scope: Scope, container: Scope): Scope =>
  withFrame(scope, container.fields, (frame) => ({ ...frame, writtenOnly: true }));

/** `scope`, written in the container whose fields are `home`, read in `landed`'s fields and definitions (SPEC §3.5). */
export const relocated = (
  scope: Scope,
  home: Map<string, Binding>,
  { fields, definitions, readByContract }: Container & Pick<Scope, "readByContract">,
  { atPlace }: { atPlace: boolean },
): Scope =>
  withFrame(scope, home, (frame) => ({
    ...frame,
    fields,
    definitions,
    ...(atPlace ? {} : { place: undefined, writtenAs: frame }),
    ...(readByContract ? { readByContract } : {}),
  }));

/** Whether a contract reads in `scope`. */
export function readByContract(scope: Scope | undefined): boolean {
  for (let frame = scope; frame; frame = frame.parent) if (frame.readByContract) return true;
  return false;
}

/** The names a container binds: its fields' and its definitions'. */
export interface Binds {
  readonly fields: { get(name: string): Binding | undefined };
  readonly definitions?: { get(name: string): Binding | undefined };
}

/** Whether `container` binds a name in `names`. */
export function bindsAnyOf(container: Pick<Container, "fields" | "definitions">, names: NamesRead): boolean {
  for (const name of names.fields) if (container.fields.has(name)) return true;
  for (const name of names.definitions) if (container.definitions?.has(name)) return true;
  return false;
}

/** `scope` as written: a shape's containers read in a claim's put back where the definition wrote them (SPEC §7.3). */
export function whereWritten(scope: Scope): Scope {
  if (scope.writtenAs) return whereWritten(scope.writtenAs);
  const parent = scope.parent && whereWritten(scope.parent);
  const origin = scope.place?.origin;
  if (parent === scope.parent && !origin) return scope;
  return { ...scope, ...(parent ? { parent } : {}), ...(origin ? { place: origin } : {}) };
}

/** `scope`, written in the container `home`, binding into `fields` and reading at `place`. */
export const bindingInto = (
  scope: Scope,
  home: Map<string, Binding>,
  fields: Map<string, Binding>,
  place: Place,
): Scope => withFrame(scope, home, (frame) => ({ ...frame, fields, place }));

/** `scope` with its frame for `home` replaced; the frames inside it and outside it are as they were. */
function withFrame(scope: Scope, home: Map<string, Binding>, replace: (frame: Scope) => Scope): Scope {
  const inner: Scope[] = [];
  for (let frame: Scope | undefined = scope; frame; frame = frame.parent) {
    if (frame.fields === home) {
      let rebuilt = replace(frame);
      for (let i = inner.length - 1; i >= 0; i--) rebuilt = { ...inner[i]!, parent: rebuilt };
      return rebuilt;
    }
    inner.push(frame);
  }
  return scope;
}
