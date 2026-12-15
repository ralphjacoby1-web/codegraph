/**
 * One indexer at a time per database.
 *
 * A snapshot write goes through "<file>.tmp" (see the shadow copy in store.ts). Two processes
 * indexing the same repo at once (two MCP servers that noticed the same edit, or a server and
 * `codegraph index`) would delete each other's copy. So the whole run, from listing the files to
 * the write, holds "<file>.writing", a file created exclusively that contains the owner's PID. The
 * second process waits; when its turn comes it usually finds that nothing changed.
 *
 * Readers do not take it: they keep answering from the database they have open.
 *
 * A lock is stale if its process died, or if it is older than the last boot (PIDs are reused).
 * Two processes taking over the same stale lock at the same instant could both get it; the worst
 * case is the one above (one of them fails), never a damaged database.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAlive } from "./driver.ts";

export type WriteLockOptions = {
  /** Give up after this long (default 10 minutes). */
  timeoutMs?: number;
  pollMs?: number;
};

function isStale(lockFile: string): boolean {
  try {
    const { mtimeMs } = fs.statSync(lockFile);
    if (mtimeMs < Date.now() - os.uptime() * 1000) return true;
    const pid = Number(fs.readFileSync(lockFile, "utf8"));
    // Empty: its owner created it and has not written the PID yet. Only stale if it stays that way.
    if (!pid) return Date.now() - mtimeMs > 5000;
    return !isAlive(pid);
  } catch {
    return false; // released in the meantime: the next attempt will create it
  }
}

/** Creates the lock file; false if someone holds it. */
function tryAcquire(lockFile: string): boolean {
  try {
    fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
    return true;
  } catch (err) {
    // EPERM/EBUSY: Windows, while the previous owner's deletion is still completing.
    if (["EEXIST", "EPERM", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "")) return false;
    throw err;
  }
}

/** Runs `work` holding the write lock of `file`. `waited` says whether someone else had it first. */
export async function withWriteLock<T>(file: string, work: (waited: boolean) => Promise<T>, options: WriteLockOptions = {}): Promise<T> {
  const lockFile = `${file}.writing`;
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let waited = false;
  while (!tryAcquire(lockFile)) {
    if (isStale(lockFile)) {
      fs.rmSync(lockFile, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`Otro proceso está indexando este repo hace demasiado. Si no es así, borrá ${lockFile}`);
    }
    waited = true;
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 100));
  }
  try {
    return await work(waited);
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
}
