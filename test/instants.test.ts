/** Instants (SPEC §8.3): an instant ± a duration is an instant, and nothing else combines with one. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, toHost, verify } from "../src/index.ts";
import { assertClean, field, loadedClean, loadMany } from "./support.ts";

const Y2K = "instant`2000-01-01T00:00:00Z`";
const Y2K_MS = Date.UTC(2000, 0, 1);

test("a computed instant is the same value as a written one", () => {
  const evaluation = loadedClean(`a: ${Y2K} + 1h\nb: instant\`2000-01-01T01:00:00Z\``);
  assert.deepEqual(toHost(field(evaluation, "a")), Y2K_MS + 3_600_000);
  assert.deepEqual(inspect(field(evaluation, "a")), inspect(field(evaluation, "b")));
  assert.deepEqual(toHost(field(evaluation, "a")), toHost(field(evaluation, "b")));
});

test("an instant moves by whole milliseconds, its axis's scales read in decimal", () => {
  // An axis based on the second still moves an instant by whole ms.
  assert.deepEqual(toHost(assertClean(loadMany("~duration: { s: 1, ms: 0.001 }", `t: ${Y2K} + 5s`)).root), {
    t: Y2K_MS + 5000,
  });
});

test("an instant counts milliseconds, so the duration axis must spell them", () => {
  for (const [axis, moved] of [
    ["~duration: { h: 1, min: 1/60 }", `${Y2K} + 1h`],
    ["~duration: { s: 1 }", `${Y2K} - instant\`1999-12-31T00:00:00Z\``],
  ] as const) {
    assert.deepEqual(
      verify(loadMany(axis, `t: ${moved}`)).map(({ code, message }) => [code, message]),
      [["type-mismatch", "an #instant counts milliseconds, and the `~duration` axis declares no `ms`"]],
      axis,
    );
  }
});
