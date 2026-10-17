/**
 * Step 2 of phase 4: resolve every raw reference against the symbols of the whole repo.
 *
 * Pure: takes the symbols and raw references of every file, returns one `ResolvedReference` per
 * raw reference (same order). Strategies, from most to least reliable (see `ResolutionStrategy`):
 * local → import → member → package → external → name (heuristic) → ambiguous/unresolved.
 *
 * It runs in two passes: first `import`, `extends` and `implements` references, which tell us the
 * class hierarchy (class → superclasses in the repo); then everything else, because `this.m()`
 * may need to look for `m` in a superclass.
 */
import type { CodeSymbol, FileSymbols, SymbolKind } from "../symbols/types.ts";
import { refRulesFor } from "./rules/index.ts";
import type { ModuleRules, ModuleTarget, RepoView } from "./rules/types.ts";
import { EMPTY_WORKSPACE, workspaceEntries, type Workspace } from "./workspace.ts";
import type {
  FileReferences,
  ImportBinding,
  RawReference,
  RefKind,
  ResolutionStrategy,
  ResolvedReference,
  UnresolvedReason,
} from "./types.ts";

/** Something a name can lead to while resolving. */
type Target =
  | { kind: "symbol"; symbol: CodeSymbol; others: CodeSymbol[] }
  | { kind: "module"; path: string }
  /** A group of files (Java package, Python namespace folder); `language` picks the module rules. */
  | { kind: "package"; name: string; language: string | null }
  | { kind: "external"; module: string }
  | { kind: "unresolved"; reason: UnresolvedReason; path: string | null };

/** What the reference wants, to pick among same-named candidates. */
type Want = { kind: RefKind; argCount: number | null };

/** Result of resolving a name: where it leads and how we got there. */
type Found = { target: Target; strategy: ResolutionStrategy };

const CLASS_LIKE: ReadonlySet<SymbolKind> = new Set(["class", "interface", "enum", "record"]);
const MEMBER_KINDS: ReadonlySet<SymbolKind> = new Set(["method", "constructor", "field"]);
const VALUE_KINDS: ReadonlySet<SymbolKind> = new Set(["variable", "constant", "field"]);
/** Symbol kinds that make sense for each reference kind (used to prefer among candidates). */
const COMPATIBLE: Readonly<Record<RefKind, ReadonlySet<SymbolKind> | null>> = {
  call: new Set(["function", "method", "constructor", "class", "record", "variable", "constant", "field"]),
  type: new Set(["class", "interface", "enum", "record", "type", "namespace"]),
  extends: new Set(["class", "interface", "record", "type"]),
  implements: new Set(["interface", "class", "type"]),
  import: null,
  use: null,
};
/** Re-export chains longer than this are cut (protects against cycles too). */
const MAX_DEPTH = 6;
const MAX_CANDIDATES = 10;

/**
 * Version of the resolution rules. BUMP IT when a change here or in the module rules changes what
 * references resolve to. The index stores it with each snapshot, and `indexRepo` re-resolves a
 * snapshot whose files did not change but whose resolution is from another version (without it,
 * the fast path would keep the old references until a `--rebuild`).
 * History: "1" phase 4 · "2" workspace packages by name.
 */
export const RESOLVER_VERSION = "2";

/** Inputs of the resolution that are not in the per-file extractions. */
export type ResolveReferencesOptions = {
  /** Packages of the repo importable by name (JS/TS monorepos). Default: none. */
  workspace?: Workspace;
};

/**
 * Resolves the raw references of every file against the symbols of every file.
 *
 * @param symbols one `FileSymbols` per file (from `extractSymbols`)
 * @param files   one `FileReferences` per file (from `extractReferences`), including unsupported
 *                files: they matter as import targets (e.g. a JSON file)
 * @param options what the extractions do not have (the workspace packages, read from package.json)
 */
export function resolveReferences(
  symbols: readonly FileSymbols[],
  files: readonly FileReferences[],
  options: ResolveReferencesOptions = {},
): ResolvedReference[] {
  return new Resolver(symbols, files, options.workspace ?? EMPTY_WORKSPACE).run();
}

