/**
 * Lenguaje (como lo devuelve detectLanguage) → .wasm de su gramática, como especificador de paquete.
 * Las versiones de los paquetes están fijadas en package.json: el .wasm tiene que tener un ABI
 * que el runtime de web-tree-sitter acepte (ver test/parsing/grammars.test.ts).
 */
export const GRAMMAR_WASM = {
  typescript: "tree-sitter-typescript/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-typescript/tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript/tree-sitter-javascript.wasm",
  java: "tree-sitter-java/tree-sitter-java.wasm",
  python: "tree-sitter-python/tree-sitter-python.wasm",
} as const satisfies Record<string, string>;

/** "typescript" | "tsx" | "javascript" | "java" | "python", derivado del objeto de arriba. */
export type GrammarName = keyof typeof GRAMMAR_WASM;

export const SUPPORTED_GRAMMARS = Object.keys(GRAMMAR_WASM) as GrammarName[];

/** Type guard: si devuelve true, TypeScript trata a `language` como GrammarName. */
export function hasGrammar(language: string | null): language is GrammarName {
  return language !== null && Object.hasOwn(GRAMMAR_WASM, language);
}
