/** The language repository: the pinned `spec/`, or the checkout `TREADLE_SPEC` names; without one the suite fails. */

import { existsSync } from "node:fs";
import { join } from "node:path";

export const SPEC_DIR = process.env.TREADLE_SPEC ?? join(import.meta.dirname, "../spec");
if (!existsSync(join(SPEC_DIR, "core"))) {
  throw new Error(
    `${SPEC_DIR} holds no treadle language repository — spec/ is a git submodule: run \`git submodule update --init\``,
  );
}

/** The conformance suite's documents: a directory for each SPEC section, each case a directory holding `expected.json`. */
export const DOCUMENTS_DIR = join(SPEC_DIR, "conformance/documents");
