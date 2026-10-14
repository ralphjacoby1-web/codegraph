/**
 * Registry of the tree-sitter grammars codegraph can parse.
 *
 * Maps a language (as returned by detectLanguage) to the grammar's .wasm, written as a package
 * specifier. Package versions are pinned in package.json: each .wasm must have an ABI version
 * the web-tree-sitter runtime accepts (guarded by test/parsing/grammars.test.ts).
 *
 * Adding a grammar = install its package (pinned) + add one line here.
 */
export const GRAMMAR_WASM = {
  typescript: "tree-sitter-typescript/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-typescript/tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript/tree-sitter-javascript.wasm",
  java: "tree-sitter-java/tree-sitter-java.wasm",
  python: "tree-sitter-python/tree-sitter-python.wasm",
} as const satisfies Record<string, string>;
// `as const` keeps the exact keys and values as literal types; `satisfies` checks the object has
// the right shape without widening those literal types.

/** "typescript" | "tsx" | "javascript" | "java" | "python", derived from the object above. */
export type GrammarName = keyof typeof GRAMMAR_WASM;

export const SUPPORTED_GRAMMARS = Object.keys(GRAMMAR_WASM) as GrammarName[];

/**
 * Type guard: when it returns true, TypeScript treats `language` as a GrammarName from then on
 * (that is what the `language is GrammarName` return type means).
 */
export function hasGrammar(language: string | null): language is GrammarName {
  return language !== null && Object.hasOwn(GRAMMAR_WASM, language);
}
