/**
 * `createToolContext`: the per-session state of the tools for one repo (see `ToolContext`).
 *
 * The index is opened lazily, on the first tool call, and kept open for the session. If it is
 * missing, the call fails with `IndexNotFoundError` (which `runTool` turns into "run codegraph
 * index"); the failure is not remembered, so once the user indexes, the next call works.
 *
 * `refresh()` drops all of it, so the next call opens the index again: a long-lived session (the MCP
 * server) uses it after the repo was re-indexed. Nothing here decides when: the context never looks
 * for changes nor indexes.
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

/**
 * What one opening of the index gives: the index and everything derived from it. `refresh()` replaces
 * all of it at once, so data of two versions of the index is never mixed.
 */
type Generation = {
  opened: Promise<OpenedIndex> | null;
  files: Promise<IndexedFile[]> | null;
  symbols: SymbolSource | null;
  semantic: Promise<SemanticIndex> | null;
  /** Calls using it right now (see `ToolContext.pin`). */
  users: number;
  /** Replaced by a newer one: closed when `users` reaches 0. */
  retired: boolean;
};

const newGeneration = (): Generation => ({ opened: null, files: null, symbols: null, semantic: null, users: 0, retired: false });

export function createToolContext(repo: string, options: ToolContextOptions = {}): ToolContext {
  let current = newGeneration();
  const semanticMode = options.semantic?.mode ?? "hybrid";

  const openIn = (g: Generation): Promise<OpenedIndex> => {
    g.opened ??= openIndex(repo, {
      ...(options.dbPath ? { dbPath: options.dbPath } : {}),
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
    }).catch((err: unknown) => {
      g.opened = null; // do not remember the failure: the repo may get indexed later
      throw err;
    });
    return g.opened;
  };

  /** Closes what a generation has open and leaves it empty. */
  const closeGeneration = async (g: Generation): Promise<void> => {
    const { opened, semantic } = g;
    g.opened = null;
    g.files = null;
    g.symbols = null;
    g.semantic = null;
    const doneSemantic = semantic ? await semantic.catch(() => null) : null;
    await doneSemantic?.close();
    const done = opened ? await opened.catch(() => null) : null;
    await done?.store.close();
  };

  const refresh = async (): Promise<void> => {
    const old = current;
    current = newGeneration();
    old.retired = true;
    if (old.users === 0) await closeGeneration(old);
  };

  /** The context as seen through `which()`: the current generation, or a fixed one for a pinned call. */
  const view = (which: () => Generation): ToolContext => ({
    repo,
    countTokens: options.countTokens ?? approxTokens,
    limits: { ...DEFAULT_TOOL_LIMITS, ...options.limits },
    semanticMode,
    index: () => openIn(which()),
    files() {
      const g = which();
      g.files ??= openIn(g).then((i) => i.reader.files());
      g.files.catch(() => {
        g.files = null;
      });
      return g.files;
    },
    async symbols() {
      const g = which();
      g.symbols ??= readerSymbolSource((await openIn(g)).reader);
      return g.symbols;
    },
    semantic() {
      const g = which();
      g.semantic ??= openIn(g).then((i) =>
        openSemanticIndex(i, {
          mode: semanticMode,
          repoLabel: repo,
          ...(options.semantic?.embedderFor ? { embedderFor: options.semantic.embedderFor } : {}),
          ...(options.semantic?.preferModel ? { preferModel: options.semantic.preferModel } : {}),
        }),
      );
      g.semantic.catch(() => {
        g.semantic = null; // the user may run `codegraph embed` and call again
      });
      return g.semantic;
    },
    async pin(work) {
      const g = which();
      g.users++;
      try {
        return await work(view(() => g));
      } finally {
        g.users--;
        // A failure closing the old index must not replace the result of the call.
        if (g.retired && g.users === 0) await closeGeneration(g).catch(() => undefined);
      }
    },
    refresh,
    close: () => closeGeneration(current),
  });

  return view(() => current);
}
