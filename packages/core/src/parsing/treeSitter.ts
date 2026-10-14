/**
 * The ONLY file that imports web-tree-sitter.
 *
 * It loads the runtime and the grammars, parses source code, and converts tree-sitter's tree into
 * our own `SyntaxNode` objects (see ./types.ts). Nothing from web-tree-sitter leaks out of here.
 */
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { Language, Parser, type Point, type TreeCursor } from "web-tree-sitter";
import { GRAMMAR_WASM, type GrammarName } from "./grammars.ts";
import type { ParseIssue, Position, Range, SyntaxNode } from "./types.ts";

// `require.resolve` is the reliable way to find a file inside an installed package; ESM has no
// direct equivalent for non-JS files, so we create a CommonJS `require` just for that.
const require = createRequire(import.meta.url);

// Promises are cached, not results: if two parses ask for the same grammar at the same time,
// the second one awaits the same load instead of reading the .wasm again.
let initPromise: Promise<Parser> | null = null;
const languageCache = new Map<GrammarName, Promise<Language>>();

/** Initializes the WASM runtime once and returns the single shared parser. */
function getParser(): Promise<Parser> {
  initPromise ??= Parser.init().then(() => new Parser());
  return initPromise;
}

/** Loads a grammar's .wasm on first use (lazy) and caches it. */
function loadLanguage(grammar: GrammarName): Promise<Language> {
  let promise = languageCache.get(grammar);
  if (!promise) {
    // Finds the .wasm inside the installed package, with no hand-written paths.
    const wasmPath = require.resolve(GRAMMAR_WASM[grammar]);
    // Language.load needs the WASM runtime already initialized: init first, then the grammar.
    promise = Promise.all([getParser(), fs.readFile(wasmPath)]).then(([, bytes]) => Language.load(bytes));
    // If loading fails, remove it from the cache so a retry can work.
    promise.catch(() => languageCache.delete(grammar));
    languageCache.set(grammar, promise);
  }
  return promise;
}

/** Grammars loaded so far (for tests and debugging). */
export function loadedGrammars(): GrammarName[] {
  return [...languageCache.keys()];
}

export type TreeResult = { root: SyntaxNode; hasErrors: boolean; issues: ParseIssue[] };

/**
 * Parses `source` with the given grammar and returns our own tree.
 * tree-sitter never throws on bad syntax: it returns a tree with ERROR/MISSING nodes,
 * which end up in `hasErrors` and `issues`.
 */
export async function parseWithTreeSitter(source: string, grammar: GrammarName): Promise<TreeResult> {
  const language = await loadLanguage(grammar);
  const parser = await getParser();
  // parse() is synchronous: no other parse can sneak in between setLanguage and parse.
  parser.setLanguage(language);
  const tree = parser.parse(source);
  if (!tree) throw new Error(`tree-sitter no devolvió árbol (gramática ${grammar})`);

  // The tree lives in the WASM module's memory, which JS's garbage collector cannot see:
  // it must be freed by hand. try/finally guarantees it is freed even if something throws.
  const cursor = tree.walk();
  try {
    const issues: ParseIssue[] = [];
    const nodes: SyntaxNode[] = [];
    visit(cursor, source, nodes, issues);
    const root = nodes[0];
    if (!root) throw new Error("árbol vacío");
    return { root, hasErrors: tree.rootNode.hasError, issues };
  } finally {
    cursor.delete();
    tree.delete();
  }
}

/**
 * Converts the node under the cursor (and its whole subtree) into `SyntaxNode`s.
 *
 * A TreeCursor is tree-sitter's fast way to walk a tree: instead of allocating an object per node,
 * it moves around (gotoFirstChild / gotoNextSibling / gotoParent) and exposes the current node.
 *
 * Anonymous nodes ("(", ";", "function") are dropped, except MISSING ones. When a node is dropped,
 * its children are appended directly to the parent's list (`out`).
 */
function visit(cursor: TreeCursor, source: string, out: SyntaxNode[], issues: ParseIssue[]): void {
  const type = cursor.nodeType;
  const isMissing = cursor.nodeIsMissing;
  const isError = type === "ERROR";
  const keep = cursor.nodeIsNamed || isMissing;

  // Everything about the current node must be read BEFORE moving the cursor to its children.
  const field = cursor.currentFieldName;
  const range = toRange(cursor.startPosition, cursor.endPosition, cursor.startIndex, cursor.endIndex);

  const children: SyntaxNode[] = [];
  if (cursor.gotoFirstChild()) {
    do {
      visit(cursor, source, keep ? children : out, issues);
    } while (cursor.gotoNextSibling());
    cursor.gotoParent();
  }

  if (isError) {
    const snippet = source.slice(range.startIndex, range.endIndex).replace(/\s+/g, " ").trim();
    issues.push({ kind: "error", range, detail: snippet.length > 60 ? `${snippet.slice(0, 60)}…` : snippet });
  } else if (isMissing) {
    issues.push({ kind: "missing", range, detail: `falta '${type}'` });
  }

  if (!keep) return;
  out.push({
    type,
    field,
    range,
    text: children.length === 0 ? source.slice(range.startIndex, range.endIndex) : null,
    isError,
    isMissing,
    children,
  });
}

/** tree-sitter rows are 0-based; our lines are 1-based like an editor's. */
function toPosition(point: Point): Position {
  return { line: point.row + 1, column: point.column };
}

function toRange(start: Point, end: Point, startIndex: number, endIndex: number): Range {
  return { start: toPosition(start), end: toPosition(end), startIndex, endIndex };
}
