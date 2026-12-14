/** The device (SPEC §10.5): its settings, the platform's at load, its time at a run, and a host's own in their place. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fromHost, inspect, instant, quantity, Run, toHost, type Value } from "../src/index.ts";
import { assertClean, codes, field, formula, loadedClean, loadOne, messages, ofKind, runField } from "./support.ts";

const SOON = "soon: $device.now + 1s";
const WEEK =
  "first: $device.region.firstDay\nweekend: $device.region.weekend\nhours: $device.region.hours\ncode: $device.region.code";

/** The instant a value is, wherever it was written. */
const instantOf = (value: Value): Value => (value.kind === "instant" ? instant(value.ms) : value);

/** `source` loaded behind the standard library, with `device` the host's answer for the device at load. */
const withDevice = (source: string, device: Record<string, unknown>) =>
  assertClean(loadOne(source, { standardLibrary: true, constants: { device } }));

test("with no host time the built-in answers now with the current instant", () => {
  const evaluation = assertClean(loadOne(SOON, { standardLibrary: true }));
  const before = Date.now();
  const soon = runField(evaluation, "soon");
  const after = Date.now();
  assert.deepEqual(soon.errors, []);
  const { ms } = ofKind(soon.value, "instant");
  assert.ok(ms >= before + 1000, `${ms} is a second or more after ${before}, when the run began`);
  assert.ok(ms <= after + 1000, `${ms} is no more than a second after ${after}, when it ended`);
});

test("the device's zone and locale are the platform's, read at load, and a host may answer others", () => {
  const evaluation = loadedClean("zone: $device.zone\nlocale: $device.locale");
  const platform = Intl.DateTimeFormat().resolvedOptions();
  assert.deepEqual(toHost(evaluation.root), {
    zone: platform.timeZone,
    locale: new Intl.Locale(platform.locale).baseName,
  });
  const paris = withDevice("zone: $device.zone", { zone: "Europe/Paris" });
  assert.equal(inspect(field(paris, "zone")), "Europe/Paris");
});

test("the device's zone is UTC where the platform names its zone by no IANA name", () => {
  const given = process.env.TZ;
  try {
    // ICU's zone for an empty `TZ` is `Etc/Unknown`.
    process.env.TZ = "";
    assert.equal(inspect(field(loadedClean("zone: $device.zone"), "zone")), "UTC");
  } finally {
    if (given === undefined) delete process.env.TZ;
    else process.env.TZ = given;
  }
});

test("the device's region is its locale's, its week and hours the region's, the world's where it names none", () => {
  const conventions = (locale: string) => toHost(withDevice(WEEK, { locale }).root);
  assert.deepEqual(conventions("en-US"), { first: 7, weekend: [6, 7], hours: 12, code: "US" });
  assert.deepEqual(conventions("de-DE"), { first: 1, weekend: [6, 7], hours: 24, code: "DE" });
  assert.deepEqual(conventions("ar-EG"), { first: 6, weekend: [5, 6], hours: 12, code: "EG" });
  assert.deepEqual(conventions("fa-IR"), { first: 6, weekend: [5], hours: 24, code: "IR" });
  assert.deepEqual(conventions("hi-IN"), { first: 7, weekend: [7], hours: 12, code: "IN" });
  assert.deepEqual(conventions("zh-Hant-TW"), { first: 7, weekend: [6, 7], hours: 12, code: "TW" });
  assert.deepEqual(conventions("es-419"), { first: 1, weekend: [6, 7], hours: 24, code: "419" });
  assert.deepEqual(conventions("fr"), { first: 1, weekend: [6, 7], hours: 24, code: "" });
});

