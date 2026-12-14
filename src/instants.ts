import { grouped, quoted, taggedText } from "./message-text.ts";
import { madeByTreadle, type ValueOf } from "./value.ts";

const INSTANT_SYNTAX =
  /^(?<year>\d{4}|[+-]\d{6})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.(?<fraction>\d+))?(?:Z|(?<sign>[+-])(?<offsetHours>\d{2}):(?<offsetMinutes>\d{2}))$/;

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/** An instant's payload read as SPEC §8.3 reads it, not as `Date.parse` does; `why` is the error that refuses it. */
export function parseInstant(payload: string): { ms: number } | { why: string } {
  const parts = INSTANT_SYNTAX.exec(payload)?.groups;
  const written = taggedText("instant", payload);
  if (!parts) {
    return {
      why: `${written} is not an instant — write a date, a time and an offset: \`2000-01-01T00:00:00Z\`, or \`+05:30\` for the \`Z\``,
    };
  }
  const { year = "", month = "", day = "", hour = "", minute = "", second = "" } = parts;
  const { fraction, sign, offsetHours = "", offsetMinutes = "" } = parts;
  if (year === "-000000") return { why: `${written} has no year \`-000000\` — write \`0000\`` };
  const date = { year: Number(year), month: Number(month), day: Number(day) };
  if (date.month < 1 || date.month > 12 || date.day < 1 || date.day > daysInMonth(date.year, date.month)) {
    return { why: `${quoted(`${year}-${month}-${day}`)} is not a date` };
  }
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    return {
      why: `${quoted(`${hour}:${minute}:${second}`)} is not a time of day — the last second of a day is \`23:59:59\``,
    };
  }
  if (fraction !== undefined && fraction.length > 3) {
    return { why: `${quoted(`.${fraction}`)} is finer than a millisecond — write at most three digits` };
  }
  if (sign !== undefined && (Number(offsetHours) > 23 || Number(offsetMinutes) > 59)) {
    return {
      why: `${quoted(`${sign}${offsetHours}:${offsetMinutes}`)} is not an offset — an offset runs to \`±23:59\``,
    };
  }
  const local =
    daysSinceEpoch(date.year, date.month, date.day) * MS_PER_DAY +
    Number(hour) * MS_PER_HOUR +
    Number(minute) * MS_PER_MINUTE +
    Number(second) * MS_PER_SECOND +
    (fraction === undefined ? 0 : Number(fraction.padEnd(3, "0")));
  const offset =
    sign === undefined
      ? 0
      : (sign === "-" ? -1 : 1) * (Number(offsetHours) * MS_PER_HOUR + Number(offsetMinutes) * MS_PER_MINUTE);
  return { ms: local - offset };
}

/** Howard Hinnant's `days_from_civil`, for the proleptic Gregorian calendar. */
function daysSinceEpoch(year: number, month: number, day: number): number {
  const fromMarch = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(fromMarch / 400);
  const yearOfEra = fromMarch - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** A JavaScript Date's range, and every implementation's. */
const LATEST_INSTANT = 8_640_000_000_000_000n;
export const INSTANT_RANGE_TEXT = `±${grouped(LATEST_INSTANT)} ms from the epoch`;

/** Whether milliseconds from the epoch are within the instants treadle holds (SPEC §8.3). */
export const holdsInstant = (ms: number | bigint): boolean =>
  typeof ms === "bigint" ? ms >= -LATEST_INSTANT && ms <= LATEST_INSTANT : Math.abs(ms) <= Number(LATEST_INSTANT);

/** An instant, from its POSIX milliseconds, which its maker holds within treadle's instants. */
export function instantValue(ms: number): ValueOf<"instant"> {
  return madeByTreadle({ kind: "instant", ms });
}

/** An instant as SPEC §8.3 writes it, in UTC: its fraction only where it has one, a year past four digits signed. */
export const instantText = (ms: number): string => `instant\`${new Date(ms).toISOString().replace(".000Z", "Z")}\``;
