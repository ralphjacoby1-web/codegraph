/**
 * Registry: language (as returned by `detectLanguage`) → reference table.
 */
import { javaRefRules } from "./java.ts";
import { javascriptRefRules } from "./javascript.ts";
import { pythonRefRules } from "./python.ts";
import type { ReferenceRules } from "./types.ts";
import { typescriptRefRules } from "./typescript.ts";

const RULES_BY_LANGUAGE: Readonly<Record<string, ReferenceRules>> = {
  typescript: typescriptRefRules,
  tsx: typescriptRefRules,
  javascript: javascriptRefRules,
  java: javaRefRules,
  python: pythonRefRules,
};

/** Reference table for a language, or undefined if references are not supported for it. */
export function refRulesFor(language: string | null): ReferenceRules | undefined {
  return language !== null && Object.hasOwn(RULES_BY_LANGUAGE, language) ? RULES_BY_LANGUAGE[language] : undefined;
}
