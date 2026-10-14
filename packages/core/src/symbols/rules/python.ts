/**
 * Rules for Python (tree-sitter-python). The smallest table: a good template for a new language.
 *
 * Python-specific bits:
 * - module-level assignments are constants when the name is UPPER_CASE, variables otherwise;
 *   inside a class they become fields (the walker does that conversion);
 * - `__init__` is the constructor;
 * - "private" is a naming convention: a leading underscore (dunders like `__eq__` are public).
 */
import type { SyntaxNode } from "../../parsing/types.ts";
import type { SymbolKind } from "../types.ts";
import { childByField, textOf } from "../nodes.ts";
import type { ExportInfo, LanguageRules, RuleContext } from "./types.ts";

const UPPER_CASE = /^_*[A-Z][A-Z0-9_]*$/;

function assignmentKind(node: SyntaxNode, ctx: RuleContext): SymbolKind {
  const left = childByField(node, "left");
  const name = left ? textOf(left, ctx.source) : "";
  return UPPER_CASE.test(name) ? "constant" : "variable";
}

function functionKind(node: SyntaxNode, ctx: RuleContext): SymbolKind {
  const name = childByField(node, "name");
  const isInit = name !== undefined && textOf(name, ctx.source) === "__init__";
  return isInit && ctx.container?.kind === "class" ? "constructor" : "function";
}

function isExportedPython(info: ExportInfo): boolean {
  const isDunder = /^__\w+__$/.test(info.name);
  return info.containerExported && (isDunder || !info.name.startsWith("_"));
}

export const pythonRules: LanguageRules = {
  definitions: {
    class_definition: { kind: "class", membersField: "body" },
    // Covers `async def` too: `async` is part of the same node.
    function_definition: { kind: functionKind },
    // Only simple targets: `a, b = 1, 2` and `self.x = 1` are skipped.
    assignment: { kind: assignmentKind, nameField: "left", nameTypes: ["identifier"] },
  },
  // `@decorator def f(): …` is a `decorated_definition` wrapping the function; assignments
  // are wrapped in an `expression_statement`.
  transparent: ["decorated_definition", "expression_statement"],
  doc: { style: "docstring" },
  isExported: isExportedPython,
};
