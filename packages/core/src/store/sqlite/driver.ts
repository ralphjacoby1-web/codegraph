/**
 * The ONLY file that imports a SQLite library.
 *
 * `SqlDriver` is the tiny subset of SQLite the store uses: run SQL, prepared statements, close.
 * Today it is implemented with `node-sqlite3-wasm` (SQLite compiled to WebAssembly, reading and
 * writing the database file through Node's `fs`): nothing native to compile, works on Node 20.
 *
 * When the project moves to Node >= 24.15, `node:sqlite` (built into Node, native speed, real OS
 * file locks) can replace it by rewriting just this file: the store above only sees `SqlDriver`.
 */
import fs from "node:fs";
import path from "node:path";
import sqlite from "node-sqlite3-wasm";

/** A value SQLite can store or return. */
export type SqlValue = number | bigint | string | Uint8Array | null;
/** Parameters for `?` placeholders. Booleans are stored as 0/1. */
export type SqlParams = readonly (SqlValue | boolean)[];
export type SqlRow = Record<string, SqlValue>;

/** A compiled statement, reusable with different parameters (much faster in loops). */
export interface SqlStatement {
  run(params?: SqlParams): void;
  all(params?: SqlParams): SqlRow[];
  get(params?: SqlParams): SqlRow | null;
  /** Frees the statement. WASM memory is not garbage-collected, so this is mandatory. */
  finalize(): void;
}

export interface SqlDriver {
  /** Runs one or more statements without results (DDL, PRAGMA, BEGIN/COMMIT…). */
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  all(sql: string, params?: SqlParams): SqlRow[];
  get(sql: string, params?: SqlParams): SqlRow | null;
  run(sql: string, params?: SqlParams): void;
  readonly inTransaction: boolean;
  close(): void;
}

// ---- stale lock recovery --------------------------------------------------------------------------
//
// node-sqlite3-wasm locks a database by creating a directory "<file>.lock" and removing it when done.
// If the process dies in the middle (crash, Ctrl+C, killed), that directory stays and every later
// open fails with "database is locked" forever. A native SQLite does not have this problem: the OS
// releases file locks when a process dies.
//
// To recover, every process that opens the database registers itself with an empty file
// "<file>.owners/<pid>", removed on close. On open, if "<file>.lock" exists and none of the
// registered owners is a live process, the lock is stale and is removed.
//
// Caveat: this VFS also makes SQLite skip the replay of a crashed transaction's journal, so the
// store never writes big transactions in place: see the "shadow copy" in store.ts.

/** True if a process with this PID exists. `kill(pid, 0)` checks without sending a signal. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else. ESRCH: no such process.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** PIDs registered as having this database open. */
function owners(file: string): string[] {
  const ownersDir = `${file}.owners`;
  return fs.existsSync(ownersDir) ? fs.readdirSync(ownersDir) : [];
}

/** True if another live process has this database open. */
export function hasLiveOwner(file: string): boolean {
  return owners(file).some((name) => Number(name) !== process.pid && isAlive(Number(name)));
}

/** Deletes a database file and everything next to it: journal, lock directory, owner registrations. */
export function removeDatabaseFiles(file: string): void {
  for (const p of [file, `${file}-journal`, `${file}.lock`, `${file}.owners`]) {
    fs.rmSync(p, { recursive: true, force: true });
  }
}

/** True for errors meaning the database file is damaged (or is not a database at all). */
export function isCorruptionError(err: unknown): boolean {
  return /malformed|not a database|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(err instanceof Error ? err.message : String(err));
}

/** Removes a lock left by dead processes (and their registrations). Never touches a live owner's lock. */
export function clearStaleLock(file: string): boolean {
  const lockDir = `${file}.lock`;
  if (!fs.existsSync(lockDir)) return false;
  const ownersDir = `${file}.owners`;
  if (hasLiveOwner(file)) return false;
  const registered = owners(file);
  for (const name of registered) if (Number(name) !== process.pid) fs.rmSync(path.join(ownersDir, name), { force: true });
  fs.rmSync(lockDir, { recursive: true, force: true });
  return true;
}

/** Opens (or creates) a database file. */
export function openDatabase(file: string, options: { readOnly?: boolean } = {}): SqlDriver {
  clearStaleLock(file);
  const ownerFile = path.join(`${file}.owners`, String(process.pid));
  fs.mkdirSync(path.dirname(ownerFile), { recursive: true });
  fs.writeFileSync(ownerFile, "");
  let db: InstanceType<typeof sqlite.Database>;
  try {
    db = new sqlite.Database(file, { readOnly: options.readOnly ?? false });
  } catch (err) {
    fs.rmSync(ownerFile, { force: true });
    throw err;
  }

  const values = (params?: SqlParams) => (params ? [...params] : undefined);
  return {
    exec: (sql) => db.exec(sql),
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        run: (params) => void statement.run(values(params)),
        all: (params) => statement.all(values(params)) as SqlRow[],
        get: (params) => statement.get(values(params)) as SqlRow | null,
        finalize: () => statement.finalize(),
      };
    },
    all: (sql, params) => db.all(sql, values(params)) as SqlRow[],
    get: (sql, params) => db.get(sql, values(params)) as SqlRow | null,
    run: (sql, params) => void db.run(sql, values(params)),
    get inTransaction() {
      return db.inTransaction;
    },
    close: () => {
      try {
        db.close();
      } finally {
        fs.rmSync(ownerFile, { force: true });
        try {
          fs.rmdirSync(path.dirname(ownerFile)); // only succeeds if no other process is registered
        } catch {
          // another owner is still registered: leave the directory
        }
      }
    },
  };
}
