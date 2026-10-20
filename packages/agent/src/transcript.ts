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

/** Writes the transcript as pretty JSON and returns its path. */
export async function saveTranscript(transcript: Transcript, dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${transcript.id}.json`);
  await fs.writeFile(file, `${JSON.stringify(transcript, null, 2)}\n`);
  return file;
}
