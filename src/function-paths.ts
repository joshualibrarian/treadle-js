import type { Document, Entry, Expr, FunctionExpr } from "./ast.ts";
import { getOrCreate } from "./collections.ts";
import { ANNOTATIONS, declarationStep, definitionStep, type Path, pathTo } from "./fields.ts";
import type { Span } from "./source.ts";
import { children, expressionsOf } from "./syntax.ts";

/** Where a function is declared: the fragment that writes it, by its place in the load, and the path that declares it. */
export interface FunctionDeclared {
  fragmentIndex: number;
  /** As a message names the function: `math.abs`, `#d.g`, `$pantry.restock`. */
  path: Path;
}

/** Text a load reads again in each place that meets it: a definition's, or the body of a function or a comprehension (SPEC §3.5, §7.1, §7.2). */
export interface Template {
  /** One for a definition, whichever fragments write it. */
  readonly id: string;
  /** A definition's path: where the faults its text has alone are said (SPEC §12.2). */
  readonly own?: string;
  /** The definition at the root whose text holds it. */
  readonly within?: string;
}

interface TemplateText extends Template {
  readonly fragmentIndex: number;
  readonly start: number;
  readonly end: number;
}

/** What one walk of a load's documents finds: where each function is declared, and where each template's text is. */
interface Walked {
  declared: WeakMap<Expr, FunctionDeclared>;
  templates: TemplateText[];
}

/** Each function `documents` write, where it is declared, and the innermost template whose text holds a span; one walk, when first asked. */
export function writtenText(documents: readonly Document[]): {
  functionDeclared: (fn: FunctionExpr) => FunctionDeclared | undefined;
  templateAt: (at: Pick<Span, "fragmentIndex" | "start">) => Template | undefined;
} {
  let found: Walked | undefined;
  const walk = (): Walked => (found ??= walked(documents));
  const innermost = new Map<string, TemplateText | null>();
  return {
    functionDeclared: (fn) => walk().declared.get(fn),
    templateAt: (at) =>
      getOrCreate(innermost, `${at.fragmentIndex}:${at.start}`, () => {
        let held: TemplateText | null = null;
        for (const text of walk().templates) {
          if (text.fragmentIndex !== at.fragmentIndex || at.start < text.start || at.start >= text.end) continue;
          if (!held || text.end - text.start < held.end - held.start) held = text;
        }
        return held;
      }) ?? undefined,
  };
}

function walked(documents: readonly Document[]): Walked {
  const declared = new WeakMap<Expr, FunctionDeclared>();
  const templates: TemplateText[] = [];
  for (const [fragmentIndex, document] of documents.entries()) {
    const definitions: TemplateText[] = [];
    for (const entry of document.entries) {
      if (entry.kind !== "field" || !entry.definition) continue;
      const { start, end } = entry.span;
      const own = `#${entry.name}`;
      definitions.push({ id: own, own, within: own, fragmentIndex, start, end });
    }
    templates.push(...definitions);
    const body = ({ start, end }: Span): void => {
      const within = definitions.find((definition) => start >= definition.start && start < definition.end)?.own;
      templates.push({ id: `${fragmentIndex}:${start}`, ...(within ? { within } : {}), fragmentIndex, start, end });
    };
    // A walk on its own stack, as a document nests as deep as its depth budget allows.
    const toWalk = document.entries.flatMap((entry) => entryValues([], entry, body));
    for (let next = toWalk.pop(); next; next = toWalk.pop()) {
      const { path, expression } = next;
      switch (expression.kind) {
        case "function":
          if (!declared.has(expression)) declared.set(expression, { fragmentIndex, path });
          body(expression.body.span);
          // A function's body is no container of the bundle: what it declares is named from its own root.
          toWalk.push({ path: [], expression: expression.body });
          break;
        case "struct":
        case "sequence":
          for (const entry of expression.entries) toWalk.push(...entryValues(path, entry, body));
          break;
        case "list":
          for (const [index, item] of expression.items.entries()) {
            toWalk.push({ path: pathTo(path, index), expression: item });
          }
          if (expression.tail) toWalk.push({ path, expression: expression.tail });
          break;
        case "each":
          body(expression.body.span);
          for (const child of children(expression)) toWalk.push({ path, expression: child });
          break;
        default:
          for (const child of children(expression)) toWalk.push({ path, expression: child });
      }
    }
  }
  return { declared, templates };
}

interface Written {
  path: Path;
  expression: Expr;
}

/** What `entry`, in the container at `path`, writes, each with the path it is written at; a comprehension's body told to `body`. */
function entryValues(path: Path, entry: Entry, body: (span: Span) => void): Written[] {
  if (entry.kind === "field") {
    const steps: Path = entry.definition
      ? [definitionStep(entry.name)]
      : entry.annotation
        ? [ANNOTATIONS, entry.name]
        : [entry.name];
    return [{ path: pathTo(path, ...steps), expression: entry.value }];
  }
  if (entry.kind === "contract") return [{ path: [declarationStep("$", entry.name)], expression: entry.shape }];
  if (entry.kind === "for") body(entry.body.span);
  return expressionsOf(entry).map((expression) => ({ path, expression }));
}
