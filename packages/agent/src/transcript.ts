/**
 * Transcripts: one JSON file per run, under `<codegraph home>/transcripts/` (`~/.codegraph` or
 * CODEGRAPH_HOME). They are the input of the eval (phase 10) and what to read to improve the
 * prompt and the tools: which tools the model chose, with what arguments, what came back.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { codegraphHome } from "@codegraph/core";
import type { Transcript } from "./types.ts";

export function defaultTranscriptDir(): string {
  return path.join(codegraphHome(), "transcripts");
}

/** A sortable, readable id: "2026-10-17T19-45-03-123Z-como-se-resuelve-un-import". */
export function transcriptId(startedAt: string, question: string): string {
  const slug = question
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return `${startedAt.replace(/[:.]/g, "-")}${slug ? `-${slug}` : ""}`;
}

/** Hash of the tool definitions sent to the model: two runs with the same hash saw the same tools. */
export function definitionsHash(definitions: unknown): string {
  return createHash("sha256").update(JSON.stringify(definitions)).digest("hex").slice(0, 16);
}

/**
 * Writes the transcript as pretty JSON and returns its path. Never overwrites: two runs of the same
 * question that start in the same millisecond (the eval's repetitions, run in parallel) get the
 * same id, so the second one gets "-2" (and its `id` says so). Found in the first eval run, where
 * 2 of 60 transcripts were overwritten.
 */
export async function saveTranscript(transcript: Transcript, dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const base = transcript.id;
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    const file = path.join(dir, `${id}.json`);
    try {
      transcript.id = id;
      // "wx": fail if the file exists instead of replacing it (atomic check-and-create).
      await fs.writeFile(file, `${JSON.stringify(transcript, null, 2)}\n`, { flag: "wx" });
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}
