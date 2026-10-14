/**
 * Types for phase 1 (files): what `scanRepo` returns.
 */

/** One indexable file of the repo. */
export type FileEntry = {
  /** Relative to the repo root, always with "/" (also on Windows). */
  path: string;
  /** Language detected from the extension, or null if unknown (the file is still included). */
  language: string | null;
  sizeBytes: number;
  /**
   * sha256 (hex) of the file's raw bytes. Lets later phases re-index only the files whose
   * hash changed (incremental indexing).
   */
  hash: string;
};

/** Why a file or directory was left out of the scan. */
export type ExclusionReason = "gitignore" | "always-excluded" | "binary" | "too-large";

export type ExcludedEntry = {
  path: string;
  reason: ExclusionReason;
  /** If it is a directory it was not walked: the whole directory counts as one exclusion. */
  isDirectory: boolean;
};

export type ScanResult = {
  files: FileEntry[];
  excluded: ExcludedEntry[];
};

export type ScanOptions = {
  /** Files bigger than this are excluded without reading them. Default: 1 MB. */
  maxFileBytes?: number;
  /** Extra extensions (without the dot) → language. They override the default map. */
  extraLanguages?: Record<string, string>;
};
