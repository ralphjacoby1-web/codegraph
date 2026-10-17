/**
 * Workspace packages (JS/TS monorepos): packages of the repo that other packages import BY NAME.
 *
 * In a monorepo, `packages/cli` does `import { indexRepo } from "@codegraph/core"`. To Node that is
 * a bare specifier, so without this module the resolver sends it to `external` — and the whole
 * public API of `core` falls out of the graph, the ranking and the map. A package manager makes it
 * work by linking `node_modules/@codegraph/core` to `packages/core`; here we do the same mapping
 * from the manifests:
 *
 * 1. Which directories are workspace packages: the globs of `pnpm-workspace.yaml` (`packages:`)
 *    and of the root `package.json` (`workspaces`, npm/yarn: a list or `{ packages: [...] }`).
 *    Only a `package.json` inside one of those directories counts: a `package.json` that is test
 *    data (a fixture) is not a package anyone can import. The root package counts only if it has
 *    `exports` (Node only lets a package import itself by name in that case).
 * 2. Which file a specifier leads to (`entryCandidates`): with `exports`, the matching subpath
 *    (exact or `./x/*` pattern) and its conditions; without it, `source`/`main`/`module`/`types`
 *    for the package itself and the plain path for a subpath. The caller (the JS module rules)
 *    tries the candidates in order with its usual extension probing and takes the first that is a
 *    file of the repo — so a `./dist/index.js` that is not committed is simply skipped.
 *
 * Detection is pure over file contents (`workspaceFromManifests`); `readWorkspace` reads them from
 * disk. Out of scope: lerna/rush/nx configs, tsconfig `paths` aliases.
 */
import fs from "node:fs/promises";
import path from "node:path";

/** A package of the workspace. */
export type WorkspacePackage = {
  /** `name` of its package.json ("@codegraph/core"). */
  name: string;
  /** Directory of its package.json, repo-relative with "/" ("" for the repo root). */
  dir: string;
  /** The `exports` field as written (string, array, subpath map or conditions), or null. */
  exports: unknown;
  /** Entry fields used when there is no `exports`, in this order: source, main, module, types, typings. */
  entries: string[];
};

export type Workspace = {
  /** Sorted by directory; names are unique (on a duplicate name, the first directory wins). */
  packages: WorkspacePackage[];
  /** The workspace globs found (for debugging and the CLI). */
  patterns: string[];
};

export const EMPTY_WORKSPACE: Workspace = { packages: [], patterns: [] };

/** Entry fields of package.json tried when there is no `exports`. */
const ENTRY_FIELDS = ["source", "main", "module", "types", "typings"] as const;

// ---- detection ----------------------------------------------------------------------------------

/**
 * The `packages` list of a pnpm-workspace.yaml. Not a YAML parser: it reads only that key, as a
 * block list (`- "packages/*"`) or a flow list (`["a/*", "b/*"]`), with comments and quotes.
 */
export function parsePnpmWorkspace(text: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(raw)) continue; // blank or comment line: does not end the list
    const line = raw.replace(/\s+#.*$/, "");
    // List items may be indented or not (`- a` right under `packages:` is valid YAML).
    const item = inPackages ? /^\s*-\s*(.+)$/.exec(line) : null;
    if (item?.[1]) {
      out.push(unquote(item[1]));
      continue;
    }
    if (/^\S/.test(line)) {
      // A top-level key: `packages:` starts the list, any other key ends it.
      const key = /^packages\s*:\s*(.*)$/.exec(line);
      inPackages = key !== null;
      const inline = key?.[1]?.trim() ?? "";
      if (inline.startsWith("[")) {
        out.push(...inline.replace(/^\[|\]$/g, "").split(",").map(unquote).filter((s) => s !== ""));
        inPackages = false;
      }
    }
  }
  return out;
}