class Resolver {
  // ---- repo index ------------------------------------------------------------------------------
  private readonly files = new Map<string, FileReferences>();
  private readonly symbolsById = new Map<string, CodeSymbol>();
  /** path → name → top-level symbols with that name. */
  private readonly topLevel = new Map<string, Map<string, CodeSymbol[]>>();
  /** containerId → name → members with that name. */
  private readonly members = new Map<string, Map<string, CodeSymbol[]>>();
  /** Java package → files. */
  private readonly packages = new Map<string, string[]>();
  /** Python full module name → files (shortest path first). */
  private readonly pythonModules = new Map<string, string[]>();
  private readonly directories = new Set<string>();
  /** name → exported methods with that name (for the heuristic). */
  private readonly callables = new Map<string, CodeSymbol[]>();
  /** class id → superclass ids in the repo (filled after pass 1). */
  private readonly supers = new Map<string, string[]>();
  /** class id → external module of a superclass (`class X extends React.Component`). */
  private readonly externalSupers = new Map<string, string>();
  private readonly view: RepoView;

  constructor(
    symbols: readonly FileSymbols[],
    files: readonly FileReferences[],
    private readonly workspace: Workspace,
  ) {
    for (const file of files) this.files.set(file.path, file);
    for (const file of symbols) {
      for (const s of file.symbols) {
        this.symbolsById.set(s.id, s);
        const index = s.containerId === null ? this.topLevel : this.members;
        const key = s.containerId ?? s.path;
        addTo(index, key, s.name, s);
        if (s.exported && s.kind === "method") addTo1(this.callables, s.name, s);
      }
    }
    for (const file of files) {
      if (file.namespace) addTo1(this.packages, file.namespace, file.path);
      let dir = dirname(file.path);
      while (dir !== "" && !this.directories.has(dir)) {
        this.directories.add(dir);
        dir = dirname(dir);
      }
    }
    this.indexPythonModules([...this.files.keys()]);
    this.view = {
      hasFile: (p) => this.files.has(p),
      hasDirectory: (p) => this.directories.has(p),
      packageFiles: (n) => this.packages.get(n),
      pythonModule: (n) => this.pythonModules.get(n),
      workspaceEntries: (spec) => workspaceEntries(this.workspace, spec),
    };
  }

  /**
   * Python module names: walk up from each .py file while the folder has an `__init__.py`.
   * `src/flask/json/tag.py` → "flask.json.tag" (src has no __init__.py, so it is a source root).
   */
  private indexPythonModules(paths: readonly string[]): void {
    const packageDirs = new Set(paths.filter((p) => p.endsWith("/__init__.py")).map(dirname));
    for (const p of paths) {
      if (!p.endsWith(".py")) continue;
      const current = p.endsWith("/__init__.py") ? dirname(p) : p.slice(0, -3);
      if (current === "") continue;
      const parts = [basename(current)];
      let dir = dirname(current);
      while (dir !== "" && packageDirs.has(dir)) {
        parts.unshift(basename(dir));
        dir = dirname(dir);
      }
      addTo1(this.pythonModules, parts.join("."), p);
    }
    for (const list of this.pythonModules.values()) list.sort((a, b) => a.length - b.length);
  }

  // ---- main ------------------------------------------------------------------------------------

  run(): ResolvedReference[] {
    const all: { ref: RawReference; file: FileReferences }[] = [];
    for (const file of this.files.values()) for (const ref of file.references) all.push({ ref, file });

    const results = new Map<RawReference, ResolvedReference>();
    const firstPass = (r: RawReference) => r.kind === "import" || r.kind === "extends" || r.kind === "implements";
    for (const { ref, file } of all) if (firstPass(ref)) results.set(ref, this.resolve(ref, file));
    this.buildHierarchy(results);
    for (const { ref, file } of all) if (!firstPass(ref)) results.set(ref, this.resolve(ref, file));
    return all.map(({ ref }) => results.get(ref) as ResolvedReference);
  }

