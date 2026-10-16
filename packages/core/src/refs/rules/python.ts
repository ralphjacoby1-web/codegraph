/**
 * Reference rules for Python.
 *
 * Python specifics:
 * - `self` / `cls` are the receiver of methods, and `super()` is a call;
 * - every assignment inside a function creates a local, so the scope collection matters a lot;
 * - modules are files (`a/b.py`) or packages (`a/b/__init__.py`); a package's `__init__.py` can
 *   re-export names just by importing them, so imports count as exports;
 * - relative imports (`from . import x`, `from ..pkg import y`) are resolved from the file's folder.
 */
import path from "node:path";
import type { SyntaxNode } from "../../parsing/types.ts";
import { childByField, childByType, textOf } from "../../symbols/nodes.ts";
import type { ImportBinding } from "../types.ts";
import type { ModuleRules, ModuleTarget, ReferenceRules, RepoView } from "./types.ts";

/** Python builtins: a bare name in this set is resolved as external "builtin". */
const PY_BUILTINS: ReadonlySet<string> = new Set([
  "print", "len", "range", "enumerate", "zip", "map", "filter", "sorted", "reversed", "sum", "min",
  "max", "abs", "round", "pow", "divmod", "all", "any", "iter", "next", "open", "input", "repr",
  "str", "int", "float", "bool", "bytes", "bytearray", "complex", "list", "dict", "set", "frozenset",
  "tuple", "object", "type", "isinstance", "issubclass", "hasattr", "getattr", "setattr", "delattr",
  "callable", "id", "hash", "format", "chr", "ord", "hex", "oct", "bin", "vars", "dir", "globals",
  "locals", "super", "property", "staticmethod", "classmethod", "memoryview", "slice", "exec", "eval",
  "compile", "breakpoint", "help", "NotImplemented", "Ellipsis", "__name__", "__file__", "__doc__",
  "__import__", "Exception", "BaseException", "ValueError", "TypeError", "KeyError", "IndexError",
  "AttributeError", "RuntimeError", "NotImplementedError", "StopIteration", "StopAsyncIteration",
  "ImportError", "ModuleNotFoundError", "OSError", "IOError", "FileNotFoundError", "PermissionError",
  "LookupError", "ArithmeticError", "ZeroDivisionError", "AssertionError", "UnicodeError",
  "UnicodeDecodeError", "UnicodeEncodeError", "RecursionError", "TimeoutError", "ConnectionError",
  "KeyboardInterrupt", "SystemExit", "GeneratorExit", "Warning", "UserWarning", "DeprecationWarning",
  "RuntimeWarning", "PendingDeprecationWarning", "ResourceWarning", "EOFError", "SyntaxError",
  "NameError", "UnboundLocalError", "SystemError", "MemoryError", "OverflowError", "BufferError",
  "IndentationError", "TabError", "FloatingPointError", "BaseExceptionGroup", "ExceptionGroup",
  "BlockingIOError", "BrokenPipeError", "ChildProcessError", "ConnectionResetError",
  "ConnectionAbortedError", "ConnectionRefusedError", "FileExistsError", "InterruptedError",
  "IsADirectoryError", "NotADirectoryError", "ProcessLookupError", "FutureWarning", "ImportWarning",
  "UnicodeWarning", "BytesWarning", "SyntaxWarning", "EncodingWarning", "aiter", "anext", "ascii",
]);

/** Methods of list, dict, set, str, bytes, file objects…: too generic for the name heuristic. */
const PY_GENERIC_METHODS: ReadonlySet<string> = new Set([
  "append", "extend", "insert", "remove", "pop", "clear", "index", "count", "sort", "reverse", "copy",
  "get", "keys", "values", "items", "update", "setdefault", "popitem", "add", "discard", "union",
  "intersection", "difference", "join", "split", "rsplit", "strip", "lstrip", "rstrip", "replace",
  "startswith", "endswith", "lower", "upper", "format", "encode", "decode", "find", "rfind",
  "splitlines", "partition", "read", "write", "readline", "readlines", "close", "seek", "flush",
  "open", "match", "search", "sub", "group", "groups", "send", "run", "start", "stop", "set",
]);

