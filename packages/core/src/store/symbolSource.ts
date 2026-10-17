/**
 * A `SymbolSource` (see `symbols/symbolRef.ts`) backed by an index snapshot: name lookups use
 * `searchSymbols`, so candidates come most important first; the list of names is read once.
 */
import type { SymbolSource } from "../symbols/symbolRef.ts";
import type { SnapshotReader } from "./types.ts";

/** How many same-named definitions a lookup brings back (enough to list and count candidates). */
const LOOKUP_LIMIT = 200;

export function readerSymbolSource(reader: SnapshotReader): SymbolSource {
  let names: Promise<string[]> | null = null;
  return {
    async byName(text, { caseSensitive }) {
      const found = await reader.searchSymbols({ text, match: "exact", caseSensitive, limit: LOOKUP_LIMIT, offset: 0 });
      return found.symbols;
    },
    byId: (id) => reader.symbol(id),
    names() {
      names ??= reader.symbolNames();
      return names;
    },
  };
}
