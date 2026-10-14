/**
 * Nested .gitignore support.
 *
 * Git reads one .gitignore per directory, and each one's patterns are relative to the directory
 * it lives in. While walking the tree we keep a stack with one layer per .gitignore found on the
 * way down, and evaluate a path against every layer from the outside in.
 */
import fs from "node:fs/promises";
import path from "node:path";
import ignorePkg, { type Ignore } from "ignore";

// "ignore" is a CommonJS package: under NodeNext module resolution the default import is the
// whole module object, and the real function is on `.default` (the package puts it there on purpose).
const ignore = ignorePkg.default;

/** One .gitignore and the directory it lives in (repo-relative with "/", "" = repo root). */
type IgnoreLayer = { baseDir: string; matcher: Ignore };

/**
 * Stack of the .gitignore files that apply while walking the tree.
 *
 * Immutable: entering a directory returns a NEW stack, so leaving the directory is just going
 * back to using the previous one — no manual "pop" needed, and no way to forget it.
 */
export class GitignoreStack {
  private constructor(private readonly layers: readonly IgnoreLayer[]) {}

  /** The stack at the repo root, before reading any .gitignore. */
  static empty(): GitignoreStack {
    return new GitignoreStack([]);
  }

  /**
   * Called when the walker enters a directory. If it has a .gitignore, returns a stack with one
   * more layer; otherwise returns this same stack.
   *
   * @param absDir absolute path of the directory (to read the file)
   * @param relDir repo-relative path of the directory (what the patterns are relative to)
   */
  async enter(absDir: string, relDir: string): Promise<GitignoreStack> {
    let text: string;
    try {
      text = await fs.readFile(path.join(absDir, ".gitignore"), "utf8");
    } catch {
      return this;
    }
    return new GitignoreStack([...this.layers, { baseDir: relDir, matcher: ignore().add(text) }]);
  }

  /**
   * Is this repo-relative path ignored?
   *
   * Each .gitignore is evaluated with the path made relative to ITS directory, from the outside
   * in; the deepest one with an opinion (ignore, or re-include with "!") has the last word —
   * the same precedence git uses.
   *
   * @param isDirectory directories are tested with a trailing "/" so patterns like `build/` match
   */
  isIgnored(relPath: string, isDirectory: boolean): boolean {
    let ignored = false;
    for (const { baseDir, matcher } of this.layers) {
      const local = baseDir === "" ? relPath : relPath.slice(baseDir.length + 1);
      const result = matcher.test(isDirectory ? `${local}/` : local);
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    return ignored;
  }
}