test("a host answers any setting itself, its region's code too, and the implementation answers the rest", () => {
  const monday = withDevice(WEEK, { locale: "en-US", region: { firstDay: 1 } });
  assert.deepEqual(toHost(monday.root), { first: 1, weekend: [6, 7], hours: 12, code: "US" });
  const israel = withDevice(WEEK, { locale: "en-US", region: { code: "IL" } });
  assert.deepEqual(toHost(israel.root), { first: 7, weekend: [5, 6], hours: 24, code: "IL" });
  const refused = loadOne("first: $device.region.firstDay", {
    standardLibrary: true,
    constants: { device: { region: { firstDay: 0 } } },
  });
  assert.deepEqual(codes(refused), ["out-of-range"]);
});

test("a host's own time is an instant, the platform's own among them, and a quantity is refused at the contract", () => {
  const evaluation = assertClean(loadOne(SOON, { standardLibrary: true }));
  assert.deepEqual(
    instantOf(runField(evaluation, "soon", { device: { now: instant(1_700_000_000_000) } }).value),
    instant(1_700_000_001_000),
  );
  assert.deepEqual(
    instantOf(runField(evaluation, "soon", { device: { now: new Date(1_700_000_000_000) } }).value),
    instant(1_700_000_001_000),
  );
  const stamped = runField(evaluation, "soon", { device: { now: quantity(1_700_000_000, "s") } });
  assert.deepEqual(messages(stamped), [
    "$device.now: the host's answer does not satisfy `$device` — 1700000000s is not an #instant",
  ]);
  assert.equal(stamped.value.kind, "bottom", "the run's answer is the refusal, not a sum computed from it");
});

test("a host's time is read only where a run reads it, and once in a run", () => {
  const evaluation = loadedClean(`$tick: #int\nnext: $tick + 1\n${SOON}\nlate: $device.now + 1h`);
  let reads = 0;
  const run = new Run(evaluation, {
    tick: 1,
    device: {
      get now() {
        reads++;
        return instant(1_000);
      },
    },
  });
  assert.equal(reads, 0, "making the run reads nothing");
  assert.equal(toHost(run.evaluate(formula(evaluation, "next")).value), 2);
  assert.equal(reads, 0, "nor does a formula that reads no time");
  const soon = run.evaluate(formula(evaluation, "soon"));
  const late = run.evaluate(formula(evaluation, "late"));
  assert.deepEqual([instantOf(soon.value), instantOf(late.value)], [instant(2_000), instant(3_601_000)]);
  assert.equal(reads, 1, "and the time is read once in a run");
});

test("a run answers the time and nothing else", () => {
  const evaluation = withDevice(`zone: $device.zone\n${SOON}`, { zone: "Europe/Paris" });
  assert.equal(inspect(field(evaluation, "zone")), "Europe/Paris");
  const run = new Run(evaluation, { device: { now: instant(0), zone: "Asia/Tokyo" } });
  assert.deepEqual(instantOf(run.evaluate(formula(evaluation, "soon")).value), instant(1_000));
  assert.equal(inspect(field(evaluation, "zone")), "Europe/Paris");
});

test("the time a host hands over at load is read at load", () => {
  const evaluation = withDevice(SOON, { now: instant(1_000) });
  assert.deepEqual(instantOf(field(evaluation, "soon")), instant(2_000));
});

test("a host's device at a run may be a treadle value, one fromHost made, or a struct another load gave", () => {
  const evaluation = loadedClean("t: $device.now");
  const now = formula(evaluation, "t");
  const other = loadedClean("c: { now: instant`1970-01-01T00:00:00Z` }");
  for (const device of [fromHost({ now: new Date(0) }), field(other, "c")]) {
    assert.deepEqual(inspect(new Run(evaluation, { device }).evaluate(now).value), inspect(instant(0)));
  }
});

test("a run's answer for the device that is no struct holds no time", () => {
  const evaluation = loadedClean("t: $device.now");
  const ran = runField(evaluation, "t", { device: "noon" });
  assert.equal(ran.value.kind, "bottom");
  assert.deepEqual(messages(ran), ['$device: the host\'s answer does not satisfy `$device` — "noon" is not a struct']);
});
