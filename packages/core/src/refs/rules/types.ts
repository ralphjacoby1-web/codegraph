/**
 * The shape of a per-language reference table.
 *
 * Same idea as `symbols/rules`: ONE generic extractor (`refs/extract.ts`) and ONE generic resolver
 * (`refs/resolve.ts`), driven by a table per language. Most of the table is plain data (which node
 * types are calls, types, member accesses, scopes…). Imports and module resolution are small
 * functions, because each language's import syntax and module system really are different.
 */
import type { SyntaxNode } from "../../parsing/types.ts";
import type { ImportBinding, RefKind } from "../types.ts";

/**
 * How to find the names a pattern declares (`{ a, b: c }`, `(x, y)`, `int... rest`):
 * - "name": this node IS a declared name (an identifier);
 * - "children": look into every child;
 * - { fields }: look into these fields only ("" = children that have no field);
 * - { nameChildren }: direct children of these types are declared names (Java `type_parameter`).
 */
export type PatternSpec =
  | "name"
  | "children"
  | { fields: readonly string[] }
  | { nameChildren: readonly string[] };

/** Local scopes: what shadows global names inside a function. */
export type ScopeRules = {
  /** Node types that open a scope: functions, lambdas, comprehensions, generic classes (type params). */
  nodes: readonly string[];
  /** Fields of a scope node that declare names: parameters and type parameters. */
  parameterFields: readonly string[];
  /** Scope nodes whose own `name` is visible inside them (JS named function expressions). */
  selfNamed?: readonly string[];
  /** Statements that declare locals → fields holding the declared pattern. */
  declarations: Readonly<Record<string, readonly string[]>>;
  /** How to read declared names out of a pattern (see PatternSpec). */
  patterns: Readonly<Record<string, PatternSpec>>;
};

/** How `this`/`super` are written in the language. */
export type ReceiverRules = {
  /** Node types meaning "this" (`this`). */
  thisNodes: readonly string[];
  /** Identifiers meaning "this" (Python's conventional `self` / `cls`). */
  thisIdentifiers: readonly string[];
  /** Node types meaning "super" (`super`). */
  superNodes: readonly string[];
  /** Calls meaning "super" (Python's `super()`). */
  superCalls: readonly string[];
};

/** Language-side module resolution, used by the resolver. */
export type ModuleRules = {
  /**
   * Turns a module specifier, as seen from `fromPath`, into something the resolver understands.
   * See `ModuleTarget`.
   */
  resolveModule(spec: string, fromPath: string, repo: RepoView): ModuleTarget;
  /** Child module of a module/package (Python `pkg.sub`, Java `a.b` → `a.b.c`); null if none. */
  submodule?(target: ModuleTarget, name: string, repo: RepoView): ModuleTarget | null;
  /** Python: a module's own imports are importable from it (`from pkg import x` via `__init__.py`). */
  importsAreExports: boolean;
  /** CommonJS: `require("./x").foo` may be a member of the object assigned to `module.exports`. */
  defaultExportMembers: boolean;
  /** Java: unqualified names inside a class see the class's members (and inherited ones). */
  unqualifiedMembers: boolean;
  /**
   * Python: code in the class BODY (decorators, class attributes) sees the names defined earlier
   * in that body (`@debug.setter` refers to the property `debug` above), but method bodies do not.
   */
  classBodyNames?: boolean;
};

/** Where a module specifier leads. */
export type ModuleTarget =
  /** A file of the repo. */
  | { kind: "module"; path: string }
  /** A group of files: a Java package, or a Python namespace package (directory without __init__.py). */
  | { kind: "package"; name: string }
  /** Java static imports / nested classes: the module turned out to be a class. */
  | { kind: "class"; package: string; path: string[] }
  /** Outside the repo: third-party or standard library. */
  | { kind: "external"; module: string }
  /** Not found; `reason` says why. */
  | { kind: "unresolved"; reason: "module-not-found" | "alias" };

