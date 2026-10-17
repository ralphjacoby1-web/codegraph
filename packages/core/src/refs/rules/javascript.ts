/**
 * Reference rules for JavaScript (TypeScript extends them in `typescript.ts`).
 *
 * The data part says which nodes are calls, member accesses, scopes…; the code part reads the
 * two import systems JS has:
 * - ES modules: `import d, { a as b } from "./x"`, `import * as ns`, `export { x } from`, `export *`;
 * - CommonJS: `const x = require("./x")`, `const { a, b } = require("./x")`, `require("./x").z`,
 *   `module.exports = …` (the default export).
 */
import path from "node:path";
import type { SyntaxNode } from "../../parsing/types.ts";
import { childByField, childByType, textOf } from "../../symbols/nodes.ts";
import type { ImportBinding } from "../types.ts";
import type { ModuleRules, ModuleTarget, ReferenceRules, RepoView } from "./types.ts";

// ---- builtins ---------------------------------------------------------------------------------

/** Globals of JS runtimes (browser + Node). A bare name in this set is resolved as external "builtin". */
export const JS_BUILTINS: ReadonlySet<string> = new Set([
  "undefined", "NaN", "Infinity", "globalThis", "window", "document", "navigator", "console",
  "Object", "Function", "Array", "String", "Number", "Boolean", "Symbol", "BigInt", "Math", "JSON",
  "Date", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "Promise",
  "Map", "Set", "WeakMap", "WeakSet", "Proxy", "Reflect", "Intl", "ArrayBuffer", "DataView",
  "Uint8Array", "Int8Array", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array", "Float32Array",
  "Float64Array", "TextEncoder", "TextDecoder", "URL", "URLSearchParams", "AbortController", "fetch",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate",
  "queueMicrotask", "structuredClone", "parseInt", "parseFloat", "isNaN", "isFinite",
  "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "escape", "unescape",
  "require", "module", "exports", "process", "Buffer", "global", "__dirname", "__filename",
  "arguments", "eval",
  // Globals injected by test runners (mocha, jest, jasmine), not imported by the test files.
  "describe", "it", "test", "before", "after", "beforeEach", "afterEach", "beforeAll", "afterAll",
  "suite", "setup", "teardown", "context", "xit", "xdescribe", "jest", "expect",
]);

/** Methods of Array, Map, Set, String, Promise, Object…: too generic for the name heuristic. */
export const JS_GENERIC_METHODS: ReadonlySet<string> = new Set([
  "get", "set", "has", "add", "delete", "clear", "keys", "values", "entries", "forEach", "push",
  "pop", "shift", "unshift", "splice", "slice", "concat", "join", "split", "map", "filter", "reduce",
  "reduceRight", "find", "findIndex", "findLast", "some", "every", "includes", "indexOf",
  "lastIndexOf", "sort", "reverse", "flat", "flatMap", "fill", "at", "replace", "replaceAll", "trim",
  "trimStart", "trimEnd", "startsWith", "endsWith", "padStart", "padEnd", "toLowerCase",
  "toUpperCase", "charAt", "charCodeAt", "match", "matchAll", "search", "substring", "substr",
  "repeat", "test", "exec", "then", "catch", "finally", "toString", "toJSON", "valueOf", "call",
  "apply", "bind", "emit", "on", "once", "off", "write", "end", "send", "pipe", "next", "close",
  "open", "read", "toFixed", "assign", "freeze",
]);

// ---- module specifiers --------------------------------------------------------------------------

