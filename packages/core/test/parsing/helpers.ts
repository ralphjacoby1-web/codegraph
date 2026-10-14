import { expect } from "vitest";
import type { ParsedFile, ParsedTree, SyntaxNode } from "../../src/index.ts";

/** Every node of the subtree (including `node`) with that type, in order of appearance. */
export function findAll(node: SyntaxNode, type: string): SyntaxNode[] {
  const found = node.type === type ? [node] : [];
  return found.concat(node.children.flatMap((child) => findAll(child, type)));
}

/** Child playing that `field` role in its parent, e.g. a function's "name". */
export function childByField(node: SyntaxNode, field: string): SyntaxNode | undefined {
  return node.children.find((child) => child.field === field);
}

/** Asserts the result is a tree and returns it already narrowed to the ParsedTree type. */
export function expectTree(parsed: ParsedFile): ParsedTree {
  expect(parsed.kind).toBe("tree");
  if (parsed.kind !== "tree") throw new Error("se esperaba un árbol");
  return parsed;
}
