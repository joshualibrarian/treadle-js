/** The playground page's script: a bundle of files, loaded as the reader edits them, its errors and its value shown. */

import {
  type Evaluation,
  type Fragment,
  fragmentName,
  load,
  orderFragments,
  type Span,
  type TreadleError,
  toHost,
  verify,
} from "../src/index.ts";
import { counted } from "../src/message-text.ts";
import { IN_ORDER, orderedJSONText } from "../src/ordered-json.ts";
import { EXAMPLES } from "./examples.ts";

/** The build this page is, as `scripts/playground.ts` labels it. */
declare const PLAYGROUND_BUILD: string;

/** A file the reader edits, and the card that shows it. */
interface PlaygroundFile {
  readonly id: number;
  path: string;
  source: string;
  view?: FileView;
}

interface FileView {
  readonly card: HTMLElement;
  readonly order: HTMLElement;
  readonly path: HTMLInputElement;
  readonly note: HTMLElement;
  readonly count: HTMLElement;
  readonly remove: HTMLButtonElement;
  readonly code: HTMLElement;
  readonly source: HTMLTextAreaElement;
}

/** An error placed in the file it is in, from `from` to `to` there, with its notes placed too. */
interface Located {
  readonly error: TreadleError;
  readonly index: number;
  readonly file: PlaygroundFile | undefined;
  readonly from: number;
  readonly to: number;
  readonly notes: readonly { message: string; span: Span; file: PlaygroundFile | undefined }[];
}

const STORE_KEY = "treadle-playground-files";
const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const fileList = byId("files");
const picker = byId<HTMLSelectElement>("example");
const errorList = byId("errors");
const valueView = byId("value");
const valueNote = byId("value-note");
const status = byId("status");
const summary = byId("summary");
const numbers = byId("numbers");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
byId("version").textContent = PLAYGROUND_BUILD;

for (const example of EXAMPLES) picker.add(new Option(example.title, example.id));

let files: PlaygroundFile[] = [];
let nextId = 1;
/** The facets the last load declared, by axis: a directory of that name selects one's key. */
let facets: Readonly<Record<string, unknown>> = {};

const viewOf = (file: PlaygroundFile): FileView => file.view!;

function saved(): unknown {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
  } catch {
    return null;
  }
}

function save(): void {
  try {
    const kept = { example: picker.value, files: files.map(({ path, source }) => ({ path, source })) };
    localStorage.setItem(STORE_KEY, JSON.stringify(kept));
  } catch {}
}

const isFragmentPath = (path: string): boolean => path.endsWith(".treadle") && fragmentName(path) !== "";

/** The files that are fragments, in load order. */
function loadOrder(): PlaygroundFile[] {
  const fragments = files
    .filter((file) => isFragmentPath(file.path))
    .map((file) => ({ name: fragmentName(file.path), path: file.path, source: file.source, file }));
  return orderFragments(fragments).map(({ file }) => file);
}

function noteFor(file: PlaygroundFile): { html?: string; text?: string; bad: boolean } {
  if (!isFragmentPath(file.path)) {
    return { html: "not loaded: only a <code>*.treadle</code> file is a fragment", bad: true };
  }
  const name = fragmentName(file.path);
  if (files.some((other) => other !== file && isFragmentPath(other.path) && fragmentName(other.path) === name)) {
    return { text: `another file is also fragment ${name}`, bad: true };
  }
  const slash = name.indexOf("/");
  if (slash < 0) return { text: "", bad: false };
  const axis = escapeHtml(name.slice(0, slash));
  if (!Object.hasOwn(facets, name.slice(0, slash))) {
    return { html: `selects nothing: no facet <code>~${axis}</code> is declared`, bad: false };
  }
  return { html: `selects <code>${escapeHtml(name.slice(slash + 1))}</code> of <code>~${axis}</code>`, bad: false };
}

