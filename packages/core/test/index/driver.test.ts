import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearStaleLock, openDatabase } from "../../src/store/sqlite/driver.ts";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-driver-"));
  file = path.join(dir, "test.db");
  const db = openDatabase(file);
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('committed');");
  db.close();
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe("driver: locks huérfanos de procesos que murieron", () => {
  it("un proceso que muere con la base abierta deja un lock que se limpia solo", () => {
    // A child process opens the database, starts a transaction, writes, and dies without COMMIT.
    const script = `
      const { Database } = require("node-sqlite3-wasm");
      const db = new Database(${JSON.stringify(file)});
      db.exec("BEGIN");
      for (let i = 0; i < 1000; i++) db.run("INSERT INTO t (v) VALUES ('uncommitted')");
      process.exit(1);
    `;
    try {
      execFileSync(process.execPath, ["-e", script], { cwd: path.resolve(__dirname, "../.."), stdio: "ignore" });
    } catch {
      // exit code 1 is expected
    }
    expect(fs.existsSync(`${file}.lock`)).toBe(true); // the dead process left its lock behind

    const db = openDatabase(file); // must not fail with "database is locked"
    try {
      expect(db.all("SELECT v FROM t")).toEqual([{ v: "committed" }]);
    } finally {
      db.close();
    }
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  it("no toca el lock de un proceso que sigue vivo", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      fs.mkdirSync(`${file}.lock`);
      fs.mkdirSync(`${file}.owners`, { recursive: true });
      fs.writeFileSync(path.join(`${file}.owners`, String(child.pid)), "");
      expect(clearStaleLock(file)).toBe(false);
      expect(fs.existsSync(`${file}.lock`)).toBe(true);
    } finally {
      child.kill();
    }
  });
});
