/**
 * Conversion between domain objects (CodeSymbol, ResolvedReference…) and SQLite rows.
 *
 * Nested objects like `Range` are flattened into columns (`start_line`, `start_col`…), and
 * booleans become 0/1, because SQL columns hold scalar values only.
 */
import type { Range } from "../../parsing/types.ts";
import type { RefKind, ResolutionStrategy, ResolvedReference, UnresolvedReason } from "../../refs/types.ts";
import type { CodeSymbol, SymbolKind } from "../../symbols/types.ts";
import type { IndexedFile, IndexRunStats } from "../types.ts";
import type { SqlRow, SqlValue } from "./driver.ts";

// ---- symbols ------------------------------------------------------------------------------------

export const SYMBOL_COLUMNS = [
  "snapshot_id", "id", "name", "qualified_name", "kind", "path", "language",
  "start_line", "start_col", "end_line", "end_col", "start_index", "end_index",
  "name_start_line", "name_start_col", "name_end_line", "name_end_col", "name_start_index", "name_end_index",
  "container_id", "signature", "exported", "doc",
] as const;

export function symbolToRow(snapshotId: number, s: CodeSymbol): SqlValue[] {
  return [
    snapshotId, s.id, s.name, s.qualifiedName, s.kind, s.path, s.language,
    ...rangeValues(s.range), ...rangeValues(s.nameRange),
    s.containerId, s.signature, s.exported ? 1 : 0, s.doc,
  ];
}

export function rowToSymbol(row: SqlRow): CodeSymbol {
  return {
    id: str(row.id),
    name: str(row.name),
    qualifiedName: str(row.qualified_name),
    kind: str(row.kind) as SymbolKind,
    path: str(row.path),
    language: str(row.language),
    range: rangeFrom(row, ""),
    nameRange: rangeFrom(row, "name_"),
    containerId: strOrNull(row.container_id),
    signature: str(row.signature),
    exported: row.exported === 1,
    doc: strOrNull(row.doc),
  };
}

// ---- references ---------------------------------------------------------------------------------

export const REF_COLUMNS = [
  "snapshot_id", "from_symbol_id", "path", "language", "kind", "name", "receiver",
  "start_line", "start_col", "end_line", "end_col", "start_index", "end_index",
  "target_id", "target_path", "strategy", "external_module", "candidates", "reason",
] as const;

export function refToRow(snapshotId: number, r: ResolvedReference): SqlValue[] {
  return [
    snapshotId, r.fromSymbolId, r.path, r.language, r.kind, r.name, r.receiver,
    ...rangeValues(r.range),
    r.targetId, r.targetPath, r.strategy, r.externalModule,
    r.candidates.length > 0 ? JSON.stringify(r.candidates) : null,
    r.reason,
  ];
}

export function rowToRef(row: SqlRow): ResolvedReference {
  const candidates = strOrNull(row.candidates);
  return {
    fromSymbolId: strOrNull(row.from_symbol_id),
    path: str(row.path),
    language: str(row.language),
    range: rangeFrom(row, ""),
    name: str(row.name),
    kind: str(row.kind) as RefKind,
    receiver: strOrNull(row.receiver),
    targetId: strOrNull(row.target_id),
    targetPath: strOrNull(row.target_path),
    strategy: str(row.strategy) as ResolutionStrategy,
    externalModule: strOrNull(row.external_module),
    candidates: candidates ? (JSON.parse(candidates) as string[]) : [],
    reason: strOrNull(row.reason) as UnresolvedReason | null,
  };
}

// ---- files and runs -----------------------------------------------------------------------------

export function rowToFile(row: SqlRow): IndexedFile {
  return {
    path: str(row.path),
    hash: str(row.hash),
    language: strOrNull(row.language),
    sizeBytes: num(row.size_bytes),
    status: str(row.status) as IndexedFile["status"],
    issueCount: num(row.issue_count),
    error: strOrNull(row.error),
  };
}

export const RUN_COLUMNS = [
  "repo_id", "commit_sha", "started_at", "extractor_version", "rebuild", "up_to_date",
  "files_new", "files_changed", "files_unchanged", "files_deleted", "files_failed", "files_parsed",
  "symbol_count", "reference_count", "scan_ms", "extract_ms", "resolve_ms", "rank_ms", "write_ms", "total_ms",
] as const;

export function runToRow(repoId: string, commit: string, r: IndexRunStats): SqlValue[] {
  return [
    repoId, commit, r.startedAt, r.extractorVersion, r.rebuild ? 1 : 0, r.upToDate ? 1 : 0,
    r.filesNew, r.filesChanged, r.filesUnchanged, r.filesDeleted, r.filesFailed, r.filesParsed,
    r.symbolCount, r.referenceCount,
    Math.round(r.scanMs), Math.round(r.extractMs), Math.round(r.resolveMs), Math.round(r.rankMs),
    Math.round(r.writeMs), Math.round(r.totalMs),
  ];
}

export function rowToRun(row: SqlRow): IndexRunStats & { commit: string } {
  return {
    commit: str(row.commit_sha),
    startedAt: str(row.started_at),
    extractorVersion: str(row.extractor_version),
    rebuild: row.rebuild === 1,
    upToDate: row.up_to_date === 1,
    filesNew: num(row.files_new),
    filesChanged: num(row.files_changed),
    filesUnchanged: num(row.files_unchanged),
    filesDeleted: num(row.files_deleted),
    filesFailed: num(row.files_failed),
    filesParsed: num(row.files_parsed),
    symbolCount: num(row.symbol_count),
    referenceCount: num(row.reference_count),
    scanMs: num(row.scan_ms),
    extractMs: num(row.extract_ms),
    resolveMs: num(row.resolve_ms),
    rankMs: num(row.rank_ms),
    writeMs: num(row.write_ms),
    totalMs: num(row.total_ms),
  };
}

/** "INSERT INTO t (a, b) VALUES (?, ?)" for a column list. */
export function insertSql(table: string, columns: readonly string[]): string {
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
}

// ---- helpers ------------------------------------------------------------------------------------

function rangeValues(r: Range): number[] {
  return [r.start.line, r.start.column, r.end.line, r.end.column, r.startIndex, r.endIndex];
}

function rangeFrom(row: SqlRow, prefix: string): Range {
  return {
    start: { line: num(row[`${prefix}start_line`]), column: num(row[`${prefix}start_col`]) },
    end: { line: num(row[`${prefix}end_line`]), column: num(row[`${prefix}end_col`]) },
    startIndex: num(row[`${prefix}start_index`]),
    endIndex: num(row[`${prefix}end_index`]),
  };
}

function str(v: SqlValue | undefined): string {
  return typeof v === "string" ? v : String(v ?? "");
}

function strOrNull(v: SqlValue | undefined): string | null {
  return v === null || v === undefined ? null : str(v);
}

function num(v: SqlValue | undefined): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}
