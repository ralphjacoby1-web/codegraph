import { createHash } from "node:crypto";
import { ALL_TOOLS, TOOLS } from "@codegraph/core";
import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT, systemPrompt } from "../src/prompt.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const BASE = TOOLS.map((t) => t.name);

/**
 * The prompts every earlier run measured, pinned by hash. The first 16 hex characters are what the
 * eval stores as `fingerprint.systemPromptHash`: the base (3baf7b13a7efe23f) is the one of
 * 2026-10-23T02-27-base and 2026-10-25T14-22-sem-base-nano. Changing any of these would make old and
 * new runs incomparable without anyone noticing; if a change is intended, update the hashes on purpose.
 */
const PINNED: [string, { tools: readonly string[]; map: boolean }, string][] = [
  ["base (6 tools + mapa)", { tools: BASE, map: true }, "3baf7b13a7efe23fabdf5c73a54525a22e28d9b3146809b9bb7120ae10c6c80c"],
  ["base sin mapa", { tools: BASE, map: false }, "558cb374f906184d8cbb5708a9e9120b122f5b8a026e4492a3a3044f0c12a916"],
  ["grep + read con mapa", { tools: ["code_grep", "code_read_file"], map: true }, "1f15c0d7cb31f664f83b26912b581dc65c89b1d15663179f2166981fdbbfc9c5"],
  ["grep + read sin mapa", { tools: ["code_grep", "code_read_file"], map: false }, "41509e0c6e6ecc2cfd04b9b0fc8a0213bfc93cab28fa99cb094e50132e39cc49"],
];

describe("system prompt", () => {
  it.each(PINNED)("sin code_search_semantic queda byte a byte igual: %s", (_name, options, hash) => {
    expect(sha256(systemPrompt(options))).toBe(hash);
  });

  it("SYSTEM_PROMPT es la base", () => {
    expect(SYSTEM_PROMPT).toBe(systemPrompt({ tools: BASE, map: true }));
  });

  it("con code_search_semantic suma UNA línea: cuándo empezar por ella y cómo escribir la consulta", () => {
    const withTool = systemPrompt({ tools: ALL_TOOLS.map((t) => t.name), map: true });
    const base = systemPrompt({ tools: BASE, map: true });
    // Phase 11's prompt with the tool (2026-10-25T15-24-sem-nano-hybrid: 3ea10835cdea8627) changes on purpose.
    expect(sha256(withTool).slice(0, 16)).not.toBe("3ea10835cdea8627");
    const added = withTool.split("\n").filter((line) => !base.split("\n").includes(line));
    // The tool list line changes (it names code_search_semantic) and the new line appears.
    expect(added).toHaveLength(2);
    const line = added.find((l) => l.startsWith("- When the question describes behavior"));
    expect(line).toBeDefined();
    expect(line).toContain("start with code_search_semantic");
    expect(line).toContain("in English");
    expect(line).toContain("code_get_symbol");
    expect(line).toContain("If code_grep or code_find_symbol found nothing useful");
    // It sits under "How to investigate", right after the tool list.
    const lines = withTool.split("\n");
    expect(lines[lines.indexOf(line as string) - 1]).toMatch(/^- Use the narrowest tool for each step:/);
  });

  it("la línea nombra solo las tools que hay", () => {
    const prompt = systemPrompt({ tools: ["code_grep", "code_read_file", "code_search_semantic"], map: false });
    expect(prompt).toContain("Then read the most promising results with code_read_file.");
    expect(prompt).toContain("If code_grep found nothing useful");
    expect(prompt).not.toContain("code_get_symbol");
    expect(prompt).not.toContain("code_find_symbol");
  });
});
