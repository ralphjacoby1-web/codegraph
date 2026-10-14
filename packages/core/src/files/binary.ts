/**
 * Binary file detection, in two layers:
 * 1. by extension (cheap: the file is not even read);
 * 2. by content: a NUL byte in the first 8000 bytes (the same heuristic git uses).
 */
import path from "node:path";

/** Extensions known to be binary: skipped without reading the file. */
const BINARY_EXTENSIONS = new Set([
  // images
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "tiff", "psd",
  // audio / video
  "mp3", "wav", "ogg", "flac", "aac", "m4a", "mp4", "mov", "avi", "mkv", "webm",
  // compiled code / bytecode / libraries
  "class", "jar", "war", "ear", "o", "obj", "a", "lib", "so", "dylib", "dll", "exe",
  "pyc", "pyo", "wasm", "bin",
  // archives
  "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar",
  // documents and fonts
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "woff", "woff2", "ttf", "otf", "eot",
  // databases
  "db", "sqlite", "sqlite3",
]);

/** How many leading bytes are inspected looking for a NUL byte (same as git). */
export const BINARY_SNIFF_BYTES = 8000;

/** True if the extension is in the known-binary list (case-insensitive). */
export function hasBinaryExtension(filePath: string): boolean {
  const ext = path.posix.extname(filePath).slice(1).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

/** Content heuristic: a 0x00 byte almost never appears in text files. */
export function looksBinary(content: Uint8Array): boolean {
  const limit = Math.min(content.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (content[i] === 0) return true;
  }
  return false;
}
