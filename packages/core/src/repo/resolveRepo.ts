import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type ResolvedRepo = {
  /** Path absoluto local donde está el repo (el original o el clon en caché). */
  path: string;
  /** Commit de HEAD, o null si el directorio no es un repo git. */
  commit: string | null;
  /** URL original si vino de un remoto. */
  url: string | null;
  /** true si se reutilizó un clon existente en caché. */
  fromCache: boolean;
};

export type ResolveOptions = {
  /** Dónde se guardan los clones. Default: ~/.codegraph/repos */
  cacheDir?: string;
  /** Borra el clon en caché y vuelve a clonar. */
  refresh?: boolean;
};

const URL_PATTERN = /^(https?|ssh|git|file):\/\//i;
// Forma "scp" de git: git@github.com:owner/repo.git
const SCP_PATTERN = /^[\w.-]+@([\w.-]+):(.+)$/;

export function isRemoteUrl(input: string): boolean {
  return URL_PATTERN.test(input) || SCP_PATTERN.test(input);
}

/**
 * Ruta relativa dentro del caché para una URL: <host>/<owner>/<repo>.
 * Solo deja caracteres seguros, así una URL rara no puede escaparse del caché.
 */
export function cacheKeyForUrl(url: string): string {
  let host: string;
  let pathname: string;
  const scp = SCP_PATTERN.exec(url);
  if (scp && !URL_PATTERN.test(url)) {
    host = scp[1] ?? "";
    pathname = scp[2] ?? "";
  } else {
    const parsed = new URL(url);
    host = parsed.hostname;
    pathname = parsed.pathname;
  }
  const segments = [host, ...pathname.replace(/\.git\/?$/, "").split("/")]
    .map((s) => s.replace(/[^\w.-]/g, "_"))
    .filter((s) => s !== "" && s !== "." && s !== "..");
  if (segments.length < 2) throw new Error(`URL de repo no reconocida: ${url}`);
  return segments.join("/");
}

async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    // Sin prompts de credenciales: un repo privado falla en vez de colgarse.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

async function headCommit(dir: string): Promise<string | null> {
  try {
    return await git(["rev-parse", "HEAD"], dir);
  } catch {
    return null;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Convierte la entrada del usuario (path local o URL de git) en un directorio local.
 * Las URLs se clonan con --depth 1 en un caché y se reutilizan en las siguientes llamadas.
 */
export async function resolveRepo(input: string, options: ResolveOptions = {}): Promise<ResolvedRepo> {
  if (!isRemoteUrl(input)) {
    const local = path.resolve(input);
    if (!(await fs.stat(local)).isDirectory()) throw new Error(`No es un directorio: ${local}`);
    return { path: local, commit: await headCommit(local), url: null, fromCache: false };
  }

  const cacheDir = options.cacheDir ?? path.join(os.homedir(), ".codegraph", "repos");
  const target = path.join(cacheDir, ...cacheKeyForUrl(input).split("/"));

  if (options.refresh) await fs.rm(target, { recursive: true, force: true });

  if (await exists(target)) {
    return { path: target, commit: await headCommit(target), url: input, fromCache: true };
  }

  // Se clona en un dir temporal y después se renombra: si el clone falla a mitad,
  // no queda un clon roto que la próxima llamada tome como válido.
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    // "--" evita que una URL que empiece con "-" se interprete como flag de git.
    await git(["clone", "--depth", "1", "--quiet", "--", input, tmp]);
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true });
    const detail = err instanceof Error && "stderr" in err ? String(err.stderr).trim() : String(err);
    throw new Error(`No se pudo clonar ${input}: ${detail}`);
  }
  return { path: target, commit: await headCommit(target), url: input, fromCache: false };
}