function fileCard(file: PlaygroundFile): void {
  const card = document.createElement("article");
  card.className = "file";
  card.innerHTML = `
    <div class="file-head">
      <span class="order"></span>
      <input class="path" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="File name">
      <span class="note"></span>
      <span class="count" hidden></span>
      <button class="remove" type="button">×</button>
    </div>
    <div class="editor">
      <pre aria-hidden="true"><code></code></pre>
      <textarea spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>
    </div>`;
  const part = <T extends HTMLElement>(selector: string): T => card.querySelector(selector) as T;
  const view: FileView = {
    card,
    order: part(".order"),
    path: part<HTMLInputElement>(".path"),
    note: part(".note"),
    count: part(".count"),
    remove: part<HTMLButtonElement>(".remove"),
    code: part("code"),
    source: part<HTMLTextAreaElement>("textarea"),
  };
  view.path.id = `file-${file.id}-name`;
  view.source.id = `file-${file.id}-source`;
  view.path.value = file.path;
  view.source.value = file.source;

  view.path.addEventListener("input", () => {
    file.path = view.path.value.trim();
    describeFile(file);
    scheduleRun();
  });
  view.path.addEventListener("change", () => {
    placeCards();
    run();
  });
  view.path.addEventListener("keydown", (event) => {
    if (event.key === "Enter") view.path.blur();
  });
  view.source.addEventListener("input", () => {
    file.source = view.source.value;
    highlight(file, []);
    scheduleRun();
  });
  view.source.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    view.source.setRangeText("  ", view.source.selectionStart, view.source.selectionEnd, "end");
    view.source.dispatchEvent(new Event("input"));
  });
  view.remove.addEventListener("click", () => removeFile(file));
  file.view = view;
  describeFile(file);
  highlight(file, []);
}

function describeFile(file: PlaygroundFile): void {
  const view = viewOf(file);
  const note = noteFor(file);
  if (note.html !== undefined) view.note.innerHTML = note.html;
  else view.note.textContent = note.text ?? "";
  view.note.classList.toggle("bad", note.bad);
  view.source.setAttribute("aria-label", `Contents of ${file.path || "an unnamed file"}`);
  view.remove.setAttribute("aria-label", `Remove ${file.path || "this file"}`);
}

function placeCards(): void {
  const order = loadOrder();
  const unloaded = files.filter((file) => !order.includes(file));
  files = [...order, ...unloaded];
  fileList.replaceChildren(...files.map((file) => viewOf(file).card));
  for (const file of files) {
    describeFile(file);
    viewOf(file).remove.disabled = files.length === 1;
  }
}

function setFiles(list: readonly { path: string; source: string }[]): void {
  files = list.map(({ path, source }) => ({ id: nextId++, path, source }));
  for (const file of files) fileCard(file);
  placeCards();
  fileList.scrollTop = 0;
  run();
}

function addFile(): void {
  const taken = new Set(files.map((file) => file.path));
  let stem = "untitled";
  for (let count = 2; taken.has(`${stem}.treadle`); count++) stem = `untitled-${count}`;
  const file: PlaygroundFile = { id: nextId++, path: `${stem}.treadle`, source: "" };
  files.push(file);
  fileCard(file);
  placeCards();
  run();
  const view = viewOf(file);
  view.card.scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "auto" : "smooth" });
  view.path.focus();
  view.path.setSelectionRange(0, stem.length);
}

function removeFile(file: PlaygroundFile): void {
  if (files.length === 1) return;
  files = files.filter((other) => other !== file);
  viewOf(file).card.remove();
  placeCards();
  run();
}

let pending: ReturnType<typeof setTimeout> | undefined;

function scheduleRun(): void {
  clearTimeout(pending);
  pending = setTimeout(run, 120);
}

function run(): void {
  clearTimeout(pending);
  const order = loadOrder();
  const fileOf = new Map<Fragment, PlaygroundFile>();
  const fragments = order.map((file) => {
    const fragment = { name: fragmentName(file.path), source: file.source };
    fileOf.set(fragment, file);
    return fragment;
  });
  const started = performance.now();
  let evaluation: Evaluation;
  let errors: readonly TreadleError[];
  try {
    evaluation = load(fragments);
    errors = verify(evaluation);
  } catch (error) {
    showCrash(error);
    return;
  }
  const elapsed = performance.now() - started;
  facets = evaluation.declarations.facets;
  const fileAt = ({ fragmentIndex }: Span): PlaygroundFile | undefined => {
    const fragment = fragmentIndex === undefined ? undefined : evaluation.fragments[fragmentIndex];
    return fragment && fileOf.get(fragment);
  };
  const located = errors.map((error, index): Located => {
    const { start, end } = error.span;
    const notes = (error.related ?? []).map((note) => ({
      message: note.message,
      span: note.span,
      file: fileAt(note.span),
    }));
    return { error, index, file: fileAt(error.span), from: start, to: Math.max(start + 1, end), notes };
  });
  for (const file of files) {
    const view = viewOf(file);
    const own = located.filter((entry) => entry.file === file);
    const place = order.indexOf(file);
    view.card.classList.toggle("loads", place >= 0);
    view.order.textContent = place >= 0 ? String(place + 1) : "–";
    view.order.title = place >= 0 ? `Loads ${ordinal(place + 1)} of ${order.length}` : "Not loaded";
    view.card.classList.toggle("faulted", own.length > 0);
    view.count.hidden = own.length === 0;
    view.count.textContent = String(own.length);
    view.count.title = `${counted(own.length, "error")} in this file`;
    describeFile(file);
    highlight(file, own);
  }
  showErrors(located);
  showValue(evaluation, located.length);
  const count = located.length;
  status.classList.toggle("bad", count > 0);
  summary.textContent = count === 0 ? "No errors" : counted(count, "error");
  numbers.textContent = `${counted(order.length, "file")} · ${elapsed.toFixed(1)} ms`;
  save();
}

