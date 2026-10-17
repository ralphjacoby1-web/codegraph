/**
 * `createToolContext`: the per-session state of the tools for one repo (see `ToolContext`).
 *
 * The index is opened lazily, on the first tool call, and kept open for the session. If it is
 * missing, the call fails with `IndexNotFoundError` (which `runTool` turns into "run codegraph
 * index"); the failure is not remembered, so once the user indexes, the next call works.
 */
import { openIndex, type OpenedIndex } from "../indexing/openIndex.ts";
import { approxTokens } from "../map/tokens.ts";
import type { TokenCounter } from "../map/types.ts";
import { readerSymbolSource } from "../store/symbolSource.ts";
import type { IndexedFile } from "../store/types.ts";
import type { SymbolSource } from "../symbols/symbolRef.ts";
import { DEFAULT_TOOL_LIMITS, type ToolContext, type ToolLimits } from "./types.ts";

export type ToolContextOptions = {
  /** Index database (default: the one `codegraph index` uses for this repo). */
  dbPath?: string;
  /** Where URL clones are cached. */
  cacheDir?: string;
  /** Default `approxTokens` (the same counter as the repo map). */
  countTokens?: TokenCounter;
  limits?: Partial<ToolLimits>;
};

export function createToolContext(repo: string, options: ToolContextOptions = {}): ToolContext {
  let opened: Promise<OpenedIndex> | null = null;
  let files: Promise<IndexedFile[]> | null = null;
  let symbols: SymbolSource | null = null;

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
    async close() {
      const current = opened;
      opened = null;
      files = null;
      symbols = null;
      const done = current ? await current.catch(() => null) : null;
      await done?.store.close();
    },
  };
}