  /** class → superclasses, from the `extends`/`implements` references resolved in pass 1. */
  private buildHierarchy(results: ReadonlyMap<RawReference, ResolvedReference>): void {
    for (const [ref, res] of results) {
      if ((ref.kind !== "extends" && ref.kind !== "implements") || !ref.fromSymbolId) continue;
      if (res.targetId) addTo1(this.supers, ref.fromSymbolId, res.targetId);
      else if (res.externalModule && ref.kind === "extends") this.externalSupers.set(ref.fromSymbolId, res.externalModule);
    }
  }

  private resolve(ref: RawReference, file: FileReferences): ResolvedReference {
    const want: Want = { kind: ref.kind, argCount: ref.argCount };
    const found = this.find(ref, file, want);
    return this.toResult(ref, file, found);
  }

  /** Dispatches on the receiver: none, this/super, a dotted path of names, or unknown. */
  private find(ref: RawReference, file: FileReferences, want: Want): Found {
    if (ref.kind === "import" && ref.binding !== null) {
      const b = file.imports[ref.binding];
      if (!b) return unresolved("no-binding");
      return this.viaImport(this.bindingTarget(b, file, 0, false));
    }
    const receiver = ref.receiver;
    if (!receiver) return this.resolveName(ref.name, ref, file, want);

    if (receiver.kind === "this" || receiver.kind === "super") {
      const owner = this.ownerClass(ref.fromSymbolId);
      if (!owner) return unresolved("no-enclosing-class");
      const starts = receiver.kind === "this" ? [owner] : this.superclassesOf(owner);
      for (const start of starts) {
        const m = this.member(start, ref.name, want, new Set());
        if (m) return { target: m, strategy: "member" };
      }
      const external = this.externalSuperOf(owner);
      if (external) return { target: { kind: "external", module: external }, strategy: "external" };
      return unresolved("member-not-found");
    }

    if (receiver.kind === "name") {
      const [head, ...rest] = receiver.path;
      if (!head) return unresolved("no-binding");
      const start = this.resolveName(head, ref, file, { kind: "use", argCount: null });
      let target = start.target;
      let lastObject: CodeSymbol | null = null;
      for (const seg of rest) {
        if (target.kind === "symbol") lastObject = target.symbol;
        target = this.step(target, seg, { kind: "use", argCount: null });
      }
      if (target.kind === "symbol") lastObject = target.symbol;
      const final = this.step(target, ref.name, want);
      // Calling a method on a variable (`app.get()` with `var app = express()`): we don't know its
      // type, so it is as good as an unknown receiver → heuristic.
      if (final.kind === "unresolved" && ref.kind === "call" && lastObject && VALUE_KINDS.has(lastObject.kind)) {
        return this.byName(ref.name, file);
      }
      const strategy: ResolutionStrategy =
        final.kind === "external" ? "external" : start.strategy === "local" ? "member" : start.strategy;
      return { target: final, strategy };
    }

    // Unknown receiver: only calls are emitted with one, and only the heuristic can help.
    return ref.kind === "call" ? this.byName(ref.name, file) : unresolved("unknown-receiver");
  }

  // ---- names -----------------------------------------------------------------------------------

  /**
   * A name without receiver, in order: (Java) members of the enclosing classes → symbol of the
   * same file → import → (Java) class of the same package → wildcard imports → builtin.
   */
  private resolveName(name: string, ref: RawReference, file: FileReferences, want: Want): Found {
    const modules = this.modulesOf(file);
    if (modules?.unqualifiedMembers) {
      for (const cls of this.enclosingClasses(ref.fromSymbolId)) {
        const m = this.member(cls, name, want, new Set());
        if (m) return { target: m, strategy: "member" };
      }
    }

    if (modules?.classBodyNames) {
      const owner = this.classBodyOwner(ref);
      const m = owner ? this.pick(this.members.get(owner.id)?.get(name), want) : null;
      if (m) return { target: m, strategy: "member" };
    }

    const local = this.pick(this.topLevel.get(file.path)?.get(name), want);
    if (local) return { target: local, strategy: "local" };

    const b = file.imports.find((imp) => imp.localName === name && !imp.wildcard);
    if (b) return this.viaImport(this.bindingTarget(b, file, 0, true));

    if (file.namespace) {
      const t = this.classInPackage(file.namespace, name, want);
      if (t) return { target: t, strategy: "package" };
    }

    let externalWildcard: string | null = null;
    for (const w of file.imports) {
      if (!w.wildcard || w.reexport) continue;
      const base = this.moduleTarget(w.module, file.path);
      if (base.kind === "external") {
        externalWildcard ??= base.module;
        continue;
      }
      const t = this.findExport(base, name, want, 0);
      if (t.kind === "symbol") return { target: t, strategy: "import" };
    }

    const rules = refRulesFor(file.language);
    if (rules?.builtins.has(name)) return { target: { kind: "external", module: "builtin" }, strategy: "external" };
    // Not in the repo, but a wildcard import from outside could provide it (`import java.util.*`).
    if (externalWildcard) return { target: { kind: "external", module: externalWildcard }, strategy: "external" };
    return unresolved("no-binding");
  }