function ordinal(place: number): string {
  const tens = place % 100;
  const suffixes: Readonly<Record<number, string>> = { 1: "st", 2: "nd", 3: "rd" };
  const suffix = tens >= 11 && tens <= 13 ? "th" : (suffixes[place % 10] ?? "th");
  return `${place}${suffix}`;
}

function showCrash(error: unknown): void {
  status.classList.add("bad");
  summary.textContent = "The implementation threw, which is a bug in treadle-js";
  numbers.textContent = "";
  errorList.replaceChildren();
  valueNote.hidden = true;
  valueView.textContent = error instanceof Error && error.stack ? error.stack : String(error);
}

function showErrors(located: readonly Located[]): void {
  // An error with no place, as a budget a load exhausts, is labelled by its code alone (SPEC §12.2).
  const placeOf = (file: PlaygroundFile | undefined, { fragment, line, column }: Span): string => {
    if (line === 0) return "";
    const name = file ? file.path : fragment;
    return `${name === undefined ? "" : `${name}:`}${line}:${column}`;
  };
  const span = (className: string, textContent: string): HTMLSpanElement =>
    Object.assign(document.createElement("span"), { className, textContent });
  errorList.replaceChildren(
    ...located.map(({ error, index, file, from, to, notes }) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const related = notes.map((note) => {
        const place = placeOf(note.file, note.span);
        return span("related", `note: ${note.message}${place ? ` (${place})` : ""}`);
      });
      button.append(
        span("code", error.code),
        span("where", placeOf(file, error.span)),
        span("message", error.message),
        ...related,
      );
      if (file) {
        const view = viewOf(file);
        button.addEventListener("click", () => {
          view.source.focus({ preventScroll: true });
          view.source.setSelectionRange(from, to);
          const marker = view.code.querySelector(`[data-error="${index}"]`) ?? view.card;
          marker.scrollIntoView({ block: "center", behavior: reducedMotion.matches ? "auto" : "smooth" });
        });
      } else {
        button.disabled = true;
      }
      item.append(button);
      return item;
    }),
  );
}

function showValue(evaluation: Evaluation, errorCount: number): void {
  let json: string;
  try {
    json = orderedJSONText(toHost(evaluation.root, IN_ORDER)) ?? "null";
  } catch (error) {
    json = String(error);
  }
  valueNote.hidden = errorCount === 0;
  const command = document.createElement("code");
  command.textContent = "treadle export";
  valueNote.replaceChildren(command, " prints no value for a bundle with errors. Below is what the load gives.");
  valueView.innerHTML = colourJson(json);
}