/** Text of a string literal node without its quotes. */
export function stringValue(node: SyntaxNode, source: string): string {
  const fragment = childByType(node, "string_fragment");
  return fragment ? textOf(fragment, source) : textOf(node, source).replace(/^["'`]|["'`]$/g, "");
}

/** If `node` is `require("literal")`, returns the literal; otherwise null. */
function requireSpecifier(node: SyntaxNode, source: string): string | null {
  if (node.type !== "call_expression") return null;
  const callee = childByField(node, "function");
  if (callee?.type !== "identifier" || textOf(callee, source) !== "require") return null;
  const firstArg = childByField(node, "arguments")?.children[0];
  return firstArg?.type === "string" ? stringValue(firstArg, source) : null;
}

/**
 * True if a declarator's value creates a named import binding: `require("x")` or `require("x").y`.
 * NOT for `require("debug")("app")`: there the variable holds the RESULT of a call, so it is a plain
 * local; only the `require` inside is an import (a file dependency).
 */
function isRequireBindingValue(value: SyntaxNode, source: string): boolean {
  if (requireSpecifier(value, source) !== null) return true;
  const object = value.type === "member_expression" ? childByField(value, "object") : undefined;
  return object !== undefined && requireSpecifier(object, source) !== null;
}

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

/** ES `import … from "x"`. */
function readImportStatement(statement: SyntaxNode, source: string, out: ImportBinding[]): void {
  const sourceNode = childByField(statement, "source");
  if (!sourceNode) return;
  const module = stringValue(sourceNode, source);
  const typeOnly = /^import\s+type\b/.test(textOf(statement, source));
  const clause = childByType(statement, "import_clause");
  if (!clause) {
    out.push(binding({ module, range: sourceNode.range })); // `import "./side-effect"`
    return;
  }
  for (const part of clause.children) {
    if (part.type === "identifier") {
      out.push(binding({ module, typeOnly, localName: textOf(part, source), importedName: "default", range: part.range }));
    } else if (part.type === "namespace_import") {
      const name = childByType(part, "identifier");
      if (name) out.push(binding({ module, typeOnly, localName: textOf(name, source), range: name.range }));
    } else if (part.type === "named_imports") {
      for (const specifier of part.children) {
        const name = childByField(specifier, "name");
        if (!name) continue;
        const alias = childByField(specifier, "alias");
        out.push(
          binding({
            module,
            typeOnly: typeOnly || /^type\s/.test(textOf(specifier, source)),
            localName: textOf(alias ?? name, source),
            importedName: textOf(name, source),
            range: name.range,
          }),
        );
      }
    }
  }
}

/** ES re-exports: `export { a as b } from "x"`, `export * from "x"`, `export * as ns from "x"`. */
function readReexport(statement: SyntaxNode, source: string, out: ImportBinding[]): void {
  const sourceNode = childByField(statement, "source");
  if (!sourceNode) return;
  const module = stringValue(sourceNode, source);
  const clause = childByType(statement, "export_clause");
  const namespace = childByType(statement, "namespace_export");
  if (clause) {
    for (const specifier of clause.children) {
      const name = childByField(specifier, "name");
      if (!name) continue;
      const alias = childByField(specifier, "alias");
      out.push(
        binding({
          module,
          reexport: true,
          localName: textOf(alias ?? name, source),
          importedName: textOf(name, source),
          range: name.range,
        }),
      );
    }
  } else if (namespace) {
    const name = namespace.children.find((c) => c.type === "identifier");
    if (name) out.push(binding({ module, reexport: true, localName: textOf(name, source), range: name.range }));
  } else {
    out.push(binding({ module, reexport: true, wildcard: true, range: sourceNode.range }));
  }
}

/**
 * CommonJS bindings created by a declarator whose value starts with `require(...)`:
 * - `const x = require("./x")`       → x = the module's default export (whatever `module.exports` is)
 * - `const { a, b: c } = require(…)`  → a, c = members of it
 * - `const z = require("./x").z`      → z = member z
 * - anything else (`require("debug")("app")`) → no named binding, only a file dependency.
 */
function readRequireDeclarator(declarator: SyntaxNode, source: string, out: ImportBinding[]): boolean {
  const value = childByField(declarator, "value");
  const name = childByField(declarator, "name");
  if (!value || !name) return false;

  const direct = requireSpecifier(value, source);
  if (direct !== null) {
    if (name.type === "identifier") {
      out.push(binding({ module: direct, localName: textOf(name, source), importedName: "default", range: name.range }));
    } else if (name.type === "object_pattern") {
      for (const prop of name.children) {
        if (prop.type === "shorthand_property_identifier_pattern") {
          out.push(binding({ module: direct, localName: textOf(prop, source), importedName: textOf(prop, source), range: prop.range }));
        } else if (prop.type === "pair_pattern") {
          const key = childByField(prop, "key");
          const local = childByField(prop, "value");
          if (key && local?.type === "identifier") {
            out.push(binding({ module: direct, localName: textOf(local, source), importedName: textOf(key, source), range: key.range }));
          }
        }
      }
    } else {
      out.push(binding({ module: direct, range: value.range }));
    }
    return true;
  }

  if (value.type === "member_expression") {
    const object = childByField(value, "object");
    const property = childByField(value, "property");
    const spec = object ? requireSpecifier(object, source) : null;
    if (spec !== null && property && name.type === "identifier") {
      out.push(binding({ module: spec, localName: textOf(name, source), importedName: textOf(property, source), range: property.range }));
      return true;
    }
  }
  return false;
}

/** Reads every ES import/re-export (top level) and every `require("literal")` (anywhere). */
export function readImportsJs(root: SyntaxNode, source: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const statement of root.children) {
    if (statement.type === "import_statement") readImportStatement(statement, source, out);
    if (statement.type === "export_statement") readReexport(statement, source, out);
  }
  // `module.exports = require("./x")`: the module re-exports x's default (common in index.js files).
  const handled = new Set<SyntaxNode>();
  for (const statement of root.children) {
    const assignment = statement.type === "expression_statement" ? statement.children[0] : undefined;
    if (assignment?.type !== "assignment_expression") continue;
    const left = childByField(assignment, "left");
    const right = childByField(assignment, "right");
    const spec = right ? requireSpecifier(right, source) : null;
    if (right && spec !== null && left && textOf(left, source) === "module.exports") {
      out.push(binding({ module: spec, localName: "default", importedName: "default", reexport: true, range: right.range }));
      handled.add(right);
    }
  }
  // `require` can appear anywhere (lazy requires inside functions are common).
  const walk = (node: SyntaxNode): void => {
    if (node.type === "variable_declarator") {
      const value = childByField(node, "value");
      if (value && readRequireDeclarator(node, source, out)) {
        handled.add(value);
      }
    }
    const spec = requireSpecifier(node, source);
    if (spec !== null && !isInside(node, handled)) {
      out.push(binding({ module: spec, range: node.range })); // bare require: file dependency only
    }
    node.children.forEach(walk);
  };
  walk(root);

  // CommonJS re-exports of something imported: `exports.Router = Router` (Router came from a
  // require/import) or `exports.static = require("serve-static")`.
  for (const statement of root.children) {
    const assignment = statement.type === "expression_statement" ? statement.children[0] : undefined;
    if (assignment?.type !== "assignment_expression") continue;
    const left = childByField(assignment, "left");
    const right = childByField(assignment, "right");
    if (left?.type !== "member_expression" || !right) continue;
    const owner = childByField(left, "object");
    const property = childByField(left, "property");
    const ownerText = owner ? textOf(owner, source) : "";
    if (!property || (ownerText !== "exports" && ownerText !== "module.exports")) continue;
    const exportedName = textOf(property, source);
    const spec = requireSpecifier(right, source);
    if (spec !== null) {
      out.push(binding({ module: spec, localName: exportedName, importedName: "default", reexport: true, range: property.range }));
    } else if (right.type === "identifier") {
      const imported = out.find((b) => b.localName === textOf(right, source) && !b.reexport);
      if (imported) {
        out.push({ ...imported, localName: exportedName, reexport: true, range: property.range });
      }
    }
  }
  return out;
}

/** True if `node` is one of `containers` or inside one of them (by range). */
function isInside(node: SyntaxNode, containers: ReadonlySet<SyntaxNode>): boolean {
  for (const c of containers) {
    if (c.range.startIndex <= node.range.startIndex && node.range.endIndex <= c.range.endIndex) return true;
  }
  return false;
}

/** Nodes fully described by `readImportsJs`: the walker skips them. */
export function isImportNodeJs(node: SyntaxNode, source: string): boolean {
  if (node.type === "import_statement") return true;
  if (node.type === "export_statement") return childByField(node, "source") !== undefined;
  if (node.type === "variable_declarator") {
    const value = childByField(node, "value");
    return value !== undefined && isRequireBindingValue(value, source);
  }
  return requireSpecifier(node, source) !== null;
}

/** True if this assignment chain assigns to `module.exports` (`a = module.exports = b`). */
function assignsModuleExports(node: SyntaxNode | undefined, source: string): boolean {
  let current = node;
  while (current?.type === "assignment_expression") {
    const left = childByField(current, "left");
    if (left && textOf(left, source) === "module.exports") return true;
    current = childByField(current, "right");
  }
  return false;
}

/**
 * The default export's local name:
 * `export default X` / `export default function X` → "X"; anonymous → "default";
 * `module.exports = X` → "X"; `var app = exports = module.exports = {}` → "app".
 */
export function readModuleInfoJs(root: SyntaxNode, source: string): { defaultExport: string | null; namespace: null } {
  let defaultExport: string | null = null;
  for (const statement of root.children) {
    if (statement.type === "lexical_declaration" || statement.type === "variable_declaration") {
      for (const declarator of statement.children) {
        const name = childByField(declarator, "name");
        if (name?.type === "identifier" && assignsModuleExports(childByField(declarator, "value"), source)) {
          defaultExport = textOf(name, source);
        }
      }
    }
    if (statement.type === "export_statement" && /^export\s+default\b/.test(textOf(statement, source))) {
      const target = childByField(statement, "declaration") ?? childByField(statement, "value");
      const name = target?.type === "identifier" ? target : target ? childByField(target, "name") : undefined;
      defaultExport = name ? textOf(name, source) : "default";
    }
    if (statement.type === "expression_statement") {
      let assignment = statement.children[0];
      while (assignment?.type === "assignment_expression") {
        const left = childByField(assignment, "left");
        const right = childByField(assignment, "right");
        if (left && textOf(left, source) === "module.exports" && right) {
          let value: SyntaxNode | undefined = right;
          while (value?.type === "assignment_expression") value = childByField(value, "right");
          if (value?.type === "identifier") defaultExport = textOf(value, source);
          else if (value && /function|class|arrow/.test(value.type)) {
            const fnName = childByField(value, "name");
            defaultExport = fnName ? textOf(fnName, source) : "default";
          }
          break;
        }
        assignment = right;
      }
    }
  }
  return { defaultExport, namespace: null };
}

// ---- module resolution --------------------------------------------------------------------------

/** Extensions tried, in order, when an import has none (or has a JS one that maps to TS). */
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
/** `./foo.js` may mean `foo.ts`: the TS convention for ESM imports. */
const JS_TO_TS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Package name of a bare specifier: "@scope/pkg/sub" → "@scope/pkg", "lodash/fp" → "lodash". */
function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? spec);
}

