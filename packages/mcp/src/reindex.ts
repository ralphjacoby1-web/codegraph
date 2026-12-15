/**
 * Runs `indexRepo` in a child process (`bin/codegraph-reindex.mjs`), so the server keeps answering
 * while it works; why a process and not this one is in `freshness.ts`. And why not a worker thread:
 * the database registers who has it open by PID, and all the memory of the run (WASM included)
 * goes back to the system when the process ends.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { indexRepo } from "@codegraph/core";

const LAUNCHER = fileURLToPath(new URL("../bin/codegraph-reindex.mjs", import.meta.url));

/**
 * Snapshots kept by an automatic run (`codegraph index` keeps 5). Every commit writes a whole
 * snapshot and every write copies the database: on Saleor each one adds ~230 MB. Parsed files are
 * cached by content apart from the snapshots, so going back to an older commit is still incremental.
 */
export const AUTO_KEEP_SNAPSHOTS = 2;

/** The part of `IndexResult` the server needs. */
export type ReindexResult = { commit: string; upToDate: boolean; upToDateSince: string | null; filesParsed: number };

type ReindexRequest = { repo: string; dbPath?: string };
type ChildMessage = { ok: true; result: ReindexResult } | { ok: false; error: string };

/** The automatic re-index itself, in the current process. */
export async function reindex(repo: string, options: { dbPath?: string } = {}): Promise<ReindexResult> {
  const r = await indexRepo(repo, { keepSnapshots: AUTO_KEEP_SNAPSHOTS, ...options });
  return { commit: r.commit, upToDate: r.run.upToDate, upToDateSince: r.upToDateSince, filesParsed: r.run.filesParsed };
}

/** What the child process runs: one request in its argument, one message back. */
export async function runReindexChild(argument: string | undefined): Promise<void> {
  let message: ChildMessage;
  try {
    const { repo, ...options } = JSON.parse(argument ?? "") as ReindexRequest;
    message = { ok: true, result: await reindex(repo, options) };
  } catch (err) {
    message = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  // The server may be gone (the client closed it): the index is written anyway.
  if (process.connected) process.send?.(message, () => process.disconnect?.());
}

/** Re-indexes `repo` in a child process. Rejects if it fails or dies. */
export function reindexInChild(repo: string, options: { dbPath?: string } = {}): Promise<ReindexResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LAUNCHER, JSON.stringify({ repo, ...options } satisfies ReindexRequest)], {
      // Its stdout must never reach ours, which is the protocol channel over stdio.
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true,
    });
    let message: ChildMessage | null = null;
    child.on("message", (m) => {
      message = m as ChildMessage;
    });
    child.on("error", reject);
    // Settled on exit, not on the message: by then the child has released the database.
    child.on("exit", (code, signal) => {
      if (message?.ok) resolve(message.result);
      else reject(new Error(message ? message.error : `el proceso que indexa terminó sin responder (${signal ?? `código ${code}`})`));
    });
  });
}
