import path from "node:path";

/** Extensiones que sabemos binarias: se descartan sin leer el archivo. */
const BINARY_EXTENSIONS = new Set([
  // imágenes
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "tiff", "psd",
  // audio / video
  "mp3", "wav", "ogg", "flac", "aac", "m4a", "mp4", "mov", "avi", "mkv", "webm",
  // compilados / bytecode / librerías
  "class", "jar", "war", "ear", "o", "obj", "a", "lib", "so", "dylib", "dll", "exe",
  "pyc", "pyo", "wasm", "bin",
  // archivos comprimidos
  "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar",
  // documentos y fuentes
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "woff", "woff2", "ttf", "otf", "eot",
  // bases de datos
  "db", "sqlite", "sqlite3",
]);

/** Cuántos bytes del principio se inspeccionan buscando un byte nulo (igual que git). */
export const BINARY_SNIFF_BYTES = 8000;

export function hasBinaryExtension(filePath: string): boolean {
  const ext = path.posix.extname(filePath).slice(1).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

/** Heurística de contenido: un byte 0x00 en el prefijo casi nunca aparece en texto. */
export function looksBinary(content: Uint8Array): boolean {
  const limit = Math.min(content.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (content[i] === 0) return true;
  }
  return false;
}
