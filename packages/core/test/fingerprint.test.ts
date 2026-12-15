import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workingTreeFingerprint } from "../src/index.ts";
import { statusPaths } from "../src/repo/fingerprint.ts";

let repo: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(repo, ...rel.split("/"));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-fingerprint-"));
  await write(".gitignore", "*.log\n");
  await write("a.ts", "export const a = 1;\n");
  await write("src/b.ts", "export const b = 1;\n");
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "one");
});

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

/** The fingerprint before and after a change. */
async function around(change: () => Promise<unknown> | unknown): Promise<[string | null, string | null]> {
  const before = await workingTreeFingerprint(repo);
  expect(before).toMatch(/^[0-9a-f]{40}$/);
  await change();
  return [before, await workingTreeFingerprint(repo)];
}

describe("workingTreeFingerprint", () => {
  it("sin cambios es estable, y un archivo ignorado no la cambia", async () => {
    const [before, after] = await around(() => write("debug.log", "x"));
    expect(after).toBe(before);
  });

  it("cambia al editar un archivo, y otra vez al volver a editar uno ya modificado", async () => {
    const [clean, first] = await around(() => write("a.ts", "export const a = 22;\n"));
    expect(first).not.toBe(clean);
    const second = (await around(() => write("a.ts", "export const a = 333;\n")))[1];
    expect(second).not.toBe(first);
  });

  it("cambia al editar un archivo dentro de una carpeta nueva", async () => {
    await write("new/c.ts", "1");
    const [before, after] = await around(() => write("new/c.ts", "22"));
    expect(after).not.toBe(before);
  });

  it("cambia al borrar, al renombrar y con un commit nuevo (aunque el árbol quede limpio)", async () => {
    const [clean, deleted] = await around(() => fs.rm(path.join(repo, "a.ts")));
    expect(deleted).not.toBe(clean);
    const renamed = (await around(() => git("mv", "src/b.ts", "src/ñandú b.ts")))[1];
    expect(renamed).not.toBe(deleted);
    const committed = (await around(() => git("commit", "--quiet", "-am", "two")))[1];
    expect(committed).not.toBe(renamed);
    expect(committed).not.toBe(clean);
  });

  it("de un subdirectorio de un repo git solo mira esa parte", async () => {
    const sub = path.join(repo, "src");
    const before = await workingTreeFingerprint(sub);
    await write("a.ts", "export const a = 22;\n");
    expect(await workingTreeFingerprint(sub)).toBe(before);
    await write("src/b.ts", "export const b = 22;\n");
    const edited = await workingTreeFingerprint(sub);
    expect(edited).not.toBe(before);
    await write("src/b.ts", "export const b = 333;\n"); // same status line: only the stat tells
    expect(await workingTreeFingerprint(sub)).not.toBe(edited);
  });

  it("null si no es git; un repo git sin commits sí tiene huella", async () => {
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-nogit-"));
    vi.stubEnv("GIT_CEILING_DIRECTORIES", path.dirname(other)); // the temp directory may be inside a git repo (a versioned home)
    try {
      expect(await workingTreeFingerprint(other)).toBeNull();
      execFileSync("git", ["init", "--quiet"], { cwd: other });
      expect(await workingTreeFingerprint(other)).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it("lee los paths de status -z: espacio inicial, renombres y espacios en el nombre", () => {
    expect(statusPaths(" M a.ts\0R  new name.ts\0old.ts\0?? dir/x.ts\0")).toEqual(["a.ts", "new name.ts", "dir/x.ts"]);
  });
});
