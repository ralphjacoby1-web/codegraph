import type { SourceLine } from "./types.ts";

const TAB_WIDTH = 4;

/** Parte el texto en líneas ("\n" o "\r\n"). Un "\n" final no genera una línea vacía extra. */
export function splitLines(source: string): string[] {
  if (source === "") return [];
  const lines = source.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function indentOf(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += TAB_WIDTH;
    else break;
  }
  return width;
}

/** Fallback para lenguajes sin gramática: cada línea con su número e indentación. */
export function parseLines(source: string): SourceLine[] {
  return splitLines(source).map((text, i) => {
    const isBlank = text.trim() === "";
    return { line: i + 1, text, indent: isBlank ? 0 : indentOf(text), isBlank };
  });
}
