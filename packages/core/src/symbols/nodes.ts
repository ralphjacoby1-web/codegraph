/**
 * Tiny helpers to read `SyntaxNode` trees. Shared by the walker and the rule tables.
 */
import type { SyntaxNode } from "../parsing/types.ts";

/** First child that plays the given role (`field`) in its parent, e.g. the "name" of a function. */
export function childByField(node: SyntaxNode, field: string): SyntaxNode | undefined {
  return node.children.find((child) => child.field === field);
}

/** First child with the given node type. */
export function childByType(node: SyntaxNode, type: string): SyntaxNode | undefined {
  return node.children.find((child) => child.type === type);
}

/**
 * Exact source text of a node. Works for every node, not only leaves
 * (`node.text` is only filled for leaves).
 */
export function textOf(node: SyntaxNode, source: string): string {
  return source.slice(node.range.startIndex, node.range.endIndex);
}
