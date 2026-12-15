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
export { RESOLVER_VERSION, resolveReferences, type ResolveReferencesOptions } from "./refs/resolve.ts";
export { extractRepoReferences } from "./refs/repo.ts";
export {
  EMPTY_WORKSPACE,
  parsePnpmWorkspace,
  readWorkspace,
  workspaceEntries,
  workspaceFromManifests,
  workspacePackageOf,
  type Workspace,
  type WorkspacePackage,
} from "./refs/workspace.ts";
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

// Phase 5 — index: persist files, symbols and resolved references in SQLite, incrementally.
export { indexRepo, type IndexOptions, type IndexResult } from "./indexing/indexRepo.ts";
export { openIndex, type OpenedIndex, type OpenIndexOptions } from "./indexing/openIndex.ts";
export { EXTRACTOR_VERSION } from "./indexing/extraction.ts";
export { defaultDbPath, repoRecordFor } from "./indexing/repoId.ts";
export { codegraphHome } from "./home.ts";
export { hasUncommittedChanges } from "./repo/resolveRepo.ts";
export { workingTreeFingerprint } from "./repo/fingerprint.ts";
export { IndexNotFoundError } from "./store/types.ts";
export type {
  GraphEdge,
  IndexedFile,
  IndexRunStats,
  NameQuery,
  RepoRecord,
  SnapshotInfo,
  SnapshotReader,
  SymbolStore,
} from "./store/types.ts";

// Phase 6 — rank: PageRank over the reference graph (global, stored by the indexer; or personalized).
export { rankGraph, sortByScore } from "./rank/pagerank.ts";
export {
  buildFileRankGraph,
  buildSymbolRankGraph,
  FILE_NODE_PREFIX,
  KIND_CONFIDENCE,
  pathOfNode,
  RANK_VERSION,
  STRATEGY_CONFIDENCE,
} from "./rank/weights.ts";
export { graphEdgesFromReferences } from "./rank/graphEdges.ts";
export {
  assertRankVersion,
  computeGlobalRank,
  DEFAULT_FOCUS_WEIGHT,
  rankFromIndex,
  resolveFocus,
  totalScores,
  type RankedEntry,
  type RankFocus,
  type RankQuery,
  type RankReport,
} from "./rank/rank.ts";
export type { PageRankOptions, PageRankResult, RankEdge, RankGraph, RankGraphKind } from "./rank/types.ts";
export type { RankScoreRow, RankScoresQuery, RankWrite } from "./store/types.ts";

// Phase 7 — map: the most important files and signatures of a repo, within a token budget.
export { buildRepoMap, DEFAULT_MAP_TOKENS } from "./map/repoMap.ts";
export { approxTokens, CHARS_PER_TOKEN } from "./map/tokens.ts";
export { isTestCodePath, MAP_FACTORS, mapCandidates, mapFactor, normalizeMapPath, type MapCandidate } from "./map/candidates.ts";
export { ELISION, layoutMap, mapSignature } from "./map/render.ts";
export type {
  MapFile,
  MapSymbol,
  RepoMap,
  RepoMapOptions,
  RepoMapStats,
  TestCodeMode,
  TokenCounter,
} from "./map/types.ts";

// Phase 8 — tools: what an LLM calls to explore an indexed repo, `(ctx, args) → text`, with the `code_` prefix.
export { createToolContext, type ToolContextOptions } from "./tools/context.ts";
export { getTool, jsonSchemaOf, runTool, toolDefinitions, TOOLS, type ToolDefinition } from "./tools/registry.ts";
export {
  DEFAULT_TOOL_LIMITS,
  defineTool,
  ToolError,
  type Tool,
  type ToolContext,
  type ToolLimits,
  type ToolOutput,
  type ToolResult,
} from "./tools/types.ts";
export { isSensitivePath, normalizeToolPath, readIndexedFile, type FileContent } from "./tools/repoFiles.ts";
export {
  displayId,
  listSymbolSource,
  parseSymbolRef,
  resolveSymbolRef,
  similarNames,
  type SymbolRefResult,
  type SymbolSource,
} from "./symbols/symbolRef.ts";
export { readerSymbolSource } from "./store/symbolSource.ts";
export type { SymbolSearch, SymbolSearchResult } from "./store/types.ts";
export { RankVersionError } from "./rank/rank.ts";

// Phase 11 — semantic search: chunks + embeddings + BM25 (FTS5), fused with RRF. Core never calls a
// model: the embedding provider is an interface (implementations in @codegraph/embeddings).
export { ALL_TOOLS, OPTIONAL_TOOLS } from "./tools/registry.ts";
export type { SemanticToolOptions } from "./tools/context.ts";
export { chunkFile, chunkHash, chunkSkipReason, CHUNK_LIMITS, CHUNKER_VERSION, EMBED_VERSION, type ChunkSkipReason } from "./semantic/chunks.ts";
export { buildChunks, embedRepo, filesFingerprint, type EmbedOptions, type EmbedProgress, type EmbedResult } from "./semantic/embedRepo.ts";
export { nearest, normalize, reciprocalRankFusion, RRF_K } from "./semantic/fusion.ts";
export { foldDiacritics, ftsQuery, KEYWORD_QUERY_VERSION, keywordBody, queryTerms, splitIdentifier } from "./semantic/keywords.ts";
export {
  openSemanticIndex,
  type OpenSemanticOptions,
  type SemanticHit,
  type SemanticIndex,
  type SemanticSearchOptions,
  type SemanticSearchResult,
} from "./semantic/search.ts";
export {
  SEARCH_MODES,
  SemanticIndexNotFoundError,
  type Chunk,
  type ChunkKind,
  type EmbedBatch,
  type EmbedderFactory,
  type EmbeddingProvider,
  type EmbedPurpose,
  type ModelCoverage,
  type SearchMode,
  type SemanticSnapshotInfo,
  type SemanticUnavailableReason,
  type StoredChunk,
  type VectorMatrix,
  type VectorStore,
} from "./semantic/types.ts";
export { openSqliteVectorStore, SEMANTIC_SCHEMA_VERSION, semanticDbPath } from "./store/sqlite/vectorStore.ts";
