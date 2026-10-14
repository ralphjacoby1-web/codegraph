/**
 * Rules for JavaScript (tree-sitter-javascript). TypeScript extends this table in `typescript.ts`.
 *
 * Besides the plain table, JS needs a bit of specific code for two very common patterns:
 * - functions stored in variables: `const f = () => {}` is a *function*, not a constant;
 * - CommonJS, the pre-`class` way of writing Node modules (Express is written like this):
 *   `exports.foo = function () {}`, `app.use = function use() {}`,
 *   `View.prototype.lookup = function lookup() {}`, `module.exports = createApplication`.
 */
import type { SyntaxNode } from "../../parsing/types.ts";
import type { SymbolKind } from "../types.ts";
import { childByField, childByType, textOf } from "../nodes.ts";
import type { ExportInfo, LanguageRules, ResolvedName, RuleContext } from "./types.ts";

/** Node types whose value makes a variable a function. */
const FUNCTION_VALUES = new Set([
  "arrow_function",
  "function_expression",
  "function",
  "generator_function",
]);

/**
 * Follows a chain of assignments to the value at the end:
 * for `a = b = function () {}` it returns the `function_expression`.
 */
export function innermostValue(node: SyntaxNode): SyntaxNode | undefined {
  let value = childByField(node, "right") ?? childByField(node, "value");
  while (value?.type === "assignment_expression") value = childByField(value, "right");
  return value;
}

/** True if any node in `wrappers` is an `export default …` statement. */
function isDefaultExport(ctx: RuleContext): boolean {
  const exportStatement = ctx.wrappers.find((w) => w.type === "export_statement");
  if (!exportStatement) return false;
  // `default` is an anonymous keyword, so it is not in the tree: read it from the source,
  // between the start of the statement and its first named child.
  const firstChild = exportStatement.children[0];
  const head = ctx.source.slice(
    exportStatement.range.startIndex,
    firstChild ? firstChild.range.startIndex : exportStatement.range.endIndex,
  );
  return /\bdefault\b/.test(head);
}

/**
 * Name for definitions that may be anonymous (`export default function () {}`,
 * `export default class {}`): the "name" field if present, "default" for an anonymous default
 * export, and null (skip) for any other anonymous function or class.
 */
function nameOrDefault(node: SyntaxNode, ctx: RuleContext): ResolvedName | null {
  const nameNode = childByField(node, "name");
  if (nameNode) return { text: textOf(nameNode, ctx.source), node: nameNode };
  return isDefaultExport(ctx) ? { text: "default", node } : null;
}

/**
 * True for CommonJS imports: `require("x")`, `require("x").y`, `require("debug")("app")`.
 * Walks down call targets and member objects looking for a call to `require`.
 */
function isRequire(value: SyntaxNode, source: string): boolean {
  let node: SyntaxNode | undefined = value;
  while (node) {
    if (node.type === "call_expression") {
      const callee = childByField(node, "function");
      if (callee?.type === "identifier" && textOf(callee, source) === "require") return true;
      node = callee;
    } else if (node.type === "member_expression") {
      node = childByField(node, "object");
    } else {
      return false;
    }
  }
  return false;
}

/**
 * `const f = () => {}` and `const g = function () {}` are functions; otherwise `const` → constant
 * and `let`/`var` → variable. Only reachable at the top level or inside namespaces, because the
 * walker never enters function bodies.
 *
 * `const x = require("x")` is skipped (null): it is an import written as a variable, just like
 * `import x from "x"`, which is not a definition either. Imports belong to the refs phase.
 */
function declaratorKind(node: SyntaxNode, ctx: RuleContext): SymbolKind | null {
  const value = childByField(node, "value");
  if (value && isRequire(value, ctx.source)) return null;
  if (value && FUNCTION_VALUES.has(value.type)) return "function";
  const declaration = ctx.wrappers[ctx.wrappers.length - 1];
  const keyword = declaration ? textOf(declaration, ctx.source).trimStart() : "";
  return keyword.startsWith("const") ? "constant" : "variable";
}

/** Matches dotted paths made only of plain identifiers: `app`, `View.prototype`, `module.exports`. */
const DOTTED_PATH = /^[\w$]+(\.[\w$]+)*$/;

/**
 * Name of a CommonJS-style top-level assignment `owner.path.name = function () {}`.
 * - `module.exports = function f() {}` → name "f" (or "default" if anonymous), exported.
 * - `exports.x` / `module.exports.x` → name "x", top-level, exported.
 * - `View.prototype.lookup` → name "lookup", qualifier ["View"] (".prototype" is dropped).
 * - `app.use` → name "use", qualifier ["app"].
 * Anything else (computed keys, calls, plain `x = …`) → null.
 */