  /** Strategy for something reached through an import. */
  private viaImport(target: Target): Found {
    if (target.kind === "external") return { target, strategy: "external" };
    if (target.kind === "unresolved" && target.path === null) return { target, strategy: "unresolved" };
    return { target, strategy: "import" };
  }

  /**
   * Heuristic for `obj.m()` with unknown `obj`: the single exported METHOD named `m` in the repo.
   * Only methods: a top-level function cannot be called as `obj.m()`. Never for names that are
   * standard-library methods (`get`, `push`, `append`…): those calls are most likely on a Map or a list.
   */
  private byName(name: string, file: FileReferences): Found {
    if (refRulesFor(file.language)?.genericMethods.has(name)) return unresolved("unknown-receiver");
    const candidates = this.callables.get(name) ?? [];
    const [only] = candidates;
    if (candidates.length === 1 && only) return { target: { kind: "symbol", symbol: only, others: [] }, strategy: "name" };
    if (candidates.length > 1) {
      return { target: { kind: "symbol", symbol: candidates[0] as CodeSymbol, others: candidates.slice(1) }, strategy: "ambiguous" };
    }
    return unresolved("unknown-receiver");
  }

  // ---- modules and exports ---------------------------------------------------------------------

  private modulesOf(file: FileReferences): ModuleRules | undefined {
    return refRulesFor(file.language)?.modules;
  }

  /** A module specifier as seen from `fromPath`, turned into a Target. */
  private moduleTarget(spec: string, fromPath: string): Target {
    const language = this.files.get(fromPath)?.language ?? null;
    const modules = refRulesFor(language)?.modules;
    if (!modules) return { kind: "unresolved", reason: "module-not-found", path: null };
    return this.fromModuleTarget(modules.resolveModule(spec, fromPath, this.view), language);
  }

  private fromModuleTarget(mt: ModuleTarget, language: string | null): Target {
    switch (mt.kind) {
      case "module":
        return { kind: "module", path: mt.path };
      case "package":
        return { kind: "package", name: mt.name, language };
      case "external":
        return { kind: "external", module: mt.module };
      case "unresolved":
        return { kind: "unresolved", reason: mt.reason, path: null };
      case "class": {
        // Java: `a.b.Outer.Inner` → class Outer of package a.b, then its member Inner.
        const [first, ...rest] = mt.path;
        let t: Target | null = first ? this.classInPackage(mt.package, first, null) : null;
        for (const seg of rest) t = t ? this.step(t, seg, { kind: "type", argCount: null }) : null;
        return t ?? { kind: "unresolved", reason: "export-not-found", path: null };
      }
    }
  }

  /**
   * Where an import binding leads: the module itself for namespace imports (`import * as ns`),
   * otherwise the exported name inside it.
   *
   * @param asHead true when resolving the head of a dotted path: Python's `import a.b` binds `a`,
   *               so `a.b.f()` starts from package `a`, not from `a.b`.
   */
  private bindingTarget(b: ImportBinding, file: FileReferences, depth: number, asHead: boolean): Target {
    let spec = b.module;
    if (asHead && b.importedName === null && b.localName && spec.startsWith(`${b.localName}.`)) spec = b.localName;
    const base = this.moduleTarget(spec, file.path);
    if (base.kind === "external" || base.kind === "unresolved" || b.importedName === null) return base;
    const t = this.findExport(base, b.importedName, null, depth);
    // CommonJS: `require("./x")` without a `module.exports = X` in x means the `exports` object,
    // i.e. the module itself, so `x.foo` must look for `exports.foo` in it.
    if (t.kind === "unresolved" && b.importedName === "default" && this.modulesOf(file)?.defaultExportMembers) {
      return base;
    }
    if (t.kind === "unresolved") {
      return { kind: "unresolved", reason: "export-not-found", path: base.kind === "module" ? base.path : null };
    }
    return t;
  }

