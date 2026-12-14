import { compilePattern } from "./pattern.ts";
import type { StructValue, Value } from "./value.ts";

/** RFC 4647 §3.4's lookup: the tag, then the tag with its last subtag removed, a singleton going with it. */
function lookupChain(tag: string): string[] {
  const fallbacks: string[] = [];
  const subtags = tag.split("-").filter((subtag) => subtag.length > 0);
  while (subtags.length) {
    fallbacks.push(subtags.join("-"));
    subtags.pop();
    if (subtags.at(-1)?.length === 1) subtags.pop();
  }
  return fallbacks;
}

/** `#localeTag`, as the standard library writes it (`core/types.treadle`). */
const LOCALE_TAG = compilePattern(
  "[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?(-([a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*",
);

/** The value where it is localized: a struct `~locale` stamped, or `#text` written by hand, a string for each `#localeTag` (SPEC §6.3, §6.4). */
function localized(value: Value | undefined): StructValue | undefined {
  if (value?.kind !== "struct") return undefined;
  if (value.stamps?.some((stamp) => stamp.facet === "locale")) return value;
  for (const [key, binding] of value.fields) {
    if (binding.value?.kind !== "string" || LOCALE_TAG.matches(key) !== true) return undefined;
  }
  return value;
}

/** What a localized value holds under the first key of `tag`'s lookup, then `lastResort`'s, that `accepts` takes, keys compared without case. */
function lookUp(
  localizedValue: StructValue,
  tag: string,
  lastResort: string | undefined,
  accepts: (held: Value | undefined) => boolean,
): Value | undefined {
  const byLowerCaseTag = new Map<string, Value | undefined>();
  for (const [locale, binding] of localizedValue.fields) {
    const lower = locale.toLowerCase();
    if (!byLowerCaseTag.has(lower)) byLowerCaseTag.set(lower, binding.value);
  }
  for (const candidate of [...lookupChain(tag), ...(lastResort ? lookupChain(lastResort) : [])]) {
    const held = byLowerCaseTag.get(candidate.toLowerCase());
    if (held !== undefined && accepts(held)) return held;
  }
  return undefined;
}

/** The string a text value holds for a reader of `tag`, then of `lastResort` (SPEC §6.4); a string holds for every reader; none for what is no text. */
export function resolveText(value: Value | undefined, tag: string, lastResort?: string): string | undefined {
  if (value?.kind === "string") return value.value;
  const text = localized(value);
  const held = text && lookUp(text, tag, lastResort, (each) => each?.kind === "string");
  return held?.kind === "string" ? held.value : undefined;
}

/** `resolveText` for a value of any kind; a value that is not localized is every reader's, as it is. */
export function resolveLocalized(value: Value | undefined, tag: string, lastResort?: string): Value | undefined {
  const text = localized(value);
  return text ? lookUp(text, tag, lastResort, () => true) : value;
}

/** The locales a value is written in, where it is localized; none for any other value. */
export function localeTags(value: Value | undefined): string[] {
  return [...(localized(value)?.fields.keys() ?? [])];
}
