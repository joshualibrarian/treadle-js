import {
  type ContainerLiteral,
  type Document,
  type Entry,
  type Expr,
  type ExprOf,
  type FunctionExpr,
  isAnyField,
  isContainerLiteral,
  ungrouped,
} from "./ast.ts";
import type { Budget } from "./budgets.ts";
import { getOrCreate } from "./collections.ts";
import type { FunctionDeclared } from "./function-paths.ts";
import { children, expressionsOf, meetOperands, sigilOf } from "./syntax.ts";

/** A cycle of calls by name: its functions from the one declared first in load order, and the call by which that one enters it. */
export interface CallCycle {
  functions: FunctionExpr[];
  opening: ExprOf<"call">;
}

/** A function a field declares, and the first call its body makes by name to each function it calls so. */
interface FunctionNode {
  definition: FunctionExpr;
  calls: Map<FunctionNode, ExprOf<"call">>;
}

/** The names a level of the source declares: a function where one is written, else null, which hides an outer one. */
interface FunctionScope {
  names: ReadonlyMap<string, FunctionNode | null>;
  parent?: FunctionScope;
}

type Work =
  | { entries: readonly Entry[]; scope: FunctionScope; caller?: FunctionNode }
  | { expression: Expr; scope: FunctionScope | undefined; caller?: FunctionNode };

/** Every cycle of calls by name the documents write, whether or not anything calls it, one for each call that closes one (SPEC §7.1). */
export function callCycles(
  documents: readonly Document[],
  { declared, budget }: { declared: (fn: FunctionExpr) => FunctionDeclared | undefined; budget: Budget },
): CallCycle[] {
  const nodes = new CallGraph().of(documents);
  const loadOrder = (node: FunctionNode): [number, number] => [
    declared(node.definition)?.fragmentIndex ?? 0,
    node.definition.span.start,
  ];
  const before = (one: FunctionNode, other: FunctionNode): number => {
    const [[fragmentA, startA], [fragmentB, startB]] = [loadOrder(one), loadOrder(other)];
    return fragmentA - fragmentB || startA - startB;
  };
  const cycles: CallCycle[] = [];
  for (const cycle of closedCycles(nodes.sort(before))) {
    if (!budget.spendSteps(cycle.length)) break;
    const head = cycle.reduce((first, node) => (before(node, first) < 0 ? node : first));
    const at = cycle.indexOf(head);
    const ring = [...cycle.slice(at), ...cycle.slice(0, at)];
    cycles.push({ functions: ring.map((node) => node.definition), opening: head.calls.get(ring[1] ?? head)! });
  }
  return cycles;
}

/** The cycle each back edge of a depth-first walk closes, walked from `nodes` in order, its calls in source order, on a stack of its own. */
function* closedCycles(nodes: readonly FunctionNode[]): Generator<FunctionNode[]> {
  const state = new Map<FunctionNode, "on-path" | "done">();
  const calledIn = (node: FunctionNode): FunctionNode[] =>
    [...node.calls].sort(([, one], [, other]) => one.span.start - other.span.start).map(([callee]) => callee);
  for (const start of nodes) {
    if (state.has(start)) continue;
    const path = [{ node: start, callees: calledIn(start), next: 0 }];
    state.set(start, "on-path");
    while (path.length) {
      const top = path.at(-1)!;
      const callee = top.callees[top.next++];
      if (callee === undefined) {
        state.set(top.node, "done");
        path.pop();
        continue;
      }
      const seen = state.get(callee);
      if (seen === "on-path") yield path.slice(path.findIndex((step) => step.node === callee)).map((step) => step.node);
      if (seen !== undefined) continue;
      state.set(callee, "on-path");
      path.push({ node: callee, callees: calledIn(callee), next: 0 });
    }
  }
}

/** The lexical call graph: who calls whom by name, through the levels of the source (SPEC §7.1). */
class CallGraph {
  private readonly nodes: FunctionNode[] = [];
  private readonly nodeOf = new Map<FunctionExpr, FunctionNode>();
  private readonly work: Work[] = [];

  /** Each function the documents declare by name, with its calls; every fragment's root is one level (SPEC §2.7). */
  of(documents: readonly Document[]): FunctionNode[] {
    const root = documents.flatMap((document) => declaredOnce(document.entries));
    this.work.push({ entries: root, scope: this.level(undefined, root) });
    for (let next = this.work.pop(); next; next = this.work.pop()) {
      if ("entries" in next) this.visitEntries(next.entries, next.scope, next.caller);
      else this.visitExpression(next.expression, next.scope, next.caller);
    }
    return this.nodes;
  }

