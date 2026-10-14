/**
 * Stable symbol ids.
 *
 * Format: `path#qualifiedName<suffix>:kind`, e.g.
 *   "src/app.ts#Foo.bar:method"
 *   "src/App.java#App.run(int):method"     (Java: parameter types as suffix)
 *   "app.py#handler:function~2"            (second definition with the same id)
 *
 * The id never contains line numbers, so inserting or deleting lines elsewhere in the file
 * leaves it unchanged. It only changes when the symbol itself is renamed, moved to another
 * container, or changes kind — which is what we want.
 */
import type { Draft } from "./extract.ts";
import type { CodeSymbol } from "./types.ts";

/**
 * Turns drafts (in source order) into final symbols with ids.
 *
 * Collisions that remain after the kind and the Java suffix (Python redefinitions, a getter and
 * a setter with the same name, `@overload`…) get "~2", "~3"… in order of appearance. The first
 * one keeps the plain id, so it does not change when a duplicate is added further down.
 */
export function assignIds(drafts: readonly Draft[], path: string, language: string): CodeSymbol[] {
  const ids = new Map<Draft, string>();
  const seen = new Map<string, number>();
  for (const draft of drafts) {
    const base = `${path}#${draft.qualifiedName}${draft.idSuffix}:${draft.kind}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    ids.set(draft, count === 1 ? base : `${base}~${count}`);
  }

  // Second loop: a container may come AFTER its member in the file (CommonJS), so every id
  // must exist before looking up `containerId`.
  return drafts.map((draft) => ({
    id: ids.get(draft) ?? "",
    name: draft.name,
    qualifiedName: draft.qualifiedName,
    kind: draft.kind,
    path,
    language,
    range: draft.range,
    nameRange: draft.nameNode.range,
    containerId: draft.container ? (ids.get(draft.container) ?? null) : null,
    signature: draft.signature,
    exported: draft.exported ?? false,
    doc: draft.doc,
  }));
}
