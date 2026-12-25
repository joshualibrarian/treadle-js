const COLOR_SYNTAX = /^#(?:[0-9A-Fa-f]{3,4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;

/** What a message says to write in place of text that is no colour. */
export const COLOR_HINT = "write `#` and three, four, six or eight hex digits: `#f28c00`, or `#f28c0080` with alpha";

/** A colour's payload read as SPEC §8.4 reads it: its canonical text, or none where it is no colour. */
export function canonicalColor(payload: string): string | undefined {
  if (!COLOR_SYNTAX.test(payload)) return undefined;
  const digits = payload.slice(1).toLowerCase();
  const full = digits.length <= 4 ? [...digits].map((digit) => digit + digit).join("") : digits;
  return `#${full.length === 8 && full.endsWith("ff") ? full.slice(0, 6) : full}`;
}
