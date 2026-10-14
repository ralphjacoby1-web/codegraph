/**
 * Parsing output types.
 *
 * These are codegraph's own types: on purpose they mention nothing from web-tree-sitter.
 * Every later phase (symbols, refs, index…) depends on these shapes, never on the library,
 * so swapping or upgrading the parser only touches `parsing/treeSitter.ts`.
 */

/** A point in a file. */
export type Position = {
  /** 1-based, like editors show it. */
  line: number;
  /** 0-based. Measured in UTF-16 code units (same as JS string indices), not bytes. */
  column: number;
};

/** A span of text in a file. */
export type Range = {
  start: Position;
  /**
   * Exclusive: points right after the last character. If the node ends with a "\n",
   * `end` lands on column 0 of the following line.
   */
  end: Position;
  /**
   * Offsets into the file's JS string (UTF-16 code units, not bytes), so
   * `source.slice(startIndex, endIndex)` returns exactly the node's text.
   */
  startIndex: number;
  endIndex: number;
};

/**
 * One node of the syntax tree.
 *
 * Only *named* nodes are kept (`function_declaration`, `identifier`…). Anonymous ones —
 * punctuation and keywords like "(", ";" or "function" — are dropped to keep the tree readable.
 * MISSING nodes are the exception: they are kept even when anonymous because they signal an error.
 */
export type SyntaxNode = {
  /** Grammar node type: "function_declaration", "identifier", "ERROR"… */
  type: string;
  /**
   * Role of this node inside its parent, as defined by the grammar ("name", "body",
   * "parameters"…), or null. This is what the symbols phase uses to find a definition's name.
   */
  field: string | null;
  range: Range;
  /** Text of the node, only for leaves (no children). Null otherwise: slice `source` with the range. */
  text: string | null;
  /** ERROR node: tree-sitter could not fit this stretch of text into the grammar. */
  isError: boolean;
  /** MISSING node: tree-sitter inserted a token that was absent (e.g. "}") to keep going. Zero width. */
  isMissing: boolean;
  children: SyntaxNode[];
};

/** A parse problem found in the tree (one per ERROR or MISSING node). */
export type ParseIssue = {
  kind: "error" | "missing";
  range: Range;
  /** Snippet of the offending text, or "falta '}'" for missing tokens. */
  detail: string;
};

/** One line of a file, as produced by the line fallback. */
export type SourceLine = {
  /** 1-based. */
  line: number;
  /** Without the trailing "\n" or "\r". */
  text: string;
  /** Leading indentation width in columns (a tab counts as 4). */
  indent: number;
  isBlank: boolean;
};

/** Result for a language that has a tree-sitter grammar. */
export type ParsedTree = {
  kind: "tree";
  path: string;
  language: string;
  lineCount: number;
  /**
   * The exact text that was parsed. Needed because anonymous keywords (`export`, `default`,
   * `async`, `const` vs `let`…) are not in the tree, but later phases need them, e.g. to build
   * a definition's signature.
   */
  source: string;
  root: SyntaxNode;
  /** True if the tree has any ERROR or MISSING node. The tree is returned anyway. */
  hasErrors: boolean;
  issues: ParseIssue[];
};

/** Fallback result: without a grammar there is no structure, only lines with their indentation. */
export type ParsedLines = {
  kind: "lines";
  path: string;
  language: string | null;
  lineCount: number;
  lines: SourceLine[];
};

/**
 * Discriminated union on `kind`: checking `parsed.kind === "tree"` tells TypeScript which of the
 * two shapes you have, and the compiler forces every consumer to handle both.
 */
export type ParsedFile = ParsedTree | ParsedLines;
