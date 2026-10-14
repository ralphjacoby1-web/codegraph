/**
 * Language detection by file extension (or by well-known file name).
 */
import path from "node:path";

/** Extension (no dot, lowercase) → language. Extensible through ScanOptions.extraLanguages. */
export const DEFAULT_LANGUAGES: Readonly<Record<string, string>> = {
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  groovy: "groovy",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  py: "python",
  go: "go",
  rs: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  swift: "swift",
  sh: "bash",
  bash: "bash",
  sql: "sql",
  html: "html",
  css: "css",
  scss: "scss",
  md: "markdown",
  json: "json",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  gradle: "groovy",
  properties: "properties",
};

/** Files without an extension (or with a fixed name) that are still recognized. */
const LANGUAGES_BY_FILENAME: Readonly<Record<string, string>> = {
  dockerfile: "dockerfile",
  makefile: "make",
};

/**
 * Detects a file's language from its name.
 *
 * @param filePath       repo-relative path with "/"
 * @param extraLanguages extra extension → language entries; they win over the defaults
 * @returns the language, or null if unknown
 */
export function detectLanguage(
  filePath: string,
  extraLanguages: Record<string, string> = {},
): string | null {
  const base = path.posix.basename(filePath).toLowerCase();
  const byName = LANGUAGES_BY_FILENAME[base];
  if (byName) return byName;

  const ext = path.posix.extname(base).slice(1);
  if (!ext) return null;
  return extraLanguages[ext] ?? DEFAULT_LANGUAGES[ext] ?? null;
}
