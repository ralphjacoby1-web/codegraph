/**
 * Local scopes: which names a function declares, so they can shadow global names.
 *
 * Why it matters: in `function f(parseFile) { parseFile(); }` the call is to the PARAMETER, not
 * to the repo's `parseFile` function. Locals are not symbols, so any reference to a local is
 * simply not emitted.
 *
 * Granularity is the function, not the block: a `let x` inside an `if` shadows `x` in the whole
 * function. That is conservative — it can hide a real reference in rare cases, but it never
 * invents one.
 */
import type { SyntaxNode } from "../parsing/types.ts";
import { childByField, textOf } from "../symbols/nodes.ts";
import type { PatternSpec, ReferenceRules } from "./rules/types.ts";

/**
 * Adds to `out` every name declared by a pattern:
 * `{ a, b: c }` → a, c; `(x, *rest)` → x, rest; `int... args` → args.
 * Default values and type annotations are NOT followed (they contain references, not declarations).
 */
export function collectPattern(node: SyntaxNode | undefined, rules: ReferenceRules, source: string, out: Set<string>): void {
  if (!node) return;
  const spec: PatternSpec | undefined = rules.scopes.patterns[node.type];
  if (!spec) return;
  if (spec === "name") {
    out.add(textOf(node, source));
  } else if (spec === "children") {
    for (const child of node.children) collectPattern(child, rules, source, out);
  } else if ("fields" in spec) {
    for (const child of node.children) {
      if (spec.fields.includes(child.field ?? "")) collectPattern(child, rules, source, out);
    }
  } else {
    for (const child of node.children) {
      if (spec.nameChildren.includes(child.type)) out.add(textOf(child, source));
    }
  }
}

/**
 * Walks the body of a scope (without entering nested scopes) and collects declared names:
 * `const x`, `for (x of …)`, `catch (e)`, `with … as f`, local functions and classes…
 * Nested scopes are not entered, but their own declared name (e.g. a local function) is collected.
 * Import nodes are skipped: an import inside a function is an import binding, not a plain local.
 */
function collectDeclarations(node: SyntaxNode, rules: ReferenceRules, source: string, out: Set<string>): void {
  const scopeNodes = rules.scopes.nodes;
  for (const child of node.children) {
    if (rules.isImportNode(child, source)) continue;
    const fields = rules.scopes.declarations[child.type];
    if (fields) for (const field of fields) collectPattern(childByField(child, field), rules, source, out);
    if (scopeNodes.includes(child.type)) continue;
    collectDeclarations(child, rules, source, out);
  }
}

/** Names visible as locals inside a scope node: parameters, type parameters and declarations. */
export function collectScopeBindings(scope: SyntaxNode, rules: ReferenceRules, source: string): Set<string> {
  const names = new Set<string>();
  for (const field of rules.scopes.parameterFields) {
    collectPattern(childByField(scope, field), rules, source, names);
  }
  // A named function expression can call itself by name: `const f = function g() { g(); }`.
  if (rules.scopes.selfNamed?.includes(scope.type)) {
    const name = childByField(scope, "name");
    if (name) names.add(textOf(name, source));
  }
  collectDeclarations(scope, rules, source, names);
  return names;
}

/**
 * Module-level names that are NOT symbols and NOT imports: top-level destructuring
 * (`const { a } = obj`), loop variables of top-level `for`s… They are file-level locals: a reference
 * to them is not a reference to anything in the index.
 */
export function collectRootBindings(
  root: SyntaxNode,
  rules: ReferenceRules,
  source: string,
  exclude: ReadonlySet<string>,
): Set<string> {
  const names = new Set<string>();
  collectDeclarations(root, rules, source, names);
  for (const name of exclude) names.delete(name);
  return names;
}