  /** One step of a dotted path: a member of a symbol, an export of a module, a class of a package. */
  private step(target: Target, name: string, want: Want | null): Target {
    if (target.kind === "symbol") {
      const m = this.member(target.symbol, name, want, new Set());
      if (m) return m;
      const external = this.externalSuperOf(target.symbol);
      if (external) return { kind: "external", module: external };
      // CommonJS: `exports = module.exports = createApplication; exports.json = …` attaches `json`
      // to the exported function, so `express.json` is a top-level export of the same file.
      const commonJs = this.exportOfDefaultFunction(target.symbol, name, want);
      if (commonJs) return commonJs;
      // No path: the file is already known from the receiver; only `export-not-found` keeps one.
      return { kind: "unresolved", reason: "member-not-found", path: null };
    }
    return this.findExport(target, name, want, 0);
  }

  /**
   * If `symbol` is its file's CommonJS default export, what the file exports as `name`
   * (an `exports.name = …` function, or a re-export like `exports.Router = Router`).
   */
  private exportOfDefaultFunction(symbol: CodeSymbol, name: string, want: Want | null): Target | null {
    const file = this.files.get(symbol.path);
    if (!file || file.defaultExport !== symbol.name || !this.modulesOf(file)?.defaultExportMembers) return null;
    const t = this.findExport({ kind: "module", path: symbol.path }, name, want, 1);
    if (t.kind === "unresolved") return null;
    return t.kind === "symbol" && !t.symbol.exported ? null : t;
  }

  /**
   * Looks for `name` exported by a module (or package), following, in order: its top-level
   * symbols, its default export, re-exports (and Python imports), `export *`, submodules, and the
   * members of a CommonJS `module.exports` object.
   */
  private findExport(target: Target, name: string, want: Want | null, depth: number): Target {
    if (depth > MAX_DEPTH) return { kind: "unresolved", reason: "export-not-found", path: null };
    if (target.kind === "external" || target.kind === "unresolved") return target;
    if (target.kind === "symbol") return this.step(target, name, want);

    if (target.kind === "package") {
      const cls = this.classInPackage(target.name, name, want);
      if (cls) return cls;
      const sub = this.submodule(target, name);
      return sub ?? { kind: "unresolved", reason: "export-not-found", path: null };
    }

    const path = target.path;
    const file = this.files.get(path);
    const notFound: Target = { kind: "unresolved", reason: "export-not-found", path };
    if (!file) return notFound;
    const modules = this.modulesOf(file);

    const top = this.pick(this.topLevel.get(path)?.get(name), want);
    if (top) return top;

    if (name === "default") {
      const def = file.defaultExport;
      const symbol = def ? this.pick(this.topLevel.get(path)?.get(def), want) : null;
      if (symbol) return symbol;
    }

    // Re-exports: `export { x } from`, `module.exports = require(…)` (as "default"), Python imports.
    for (const b of file.imports) {
      if (b.localName !== name || !(b.reexport || modules?.importsAreExports)) continue;
      const t = this.bindingTarget(b, file, depth + 1, false);
      if (t.kind !== "unresolved") return t;
    }
    // `export *` never re-exports the default; neither do submodules or CommonJS members.
    if (name === "default") return notFound;
    for (const b of file.imports) {
      if (!b.wildcard || !(b.reexport || modules?.importsAreExports)) continue;
      const t = this.findExport(this.moduleTarget(b.module, path), name, want, depth + 1);
      if (t.kind === "symbol") return t;
    }

    const sub = this.submodule(target, name);
    if (sub) return sub;

    if (modules?.defaultExportMembers && file.defaultExport) {
      const def = this.pick(this.topLevel.get(path)?.get(file.defaultExport), null);
      const m = def?.kind === "symbol" ? this.member(def.symbol, name, want, new Set()) : null;
      if (m) return m;
    }
    return notFound;
  }

