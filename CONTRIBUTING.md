# Contributing to treadle-js

treadle-js implements a language that is decided elsewhere. A change to how treadle-js does something — a bug fixed, a message made clearer, a faster path — is a pull request here. A change to what a document means starts as an issue on the [treadle repository](https://github.com/joshualibrarian/treadle), is made there in SPEC.md and the conformance suite, and reaches treadle-js when a version of the language that makes it is tagged.

A contribution comes in under the MIT licence, as everything here is; there is nothing to sign.

## Building and testing

With Node 22.12 or later:

```sh
git clone --recurse-submodules https://github.com/joshualibrarian/treadle-js.git
cd treadle-js
npm ci
npm test              # checks src/standard-library.generated.ts against spec/, then runs the tests, which build
                      # the package into a temporary directory to run its `treadle` command in plain Node
npm run test:watch    # the tests again on every change
node --import tsx --test test/reflect.test.ts   # one subject's tests
npm run typecheck     # the source as treadle-js checks it, under ESNext's lib as a host on the newest lib does, and the playground's page
npm run lint          # Biome; `npm run format` applies its fixes
npm run conformance   # the conformance suite alone, case by case; `-- <dir>` for a section's directory, a case or another suite
npm run build         # the npm package, into dist/ or `-- <directory>`, for `npm publish dist`
npm run playground    # the playground at http://localhost:4173/, rebuilt from this tree on every reload
npm run build:playground   # the playground as one page, into build/playground/ or `-- <directory>`
node --import tsx src/bin.ts fmt <path>   # the `treadle` command, run from this tree: here, fmt
TREADLE_SPEC=<checkout> npm test   # the tests against a working tree of the language in place of spec/; so too `npm run conformance`
```

```
spec/        the treadle language repository, a git submodule pinned to a tag
src/         the implementation; standard-library.generated.ts is spec/core/*.treadle, inlined with its trees and
             the measures its load sizes
scripts/     generate-standard-library.ts, generate-display-width.mjs, build-package.mjs, conformance.ts, playground.ts,
             fdlibm-fixture.java (the results test/fdlibm.fixture.json holds, from the JDK's StrictMath)
playground/  the playground's page, its script and its examples
test/        the tests, by subject: support.ts the helpers they share, corpus.ts the conformance suite's runner
```

[ARCHITECTURE.md](ARCHITECTURE.md) says how treadle-js is built, and where each part of it lives.

## What this repository keeps to

- **Parity with treadle-jvm.** The same document means the same thing in both: the same value, and the same errors, each by its code and its path. The conformance suite is how that is checked, so a change in behaviour here has its counterpart in treadle-jvm, and a case in the conformance suite. A message follows the treadle repository's rules ([How an error is worded](https://github.com/joshualibrarian/treadle/blob/master/CONTRIBUTING.md#how-an-error-is-worded)); `npm run conformance -- --write <dir>` writes the errors treadle-js reports into the conformance suite at `<dir>`, never a value or a reflection.
- **Nothing a document says throws or hangs.** Hostile input — deep, long, expensive, malformed — is an error, inside the budgets of SPEC §11. `hostile-input.test.ts`, `stack.test.ts`, `budgets.test.ts` and `conformance-patterns.test.ts` hold a case for each way of trying it, and a new way found is a new case among them. A document as deep as the depth budget lets it must read the same cold on less than Node's default stack (`test/stack.test.ts`), so a frame added to a walk that recurses per level is paid for by one taken away.
- **The tests are laid out by subject**, a file to a subject, named as treadle-jvm names its file for the same subject where it has one (`reflect.test.ts` and `ReflectTest`). A test says what the conformance suite cannot — the API's types and options, spans as objects, rendering, a host's callbacks, timing — and each rule of what a document means has its case in the conformance suite.
- **No runtime dependencies, and source that runs as written.** Bundlers, `tsx` and `link:` dependencies consume `src/` directly, through the repository's own `package.json`, so it stays plain TypeScript that needs no build.
- **Code that reads without comments.** Names say what a thing is; a comment is kept for what a name cannot say — usually why, or which SPEC section. `npm run lint` holds the formatting.
- **`src/standard-library.generated.ts` is generated** from the pinned `spec/core/`. Change the standard library in the treadle repository, move the pin, and run `npm run generate`; never edit the file by hand.
- **`src/display-width-tables.generated.ts` is generated** from a copy of Unicode's Character Database, for the columns `format` aligns by and an error's caret is drawn by: `node scripts/generate-display-width.mjs <ucd>` writes it from that directory's `EastAsianWidth.txt` and `extracted/DerivedGeneralCategory.txt`, and names the Unicode version it read; with `--check` it fails where the committed file is not what that directory gives. Never edit it by hand.

## Moving to a new language version

```sh
git -C spec fetch --tags && git -C spec checkout <tag>
npm run generate
npm test              # make it pass, the new conformance cases included
```

then commit `spec` with the rest. The version follows the language to the minor: for a new minor of the language, treadle-js takes that minor with patch 0 — treadle v1.1.0 is treadle-js 1.1.0 — and its patch number is its own: it moves on for a fix in treadle-js and for a patch of the language. To work on a language change before it is tagged, set `TREADLE_SPEC` to a working tree of the treadle repository: the tests and `npm run generate` read it in place of the pin.

## Releasing

treadle-js is published to npm by hand, from a checkout whose `spec` is pinned to the language's tag:

1. Pin `spec` to the tag and run `npm run generate`, as above; nothing is released from a tree generated against `TREADLE_SPEC`.
2. Set the version in `package.json`, `package-lock.json` (`npm install --package-lock-only`) and `src/version.ts`, which `test/version.test.ts` holds to one another, and `LANGUAGE_VERSION` for a new minor of the language. Bump `PARSE_TREE_FORMAT` once in a release that changes the parse tree, however many changes it makes to it.
3. Run `npm test`, `npm run typecheck` and `npm run lint`, then commit, and tag the commit `v<version>`.
4. Run `npm run build` and `npm publish dist`, then push the commit and the tag. The tag publishes that release's playground to <https://joshualibrarian.github.io/treadle-js/> (`.github/workflows/pages.yml`).
