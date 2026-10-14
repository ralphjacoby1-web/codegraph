import { extractSymbols, parseSource, type CodeSymbol, type FileSymbols } from "../../src/index.ts";

/** Parses a snippet and extracts its symbols. */
export async function symbolsOf(code: string, language: string, path = "snippet"): Promise<FileSymbols> {
  return extractSymbols(await parseSource(code, language, path));
}

/** Compact view for assertions: [qualifiedName, kind, startLine, endLine]. */
export function outline(result: FileSymbols): [string, string, number, number][] {
  return result.symbols.map((s) => [s.qualifiedName, s.kind, s.range.start.line, s.range.end.line]);
}

/** The symbol with this qualified name (first one if there are duplicates); throws if missing. */
export function get(result: FileSymbols, qualifiedName: string): CodeSymbol {
  const symbol = result.symbols.find((s) => s.qualifiedName === qualifiedName);
  if (!symbol) throw new Error(`no hay símbolo ${qualifiedName}`);
  return symbol;
}
