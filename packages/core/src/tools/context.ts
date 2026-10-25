/**
 * `createToolContext`: the per-session state of the tools for one repo (see `ToolContext`).
 *
 * The index is opened lazily, on the first tool call, and kept open for the session. If it is
 * missing, the call fails with `IndexNotFoundError` (which `runTool` turns into "run codegraph
 * index"); the failure is not remembered, so once the user indexes, the next call works.
 *
 * The semantic index (phase 11) works the same way: opened on the first code_search_semantic call
 * (that is when its vectors are loaded into memory), reused afterwards, and a failure is not
 * remembered (the user may run `codegraph embed` in the meantime).
 */
import { openIndex, type OpenedIndex } from "../indexing/openIndex.ts";
import { approxTokens } from "../map/tokens.ts";
import type { TokenCounter } from "../map/types.ts";
import { openSemanticIndex, type SemanticIndex } from "../semantic/search.ts";
import type { EmbedderFactory, SearchMode } from "../semantic/types.ts";
import { readerSymbolSource } from "../store/symbolSource.ts";
import type { IndexedFile } from "../store/types.ts";
import type { SymbolSource } from "../symbols/symbolRef.ts";
import { DEFAULT_TOOL_LIMITS, type ToolContext, type ToolLimits } from "./types.ts";

/** Configuration of code_search_semantic for a session. */
export type SemanticToolOptions = {
  /** hybrid (default), semantic or bm25. */
  mode?: SearchMode;
  /** Builds the embedding provider of a stored model id (see `@codegraph/embeddings`). */
  embedderFor?: EmbedderFactory;
  /** Model id to prefer when the snapshot has vectors of several models. */
  preferModel?: string;
};

export type ToolContextOptions = {
  /** Index database (default: the one `codegraph index` uses for this repo). */
  dbPath?: string;
  /** Where URL clones are cached. */
  cacheDir?: string;
  /** Default `approxTokens` (the same counter as the repo map). */
  countTokens?: TokenCounter;
  limits?: Partial<ToolLimits>;
  /** code_search_semantic (phase 11). Without it, the tool only works in bm25 mode. */
  semantic?: SemanticToolOptions;
};

export function createToolContext(repo: string, options: ToolContextOptions = {}): ToolContext {
  let opened: Promise<OpenedIndex> | null = null;
  let files: Promise<IndexedFile[]> | null = null;
  let symbols: SymbolSource | null = null;
  let semantic: Promise<SemanticIndex> | null = null;
  const semanticMode = options.semantic?.mode ?? "hybrid";

  const index = (): Promise<OpenedIndex> => {
    opened ??= openIndex(repo, {
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
    }).catch((err: unknown) => {
      opened = null; // do not remember the failure: the repo may get indexed later
      throw err;
    });
    return opened;
  };

  return {
    repo,
    countTokens: options.countTokens ?? approxTokens,
    limits: { ...DEFAULT_TOOL_LIMITS, ...options.limits },
    semanticMode,
    index,
    files() {
      files ??= index().then((i) => i.reader.files());
      files.catch(() => {
        files = null;
      });
      return files;
    },
    async symbols() {
      symbols ??= readerSymbolSource((await index()).reader);
      return symbols;
    },
    semantic() {
      semantic ??= index().then((i) =>
        openSemanticIndex(i, {
          mode: semanticMode,
          repoLabel: repo,
          ...(options.semantic?.embedderFor ? { embedderFor: options.semantic.embedderFor } : {}),
          ...(options.semantic?.preferModel ? { preferModel: options.semantic.preferModel } : {}),
        }),
      );
      semantic.catch(() => {
        semantic = null; // the user may run `codegraph embed` and call again
      });
      return semantic;
    },
    async close() {
      const current = opened;
      const currentSemantic = semantic;
      opened = null;
      files = null;
      symbols = null;
      semantic = null;
      const doneSemantic = currentSemantic ? await currentSemantic.catch(() => null) : null;
      await doneSemantic?.close();
      const done = current ? await current.catch(() => null) : null;
      await done?.store.close();
    },
  };
}