/**
 * The file of the repo a module path stands for (repo-relative, "" = repo root), or null. Tried in
 * order: the exact path, the TS file behind a `.js` import, the path plus each extension, and
 * `index.*` inside the directory.
 */
function probeModulePath(base: string, repo: RepoView): string | null {
  const candidates = base === "" ? [] : [base];
  const ext = path.posix.extname(base);
  for (const tsExt of JS_TO_TS[ext] ?? []) candidates.push(base.slice(0, -ext.length) + tsExt);
  if (base !== "") for (const e of EXTENSIONS) candidates.push(base + e);
  for (const e of EXTENSIONS) candidates.push(base === "" ? `index${e}` : `${base}/index${e}`);
  return candidates.find((c) => repo.hasFile(c)) ?? null;
}

/**
 * - Relative specifiers are looked up in the repo (`probeModulePath`).
 * - Bare specifiers that name a package of the repo's workspace (`@codegraph/core`,
 *   `@codegraph/core/sub`) lead to its entry file, per its `exports` or `main` (see
 *   `refs/workspace.ts`); if none of the entries exists, it is unresolved, not external: the
 *   package IS part of the repo.
 * - Other bare specifiers are packages (external). tsconfig aliases (`@/`, `~/`, `#`) are out of scope.
 */
function resolveModuleJs(spec: string, fromPath: string, repo: RepoView): ModuleTarget {
  if (spec.startsWith(".")) {
    // "test/../" normalizes to "./": strip the trailing slash; "." is the repo root ("").
    const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), spec)).replace(/\/+$/, "");
    if (normalized.startsWith("..")) return { kind: "unresolved", reason: "module-not-found" };
    const found = probeModulePath(normalized === "." ? "" : normalized, repo);
    return found ? { kind: "module", path: found } : { kind: "unresolved", reason: "module-not-found" };
  }
  if (spec.startsWith("@/") || spec.startsWith("~/") || spec.startsWith("#")) {
    return { kind: "unresolved", reason: "alias" };
  }
  if (spec.startsWith("/")) return { kind: "unresolved", reason: "module-not-found" };
  const entries = repo.workspaceEntries(spec);
  if (entries !== null) {
    for (const entry of entries) {
      const found = probeModulePath(entry, repo);
      if (found) return { kind: "module", path: found };
    }
    return { kind: "unresolved", reason: "module-not-found" };
  }
  return { kind: "external", module: packageName(spec) };
}

