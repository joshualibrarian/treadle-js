// Runs the conformance suite in the directory given (else the one `TREADLE_SPEC` names, else the pinned one) and reports each disagreeing case; `--write <directory>` writes each case's errors as treadle-js reports them, never a value or a reflection.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { counted } from "../src/message-text.ts";
import { cases, disagreements, written } from "../test/corpus.ts";
import { DOCUMENTS_DIR } from "../test/spec.ts";

const oneLine = (text: string): string => text.replace(/\s+/g, " ");

/** The script's exit status: 0 where every case agrees, 1 where one does not, 2 for arguments it cannot run with. */
function main(given: string[]): number {
  const unknown = given.find((argument) => argument.startsWith("--") && argument !== "--write");
  if (unknown !== undefined) {
    console.error(`conformance takes --write and a directory, not ${unknown}`);
    return 2;
  }
  const write = given.includes("--write");
  const [named, another] = given.filter((argument) => !argument.startsWith("--"));
  if (another !== undefined) {
    console.error(`conformance takes one directory, not ${named} and ${another}`);
    return 2;
  }
  if (write && named === undefined) {
    console.error(
      "--write needs the directory to rewrite: a checkout of the language repository's conformance/documents, never the pinned spec/",
    );
    return 2;
  }
  const directory = named ?? DOCUMENTS_DIR;
  let disagreeing = 0;
  for (const testCase of cases(directory)) {
    if (write) {
      const writing = written(testCase);
      if ("disagreement" in writing) {
        disagreeing++;
        console.log(`── ${testCase.name}: not written, treadle-js disagrees\n   ${oneLine(writing.disagreement)}`);
        continue;
      }
      writeFileSync(join(testCase.directory, "expected.json"), writing.expected);
      if (writing.options !== undefined) writeFileSync(join(testCase.directory, "options.json"), writing.options);
      continue;
    }
    // The load, and each run the case states (SPEC §10.4), judged on its own.
    const mismatches = disagreements(testCase);
    if (mismatches.length > 0) {
      disagreeing++;
      console.log(`── ${testCase.name}`);
      for (const [expected, actual] of mismatches) {
        console.log(`   expected: ${oneLine(expected)}\n   treadle-js: ${oneLine(actual)}`);
      }
    }
  }
  const [disagree, were] = disagreeing === 1 ? ["disagrees", "was"] : ["disagree", "were"];
  if (write && disagreeing > 0) {
    console.log(`${counted(disagreeing, "case")} ${disagree} on a value or a reflection, and ${were} not written`);
    return 1;
  }
  if (write) {
    console.log(`wrote the errors of every case in ${directory}`);
    return 0;
  }
  if (disagreeing > 0) {
    console.log(`${counted(disagreeing, "case")} ${disagree}`);
    return 1;
  }
  console.log("every case agrees");
  return 0;
}

process.exitCode = main(process.argv.slice(2));
