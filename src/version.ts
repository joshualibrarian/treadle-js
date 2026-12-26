/** This implementation's version. */
export const VERSION = "0.13.1";

/** The version of the treadle language this implements, as SPEC.md names it. */
export const LANGUAGE_VERSION = "0.13";

/** The format of the trees `parse` makes; it moves only when the tree does. */
export const PARSE_TREE_FORMAT = 1;

/** A parse tree of another format, refused rather than misread. */
export class ParseTreeFormatError extends Error {
  override readonly name = "ParseTreeFormatError";
  constructor(readonly treeFormat: number | undefined) {
    super(
      `this parse tree ${treeFormat === undefined ? "has no tree format" : `is in tree format ${treeFormat}`}, ` +
        `and treadle-js ${VERSION} reads tree format ${PARSE_TREE_FORMAT} — parse the source again`,
    );
  }
}
