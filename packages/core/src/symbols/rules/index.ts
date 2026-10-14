/**
 * Registry: language (as returned by `detectLanguage`) → rule table.
 */
import { javaRules } from "./java.ts";
import { javascriptRules } from "./javascript.ts";
import { pythonRules } from "./python.ts";
import type { LanguageRules } from "./types.ts";
import { typescriptRules } from "./typescript.ts";

const RULES_BY_LANGUAGE: Readonly<Record<string, LanguageRules>> = {
  typescript: typescriptRules,
  tsx: typescriptRules,
  javascript: javascriptRules,
  java: javaRules,
  python: pythonRules,
};

/** Rule table for a language, or undefined if symbols are not supported for it. */
export function rulesFor(language: string): LanguageRules | undefined {
  return Object.hasOwn(RULES_BY_LANGUAGE, language) ? RULES_BY_LANGUAGE[language] : undefined;
}
