import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { saveTranscript, type Transcript } from "../src/index.ts";

describe("saveTranscript", () => {
  it("nunca pisa un transcript: el mismo id (misma pregunta, mismo milisegundo) recibe -2, -3", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-transcripts-"));
    try {
      const make = (answer: string) => ({ id: "2026-10-23T02-27-59-680Z-que-pasa", answer }) as unknown as Transcript;
      const paths = await Promise.all(["a", "b", "c"].map((a) => saveTranscript(make(a), dir)));
      expect(new Set(paths).size).toBe(3);
      const saved = await Promise.all(paths.map(async (p) => JSON.parse(await fs.readFile(p, "utf8")) as { id: string; answer: string }));
      expect(saved.map((t) => t.answer).sort()).toEqual(["a", "b", "c"]);
      // Each file's id matches its name.
      for (const [i, t] of saved.entries()) expect(path.basename(paths[i] as string)).toBe(`${t.id}.json`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
