/**
 * The shape of a per-language rule table.
 *
 * Symbol extraction is split in two:
 * - `extract.ts` is ONE generic walker shared by every language;
 * - each language contributes a `LanguageRules` table that tells the walker which node types
 *   are definitions, where their names are, which nodes to look through, etc.
 *
 * Adding a language means writing a new table (see `python.ts`, the smallest one) and
 * registering it in `rules/index.ts` — the walker does not change.
 */
import type { SyntaxNode } from "../../parsing/types.ts";
import type { SymbolKind } from "../types.ts";

/** What the walker knows about the enclosing symbol when it asks a rule something. */
export type ContainerInfo = {
  kind: SymbolKind;
  name: string;
  qualifiedName: string;
};

/** Context passed to the small functions inside a rule. */
export type RuleContext = {
  /** Full file text; slice it with a node's range to read anonymous keywords (`const`, `default`…). */
  source: string;
  /**
   * "Transparent" nodes the walker went through to reach this definition, outermost first.
   * Example for `export const f = () => {}`: [export_statement, lexical_declaration].
   */
  wrappers: readonly SyntaxNode[];
  /** Enclosing symbol, or null at the top level of the file. */
  container: ContainerInfo | null;
};

/** A definition's name as resolved by a rule. */
export type ResolvedName = {
  text: string;
  /** Node whose range becomes `nameRange`. */
  node: SyntaxNode;
  /**
   * Explicit owner path for definitions that live *outside* their owner's body, like the
   * CommonJS `View.prototype.lookup = function () {}` → qualifier ["View"]. The walker uses it
   * to build the qualified name and to find the container symbol (if it exists in the file).
   */
  qualifier?: string[];
  /** Forces `exported: true` (e.g. `exports.foo = function () {}`). */
  exported?: boolean;
};

/** How to turn one node type into a symbol. */
export type DefinitionRule = {
  /**
   * The symbol kind, or a function that picks it from the node (return null to skip the node).
   * Write the "natural" kind: the walker turns `function` into `method` inside a class, and
   * `constant`/`variable` into `field`, so rules don't need to know where they are.
   */
  kind: SymbolKind | ((node: SyntaxNode, ctx: RuleContext) => SymbolKind | null);
  /** Field of the node that holds the name. Default: "name". */
  nameField?: string;
  /**
   * If set, the name node must be one of these types; otherwise the node is skipped.
   * Example: Python `a, b = 1, 2` has a `pattern_list` as name and is not extracted.
   */
  nameTypes?: readonly string[];
  /** Custom name resolution, when a field is not enough. Return null to skip the node. */
  name?: (node: SyntaxNode, ctx: RuleContext) => ResolvedName | null;
  /**
   * If the definition contains other definitions (class, interface, namespace…), the field whose
   * children are its members. The walker only descends into these fields: never into function
   * bodies, which is why locals and nested functions are not extracted.
   */
  membersField?: string;
  /**
   * A body-less declaration that is only an overload signature (TS `function f(a: string): void;`).
   * Dropped when an implementation with the same name exists in the same container.
   */
  overloadSignature?: boolean;
  /** Extra text added to the id to tell overloads apart (Java: parameter types, "(int,String)"). */
  idSuffix?: (node: SyntaxNode, ctx: RuleContext) => string;
  /**
   * Field whose child should be visited as another definition in the same place, when that child
   * has the same node type. Used for chained assignments:
   * `req.get = req.header = function header() {}` defines both names.
   */
  chain?: string;
};

/** Everything a language's `isExported` can look at. */
export type ExportInfo = {
  node: SyntaxNode;
  name: string;
  kind: SymbolKind;
  wrappers: readonly SyntaxNode[];
  source: string;
  /** Kind of the enclosing symbol, or null at the top level. */
  containerKind: SymbolKind | null;
  /** Whether the enclosing symbol is exported (true at the top level). */
  containerExported: boolean;
};

/** How doc comments are attached to definitions in this language. */
export type DocStyle =
  /** A `/** … *\/` comment right before the definition (JSDoc, Javadoc). */
  | { style: "block-comment"; commentTypes: readonly string[] }
  /** A string literal as the first statement of the body (Python). */
  | { style: "docstring" };

/** The complete rule table for one language. */
export type LanguageRules = {
  /** Node type → how to extract it. Node types not listed here are never treated as definitions. */
  definitions: Readonly<Record<string, DefinitionRule>>;
  /**
   * Node types the walker looks *through* without them being symbols, e.g. `export_statement`
   * or Python's `decorated_definition`. Their start marks where the definition's range starts.
   */
  transparent: readonly string[];
  /**
   * Sibling nodes that belong to the definition that follows them, e.g. TS method decorators,
   * which the grammar places next to the method instead of inside it.
   */
  leadingSiblings?: readonly string[];
  /**
   * Node types that only group more members inside a container, e.g. Java's
   * `enum_body_declarations` (the methods after the enum constants). Their children are visited
   * as a member list of their own, so ranges and doc comments are computed per member.
   */
  memberLists?: readonly string[];
  doc: DocStyle;
  /** Language-specific visibility rule. */
  isExported: (info: ExportInfo) => boolean;
  /**
   * Optional final pass: names of top-level symbols exported by *other* statements, like
   * `export { a, b }` or `module.exports = foo`.
   */
  exportedNames?: (root: SyntaxNode, source: string) => Set<string>;
};
