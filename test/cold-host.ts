/** What a host reads of a bundle through every entry point, on whatever thread runs this: a worker's, cold. */

import { parentPort, workerData } from "node:worker_threads";
import { describeContracts, describeDefinitions, inspect, load, Run, toHost, verify } from "../src/index.ts";

export type Readings = ReturnType<typeof readings>;

export function readings(fragments: { name: string; source: string }[]) {
  const evaluation = load(fragments);
  const run = new Run(evaluation, { tick: 1 });
  const ran: string[] = [];
  const value = toHost(evaluation.root, {
    formula: (formula) => {
      const result = run.evaluate(formula);
      ran.push(...result.errors.map((error) => error.code));
      return toHost(result.value);
    },
  });
  return {
    errors: [...verify(evaluation).map((error) => error.code), ...ran],
    value: JSON.stringify(value),
    printed: JSON.stringify(inspect(evaluation.root)),
    definitions: [...describeDefinitions(evaluation).values()].map((definition) => definition.type.kind),
    contracts: [...describeContracts(evaluation).keys()],
  };
}

if (parentPort) parentPort.postMessage(readings(workerData));