// ---- imports ------------------------------------------------------------------------------------

function binding(partial: Partial<ImportBinding> & Pick<ImportBinding, "module" | "range">): ImportBinding {
  return {
    localName: null,
    importedName: null,
    reexport: false,
    wildcard: false,
    typeOnly: false,
    isStatic: false,
    ...partial,
  };
}

/** Dotted text without spaces: "a . b" → "a.b". */
function dotted(node: SyntaxNode, source: string): string {
  return textOf(node, source).replace(/\s+/g, "");
}

/**
 * - `import a.b.c`      → binds `a` (the top package), module "a.b.c"
 * - `import a.b as c`   → binds `c` to module "a.b"
 * - `from x import y as z` / `from . import y` / `from ..pkg import *`
 * Imports inside functions are read too: they are as real as top-level ones.
 */
function readImportsPython(root: SyntaxNode, source: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  const walk = (node: SyntaxNode): void => {
    if (node.type === "import_statement") {
      for (const item of node.children.filter((c) => c.field === "name")) {
        if (item.type === "aliased_import") {
          const name = childByField(item, "name");
          const alias = childByField(item, "alias");
          if (name && alias) out.push(binding({ module: dotted(name, source), localName: textOf(alias, source), range: name.range }));
        } else {
          const module = dotted(item, source);
          out.push(binding({ module, localName: module.split(".")[0] ?? module, range: item.range }));
        }
      }
      return;
    }
    if (node.type === "import_from_statement") {
      const moduleNode = childByField(node, "module_name");
      if (!moduleNode) return;
      const module = dotted(moduleNode, source);
      if (childByType(node, "wildcard_import")) {
        out.push(binding({ module, wildcard: true, range: moduleNode.range }));
        return;
      }
      for (const item of node.children.filter((c) => c.field === "name")) {
        const nameNode = item.type === "aliased_import" ? childByField(item, "name") : item;
        const alias = item.type === "aliased_import" ? childByField(item, "alias") : undefined;
        if (!nameNode) continue;
        const imported = dotted(nameNode, source);
        out.push(binding({ module, importedName: imported, localName: alias ? textOf(alias, source) : imported, range: nameNode.range }));
      }
      return;
    }
    node.children.forEach(walk);
  };
  walk(root);
  return out;
}

// ---- module resolution --------------------------------------------------------------------------

/** `dir/name.py`, `dir/name/__init__.py`, or the directory itself as a namespace package. */
function moduleInDir(dir: string, name: string, repo: RepoView): ModuleTarget | null {
  const base = dir === "." || dir === "" ? name : `${dir}/${name}`;
  if (repo.hasFile(`${base}.py`)) return { kind: "module", path: `${base}.py` };
  if (repo.hasFile(`${base}/__init__.py`)) return { kind: "module", path: `${base}/__init__.py` };
  if (repo.hasDirectory(base)) return { kind: "package", name: base };
  return null;
}

/**
 * - relative (`.x`, `..pkg.mod`): from the file's folder, one level up per extra dot;
 * - absolute (`pkg.mod`): looked up by full module name (see `RepoView.pythonModule`);
 * - absolute whose top-level package is not in the repo: external (stdlib or third-party).
 */
