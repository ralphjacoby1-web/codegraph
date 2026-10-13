// ÚNICO archivo que importa web-tree-sitter. Afuera solo salen los tipos de ./types.ts.
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { Language, Parser, type Point, type TreeCursor } from "web-tree-sitter";
import { GRAMMAR_WASM, type GrammarName } from "./grammars.ts";
import type { ParseIssue, Position, Range, SyntaxNode } from "./types.ts";

const require = createRequire(import.meta.url);

// Se cachean Promises, no resultados: si dos parseos piden la misma gramática a la vez,
// el segundo espera la misma carga en vez de leer el .wasm otra vez.
let initPromise: Promise<Parser> | null = null;
const languageCache = new Map<GrammarName, Promise<Language>>();

function getParser(): Promise<Parser> {
  initPromise ??= Parser.init().then(() => new Parser());
  return initPromise;
}

function loadLanguage(grammar: GrammarName): Promise<Language> {
  let promise = languageCache.get(grammar);
  if (!promise) {
    // require.resolve encuentra el .wasm dentro del paquete instalado, sin paths a mano.
    const wasmPath = require.resolve(GRAMMAR_WASM[grammar]);
    // Language.load necesita el runtime WASM ya inicializado: primero init, después la gramática.
    promise = Promise.all([getParser(), fs.readFile(wasmPath)]).then(([, bytes]) => Language.load(bytes));
    // Si la carga falla, se saca de la caché para que un reintento pueda funcionar.
    promise.catch(() => languageCache.delete(grammar));
    languageCache.set(grammar, promise);
  }
  return promise;
}

/** Gramáticas cargadas hasta ahora (para tests y debug). */
export function loadedGrammars(): GrammarName[] {
  return [...languageCache.keys()];
}

export type TreeResult = { root: SyntaxNode; hasErrors: boolean; issues: ParseIssue[] };

export async function parseWithTreeSitter(source: string, grammar: GrammarName): Promise<TreeResult> {
  const language = await loadLanguage(grammar);
  const parser = await getParser();
  // parse() es sincrónico: entre setLanguage y parse no puede meterse otro parseo.
  parser.setLanguage(language);
  const tree = parser.parse(source);
  if (!tree) throw new Error(`tree-sitter no devolvió árbol (gramática ${grammar})`);

  // El árbol vive en la memoria del módulo WASM, que el garbage collector de JS no ve:
  // hay que liberarlo a mano. try/finally garantiza que se libere aunque algo falle.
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
 * Convierte el nodo donde está parado el cursor (y su subárbol) en SyntaxNode.
 * Los nodos anónimos ("(", ";", "function") se descartan, salvo los MISSING; si un nodo se
 * descarta, sus hijos se agregan directamente a la lista del padre (`out`).
 */
function visit(cursor: TreeCursor, source: string, out: SyntaxNode[], issues: ParseIssue[]): void {
  const type = cursor.nodeType;
  const isMissing = cursor.nodeIsMissing;
  const isError = type === "ERROR";
  const keep = cursor.nodeIsNamed || isMissing;

  // Hay que leer todo lo del nodo actual ANTES de mover el cursor a los hijos.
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

function toPosition(point: Point): Position {
  return { line: point.row + 1, column: point.column };
}

function toRange(start: Point, end: Point, startIndex: number, endIndex: number): Range {
  return { start: toPosition(start), end: toPosition(end), startIndex, endIndex };
}
