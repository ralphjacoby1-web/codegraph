/**
 * Symbol extraction output types.
 *
 * A "symbol" is a *definition* in the code: a class, a function, a method, a constant…
 * References and usages are a later phase (refs); persistence is another one (index).
 *
 * Designed with the next phases in mind:
 * - refs (phase 4) resolves references against `nameRange`/`qualifiedName` and walks up
 *   the hierarchy through `containerId`;
 * - index (phase 5) stores these rows in SQLite, with `id` as primary key and `containerId`
 *   as a foreign key;
 * - map (phase 7) prints `signature` (and `doc`) to describe a repo to the LLM.
 */
import type { Range } from "../parsing/types.ts";

/**
 * What kind of definition a symbol is. The same set is used for every language:
 * - `function` vs `method`: a function defined inside a class-like container is a method.
 * - `constant` vs `variable` vs `field`: module-level `const`/UPPER_CASE vs module-level
 *   `let`/`var`/lowercase, vs data members of a class.
 */
export type SymbolKind =
  | "class"
  | "interface"
  | "enum"
  | "record"
  | "type"
  | "namespace"
  | "function"
  | "method"
  | "constructor"
  | "field"
  | "constant"
  | "variable";

/**
 * One definition found in a file.
 *
 * Named `CodeSymbol` and not `Symbol` because `Symbol` is already a global JS type and value
 * (`Symbol.iterator`): declaring our own would shadow it in every file that imports it.
 */
export type CodeSymbol = {
  /**
   * Stable id: `path#qualifiedName:kind`, e.g. "src/app.ts#Foo.bar:method".
   * Contains no line numbers, so editing another part of the file does not change it.
   * Java methods add their parameter types ("App.run(int)") so overloads get distinct ids;
   * any remaining collision gets "~2", "~3"… in order of appearance.
   */
  id: string;
  /** Plain name as written: "bar". Anonymous `export default` definitions are named "default". */
  name: string;
  /** Name prefixed with its containers: "Foo.bar", "Outer.Inner". Local to the file. */
  qualifiedName: string;
  kind: SymbolKind;
  /** Repo-relative path with "/". */
  path: string;
  language: string;
  /** Whole definition, from its first decorator/annotation/`export` keyword to its end. */
  range: Range;
  /** Only the identifier. A reference "points" here, not at the whole body. */
  nameRange: Range;
  /** `id` of the enclosing symbol (class, interface, namespace…), or null at the top level. */
  containerId: string | null;
  /**
   * The definition's header without its body, collapsed to one line and capped at 200 chars:
   * "export async function scanRepo(repoPath: string): Promise<ScanResult>".
   */
  signature: string;
  /**
   * Whether the symbol can be used from other files. The rule depends on the language:
   * - TS/JS: exported (`export`, `export default`, `export { x }`, `module.exports`);
   *   members are visible if their class is and they are not private/protected/#private.
   * - Java: has the `public` modifier, or is a member of an interface.
   * - Python: the name does not start with "_" (dunders count as public) and its container is visible.
   */
  exported: boolean;
  /** First sentence of the attached JSDoc / Javadoc / docstring, or null. */
  doc: string | null;
};

/**
 * Extraction status of one file:
 * - `complete`: parsed without errors, every definition found.
 * - `partial`: the file has syntax errors; symbols come from the healthy parts of the tree.
 * - `unsupported`: no grammar for the language, so no symbols. It means "we don't know",
 *   not "there are none" — we deliberately do not guess with regexes.
 */
export type ExtractionStatus = "complete" | "partial" | "unsupported";

/** Symbols of one file. */
export type FileSymbols = {
  path: string;
  language: string | null;
  status: ExtractionStatus;
  /** In source order (parents before their members). Always empty when `unsupported`. */
  symbols: CodeSymbol[];
  /** Number of parse issues (ERROR/MISSING nodes) reported by the parser. */
  issueCount: number;
};

/** A file whose processing threw unexpectedly (I/O error, bug…). */
export type SymbolFailure = { path: string; message: string };

/** Symbols of a whole repo. */
export type RepoSymbols = {
  files: FileSymbols[];
  failures: SymbolFailure[];
};
