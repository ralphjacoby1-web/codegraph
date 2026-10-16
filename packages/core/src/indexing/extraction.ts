/**
 * The extraction cache format: what gets stored per file content.
 *
 * The cache key is (content hash, language, EXTRACTOR_VERSION): everything the output depends on.
 * The output also mentions the file's PATH (symbol ids are "path#Name:kind", references carry
 * `path`), so before caching we strip it, and we put it back when loading. That way the same content
 * under another path (a renamed file, a copy) reuses the cached extraction instead of re-parsing.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { FileReferences, ImportBinding, RawReference } from "../refs/types.ts";
import type { CodeSymbol, ExtractionStatus, FileSymbols } from "../symbols/types.ts";

/**
 * Version of the extraction rules (parsing + symbols + refs). BUMP IT whenever their output
 * changes (new rules, a bug fix, a changed field): cached extractions of other versions are then
 * ignored and every file is parsed again on the next `codegraph index`.
 */
export const EXTRACTOR_VERSION = "1";

/** A symbol without its path: `id`/`containerId` keep only the part after the path ("#Foo.bar:method"). */
type LocalSymbol = Omit<CodeSymbol, "path" | "language">;
/** A raw reference without its path; `fromSymbolId` is local too. */
type LocalReference = Omit<RawReference, "path">;

/** Everything extracted from one file, independent of where the file lives. */
export type CachedExtraction = {
  symbolStatus: ExtractionStatus;
  refStatus: ExtractionStatus;
  symbolIssueCount: number;
  refIssueCount: number;
  symbols: LocalSymbol[];
  references: LocalReference[];
  imports: ImportBinding[];
  defaultExport: string | null;
  namespace: string | null;
};

/** "src/a.ts#Foo:class" → "#Foo:class". */
function localId(id: string, path: string): string {
  return id.startsWith(`${path}#`) ? id.slice(path.length) : id;
}

/** Strips the path from a file's symbols and raw references. */
export function toCached(symbols: FileSymbols, refs: FileReferences): CachedExtraction {
  const path = symbols.path;
  return {
    symbolStatus: symbols.status,
    refStatus: refs.status,
    symbolIssueCount: symbols.issueCount,
    refIssueCount: refs.issueCount,
    symbols: symbols.symbols.map(({ path: _p, language: _l, ...s }) => ({
      ...s,
      id: localId(s.id, path),
      containerId: s.containerId === null ? null : localId(s.containerId, path),
    })),
    references: refs.references.map(({ path: _p, ...r }) => ({
      ...r,
      fromSymbolId: r.fromSymbolId === null ? null : localId(r.fromSymbolId, path),
    })),
    imports: refs.imports,
    defaultExport: refs.defaultExport,
    namespace: refs.namespace,
  };
}

/** Puts the path back: the inverse of `toCached`, for a file at `path` with `language`. */
export function fromCached(c: CachedExtraction, path: string, language: string | null): { symbols: FileSymbols; refs: FileReferences } {
  const fullId = (id: string) => (id.startsWith("#") ? `${path}${id}` : id);
  return {
    symbols: {
      path,
      language,
      status: c.symbolStatus,
      issueCount: c.symbolIssueCount,
      symbols: c.symbols.map((s) => ({
        ...s,
        id: fullId(s.id),
        containerId: s.containerId === null ? null : fullId(s.containerId),
        path,
        language: language ?? "",
      })),
    },
    refs: {
      path,
      language,
      status: c.refStatus,
      issueCount: c.refIssueCount,
      references: c.references.map((r) => ({
        ...r,
        path,
        fromSymbolId: r.fromSymbolId === null ? null : fullId(r.fromSymbolId),
      })),
      imports: c.imports,
      defaultExport: c.defaultExport,
      namespace: c.namespace,
    },
  };
}

/** JSON compressed with raw deflate: extractions are very repetitive text, so they shrink a lot. */
export function encodeExtraction(c: CachedExtraction): Uint8Array {
  return deflateRawSync(Buffer.from(JSON.stringify(c), "utf8"));
}

export function decodeExtraction(data: Uint8Array): CachedExtraction {
  return JSON.parse(inflateRawSync(data).toString("utf8")) as CachedExtraction;
}
