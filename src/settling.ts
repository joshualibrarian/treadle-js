import { answers, isGiven } from "./answers.ts";
import { getOrCreate } from "./collections.ts";
import { constraintOf } from "./edits.ts";
import type { TreadleError } from "./errors.ts";
import type { Evaluator } from "./evaluator.ts";
import {
  type Binding,
  type Container,
  definitionStep,
  fieldPath,
  lastEdit,
  lastWritten,
  type Path,
  type Requirement,
  unreadCopy,
  writtenByHost,
  writtenOnlyByMalformedEntries,
} from "./fields.ts";
import { armsNothing, refusedByShapes } from "./key-rules.ts";
import type { Span } from "./source.ts";
import { inRole, isKeyed, type KeyedValue, peeked, TOP, type Value, type ValueOf } from "./value.ts";

/** A claim's fields settled in it: read there, typed by key rules, under its requirements (SPEC §3.5, §4.2). */
export class Settling {
  /** The requirements whose bodies were composed, each set once. */
  private readonly bodiesComposed = new WeakSet<readonly Requirement[]>();
  /** Where each settled claim container is, which a shape's field read in it is said under. */
  private readonly containerPaths = new WeakMap<Map<string, Binding>, Path>();
  /** Each settled claim, by its fields, whose shapes judge what a name read among them finds (SPEC §3.5, §4.2). */
  private readonly claimsSettled = new WeakMap<ReadonlyMap<string, Binding>, KeyedValue>();
  private readonly beforeRequirements = new WeakMap<Binding, () => Value>();
  private readonly requirementsReadIn = new WeakMap<Map<string, Binding>, Map<Requirement, Value>>();
  private readonly requirementsUpTo = new WeakMap<Map<string, Binding>, Map<string, Value[]>>();

  constructor(private readonly evaluator: Evaluator) {}

  /** The bodies `requirements`, a shape's at `path`, write for each field, composed where they are written, armed or not: what they share no value of is the shape's fault (SPEC §4.3, §12.2). */
  composeBodies(requirements: readonly Requirement[], path: Path): void {
    if (requirements.length < 2 || this.bodiesComposed.has(requirements)) return;
    this.bodiesComposed.add(requirements);
    const bodies = new Map<string, Value>();
    for (const rule of requirements) {
      const body = peeked(rule.shape);
      const before = bodies.get(rule.whenPresent);
      const composed = before && this.evaluator.meets.meet(before, body, rule.span, { path, strict: true });
      bodies.set(rule.whenPresent, composed ?? body);
    }
  }

  /** Notes where the claim at `path` is, whose shapes judge what a name read among its fields finds (SPEC §3.5, §4.2). */
  place(claim: KeyedValue, path: Path): void {
    this.containerPaths.set(claim.fields, path);
    this.claimsSettled.set(claim.fields, claim);
  }

  /** Settles a claim at `path`: where it is, and each field under its requirements `rules` (SPEC §4.3). */
  settle(claim: KeyedValue, rules: readonly Requirement[] = [], path: Path = []): void {
    const { fields } = claim;
    this.place(claim, path);
    if (!rules.length) return;
    for (const [key, field] of fields) {
      if (field.beforeSettling !== undefined) continue;
      const read = (): Value => this.evaluator.thunks.force(field);
      const view = unreadCopy(field, {
        path: fieldPath(path, key, claim),
        beforeSettling: field,
        compute: () => this.withRequirementsApplied(claim, rules, key, read(), path),
      });
      this.beforeRequirements.set(view, read);
      fields.set(key, view);
    }
  }

  /** Whether the settled claim whose fields are `fields` holds `key` where its shapes refuse it: ⊥ there (SPEC §3.3). */
  refuses(fields: ReadonlyMap<string, Binding>, key: string): boolean {
    const claim = this.claimsSettled.get(fields);
    const field = fields.get(key);
    return claim !== undefined && field !== undefined && refusedByShapes(claim, key, field, this.evaluator.budget);
  }

  /** The settled claim whose fields are `fields`. */
  claimOf(fields: ReadonlyMap<string, Binding>): KeyedValue | undefined {
    return this.claimsSettled.get(fields);
  }

  /** Where the settled claim container whose fields are `fields` is. */
  pathOf(fields: Map<string, Binding>): Path | undefined {
    return this.containerPaths.get(fields);
  }

  /** What `rule`'s body gives the fields of `container` it names, met into them; what that says, apart. */
  applyRequirement(rule: Requirement, container: ValueOf<"struct">, path: Path, span: Span): TreadleError[] {
    const body = this.requirementReadIn(rule, container, path);
    // A rule its own definition's data arms and refuses is that definition's fault, said at its path, however many claims meet it (SPEC §12.2).
    const owner = this.ownFault(rule, container);
    const at = owner ?? path;
    const applying = { whenPresent: rule.whenPresent, ownFault: owner !== undefined };
    return this.evaluator.errors.taken(() => this.requirementApplied(body, applying, container, at, span)).said;
  }

  /** The definition `claim` was written against that writes `rule` and whose own data arms it and is refused by it, where one is. */
  private ownFault(rule: Requirement, claim: ValueOf<"struct">): Path | undefined {
    for (const shape of claim.shapesMet ?? []) {
      if (shape.kind !== "struct" || !shape.requirements?.includes(rule)) continue;
      const [definition, ...more] = shape.provenance ?? [];
      if (definition && !more.length && this.refusesOwnData(shape, rule)) {
        return definition.path ?? [definitionStep(definition.key)];
      }
    }
    return undefined;
  }

