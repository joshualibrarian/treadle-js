import type { Document, Entry, Expr, ExprOf } from "./ast.ts";
import { once, pushAll } from "./collections.ts";
import { bindNatives } from "./library-natives.ts";
import { withMathBuiltIns } from "./math-built-in.ts";
import type { Fragment } from "./source.ts";
import { LIBRARY_FRAGMENTS } from "./standard-library.generated.ts";
import { children, expressionsOf } from "./syntax.ts";

/** The standard library's own trees, every node of them: what a load reads of them is the library's (SPEC §11). */
const LIBRARY_TEXT = new WeakSet<Expr | Entry>();

/** Marks `document`'s text, written as `source`, as the standard library's, each function of it with its native form where it has one. */
function readAsLibrary(document: Document, source: string): void {
  for (const entry of document.entries) LIBRARY_TEXT.add(entry);
  const unread = document.entries.flatMap(expressionsOf);
  const functions: ExprOf<"function">[] = [];
  for (let expression = unread.pop(); expression; expression = unread.pop()) {
    LIBRARY_TEXT.add(expression);
    if (expression.kind === "function") functions.push(expression);
    pushAll(unread, children(expression));
  }
  bindNatives(functions, source);
}

/** The standard library's fragments, in load order, each with its source and its document, `math`'s built-ins in place, read when first read: what a host loads ahead of a bundle itself, with `standardLibrary: false` (SPEC §12.5). */
export const STANDARD_LIBRARY: readonly {
  readonly name: string;
  readonly source: string;
  readonly document: Document;
}[] = Object.freeze(
  LIBRARY_FRAGMENTS.map(({ name, source, tree }) => {
    const parsed = once(() => {
      const written: Document = JSON.parse(tree);
      const document = frozenWhole(name === "math" ? withMathBuiltIns(written) : written);
      readAsLibrary(document, source);
      return document;
    });
    return Object.freeze({
      name,
      source,
      get document() {
        return parsed();
      },
    });
  }),
);

/** `tree` and everything it holds, frozen: what every load reads, no host can change (SPEC §12.5). */
function frozenWhole<T extends object>(tree: T): T {
  const unread: object[] = [tree];
  for (let next = unread.pop(); next; next = unread.pop()) {
    if (Object.isFrozen(next)) continue;
    Object.freeze(next);
    for (const part of Object.values(next)) if (part !== null && typeof part === "object") unread.push(part);
  }
  return tree;
}

/** The standard library's fragments as the load reads them: each by its name, with its document and the fragment given. */
export const STANDARD_LIBRARY_DOCUMENTS: readonly { name: string; document: Document; given: Fragment }[] =
  STANDARD_LIBRARY.map((given) => ({
    name: given.name,
    get document() {
      return given.document;
    },
    given,
  }));

const LIBRARY_NAMES = STANDARD_LIBRARY.map(({ name }) => name);

/** The library's own tree for `fragment`, named `name`, where its name and its text are the library's: its tree, or its source (SPEC §11, §12.5). */
export function libraryTreeOf(name: string | undefined, fragment: Fragment): Document | undefined {
  const own = STANDARD_LIBRARY.find((library) => library.name === name);
  if (!own) return undefined;
  const isOwn = "document" in fragment && fragment.document === own.document;
  return isOwn || ("source" in fragment && fragment.source === own.source) ? own.document : undefined;
}

/** Whether fragments named `names` are, by name, exactly the standard library's: the library itself, which loads with nothing ahead of it (SPEC §12.5). */
export const isStandardLibrary = (names: readonly (string | undefined)[]): boolean =>
  names.length === LIBRARY_NAMES.length && LIBRARY_NAMES.every((name) => names.includes(name));

/** Whether the standard library wrote `text`: what the load reads of it for its own sake is read under the default budgets (SPEC §11). */
export const writtenInLibrary = (text: Expr | Entry): boolean => LIBRARY_TEXT.has(text);
