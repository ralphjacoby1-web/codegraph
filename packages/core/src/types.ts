export type FileEntry = {
  /** Relativo a la raíz del repo, siempre con "/". */
  path: string;
  /** Lenguaje detectado por extensión, o null si no se conoce (el archivo igual se incluye). */
  language: string | null;
  sizeBytes: number;
  /** sha256 en hex de los bytes crudos del archivo. */
  hash: string;
};

export type ExclusionReason = "gitignore" | "always-excluded" | "binary" | "too-large";

export type ExcludedEntry = {
  path: string;
  reason: ExclusionReason;
  /** Si es un directorio, no se recorrió: cuenta como una sola exclusión. */
  isDirectory: boolean;
};

export type ScanResult = {
  files: FileEntry[];
  excluded: ExcludedEntry[];
};

export type ScanOptions = {
  /** Archivos más grandes que esto se excluyen sin leerlos. Default: 1 MB. */
  maxFileBytes?: number;
  /** Extensiones extra (sin punto) → lenguaje. Pisan al mapa por defecto. */
  extraLanguages?: Record<string, string>;
};
