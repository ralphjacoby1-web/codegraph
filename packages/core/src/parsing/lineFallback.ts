/**
 * Line fallback for languages without a grammar.
 *
 * Without a grammar there is no structure to extract, so we keep the most useful raw material:
 * each line with its number, text and indentation width (indentation hints at nesting).
 */
import type { SourceLine } from "./types.ts";

const TAB_WIDTH = 4;

/** Splits text into lines ("\n" or "\r\n"). A trailing "\n" does not produce an extra empty line. */
export function splitLines(source: string): string[] {
  if (source === "") return [];
  const lines = source.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Width of the leading whitespace, counting a tab as TAB_WIDTH columns. */
function indentOf(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += TAB_WIDTH;
    else break;
  }
  return width;
}

/** Fallback "parse": every line with its number and indentation. */
export function parseLines(source: string): SourceLine[] {
  return splitLines(source).map((text, i) => {
    const isBlank = text.trim() === "";
    return { line: i + 1, text, indent: isBlank ? 0 : indentOf(text), isBlank };
  });
}
