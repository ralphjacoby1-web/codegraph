/**
 * Public API of @codegraph/core.
 *
 * Adapters (cli, mcp-server) import only from here. Anything not re-exported is internal and
 * can change freely. Grouped by phase.
 */

// Phase 1 — files: list the indexable files of a repo (local path or git URL).
export type { ExcludedEntry, ExclusionReason, FileEntry, ScanOptions, ScanResult } from "./types.ts";
export { ALWAYS_EXCLUDED_DIRS, DEFAULT_MAX_FILE_BYTES, listFiles, scanRepo } from "./files/listFiles.ts";
export { DEFAULT_LANGUAGES, detectLanguage } from "./files/language.ts";
export { hasBinaryExtension, looksBinary } from "./files/binary.ts";
export { cacheKeyForUrl, isRemoteUrl, resolveRepo } from "./repo/resolveRepo.ts";
export type { ResolveOptions, ResolvedRepo } from "./repo/resolveRepo.ts";

// Phase 2 — ast: parse a file with tree-sitter (or the line fallback).
export { parseFile, parseSource } from "./parsing/parse.ts";
export { hasGrammar, SUPPORTED_GRAMMARS, type GrammarName } from "./parsing/grammars.ts";
export type {
  ParsedFile,
  ParsedLines,
  ParsedTree,
  ParseIssue,
  Position,
  Range,
  SourceLine,
  SyntaxNode,
} from "./parsing/types.ts";

// Phase 3 — symbols: extract the definitions of a file or a whole repo.
export { extractSymbols } from "./symbols/extract.ts";
export { extractRepoSymbols } from "./symbols/repo.ts";
export type {
  CodeSymbol,
  ExtractionStatus,
  FileSymbols,
  RepoSymbols,
  SymbolFailure,
  SymbolKind,
} from "./symbols/types.ts";

// Phase 4 — refs: find references (calls, types, inheritance, imports…) and resolve them.
export { extractReferences } from "./refs/extract.ts";
export { resolveReferences } from "./refs/resolve.ts";
export { extractRepoReferences } from "./refs/repo.ts";
export type {
  FileReferences,
  ImportBinding,
  ModuleInfo,
  RawReference,
  Receiver,
  RefKind,
  RepoReferences,
  ResolutionStrategy,
  ResolvedReference,
  UnresolvedReason,
} from "./refs/types.ts";
