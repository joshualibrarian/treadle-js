import { isPrimitiveType } from "./ast.ts";
import { foldName, isIdentifier } from "./characters.ts";
import { canonicalColor } from "./colors.ts";
import type { ValueOf } from "./value.ts";

/** A host's tag's parser: the canonical text of the value a payload writes, or none where it is no payload of the tag (SPEC §8.1). */
export type TagParser = (payload: string) => string | undefined;

/** What a message says a host's tag's name must be. */
export const HOST_TAG_RULE = "a host's tag is a name a definition may have, in NFC, and no primitive type's";

/** Whether a host may give a tag of this name: one a definition may have, in NFC, and no primitive type's (SPEC §8.1). */
export const isHostTagName = (name: string): boolean =>
  isIdentifier(name) && foldName(name) === name && !isPrimitiveType(name);

/** A value a tag writes and holds by its canonical text: a colour, or a value of a host's tag (SPEC §8.1, §8.4). */
export const taggedValue = (tag: string, text: string): ValueOf<"tagged"> => ({ kind: "tagged", tag, text });

/** The canonical text a payload of `tag` writes, the language's colour or a host's tag: none where it is no payload of the tag. */
export const canonicalText = (tag: string, payload: string, tags: Readonly<Record<string, TagParser>>): unknown =>
  tag === "color" ? canonicalColor(payload) : tags[tag]!(payload);