function resolveModulePython(spec: string, fromPath: string, repo: RepoView): ModuleTarget {
  if (spec.startsWith(".")) {
    const dots = /^\.+/.exec(spec)?.[0].length ?? 1;
    let dir = path.posix.dirname(fromPath);
    for (let i = 1; i < dots; i++) {
      if (dir === "." || dir === "") return { kind: "unresolved", reason: "module-not-found" };
      dir = path.posix.dirname(dir);
    }
    const rest = spec.slice(dots);
    if (rest === "") {
      const init = dir === "." ? "__init__.py" : `${dir}/__init__.py`;
      return repo.hasFile(init) ? { kind: "module", path: init } : { kind: "package", name: dir };
    }
    let target: ModuleTarget | null = { kind: "package", name: dir };
    for (const part of rest.split(".")) {
      target = target && target.kind === "package" ? moduleInDir(target.name, part, repo)
        : target && target.kind === "module" && target.path.endsWith("__init__.py") ? moduleInDir(path.posix.dirname(target.path), part, repo)
        : null;
      if (!target) return { kind: "unresolved", reason: "module-not-found" };
    }
    return target ?? { kind: "unresolved", reason: "module-not-found" };
  }

  const found = repo.pythonModule(spec);
  if (found?.[0]) return { kind: "module", path: found[0] };
  const top = spec.split(".")[0] ?? spec;
  if (repo.pythonModule(top)) return { kind: "unresolved", reason: "module-not-found" };
  return { kind: "external", module: top };
}

/** `pkg` (an `__init__.py` or a namespace directory) → `pkg.name`. A plain module has no children. */
function submodulePython(target: ModuleTarget, name: string, repo: RepoView): ModuleTarget | null {
  if (target.kind === "package") return moduleInDir(target.name, name, repo);
  if (target.kind === "module" && target.path.endsWith("__init__.py")) {
    return moduleInDir(path.posix.dirname(target.path), name, repo);
  }
  return null;
}

const pythonModules: ModuleRules = {
  resolveModule: resolveModulePython,
  submodule: submodulePython,
  importsAreExports: true,
  defaultExportMembers: false,
  unqualifiedMembers: false,
  classBodyNames: true,
};

// ---- the table ----------------------------------------------------------------------------------

export const pythonRefRules: ReferenceRules = {
  identifiers: ["identifier"],
  typeIdentifiers: [],
  calls: { call: "function" },
  instantiations: {},
  members: { attribute: { object: "object", property: "attribute" } },
  dottedTypes: [],
  argumentsField: "arguments",
  contexts: { type: "type", decorator: "call" },
  contextFields: { class_definition: { superclasses: "extends" } },
  ignoredFields: { keyword_argument: ["name"] },
  ignoredNodes: ["global_statement", "nonlocal_statement", "future_import_statement"],
  writeTargets: { assignment: "left", augmented_assignment: "left" },
  receivers: { thisNodes: [], thisIdentifiers: ["self", "cls"], superNodes: [], superCalls: ["super"] },
  scopes: {
    nodes: [
      "function_definition",
      "lambda",
      "list_comprehension",
      "set_comprehension",
      "dictionary_comprehension",
      "generator_expression",
    ],
    parameterFields: ["parameters"],
    declarations: {
      assignment: ["left"],
      augmented_assignment: ["left"],
      for_statement: ["left"],
      for_in_clause: ["left"],
      as_pattern: ["alias"], // with … as x, except E as e
      named_expression: ["name"], // walrus :=
      function_definition: ["name"],
      class_definition: ["name"],
    },
    patterns: {
      identifier: "name",
      pattern_list: "children",
      tuple_pattern: "children",
      list_pattern: "children",
      tuple: "children",
      list: "children",
      as_pattern_target: "children",
      parameters: "children",
      lambda_parameters: "children",
      typed_parameter: { fields: [""] },
      default_parameter: { fields: ["name"] },
      typed_default_parameter: { fields: ["name"] },
      list_splat_pattern: { fields: [""] },
      dictionary_splat_pattern: { fields: [""] },
    },
  },
  builtins: PY_BUILTINS,
  genericMethods: PY_GENERIC_METHODS,
  readImports: readImportsPython,
  isImportNode: (node) => node.type === "import_statement" || node.type === "import_from_statement",
  readModuleInfo: () => ({ defaultExport: null, namespace: null }),
  modules: pythonModules,
};
