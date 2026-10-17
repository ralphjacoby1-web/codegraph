/**
 * Reference types (phase 4: refs).
 *
 * A reference is a place in the code that USES something defined elsewhere: a call, a type
 * annotation, an `extends`, an import… Phase 4 works in two steps:
 *
 * 1. extraction, per file and purely syntactic → `FileReferences` (raw references + import table);
 * 2. resolution, over the whole repo → `ResolvedReference[]` (which symbol each reference points to).
 *
 * Designed for what comes next: phase 5 stores one `ResolvedReference` per row in SQLite
 * (`fromSymbolId`/`targetId` are foreign keys to symbols), and phase 6 builds a symbol→symbol and
 * file→file graph for PageRank, weighting each edge by its `strategy`.
 */
import type { Range } from "../parsing/types.ts";
import type { ExtractionStatus, FileSymbols, SymbolFailure } from "../symbols/types.ts";
import type { Workspace } from "./workspace.ts";

/**
 * What kind of use a reference is:
 * - `call`: `foo()`, `obj.m()`, and decorators (`@foo` applies a function);
 * - `type`: type annotations, generics, `new Foo()`, Java annotations (`@Entity`);
 * - `extends` / `implements`: inheritance (`class A(B)` in Python is `extends`);
 * - `import`: each name brought in by an import or re-export statement;
 * - `use`: any other use of a name (reading a constant, passing a function as an argument…).
 */
export type RefKind = "call" | "type" | "extends" | "implements" | "import" | "use";

/** What appears before the dot in `x.name`, as far as we can tell without type inference. */
export type Receiver =
  /** `this.x`, `self.x`, `cls.x`: a member of the enclosing class. */
  | { kind: "this"; text: string }
  /** `super.x`, `super().x`: a member of the superclass. */
  | { kind: "super"; text: string }
  /** A dotted path of plain names: `ns.foo` → ["ns"], `os.path.join` → ["os", "path"]. */
  | { kind: "name"; path: string[]; text: string }
  /** Anything whose type we cannot know: a local variable, a parameter, `foo().x`, `a[0].x`… */
  | { kind: "unknown"; text: string };

/** One reference as seen in its file, before knowing anything about the rest of the repo. */
export type RawReference = {
  path: string;
  /** The name as written: "foo" in `foo()`, "m" in `obj.m()`, the module path for module imports. */
  name: string;
  kind: RefKind;
  /** Range of the name itself (not of the whole call). */
  range: Range;
  /** Innermost symbol of the same file whose range contains the reference; null at the top level. */
  fromSymbolId: string | null;
  receiver: Receiver | null;
  /** Number of arguments, for calls (used to pick among Java overloads); null otherwise. */
  argCount: number | null;
  /** For `import` references: index into `FileReferences.imports`. Null for every other kind. */
  binding: number | null;
};

/**
 * One name a file brings in from another module.
 *
 * Examples (TS): `import d from "./x"` → { localName: "d", importedName: "default" };
 * `import { a as b }` → { localName: "b", importedName: "a" };
 * `import * as ns` → { localName: "ns", importedName: null } (the whole module);
 * `export * from "./w"` → { localName: null, importedName: null, reexport: true, wildcard: true }.
 */
export type ImportBinding = {
  /** Name usable in this file; null for wildcards and side-effect-only imports. */
  localName: string | null;
  /** Name in the source module; "default" for default imports; null = the whole module. */
  importedName: string | null;
  /** Module specifier as written: "./x.js", "react", "..pkg.mod", "java.util". */
  module: string;
  /** `export { x } from …` / `export * from …`: the file passes the name on to its importers. */
  reexport: boolean;
  /** `export * from`, `from x import *`, `import a.b.*`: every exported name of the module. */
  wildcard: boolean;
  /** `import type` (TS). */
  typeOnly: boolean;
  /** `import static` (Java). */
  isStatic: boolean;
  /** Where the binding is written (used for the `import` reference). */
  range: Range;
};

/** Extraction result for one file. */
export type FileReferences = {
  path: string;
  language: string | null;
  /** Same meaning as in symbols: `unsupported` = no grammar, so no references (not "there are none"). */
  status: ExtractionStatus;
  references: RawReference[];
  imports: ImportBinding[];
  /**
   * Local name of the module's default export: `export default Foo`, `module.exports = foo`
   * → "Foo" / "foo"; an anonymous `export default function () {}` → "default". Null if none.
   */
  defaultExport: string | null;
  /** Declared namespace of the file: the Java `package`. Null for other languages. */
  namespace: string | null;
  issueCount: number;
};

/**
 * How a reference was resolved, from most to least reliable:
 * - `local`: a symbol of the same file;
 * - `import`: followed an import to a file of the repo;
 * - `member`: a member of a class (this./self./super., `Class.member`, Java unqualified members),
 *   possibly found in a superclass;
 * - `package`: Java, a class of the same package (no import needed);
 * - `external`: a third-party/stdlib module or a language builtin — no target in the repo;
 * - `name`: heuristic, the only exported function/method with that name (low confidence);
 * - `ambiguous`: the heuristic found several candidates (see `candidates`), no target chosen;
 * - `unresolved`: nothing matched (see `reason`).
 */
export type ResolutionStrategy =
  | "local"
  | "import"
  | "member"
  | "package"
  | "external"
  | "name"
  | "ambiguous"
  | "unresolved";

/** Why a reference has no target symbol. */
export type UnresolvedReason =
  /** A bare name that is not local, not imported and not a builtin (usually a global). */
  | "no-binding"
  /** `obj.m()` where `obj`'s type is unknown and the heuristic found no method `m`. */
  | "unknown-receiver"
  /** The receiver resolved, but it has no member with that name (e.g. Python instance attributes). */
  | "member-not-found"
  /** The import points to a repo path that does not exist. */
  | "module-not-found"
  /** The module was found but does not export that name (or we cannot see how it does). */
  | "export-not-found"
  /** A tsconfig path alias (`@/x`, `~/x`): out of scope in this phase. */
  | "alias"
  /** `this`/`self` outside of any class. */
  | "no-enclosing-class";

/** One reference after resolution: one row for phase 5. */
export type ResolvedReference = {
  /** Symbol the reference is made from (FK to symbols), or null at the file's top level. */
  fromSymbolId: string | null;
  path: string;
  language: string;
  range: Range;
  name: string;
  kind: RefKind;
  /** Receiver as written, for display ("this", "ns", "os.path"), or null. */
  receiver: string | null;
  /** Target symbol (FK to symbols), or null. */
  targetId: string | null;
  /**
   * File of the target. Set even when the exact symbol is unknown but the module is, so the
   * file→file graph still gets the edge (e.g. a namespace import).
   */
  targetPath: string | null;
  strategy: ResolutionStrategy;
  /** For `external`: the module ("react", "node:fs", "java.util", "os") or "builtin". */
  externalModule: string | null;
  /** Other possible targets: all of them for `ambiguous`, the rest for overloads/redefinitions. */
  candidates: string[];
  /** Why there is no target, or null. Can also be set with a `targetPath` (module found, export not). */
  reason: UnresolvedReason | null;
};

/** `FileReferences` without the raw references (they are all in `RepoReferences.references`). */
export type ModuleInfo = Omit<FileReferences, "references"> & { referenceCount: number };

/** Whole-repo result. */
export type RepoReferences = {
  symbols: FileSymbols[];
  modules: ModuleInfo[];
  references: ResolvedReference[];
  failures: SymbolFailure[];
  /** Packages of the repo importable by name (JS/TS monorepos), used by the resolution. */
  workspace: Workspace;
};