function escapeHtml(text: string): string {
  const escapes: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return text.replace(/[&<>"]/g, (character) => escapes[character]!);
}

function colourJson(json: string): string {
  return json.replace(
    /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|[&<>]/g,
    (match, string?: string, colon?: string, number?: string, literal?: string) => {
      if (string) {
        return colon
          ? `<span class="j-key">${escapeHtml(string)}</span>${colon}`
          : `<span class="j-str">${escapeHtml(string)}</span>`;
      }
      if (number) return `<span class="j-num">${number}</span>`;
      if (literal) return `<span class="j-lit">${literal}</span>`;
      return escapeHtml(match);
    },
  );
}

/** The highlighter's tokens: a number where no name runs into it, its unit from a letter on, and a keyword where no `.` reads it as a field. */
const TOKENS = new RegExp(
  [
    String.raw`(?<doc>\/\/\/.*)`,
    String.raw`(?<comment>\/\/.*)`,
    String.raw`(?<str>"""[\s\S]*?(?:"""|$(?![\s\S]))|"(?:[^"\\\n]|\\.)*"?)`,
    String.raw`(?<tagged>[\p{L}_][\p{L}\p{N}_]*\x60(?:[^\x60\\]|\\.)*\x60?)`,
    String.raw`(?<num>(?<![\p{L}\p{N}_])\d[\d_]*(?:\.\d[\d_]*)?(?:[\p{L}°µ][\p{L}°µ·\/⁰¹²³⁴⁵⁶⁷⁸⁹⁻]*)?)`,
    String.raw`(?<def>#[\p{L}_][\p{L}\p{N}_]*)`,
    String.raw`(?<ann>@[\p{L}_][\p{L}\p{N}_]*)`,
    String.raw`(?<axis>~[\p{L}_][\p{L}\p{N}_]*)`,
    String.raw`(?<oracle>\$[\p{L}_][\p{L}\p{N}_]*)`,
    String.raw`(?<kw>(?<!\.)\b(?:for|in|if|each|use|true|false|null)\b)`,
    String.raw`(?<key>[\p{L}_][\p{L}\p{N}_]*(?=\s*\??\s*(?:\([^)\n]*\))?\s*(?::|=(?!=))))`,
    String.raw`(?<op>[&|*]|\.\.)`,
  ].join("|"),
  "gmu",
);

const CLASS_OF: Readonly<Record<string, string>> = {
  doc: "t-doc",
  comment: "t-comment",
  str: "t-str",
  tagged: "t-str",
  num: "t-num",
  def: "t-def",
  ann: "t-ann",
  axis: "t-axis",
  oracle: "t-oracle",
  kw: "t-kw",
  key: "t-key",
  op: "t-op",
};

function highlight(file: PlaygroundFile, located: readonly Located[]): void {
  const text = file.source;
  const classes = new Array<string>(text.length + 1).fill("");
  for (const match of text.matchAll(TOKENS)) {
    const kind = Object.entries(match.groups ?? {}).find(([, matched]) => matched !== undefined)?.[0];
    const name = kind === undefined ? "" : (CLASS_OF[kind] ?? "");
    for (let at = match.index; at < match.index + match[0].length; at++) classes[at] = name;
  }
  const errors = new Array<boolean>(text.length + 1).fill(false);
  const markers = new Map<number, number>();
  for (const { index, from, to } of located) {
    const at = Math.min(Math.max(0, from), text.length);
    if (!markers.has(at)) markers.set(at, index);
    for (let marked = at; marked < Math.min(text.length, to); marked++) errors[marked] = true;
  }
  let html = "";
  let runStart = 0;
  const flush = (end: number): void => {
    if (end <= runStart) return;
    const names = [classes[runStart], errors[runStart] ? "t-error" : ""].filter(Boolean).join(" ");
    const chunk = escapeHtml(text.slice(runStart, end));
    html += names ? `<span class="${names}">${chunk}</span>` : chunk;
    runStart = end;
  };
  for (let at = 0; at <= text.length; at++) {
    const runEnds =
      at === text.length ||
      classes[at] !== classes[runStart] ||
      errors[at] !== errors[runStart] ||
      text[at - 1] === "\n" ||
      markers.has(at);
    if (at > runStart && runEnds) flush(at);
    if (markers.has(at)) html += `<span data-error="${markers.get(at)}"></span>`;
  }
  viewOf(file).code.innerHTML = `${html}\n`;
}

function loadExample(id: string): void {
  const example = EXAMPLES.find((candidate) => candidate.id === id) ?? EXAMPLES[0]!;
  picker.value = example.id;
  setFiles(example.files);
}

/** What the page saved last, where it is a list of files. */
function savedFiles(): { example: unknown; files: { path: string; source: string }[] } | undefined {
  const restored = saved();
  if (restored === null || typeof restored !== "object" || !("files" in restored)) return undefined;
  const { files: list } = restored;
  const isFile = (file: unknown): file is { path: string; source: string } =>
    typeof file === "object" &&
    file !== null &&
    typeof (file as { path?: unknown }).path === "string" &&
    typeof (file as { source?: unknown }).source === "string";
  if (!Array.isArray(list) || list.length === 0 || !list.every(isFile)) return undefined;
  return { example: "example" in restored ? restored.example : undefined, files: list };
}

picker.addEventListener("change", () => loadExample(picker.value));
byId("reset").addEventListener("click", () => loadExample(picker.value));
byId("add").addEventListener("click", addFile);

const restored = savedFiles();
if (restored) {
  picker.value = EXAMPLES.some((example) => example.id === restored.example)
    ? String(restored.example)
    : EXAMPLES[0]!.id;
  setFiles(restored.files);
} else {
  loadExample(EXAMPLES[0]!.id);
}