export const jsModules: ModuleRules = {
  resolveModule: resolveModuleJs,
  importsAreExports: false,
  defaultExportMembers: true,
  unqualifiedMembers: false,
};

// ---- the table ----------------------------------------------------------------------------------

const JSX_TAGS = new Set(["jsx_opening_element", "jsx_self_closing_element", "jsx_closing_element"]);

export const javascriptRefRules: ReferenceRules = {
  identifiers: ["identifier", "shorthand_property_identifier"],
  typeIdentifiers: [],
  calls: { call_expression: "function" },
  instantiations: { new_expression: "constructor" },
  members: { member_expression: { object: "object", property: "property" } },
  dottedTypes: [],
  argumentsField: "arguments",
  contexts: { class_heritage: "extends", decorator: "call" },
  contextFields: {
    jsx_opening_element: { name: "call" },
    jsx_self_closing_element: { name: "call" },
  },
  ignoredFields: {
    export_specifier: ["alias"],
    jsx_closing_element: ["name"], // the opening tag already counted it
    labeled_statement: ["label"],
    break_statement: ["label"],
    continue_statement: ["label"],
  },
  ignoredNodes: [],
  writeTargets: { assignment_expression: "left", augmented_assignment_expression: "left" },
  // `<div>` is an HTML tag, not a reference; `<Foo>` is a component.
  isIgnoredIdentifier: (node, parent, source) =>
    parent !== undefined && JSX_TAGS.has(parent.type) && /^[a-z]/.test(textOf(node, source)),
  receivers: { thisNodes: ["this"], thisIdentifiers: [], superNodes: ["super"], superCalls: [] },
  scopes: {
    nodes: [
      "function_declaration",
      "generator_function_declaration",
      "function_expression",
      "function",
      "generator_function",
      "arrow_function",
      "method_definition",
    ],
    parameterFields: ["parameters", "parameter", "type_parameters"],
    selfNamed: ["function_expression", "function", "generator_function"],
    declarations: {
      variable_declarator: ["name"],
      for_in_statement: ["left"],
      catch_clause: ["parameter"],
      function_declaration: ["name"],
      generator_function_declaration: ["name"],
      class_declaration: ["name"],
    },
    patterns: {
      identifier: "name",
      shorthand_property_identifier_pattern: "name",
      object_pattern: "children",
      array_pattern: "children",
      rest_pattern: "children",
      formal_parameters: "children",
      assignment_pattern: { fields: ["left"] },
      object_assignment_pattern: { fields: ["left"] },
      pair_pattern: { fields: ["value"] },
      required_parameter: { fields: ["pattern"] },
      optional_parameter: { fields: ["pattern"] },
      type_parameters: "children",
      type_parameter: { fields: ["name"] },
      type_identifier: "name",
    },
  },
  builtins: JS_BUILTINS,
  genericMethods: JS_GENERIC_METHODS,
  readImports: readImportsJs,
  isImportNode: isImportNodeJs,
  readModuleInfo: readModuleInfoJs,
  modules: jsModules,
};
