import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractRepoReferences, type RepoReferences, type ResolvedReference } from "../../src/index.ts";

/** Writes a small repo into a temp dir, extracts and resolves its references, then deletes it. */
export async function refsOfRepo(files: Record<string, string>): Promise<Repo> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-refs-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, ...rel.split("/"));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
    }
    return new Repo(await extractRepoReferences(root));
  } finally {
    // On Windows, deleting files just written can fail for a moment (EBUSY/EPERM while an antivirus
    // scans them). Retry, and never let the cleanup of a temp dir fail the tests that used it:
    // this ran inside beforeAll, where a throw skips every test of the file.
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

/** Small query helpers over a resolved repo, to keep the assertions readable. */
export class Repo {
  constructor(readonly result: RepoReferences) {}

  /** References of a file, optionally filtered by name and/or line. */
  refs(file: string, filter: { name?: string; line?: number; kind?: string } = {}): ResolvedReference[] {
    return this.result.references.filter(
      (r) =>
        r.path === file &&
        (filter.name === undefined || r.name === filter.name) &&
        (filter.line === undefined || r.range.start.line === filter.line) &&
        (filter.kind === undefined || r.kind === filter.kind),
    );
  }

  /** The single reference matching the filter; fails if there are zero or several. */
  one(file: string, filter: { name?: string; line?: number; kind?: string }): ResolvedReference {
    const found = this.refs(file, filter);
    if (found.length !== 1) {
      throw new Error(`se esperaba 1 referencia ${JSON.stringify(filter)} en ${file}, hay ${found.length}`);
    }
    return found[0] as ResolvedReference;
  }

  /** Compact view of a reference: kind, target id (without the path) and strategy. */
  summary(r: ResolvedReference): { kind: string; target: string | null; strategy: string } {
    return { kind: r.kind, target: r.targetId, strategy: r.strategy };
  }
}