function unquote(value: string): string {
  return value.trim().replace(/^(["'])(.*)\1$/, "$2");
}

/** The `workspaces` globs of a root package.json (npm/yarn): a list, or `{ packages: [...] }`. */
export function packageJsonWorkspaces(manifest: unknown): string[] {
  const field = isObject(manifest) ? manifest.workspaces : undefined;
  const list = Array.isArray(field) ? field : isObject(field) && Array.isArray(field.packages) ? field.packages : [];
  return list.filter((p): p is string => typeof p === "string");
}

/**
 * A workspace glob as a regular expression over directories: `*` is one path segment, `**` any
 * number of them, `?` one character. "./packages/*" and "packages/*\/" mean "packages/*".
 */
export function globToRegExp(glob: string): RegExp {
  const parts = glob.replace(/^(\.\/)+/, "").replace(/\/+$/, "").split("/");
  let source = "";
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    if (part === "**") {
      source += last ? ".*" : "(?:[^/]+/)*";
      return;
    }
    source += part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
    if (!last) source += "/";
  });
  return new RegExp(`^${source}$`);
}

/** True if a directory matches some positive glob and no negated one (`!**\/test/**`). */
export function matchesWorkspace(dir: string, patterns: readonly string[]): boolean {
  const include = patterns.filter((p) => !p.startsWith("!")).map(globToRegExp);
  const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => globToRegExp(p.slice(1)));
  return include.some((r) => r.test(dir)) && !exclude.some((r) => r.test(dir));
}

/** The package described by a package.json, or null if it has no usable `name`. */
export function packageFromManifest(dir: string, manifest: unknown): WorkspacePackage | null {
  if (!isObject(manifest) || typeof manifest.name !== "string" || manifest.name === "") return null;
  const entries = ENTRY_FIELDS.map((f) => manifest[f]).filter((v): v is string => typeof v === "string" && v !== "");
  return { name: manifest.name, dir, exports: manifest.exports ?? null, entries };
}

/**
 * The workspace of a repo, from the contents of its manifests (pure).
 *
 * @param paths     every file path of the repo (to find the package.json files)
 * @param manifests path → parsed JSON of each package.json that was read (missing = unreadable)
 * @param pnpmYaml  text of the root pnpm-workspace.yaml, or null
 */
export function workspaceFromManifests(
  paths: readonly string[],
  manifests: ReadonlyMap<string, unknown>,
  pnpmYaml: string | null,
): Workspace {
  const root = manifests.get("package.json");
  const patterns = [...(pnpmYaml === null ? [] : parsePnpmWorkspace(pnpmYaml)), ...packageJsonWorkspaces(root)];
  const packages: WorkspacePackage[] = [];
  const names = new Set<string>();
  for (const dir of workspaceDirs(paths, patterns)) {
    const pkg = packageFromManifest(dir, manifests.get(dir === "" ? "package.json" : `${dir}/package.json`));
    // The root only by self-reference (Node requires `exports` for that).
    if (!pkg || (dir === "" && pkg.exports === null) || names.has(pkg.name)) continue;
    names.add(pkg.name);
    packages.push(pkg);
  }
  return { packages, patterns };
}

/** Directories (sorted, root first) whose package.json could be a workspace package. */
function workspaceDirs(paths: readonly string[], patterns: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const p of paths) {
    if (p === "package.json") dirs.push("");
    else if (p.endsWith("/package.json")) {
      const dir = p.slice(0, -"/package.json".length);
      if (matchesWorkspace(dir, patterns)) dirs.push(dir);
    }
  }
  return dirs.sort();
}

/**
 * Reads the workspace of a repo from disk: the root pnpm-workspace.yaml and package.json, and the
 * package.json of every directory that matches the workspace globs. Unreadable or invalid JSON
 * files are skipped (they cannot be imported by name either).
 */
