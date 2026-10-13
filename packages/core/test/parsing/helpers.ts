import { expect } from "vitest";
import type { ParsedFile, ParsedTree, SyntaxNode } from "../../src/index.ts";

/** Todos los nodos del subárbol (incluido `node`) con ese tipo, en orden de aparición. */
export function findAll(node: SyntaxNode, type: string): SyntaxNode[] {
  const found = node.type === type ? [node] : [];
  return found.concat(node.children.flatMap((child) => findAll(child, type)));
}

/** Hijo con ese `field` (rol en el padre), ej. el "name" de una función. */
export function childByField(node: SyntaxNode, field: string): SyntaxNode | undefined {
  return node.children.find((child) => child.field === field);
}

/** Afirma que es un árbol y lo devuelve ya angostado al tipo ParsedTree. */
export function expectTree(parsed: ParsedFile): ParsedTree {
  expect(parsed.kind).toBe("tree");
  if (parsed.kind !== "tree") throw new Error("se esperaba un árbol");
  return parsed;
}
