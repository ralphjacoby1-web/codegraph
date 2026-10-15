/**
 * Reference rules for Java.
 *
 * Java specifics:
 * - every file declares a `package`; classes of the same package are visible without imports;
 * - imports name classes (`import a.b.C`), whole packages (`import a.b.*`) or static members
 *   (`import static a.b.C.m`);
 * - inside a class, unqualified names see the class's own members and inherited ones
 *   (`helper()` means `this.helper()`), so `unqualifiedMembers` is on;
 * - a call is a `method_invocation` node that carries its own object (`Util.go()`) and name.
 */
import type { SyntaxNode } from "../../parsing/types.ts";
import { childByField, childByType, textOf } from "../../symbols/nodes.ts";
import type { ImportBinding } from "../types.ts";
import type { ModuleRules, ModuleTarget, ReferenceRules, RepoView } from "./types.ts";

/** Classes of `java.lang` (implicitly imported) and other names that are never repo symbols. */
const JAVA_BUILTINS: ReadonlySet<string> = new Set([
  "String", "Object", "Integer", "Long", "Short", "Byte", "Double", "Float", "Boolean", "Character",
  "Number", "Math", "System", "Thread", "Runnable", "Iterable", "Comparable", "CharSequence",
  "StringBuilder", "StringBuffer", "Class", "Enum", "Record", "Void", "Exception", "RuntimeException",
  "Error", "Throwable", "IllegalArgumentException", "IllegalStateException", "NullPointerException",
  "UnsupportedOperationException", "IndexOutOfBoundsException", "ClassCastException",
  "ArithmeticException", "InterruptedException", "CloneNotSupportedException", "Override",
  "Deprecated", "SuppressWarnings", "FunctionalInterface", "SafeVarargs", "AutoCloseable", "Cloneable",
  "Process", "Runtime",
]);

/** Methods of Object, String, collections and streams: too generic for the name heuristic. */
const JAVA_GENERIC_METHODS: ReadonlySet<string> = new Set([
  "get", "set", "put", "add", "remove", "contains", "containsKey", "size", "isEmpty", "clear",
  "equals", "hashCode", "toString", "compareTo", "length", "charAt", "substring", "indexOf", "trim",
  "split", "replace", "format", "valueOf", "append", "stream", "map", "filter", "collect", "forEach",
  "iterator", "hasNext", "next", "keySet", "values", "entrySet", "getKey", "getValue", "close",
  "read", "write", "println", "print", "run", "start", "of", "orElse", "isPresent", "apply", "accept",
]);

// ---- imports ------------------------------------------------------------------------------------

/**
 * `import a.b.C;` → binds C (module "a.b"); `import a.b.*;` → wildcard over package a.b;
 * `import static a.b.C.m;` → binds m (module "a.b.C", isStatic).
 */
function readImportsJava(root: SyntaxNode, source: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const decl of root.children) {
    if (decl.type !== "import_declaration") continue;
    const text = textOf(decl, source);
    const isStatic = /^import\s+static\b/.test(text);
    const body = text.replace(/^import\s+(static\s+)?/, "").replace(/;\s*$/, "").replace(/\s+/g, "");
    const scoped = childByType(decl, "scoped_identifier");
    const range = (scoped && childByField(scoped, "name"))?.range ?? decl.range;
    const base = { reexport: false, typeOnly: false, isStatic, range };
    if (body.endsWith(".*")) {
      out.push({ ...base, localName: null, importedName: null, module: body.slice(0, -2), wildcard: true });
    } else {
      const parts = body.split(".");
      const name = parts.pop() ?? body;
      out.push({ ...base, localName: name, importedName: name, module: parts.join("."), wildcard: false });
    }
  }
  return out;
}

/** The file's `package a.b.c;`. */
function readModuleInfoJava(root: SyntaxNode, source: string): { defaultExport: null; namespace: string | null } {
  const pkg = childByType(root, "package_declaration");
  const name = pkg?.children.find((c) => c.type === "scoped_identifier" || c.type === "identifier");
  return { defaultExport: null, namespace: name ? textOf(name, source).replace(/\s+/g, "") : null };
}

// ---- module resolution --------------------------------------------------------------------------

/**
 * A dotted name is a package of the repo, or a class inside one (`a.b.C`, `a.b.Outer.Inner`), or
 * external. External module names keep only the package part (`java.util.List` → "java.util").
 */
function resolveModuleJava(spec: string, _fromPath: string, repo: RepoView): ModuleTarget {
  if (repo.packageFiles(spec)) return { kind: "package", name: spec };
  const parts = spec.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const pkg = parts.slice(0, i).join(".");
    if (repo.packageFiles(pkg)) return { kind: "class", package: pkg, path: parts.slice(i) };
  }
  const firstClass = parts.findIndex((p) => /^[A-Z]/.test(p));
  return { kind: "external", module: firstClass > 0 ? parts.slice(0, firstClass).join(".") : spec };
}

const javaModules: ModuleRules = {
  resolveModule: resolveModuleJava,
  submodule: (target, name, repo) =>
    target.kind === "package" && repo.packageFiles(`${target.name}.${name}`)
      ? { kind: "package", name: `${target.name}.${name}` }
      : null,
  importsAreExports: false,
  defaultExportMembers: false,
  unqualifiedMembers: true,
};

// ---- the table ----------------------------------------------------------------------------------

export const javaRefRules: ReferenceRules = {
  identifiers: ["identifier", "type_identifier"],
  typeIdentifiers: ["type_identifier"],
  calls: {},
  memberCalls: { method_invocation: { object: "object", name: "name" } },
  instantiations: { object_creation_expression: "type" },
  members: { field_access: { object: "object", property: "field" } },
  dottedTypes: ["scoped_type_identifier"],
  argumentsField: "arguments",
  contexts: {
    superclass: "extends",
    super_interfaces: "implements",
    extends_interfaces: "extends",
    marker_annotation: "type",
    annotation: "type",
  },
  ignoredFields: { element_value_pair: ["key"] },
  ignoredNodes: ["package_declaration", "import_declaration", "labeled_statement"],
  writeTargets: { assignment_expression: "left" },
  // `Foo::bar`: `bar` is a method of Foo, not a name in scope; only `Foo` is a plain reference.
  isIgnoredIdentifier: (node, parent) =>
    parent?.type === "method_reference" && parent.children[parent.children.length - 1] === node,
  receivers: { thisNodes: ["this"], thisIdentifiers: [], superNodes: ["super"], superCalls: [] },
  scopes: {
    nodes: [
      "method_declaration",
      "constructor_declaration",
      "lambda_expression",
      "class_declaration",
      "interface_declaration",
      "record_declaration",
    ],
    parameterFields: ["parameters", "type_parameters"],
    declarations: {
      local_variable_declaration: ["declarator"],
      enhanced_for_statement: ["name"],
      catch_formal_parameter: ["name"],
      resource: ["name"],
    },
    patterns: {
      identifier: "name",
      formal_parameters: "children",
      inferred_parameters: "children",
      formal_parameter: { fields: ["name"] },
      spread_parameter: { fields: [""] },
      variable_declarator: { fields: ["name"] },
      type_parameters: "children",
      type_parameter: { nameChildren: ["type_identifier"] },
    },
  },
  builtins: JAVA_BUILTINS,
  genericMethods: JAVA_GENERIC_METHODS,
  readImports: readImportsJava,
  isImportNode: (node) => node.type === "import_declaration" || node.type === "package_declaration",
  readModuleInfo: readModuleInfoJava,
  modules: javaModules,
};