  /** The names `entries` declare, in `parent`: later fragments' functions hide earlier ones of their name, and a value of another kind hides none, as it only conflicts with them (SPEC §7.1, §9). */
  private level(parent: FunctionScope | undefined, entries: readonly Entry[]): FunctionScope {
    const names = new Map<string, FunctionNode | null>();
    for (const entry of entries) {
      // `#` is another namespace, and `@` names no field: a call names a bare value.
      if (entry.kind !== "field" || entry.definition || entry.annotation) continue;
      const node: FunctionNode | undefined =
        entry.value.kind === "function" && !entry.malformed ? { definition: entry.value, calls: new Map() } : undefined;
      if (node) {
        this.nodes.push(node);
        this.nodeOf.set(node.definition, node);
      }
      if (node || !names.has(entry.name)) names.set(entry.name, node ?? null);
    }
    return { names, parent };
  }

  /** One field's literals, across fragments or met with `&`, are one level, walked at the first (SPEC §3.5, §7.1). */
  private visitEntries(entries: readonly Entry[], scope: FunctionScope, caller: FunctionNode | undefined): void {
    const literals = new Map<string, ContainerLiteral[]>();
    for (const entry of entries) {
      if (entry.kind !== "field" || entry.malformed) continue;
      for (const term of meetOperands(entry.value)) {
        if (isContainerLiteral(term)) getOrCreate(literals, keyOf(entry), () => []).push(term);
      }
    }
    for (const entry of entries) {
      // Nothing of a malformed entry is evaluated, nor analysed (SPEC §12.2).
      if (isAnyField(entry) && entry.malformed) continue;
      if (entry.kind === "for") {
        this.work.push({ expression: entry.source, scope, caller });
        const loop = shadowing(entry.variables, scope);
        if (entry.guard) this.work.push({ expression: entry.guard, scope: loop, caller });
        this.work.push({ expression: entry.body, scope: loop, caller });
        continue;
      }
      if (entry.kind !== "field") {
        for (const expression of expressionsOf(entry)) this.work.push({ expression, scope, caller });
        continue;
      }
      const self = entry.value.kind === "function" ? this.nodeOf.get(entry.value) : undefined;
      if (entry.value.kind === "function" && self) {
        this.work.push({ expression: entry.value.body, scope: shadowing(entry.value.parameters, scope), caller: self });
        continue;
      }
      for (const term of meetOperands(entry.value)) {
        if (!isContainerLiteral(term)) this.work.push({ expression: term, scope, caller });
      }
      const key = keyOf(entry);
      const met = literals.get(key);
      if (met) {
        literals.delete(key);
        const inside = met.flatMap((literal) => declaredOnce(literal.entries));
        this.work.push({ entries: inside, scope: this.level(scope, inside), caller });
      }
    }
  }

  private visitExpression(expression: Expr, scope: FunctionScope | undefined, caller: FunctionNode | undefined): void {
    switch (expression.kind) {
      case "call": {
        const base = ungrouped(expression.base);
        const callee = base.kind === "reference" && !base.definition ? resolve(base.name, scope) : undefined;
        if (caller && callee) {
          const earlier = caller.calls.get(callee);
          if (!earlier || expression.span.start < earlier.span.start) caller.calls.set(callee, expression);
        }
        break;
      }
      case "struct":
      case "sequence": {
        const inside = declaredOnce(expression.entries);
        this.work.push({ entries: inside, scope: this.level(scope, inside), caller });
        return;
      }
      case "each": {
        this.work.push({ expression: expression.source, scope, caller });
        const round = shadowing(expression.variables, scope);
        if (expression.guard) this.work.push({ expression: expression.guard, scope: round, caller });
        this.work.push({ expression: expression.body, scope: round, caller });
        return;
      }
      case "function":
        // A function that is no field's value has no name to be called by, so its body's calls add no edge.
        this.work.push({ expression: expression.body, scope: shadowing(expression.parameters, scope) });
        return;
    }
    for (const child of children(expression)) this.work.push({ expression: child, scope, caller });
  }
}

function resolve(name: string, scope: FunctionScope | undefined): FunctionNode | undefined {
  for (let level = scope; level; level = level.parent) {
    if (level.names.has(name)) return level.names.get(name) ?? undefined;
  }
  return undefined;
}

/** A level where `names`, a function's parameters or a loop's variables, hide the functions of their names. */
const shadowing = (names: readonly string[], parent: FunctionScope | undefined): FunctionScope => ({
  names: new Map(names.map((name) => [name, null])),
  parent,
});

/** A field's name in its namespace: `#d`, `@a` and `a` are three. */
const keyOf = (field: Extract<Entry, { kind: "field" }>): string => `${sigilOf(field)}${field.name}`;

/** The entries of a literal that bind: the first well-formed one of each name, else its first malformed one (SPEC §2.2, §12.2). */
function declaredOnce(entries: readonly Entry[]): Entry[] {
  const declaring = new Map<string, Entry>();
  for (const entry of entries) {
    if (entry.kind !== "field") continue;
    const earlier = declaring.get(keyOf(entry));
    if (!earlier || (earlier.kind === "field" && earlier.malformed && !entry.malformed)) {
      declaring.set(keyOf(entry), entry);
    }
  }
  return entries.filter((entry) => entry.kind !== "field" || declaring.get(keyOf(entry)) === entry);
}