export async function readWorkspace(repoPath: string, paths: readonly string[]): Promise<Workspace> {
  const present = new Set(paths);
  const read = async (rel: string) =>
    present.has(rel) ? fs.readFile(path.join(repoPath, ...rel.split("/")), "utf8").catch(() => null) : null;
  const parse = (text: string | null): unknown => {
    try {
      return text === null ? undefined : JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const pnpmYaml = await read("pnpm-workspace.yaml");
  const root = parse(await read("package.json"));
  const patterns = [...(pnpmYaml === null ? [] : parsePnpmWorkspace(pnpmYaml)), ...packageJsonWorkspaces(root)];
  const manifests = new Map<string, unknown>([["package.json", root]]);
  for (const dir of workspaceDirs(paths, patterns)) {
    if (dir !== "") manifests.set(`${dir}/package.json`, parse(await read(`${dir}/package.json`)));
  }
  return workspaceFromManifests(paths, manifests, pnpmYaml);
}

// ---- resolution ---------------------------------------------------------------------------------

/**
 * The workspace package a bare specifier names ("@scope/pkg" or "@scope/pkg/sub/path"), and the
 * subpath inside it ("." or "./sub/path"); null if it is not a workspace package. "@mono/library"
 * does not match the package "@mono/lib".
 */
export function workspacePackageOf(workspace: Workspace, spec: string): { pkg: WorkspacePackage; subpath: string } | null {
  let best: WorkspacePackage | null = null;
  for (const pkg of workspace.packages) {
    if ((spec === pkg.name || spec.startsWith(`${pkg.name}/`)) && (!best || pkg.name.length > best.name.length)) best = pkg;
  }
  if (!best) return null;
  return { pkg: best, subpath: spec === best.name ? "." : `./${spec.slice(best.name.length + 1)}` };
}

/**
 * Repo paths a specifier of a workspace package may lead to, best first, before extension probing
 * ("packages/core/src/index.ts", "packages/lib/src/util"…). Null if the specifier does not name a
 * workspace package; an empty list if it does but nothing matches (e.g. a subpath that `exports`
 * does not export).
 */
export function workspaceEntries(workspace: Workspace, spec: string): string[] | null {
  const match = workspacePackageOf(workspace, spec);
  if (!match) return null;
  const { pkg, subpath } = match;
  const targets = pkg.exports !== null ? exportTargets(pkg.exports, subpath) : subpath === "." ? [...pkg.entries, "./index"] : [subpath];
  const out: string[] = [];
  for (const target of targets) {
    const joined = path.posix.normalize(path.posix.join(pkg.dir, target)).replace(/\/+$/, "");
    if (joined === "." || joined.startsWith("..")) continue; // outside the repo: not a file we can index
    if (!out.includes(joined)) out.push(joined);
  }
  return out;
}

/**
 * Targets of `exports` for a subpath, following Node's shapes:
 * - a string, an array, or an object of conditions (keys without ".") stand for the "." entry;
 * - otherwise keys are subpaths: an exact key first, else the pattern key with "*" whose prefix
 *   matches longest (`"./feature/*": "./src/features/*.ts"`), with "*" replaced in the targets.
 * Conditions are all kept, in the order written: which one applies depends on the runtime, and
 * for reading the code we just want the first target that exists in the repo.
 */
function exportTargets(exports: unknown, subpath: string): string[] {
  const isSubpathMap = isObject(exports) && Object.keys(exports).some((k) => k.startsWith("."));
  if (!isSubpathMap) return subpath === "." ? flattenTargets(exports) : [];
  const map = exports as Record<string, unknown>;
  if (subpath in map) return flattenTargets(map[subpath]);
  let best: { key: string; star: string } | null = null;
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const [prefix, suffix] = [key.slice(0, star), key.slice(star + 1)];
    if (subpath.length >= prefix.length + suffix.length && subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
      if (!best || prefix.length > best.key.indexOf("*")) best = { key, star: subpath.slice(prefix.length, subpath.length - suffix.length) };
    }
  }
  if (!best) return [];
  const replacement = best.star;
  return flattenTargets(map[best.key]).map((t) => t.split("*").join(replacement));
}

/** Every relative target ("./…") of an exports value, depth first, in the order written. `null` blocks. */
function flattenTargets(value: unknown): string[] {
  if (typeof value === "string") return value.startsWith("./") ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(flattenTargets);
  if (isObject(value)) return Object.values(value).flatMap(flattenTargets);
  return [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
