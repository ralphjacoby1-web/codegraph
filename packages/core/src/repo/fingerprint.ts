/**
 * `workingTreeFingerprint`: a cheap answer to "did anything change in this git working tree since
 * last time?", without reading file contents.
 *
 * It is a sha1 of: the HEAD commit, the output of `git status` (which paths are modified, added,
 * deleted or untracked) and the size and modification time of each listed path. The last part is
 * what catches a second edit of a file that was already modified: its status line does not change.
 *
 * It only says "changed / not changed": what changed, and whether it matters for the index, is
 * decided by `indexRepo`, which compares content hashes.
 *
 * What it cannot see, because git does not report it: edits to files ignored only by git's own
 * configuration (`.git/info/exclude`, a global excludes file; the scanner reads just .gitignore),
 * and a second edit inside a submodule.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { git, headCommit } from "./resolveRepo.ts";

/**
 * Paths of a `git status --porcelain -z` output. Each entry is "XY path", NUL-terminated and never
 * quoted; a rename or copy is followed by one more entry with only the original path (which no
 * longer exists, so it is skipped: the status text itself is part of the fingerprint).
 */
export function statusPaths(status: string): string[] {
  const entries = status.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return paths;
}

/** Fingerprint of the working tree at `repoPath`, or null if it is not inside a git repo. */
export async function workingTreeFingerprint(repoPath: string): Promise<string | null> {
  // allSettled, not all: if one fails, wait for the others too, so no git process is left running
  // in the directory after this returns.
  const [status, up, head] = await Promise.allSettled([
    // --no-optional-locks: `status` normally refreshes .git/index, taking a lock that could make a
    //   git command the user runs at that moment fail.
    // --untracked-files=all: by default a new directory is one entry ("?? dir/"), and editing a
    //   file inside it does not change the directory's size or mtime.
    // "-- .": if the repo is a subdirectory of a bigger git repo, only that part matters.
    // trim: false: an entry can start with a space (" M file").
    git(["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--", "."], repoPath, { trim: false }),
    // Status paths are relative to the top of the git repo; this is how to get there ("" or "../../").
    git(["rev-parse", "--show-cdup"], repoPath),
    headCommit(repoPath), // null before the first commit: still a git repo
  ]);
  if (status.status === "rejected" || up.status === "rejected" || head.status === "rejected") return null;
  const top = path.resolve(repoPath, up.value);
  const stats = await Promise.all(
    statusPaths(status.value).map(async (p) => {
      try {
        const { size, mtimeMs } = await fs.lstat(path.join(top, p));
        return `${p}\0${size}\0${mtimeMs}`;
      } catch {
        return `${p}\0missing`; // deleted (or it disappeared just now)
      }
    }),
  );
  return createHash("sha1").update([head.value ?? "", status.value, ...stats].join("\n")).digest("hex");
}