function commonJsName(node: SyntaxNode, ctx: RuleContext): ResolvedName | null {
  if (ctx.container) return null;
  const left = childByField(node, "left");
  if (left?.type !== "member_expression") return null;
  const object = childByField(left, "object");
  const property = childByField(left, "property");
  if (!object || !property || property.type !== "property_identifier") return null;

  const ownerPath = textOf(object, ctx.source);
  if (!DOTTED_PATH.test(ownerPath)) return null;
  const text = textOf(property, ctx.source);
  if (ownerPath === "exports" || ownerPath === "module.exports") {
    return { text, node: property, exported: true };
  }
  if (ownerPath === "module" && text === "exports") {
    // `module.exports = function name() {}` is CommonJS's `export default function`: named after
    // the function, or "default" if anonymous. Any other `module.exports = …` is not a definition
    // here (`module.exports = foo` is handled by exportedNamesJs).
    const value = innermostValue(node);
    if (!value || !FUNCTION_VALUES.has(value.type)) return null;
    const fnName = childByField(value, "name");
    return fnName
      ? { text: textOf(fnName, ctx.source), node: fnName, exported: true }
      : { text: "default", node: left, exported: true };
  }
  const qualifier = ownerPath.split(".").filter((part) => part !== "prototype");
  return { text, node: property, qualifier };
}

/** A CommonJS assignment is a definition only when it assigns a function. */
function commonJsKind(node: SyntaxNode): SymbolKind | null {
  const value = innermostValue(node);
  return value && FUNCTION_VALUES.has(value.type) ? "function" : null;
}

/** `private`/`protected` (TS) or `#name` (JS private fields and methods). */
export function isPrivateMember(node: SyntaxNode, name: string, source: string): boolean {
  if (name.startsWith("#")) return true;
  const modifier = childByType(node, "accessibility_modifier");
  return modifier !== undefined && /private|protected/.test(textOf(modifier, source));
}

/** Visibility rule shared by JS and TS. */
export function isExportedJs(info: ExportInfo): boolean {
  const hasExport = info.wrappers.some((w) => w.type === "export_statement");
  if (info.containerKind === null) return hasExport;
  if (info.containerKind === "namespace") return hasExport && info.containerExported;
  // Class, interface or (CommonJS) object members.
  return info.containerExported && !isPrivateMember(info.node, info.name, info.source);
}

/** True if this assignment chain assigns to `module.exports` or `exports`. */
function assignsModuleExports(node: SyntaxNode, source: string): boolean {
  let current: SyntaxNode | undefined = node;
  while (current?.type === "assignment_expression") {
    const left = childByField(current, "left");
    const target = left ? textOf(left, source) : "";
    if (target === "module.exports" || target === "exports") return true;
    current = childByField(current, "right");
  }
  return false;
}

/**
 * Names exported by statements that are not themselves definitions:
 * - `export { a, b as c }` → a, b
 * - `export default foo;` → foo
 * - `module.exports = foo` / `exports = module.exports = foo` → foo
 * - `module.exports = { a, b: c }` → a, c
 * - `var app = exports = module.exports = {}` → app
 */
export function exportedNamesJs(root: SyntaxNode, source: string): Set<string> {
  const names = new Set<string>();
  const addIdentifiers = (value: SyntaxNode | undefined): void => {
    if (!value) return;
    if (value.type === "identifier") names.add(textOf(value, source));
    if (value.type === "object") {
      for (const prop of value.children) {
        if (prop.type === "shorthand_property_identifier") names.add(textOf(prop, source));
        const pairValue = prop.type === "pair" ? childByField(prop, "value") : undefined;
        if (pairValue?.type === "identifier") names.add(textOf(pairValue, source));
      }
    }
  };

  for (const statement of root.children) {
    if (statement.type === "export_statement") {
      const clause = childByType(statement, "export_clause");
      for (const specifier of clause?.children ?? []) {
        const local = childByField(specifier, "name");
        if (local) names.add(textOf(local, source));
      }
      const value = childByField(statement, "value");
      if (value?.type === "identifier") names.add(textOf(value, source));
    }
    if (statement.type === "expression_statement") {
      const assignment = statement.children[0];
      if (assignment?.type === "assignment_expression" && assignsModuleExports(assignment, source)) {
        addIdentifiers(innermostValue(assignment));
      }
    }
    if (statement.type === "lexical_declaration" || statement.type === "variable_declaration") {
      for (const declarator of statement.children) {
        const value = childByField(declarator, "value");
        const name = childByField(declarator, "name");
        if (value?.type === "assignment_expression" && name && assignsModuleExports(value, source)) {
          names.add(textOf(name, source));
        }
      }
    }
  }
  return names;
}

export const javascriptRules: LanguageRules = {
  definitions: {
    class_declaration: { kind: "class", membersField: "body" },
    class: { kind: "class", name: nameOrDefault, membersField: "body" },
    function_declaration: { kind: "function" },
    generator_function_declaration: { kind: "function" },
    function_expression: { kind: "function", name: nameOrDefault },
    arrow_function: { kind: "function", name: nameOrDefault },
    method_definition: {
      kind: (node, ctx) => {
        const name = childByField(node, "name");
        return name && textOf(name, ctx.source) === "constructor" ? "constructor" : "function";
      },
    },
    field_definition: { kind: "field", nameField: "property" },
    variable_declarator: { kind: declaratorKind, nameTypes: ["identifier"] },
    assignment_expression: { kind: commonJsKind, name: commonJsName, chain: "right" },
  },
  transparent: ["export_statement", "lexical_declaration", "variable_declaration", "expression_statement"],
  leadingSiblings: ["decorator"],
  doc: { style: "block-comment", commentTypes: ["comment"] },
  isExported: isExportedJs,
  exportedNames: exportedNamesJs,
};