/** The minimal read-only view of the repo that module rules need. */
export type RepoView = {
  /** True if the repo has a file at this path. */
  hasFile(path: string): boolean;
  /** True if some file of the repo lives under this directory. */
  hasDirectory(path: string): boolean;
  /** Files declaring this namespace (Java package), or undefined. */
  packageFiles(name: string): readonly string[] | undefined;
  /**
   * Python: files whose full module name is this ("pkg.mod" → "src/pkg/mod.py"), shortest path
   * first. A file's module name comes from walking up its folders while they have an `__init__.py`.
   */
  pythonModule(name: string): readonly string[] | undefined;
  /**
   * JS/TS: if a bare specifier names a package of the repo's workspace ("@scope/pkg/sub"), the repo
   * paths it may lead to, best first and before extension probing (see `refs/workspace.ts`);
   * null if it does not name one (then it is external).
   */
  workspaceEntries(spec: string): readonly string[] | null;
};

/** The complete reference table for one language. */
export type ReferenceRules = {
  // ---- what counts as a reference ------------------------------------------------------------
  /** Leaf node types that may be a reference by themselves (`identifier`, `type_identifier`…). */
  identifiers: readonly string[];
  /** Of those, the ones that are always types (`type_identifier`). */
  typeIdentifiers: readonly string[];
  /** Call node → field holding the callee (`call_expression` → "function"). */
  calls: Readonly<Record<string, string>>;
  /** Call node that is also a member access (Java `method_invocation`) → its object/name fields. */
  memberCalls?: Readonly<Record<string, { object: string; name: string }>>;
  /** Instantiation node → field holding the type (`new_expression` → "constructor"). Reported as `type`. */
  instantiations: Readonly<Record<string, string>>;
  /** Member access node → its object/property fields (`member_expression`, `attribute`…). */
  members: Readonly<Record<string, { object: string; property: string }>>;
  /** Node types whose text is a dotted name used as a type (`ns.Type`, `java.util.List`). */
  dottedTypes: readonly string[];
  /** Field holding the argument list of calls, to count arguments. */
  argumentsField: string;
  /** Inside these nodes, plain names get this kind (`type_annotation` → type, `extends_clause` → extends…). */
  contexts: Readonly<Record<string, RefKind>>;
  /** Same, keyed by parent type and field (Python `class_definition.superclasses` → extends). */
  contextFields?: Readonly<Record<string, Readonly<Record<string, RefKind>>>>;
  /** Fields that are never references (`keyword_argument.name`, `export_specifier.alias`…). */
  ignoredFields: Readonly<Record<string, readonly string[]>>;
  /** Node types whose whole subtree is ignored (`global_statement`, `package_declaration`…). */
  ignoredNodes: readonly string[];
  /**
   * Node → field that is a write target (`assignment.left`). A member access there
   * (`self.x = 1`, `exports.y = …`) is a definition or an assignment, not a use.
   */
  writeTargets: Readonly<Record<string, string>>;
  /** Extra per-language check for identifiers that are not references (JSX intrinsic tags like `div`). */
  isIgnoredIdentifier?(node: SyntaxNode, parent: SyntaxNode | undefined, source: string): boolean;
  receivers: ReceiverRules;
  scopes: ScopeRules;
  /** Language builtins and globals (`console`, `print`, `String`…): resolved as external "builtin". */
  builtins: ReadonlySet<string>;
  /**
   * Method names of the standard library's collections/strings/promises (`get`, `push`, `map`,
   * `append`…). `obj.get()` with an unknown `obj` is far more likely a Map than the repo's only
   * `get` method, so the name heuristic is not applied to them.
   */
  genericMethods: ReadonlySet<string>;

  // ---- imports and modules (code) ----------------------------------------------------------------
  /** Reads every import binding of the file. */
  readImports(root: SyntaxNode, source: string): ImportBinding[];
  /** True for nodes whose subtree is an import, already covered by `readImports` (skipped by the walker). */
  isImportNode(node: SyntaxNode, source: string): boolean;
  /** Default export and namespace of the file (see `FileReferences`). */
  readModuleInfo(root: SyntaxNode, source: string): { defaultExport: string | null; namespace: string | null };
  modules: ModuleRules;
};