  /** Child module of a module or package (Python `pkg.sub`, Java subpackage), using that language's rules. */
  private submodule(target: Target, name: string): Target | null {
    let language: string | null;
    let mt: ModuleTarget;
    if (target.kind === "module") {
      language = this.files.get(target.path)?.language ?? null;
      mt = { kind: "module", path: target.path };
    } else if (target.kind === "package") {
      language = target.language;
      mt = { kind: "package", name: target.name };
    } else {
      return null;
    }
    const sub = refRulesFor(language)?.modules.submodule?.(mt, name, this.view);
    return sub ? this.fromModuleTarget(sub, language) : null;
  }

  /** Java: a top-level class named `name` in any file of package `pkg`. */
  private classInPackage(pkg: string, name: string, want: Want | null): Target | null {
    const candidates = (this.packages.get(pkg) ?? []).flatMap((p) => this.topLevel.get(p)?.get(name) ?? []);
    return this.pick(candidates, want);
  }

  // ---- classes and members ---------------------------------------------------------------------

  /** A member named `name` of `owner`, or of its superclasses (depth-first, cycle-safe). */
  private member(owner: CodeSymbol, name: string, want: Want | null, visited: Set<string>): Target | null {
    if (visited.has(owner.id)) return null;
    visited.add(owner.id);
    const own = this.pick(this.members.get(owner.id)?.get(name), want);
    if (own) return own;
    for (const superId of this.supers.get(owner.id) ?? []) {
      const sup = this.symbolsById.get(superId);
      const found = sup ? this.member(sup, name, want, visited) : null;
      if (found) return found;
    }
    return null;
  }

  private superclassesOf(owner: CodeSymbol): CodeSymbol[] {
    return (this.supers.get(owner.id) ?? []).flatMap((id) => this.symbolsById.get(id) ?? []);
  }

  /** External module of the nearest superclass outside the repo, walking up the repo hierarchy. */
  private externalSuperOf(owner: CodeSymbol, visited = new Set<string>()): string | null {
    if (visited.has(owner.id)) return null;
    visited.add(owner.id);
    const direct = this.externalSupers.get(owner.id);
    if (direct) return direct;
    for (const sup of this.superclassesOf(owner)) {
      const found = this.externalSuperOf(sup, visited);
      if (found) return found;
    }
    return null;
  }

  /**
   * The class `this` refers to: for a method/constructor/field, its container (even a plain
   * function, for the CommonJS `View.prototype.m = …` style); otherwise the nearest class-like
   * ancestor.
   */
  private ownerClass(fromId: string | null): CodeSymbol | null {
    let s = fromId ? this.symbolsById.get(fromId) : undefined;
    while (s) {
      if (CLASS_LIKE.has(s.kind)) return s;
      if (MEMBER_KINDS.has(s.kind) && s.containerId) return this.symbolsById.get(s.containerId) ?? null;
      // A CommonJS "constructor function" with prototype methods (`function View() { this.x }`).
      if (s.kind === "function" && this.members.has(s.id)) return s;
      s = s.containerId ? this.symbolsById.get(s.containerId) : undefined;
    }
    return null;
  }

  /**
   * The class whose BODY contains the reference (not a method body): the reference is in a class
   * attribute, or in a method's header before its name (its decorators). Null otherwise.
   */
  private classBodyOwner(ref: RawReference): CodeSymbol | null {
    const from = ref.fromSymbolId ? this.symbolsById.get(ref.fromSymbolId) : undefined;
    const container = from?.containerId ? this.symbolsById.get(from.containerId) : undefined;
    if (!from || !container || !CLASS_LIKE.has(container.kind)) return null;
    const inHeader = ref.range.startIndex < from.nameRange.startIndex;
    return from.kind === "field" || inHeader ? container : null;
  }