  /** Whether `shape`'s own data arms `rule`, and what the rule requires refuses data `shape` gives. */
  private refusesOwnData(shape: ValueOf<"struct">, rule: Requirement): boolean {
    const { thunks, meets } = this.evaluator;
    const arming = shape.fields.get(rule.whenPresent);
    if (!arming || arming.slot === true || !isGiven(thunks.force(arming))) return false;
    const body = rule.readInContainer(shape, this.evaluator);
    if (!isKeyed(body)) return false;
    return [...body.fields].some(([name, required]) => {
      const held = shape.fields.get(name);
      if (!held || held.slot === true) return false;
      const given = thunks.force(held);
      return isGiven(given) && meets.tryMeet(given, thunks.force(required), required.span) === undefined;
    });
  }

  /** `body` met into the fields of `container` it names; where the rule is its definition's own fault, the rule's value is the one the meet judges. */
  private requirementApplied(
    body: Value,
    { whenPresent, ownFault }: { whenPresent: string; ownFault: boolean },
    container: ValueOf<"struct">,
    path: Path,
    span: Span,
  ): void {
    if (!isKeyed(body)) return;
    const evaluator = this.evaluator;
    for (const [name, slot] of body.fields) {
      const held = container.fields.get(name);
      if (writtenOnlyByMalformedEntries(slot) || !held) continue;
      if (refusedByShapes(container, name, held, evaluator.budget)) continue;
      // The rule's value is the shape's, read though the field is ⊥, and a ⊥ it holds makes the field ⊥ (SPEC §4.3, §12.2).
      const given = inRole(evaluator.thunks.force(slot), "vocabulary");
      const was = held.state === "done" || this.beforeRequirements.has(held) ? this.valueBeforeRequirements(held) : TOP;
      if (was.kind === "bottom") {
        evaluator.thunks.forceWhole(given);
        continue;
      }
      const edit = lastEdit(held);
      // A rule refusing the value that arms it is offered no edit: the edit would arm it as the value does (SPEC §4.3, §9).
      const laterEntry = name !== whenPresent && !writtenByHost(held) ? "separate" : "none";
      const at = { path: fieldPath(path, name, container), laterEntry, edit: edit !== undefined } as const;
      // What the rule refuses is said where the claim writes the field, else at the value the rule brings (SPEC §12.2).
      const written = writtenByHost(held) ? span : held.slot === true ? (given.at ?? slot.span) : lastWritten(held);
      const out = evaluator.meets.meet(was, this.supplied(given, held), written, { ...at, swapped: !ownFault });
      evaluator.thunks.forceWhole(out);
      container.fields.set(name, { ...held, state: "done", value: out });
    }
  }

  /** What a rule supplies the field `held`: its value, or what that constrains where an edit replaces it, as a shape's value is (SPEC §4.3, §9). */
  private supplied(given: Value, held: Binding): Value {
    return lastEdit(held) === undefined ? given : constraintOf(given);
  }

  private valueBeforeRequirements(field: Binding): Value {
    return (this.beforeRequirements.get(field) ?? (() => this.evaluator.thunks.force(field)))();
  }

  /** `value`, the field `key` of `claim`, met with what each of the first `upTo` rules holding gives it (SPEC §4.3). */
  private withRequirementsApplied(
    claim: KeyedValue,
    rules: readonly Requirement[],
    key: string,
    value: Value,
    path: Path,
    upTo = rules.length,
  ): Value {
    const { fields } = claim;
    let applied = value;
    for (let i = 0; i < upTo && applied.kind !== "bottom"; i++) {
      const rule = rules[i]!;
      const written = peeked(rule.shape);
      const names = written.kind === "struct" ? [...written.fields.keys()] : [];
      // A rule that constrains the field that arms it is armed by the field as written, and judged once the load is whole (SPEC §4.3).
      if (rule.whenPresent === key) continue;
      if (!names.includes(key) || names.some((name) => !fields.has(name)) || armsNothing(rule, claim)) continue;
      if (!answers(this.underRequirements(claim, rules, rule.whenPresent, path, i))) continue;
      const body = this.requirementReadIn(rule, claim, path);
      const slot = isKeyed(body) ? body.fields.get(key) : undefined;
      if (!slot) continue;
      const given = this.evaluator.thunks.force(slot);
      if (given.kind === "bottom") continue;
      const supplied = this.supplied(given, fields.get(key)!);
      applied = this.evaluator.meets.meetSilently(applied, supplied, rule.span, {
        path: fieldPath(path, key, claim),
      }).value;
    }
    return applied;
  }

  /** The field `key` of `claim` as the first `upTo` rules leave it, each computed once (SPEC §4.3). */
  private underRequirements(
    claim: KeyedValue,
    rules: readonly Requirement[],
    key: string,
    path: Path,
    upTo: number,
  ): Value | undefined {
    const field = claim.fields.get(key);
    if (!field) return undefined;
    const byKey = getOrCreate(this.requirementsUpTo, claim.fields, () => new Map<string, Value[]>());
    const known = getOrCreate(byKey, key, () => []);
    const met =
      known[upTo] ?? this.withRequirementsApplied(claim, rules, key, this.valueBeforeRequirements(field), path, upTo);
    known[upTo] = met;
    return met;
  }

  /** `rule`'s body read in `claim`, at `path`: what it says is said of the container it arms in (SPEC §4.3, §12.2). */
  private requirementReadIn(rule: Requirement, claim: Container, path: Path): Value {
    const read = getOrCreate(this.requirementsReadIn, claim.fields, () => new Map<Requirement, Value>());
    return getOrCreate(read, rule, () =>
      this.evaluator.within({ path }, () => rule.readInContainer(claim, this.evaluator)),
    );
  }
}
