import type { Binding } from "./fields.ts";
import { hostAnswerBinding, hostValue } from "./import.ts";
import { instantValue } from "./instants.ts";
import type { Scope } from "./scope.ts";
import { madeByTreadle, type Value } from "./value.ts";

/** The one oracle every implementation answers itself (SPEC §10.5). */
export const DEVICE = "device";

/** The device's settings, the platform's laid under a host's own; its region's code follows the locale it answers, and the
 *  region's conventions its code (SPEC §10.5). */
export function deviceAtLoad(host: unknown): Value {
  return laidOver(host === undefined ? undefined : hostValue(host), (fields, scope, given) => {
    const locale = (): string => hostString(given.get("locale")) ?? platformLocale();
    fields.set("zone", hostAnswerBinding("zone", platformZone, scope));
    fields.set("locale", hostAnswerBinding("locale", platformLocale, scope));
    const region = given.get("region");
    fields.set(
      "region",
      hostAnswerBinding("region", () => regionOver(region ? answered(region) : undefined, locale), scope),
    );
    given.delete("region");
  });
}

/** The device's region, the host's parts laid over its code's conventions (SPEC §10.5). */
function regionOver(host: Value | undefined, locale: () => string): Value {
  return laidOver(host, (fields, scope, given) => {
    const code = (): string => hostString(given.get("code")) ?? regionOf(locale());
    let conventions: Conventions | undefined;
    const ofCode = (): Conventions => (conventions ??= conventionsOf(code()));
    const settings: [string, () => unknown][] = [
      ["code", code],
      ["firstDay", () => ofCode().firstDay],
      ["weekend", () => ofCode().weekend],
      ["hours", () => ofCode().hours],
    ];
    for (const [key, read] of settings) fields.set(key, hostAnswerBinding(key, read, scope));
  });
}

/** The device's time, read from the platform's clock when a run first asks, a host's own laid over it (SPEC §10.5). */
export function deviceAtRun(host: unknown): Value {
  return laidOver(host === undefined ? undefined : hostValue(host), (fields, scope) => {
    fields.set(
      "now",
      hostAnswerBinding("now", () => instantValue(Date.now()), scope),
    );
  });
}

/** What `answer` writes into a struct's fields, what the host gives (`given`, which `answer` may take its own from) laid
 *  over them; a host's answer that is no struct, as it is. */
function laidOver(
  given: Value | undefined,
  answer: (fields: Map<string, Binding>, scope: Scope, given: Map<string, Binding>) => void,
): Value {
  if (given && given.kind !== "struct") return given;
  const fields = new Map<string, Binding>();
  const scope: Scope = { fields };
  const hostFields = new Map(given?.fields ?? []);
  answer(fields, scope, hostFields);
  for (const [key, binding] of hostFields) fields.set(key, binding);
  return madeByTreadle({ kind: "struct", fields, role: "claim" });
}

/** What a host answers for a setting, as a value. */
function answered(binding: Binding): Value | undefined {
  return binding.hostGetter ? hostValue(binding.hostGetter()) : binding.value;
}

/** A setting a host answers, where it answers a string. */
function hostString(binding: Binding | undefined): string | undefined {
  const value = binding && answered(binding);
  return value?.kind === "string" ? value.value : undefined;
}

/** The IANA name of the zone the platform is set to, or "UTC" where it gives none: no zone, an unknown one, or a fixed offset (SPEC §10.5). */
function platformZone(): string {
  const zone = globalThis.Intl?.DateTimeFormat().resolvedOptions().timeZone;
  return zone && zone !== "Etc/Unknown" && !FIXED_OFFSET.test(zone) ? zone : "UTC";
}

/** A zone written as its offset from UTC: `+05:30`, `GMT+05:00`, `UTC-3`. */
const FIXED_OFFSET = /^(?:GMT|UTC)?[+-]\d/;

/** The platform's locale, less any extension, or "und" where it gives none (SPEC §10.5). */
function platformLocale(): string {
  try {
    const tag = globalThis.Intl?.DateTimeFormat().resolvedOptions().locale;
    return tag ? new Intl.Locale(tag).baseName : "und";
  } catch {
    return "und";
  }
}

interface Conventions {
  firstDay: number;
  weekend: readonly number[];
  hours: number;
}

/** A locale's region: the first subtag past its language that is two letters or three digits, or "" (SPEC §10.5). */
const regionOf = (locale: string): string =>
  locale
    .split("-")
    .slice(1)
    .find((subtag) => REGION.test(subtag))
    ?.toUpperCase() ?? "";

/** A region's week and hours, as CLDR 48 records them, or the world's (SPEC §10.5). */
function conventionsOf(region: string): Conventions {
  return {
    firstDay: FIRST_DAY.get(region) ?? 1,
    weekend: WEEKEND.get(region) ?? [6, 7],
    hours: TWELVE_HOURS.has(region) ? 12 : 24,
  };
}

const REGION = /^(?:[A-Za-z]{2}|\d{3})$/;

const byRegion = <T>(table: Record<string, string>, read: (key: string) => T): Map<string, T> =>
  new Map(Object.entries(table).flatMap(([key, regions]) => regions.split(" ").map((region) => [region, read(key)])));

/** CLDR 48's week data, where a region's is not the world's: Monday first, a Saturday and Sunday weekend. */
const FIRST_DAY = byRegion(
  {
    5: "MV",
    6: "AF BH DJ DZ EG IQ IR JO KW LY OM QA SD SY",
    7: "AG AS BD BR BS BT BW BZ CA CO DM DO ET GT GU HK HN ID IL IN IS JM JP KE KH KR LA MH MM MO MT MX MZ NI NP PA PE PH PK PR PT PY SA SG SV TH TT TW UM US VE VI WS YE ZA ZW",
  },
  Number,
);
const WEEKEND = byRegion(
  { "5": "IR", "7": "IN UG", "4 5": "AF", "5 6": "BH DZ EG IL IQ JO KW LY OM QA SA SD SY YE" },
  (key) => key.split(" ").map(Number),
);

/** The regions whose preferred hour cycle, in CLDR 48's time data, is 12 hours. */
const TWELVE_HOURS = new Set(
  "AE AG AL AR AS AU BB BD BH BM BN BO BS BT CA CL CO CR CU CY DJ DM DO DZ EC EG EH ER ET FJ FM GD GH GM GR GT GU GY HK HN IN IQ JM JO KH KI KN KP KR KW KY LB LC LR LS LY MH MO MP MR MW MX MY NA NI NZ OM PA PE PG PH PK PR PS PW PY QA SA SB SD SG SL SO SS SV SY SZ TC TD TN TO TT TW UM US UY VC VE VG VI VU WS YE ZM".split(
    " ",
  ),
);