  /** Every class-like ancestor of a symbol, innermost first (Java inner classes see outer members). */
  private enclosingClasses(fromId: string | null): CodeSymbol[] {
    const out: CodeSymbol[] = [];
    let s = fromId ? this.symbolsById.get(fromId) : undefined;
    while (s) {
      if (CLASS_LIKE.has(s.kind)) out.push(s);
      s = s.containerId ? this.symbolsById.get(s.containerId) : undefined;
    }
    return out;
  }

  // ---- choosing among candidates ----------------------------------------------------------------

  /**
   * Picks one of several same-named symbols:
   * 1. prefer kinds compatible with the reference (a call wants something callable…);
   * 2. for calls, prefer Java overloads with the right number of parameters;
   * 3. if several remain, take the first (in Python, the last: a redefinition wins at runtime)
   *    and keep the rest as `others`.
   */
  private pick(candidates: readonly CodeSymbol[] | undefined, want: Want | null): Target | null {
    if (!candidates || candidates.length === 0) return null;
    let list = [...candidates];
    const compatible = want ? COMPATIBLE[want.kind] : null;
    if (compatible) {
      const filtered = list.filter((s) => compatible.has(s.kind));
      if (filtered.length > 0) list = filtered;
    }
    if (want?.argCount !== null && want?.argCount !== undefined && list.length > 1) {
      const count = want.argCount;
      const byArity = list.filter((s) => arityMatches(s, count));
      if (byArity.length > 0) list = byArity;
    }
    const chosen = list[0]?.language === "python" ? list[list.length - 1] : list[0];
    if (!chosen) return null;
    return { kind: "symbol", symbol: chosen, others: list.filter((s) => s !== chosen) };
  }

  // ---- output ----------------------------------------------------------------------------------

  private toResult(ref: RawReference, file: FileReferences, found: Found): ResolvedReference {
    const { target, strategy } = found;
    const base: ResolvedReference = {
      fromSymbolId: ref.fromSymbolId,
      path: ref.path,
      language: file.language ?? "",
      range: ref.range,
      name: ref.name,
      kind: ref.kind,
      receiver: ref.receiver ? ref.receiver.text : null,
      targetId: null,
      targetPath: null,
      strategy,
      externalModule: null,
      candidates: [],
      reason: null,
    };
    switch (target.kind) {
      case "symbol": {
        const ambiguous = strategy === "ambiguous";
        const all = [target.symbol, ...target.others].slice(0, MAX_CANDIDATES).map((s) => s.id);
        return {
          ...base,
          targetId: ambiguous ? null : target.symbol.id,
          targetPath: ambiguous ? null : target.symbol.path,
          candidates: ambiguous ? all : target.others.slice(0, MAX_CANDIDATES).map((s) => s.id),
        };
      }
      case "module":
        return { ...base, targetPath: target.path };
      case "package":
        return base;
      case "external":
        return { ...base, strategy: "external", externalModule: target.module };
      case "unresolved":
        return {
          ...base,
          strategy: target.path ? strategy : "unresolved",
          targetPath: target.path,
          reason: target.reason,
        };
    }
  }
}

// ---- helpers ------------------------------------------------------------------------------------

function unresolved(reason: UnresolvedReason): Found {
  return { target: { kind: "unresolved", reason, path: null }, strategy: "unresolved" };
}

/** Number of parameters encoded in a Java id ("…#App.run(int,String):method"), or null. */
function arityMatches(s: CodeSymbol, count: number): boolean {
  const params = /\(([^)]*)\)(?=:|~)/.exec(s.id)?.[1];
  if (params === undefined) return true; // not a Java method: no arity information
  const list = params === "" || params === "compact" ? [] : params.split(",");
  const varargs = list[list.length - 1]?.endsWith("...") ?? false;
  return varargs ? count >= list.length - 1 : count === list.length;
}

function addTo(index: Map<string, Map<string, CodeSymbol[]>>, key: string, name: string, s: CodeSymbol): void {
  let byName = index.get(key);
  if (!byName) index.set(key, (byName = new Map()));
  addTo1(byName, name, s);
}

function addTo1<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
}

function basename(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}
