/**
 * Builds a definition's one-line signature: its header without the body.
 *
 * Examples:
 *   class Foo<T> extends Bar { … }            → "class Foo<T> extends Bar"
 *   export const f = (a: number) => a + 1;    → "export const f = (a: number) =>"
 *   @property\n def x(self) -> int: …         → "@property def x(self) -> int:"
 *   private static final int MAX = 10, MIN = 1; (for MIN) → "private static final int MIN = 1"
 */
import type { SyntaxNode } from "../parsing/types.ts";
import { childByField } from "./nodes.ts";

const MAX_SIGNATURE_LENGTH = 200;

/**
 * The node whose start marks the end of the header, or undefined if the whole definition is
 * the header (fields, type aliases, interface methods…).
 *
 * - Most definitions have a `body` field (functions, classes, methods).
 * - Variables and assignments holding a function: the body of that function.
 */
function findBody(node: SyntaxNode): SyntaxNode | undefined {
  const body = childByField(node, "body");
  if (body) return body;
  let value = childByField(node, "value") ?? childByField(node, "right");
  while (value?.type === "assignment_expression") value = childByField(value, "right");
  return value ? childByField(value, "body") : undefined;
}

/**
 * `source.slice(start, end)` minus the comments found inside `node` in that span.
 *
 * Comments are located with the tree (every grammar names them "comment", "line_comment" or
 * "block_comment"), not with a regex: a regex would also eat things like "http://…" in strings.
 */
function withoutComments(source: string, node: SyntaxNode, start: number, end: number): string {
  const comments: SyntaxNode[] = [];
  const collect = (n: SyntaxNode): void => {
    if (n.range.endIndex <= start || n.range.startIndex >= end) return; // outside the span
    if (n.type.endsWith("comment")) comments.push(n);
    else n.children.forEach(collect);
  };
  collect(node);

  let text = "";
  let cursor = start;
  for (const comment of comments) {
    text += source.slice(cursor, Math.max(cursor, comment.range.startIndex));
    cursor = Math.min(end, Math.max(cursor, comment.range.endIndex));
  }
  return text + source.slice(cursor, end);
}

/**
 * @param source     full file text
 * @param outerStart where the definition really starts (first decorator, `export`…), as an index
 * @param node       the definition node itself
 * @param wrapper    the innermost transparent node around it, if any (e.g. `lexical_declaration`)
 */
export function buildSignature(
  source: string,
  outerStart: number,
  node: SyntaxNode,
  wrapper: SyntaxNode | undefined,
): string {
  const body = findBody(node);
  const end = body ? body.range.startIndex : node.range.endIndex;

  // With several declarators (`const a = 1, b = 2`), the shared prefix ("const ") goes up to the
  // FIRST declarator; then comes this declarator's own text. Otherwise `b` would get "a = 1, b = 2".
  const firstSibling = wrapper?.children.find((child) => child.type === node.type);
  const prefixEnd = firstSibling ? Math.min(firstSibling.range.startIndex, node.range.startIndex) : node.range.startIndex;
  const raw = source.slice(outerStart, prefixEnd) + withoutComments(source, node, node.range.startIndex, end);

  const oneLine = raw.replace(/\s+/g, " ").trim().replace(/[;,]$/, "").trimEnd();
  return oneLine.length > MAX_SIGNATURE_LENGTH ? `${oneLine.slice(0, MAX_SIGNATURE_LENGTH - 1)}…` : oneLine;
}
