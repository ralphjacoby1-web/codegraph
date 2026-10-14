import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveRepo, scanRepo } from "../src/index.ts";
import { createFixtureRepo } from "./fixture.ts";

let source: string;
let cacheDir: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();

beforeAll(async () => {
  source = await createFixtureRepo();
  git(source, "init", "--quiet");
  git(source, "add", "-A");
  git(source, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "fixture");
  cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-cache-"));
});

afterAll(async () => {
  await fs.rm(source, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
});

describe("resolveRepo", () => {
  it("un path local se usa tal cual, con su commit", async () => {
    const r = await resolveRepo(source);
    expect(r.path).toBe(path.resolve(source));
    expect(r.commit).toBe(git(source, "rev-parse", "HEAD"));
    expect(r.url).toBeNull();
  });

  it("una URL se clona al caché y la segunda vez se reutiliza", async () => {
    const url = pathToFileURL(source).href;
    const first = await resolveRepo(url, { cacheDir });
    expect(first.fromCache).toBe(false);
    expect(first.path.startsWith(cacheDir)).toBe(true);
    expect(first.commit).toBe(git(source, "rev-parse", "HEAD"));

    const second = await resolveRepo(url, { cacheDir });
    expect(second.fromCache).toBe(true);
    expect(second.path).toBe(first.path);

    // The clone only has committed files (the fixture's .gitignore kept debug.log etc. out of git).
    const files = (await scanRepo(first.path)).files.map((f) => f.path);
    expect(files).toContain("src/main.ts");
    expect(files).not.toContain("debug.log");
  });

  it("falla con un mensaje claro si el clone no funciona", async () => {
    const bad = pathToFileURL(path.join(cacheDir, "no-existe")).href;
    await expect(resolveRepo(bad, { cacheDir })).rejects.toThrow(/No se pudo clonar/);
  });
});
