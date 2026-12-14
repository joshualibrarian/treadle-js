import { NO_COLUMNS, TWO_COLUMNS } from "./display-width-tables.generated.ts";

const ZERO_WIDTH_JOINER = 0x200d;
const EMOJI_MODIFIERS = [0x1f3fb, 0x1f3ff];

/** The columns `text` takes in a monospace font (UAX #11): two for a wide character, none for a mark, a format character or a joined emoji. */
export function displayWidth(text: string): number {
  let columns = 0;
  let joined = false;
  for (const character of text) {
    const point = character.codePointAt(0)!;
    if (!joined && !within(EMOJI_MODIFIERS, point)) {
      columns += within(TWO_COLUMNS, point) ? 2 : within(NO_COLUMNS, point) ? 0 : 1;
    }
    joined = point === ZERO_WIDTH_JOINER;
  }
  return columns;
}

/** Whether `point` falls in one of `ranges`, [first, last, …] in order. */
function within(ranges: readonly number[], point: number): boolean {
  let low = 0;
  let high = ranges.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (point < ranges[2 * middle]!) high = middle - 1;
    else if (point > ranges[2 * middle + 1]!) low = middle + 1;
    else return true;
  }
  return false;
}
