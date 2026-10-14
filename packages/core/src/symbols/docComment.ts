/**
 * Turns a raw doc comment (JSDoc, Javadoc or Python docstring) into a short summary.
 *
 * The goal is a compact hint for the LLM and the repo map, not the full documentation:
 * we keep only the first sentence of the first paragraph, without tags or markup.
 */

const MAX_DOC_LENGTH = 200;

/**
 * Removes comment delimiters and leading asterisks:
 * "/**\n * Adds two numbers.\n *\/" → ["Adds two numbers."]
 */
function stripDelimiters(raw: string): string[] {
  const body = raw
    .replace(/^\/\*\*+/, "") // opening /**
    .replace(/\*+\/$/, "") // closing */
    .replace(/^[rubfRUBF]*("""|'''|"|')/, "") // opening Python quotes, with prefixes like r"""
    .replace(/("""|'''|"|')$/, ""); // closing Python quotes
  return body.split(/\r?\n/).map((line) => line.replace(/^\s*\*?\s?/, "").trimEnd());
}

/**
 * Summarizes a doc comment. Returns null if nothing useful is left.
 *
 * Steps: strip delimiters → stop at the first tag line (`@param`, `@return`…) → keep the first
 * paragraph, up to any list → drop inline markup (`{@link Foo}` → "Foo", HTML tags) → keep the first sentence →
 * cap at 200 characters.
 */
export function summarizeDoc(raw: string): string | null {
  const lines = stripDelimiters(raw);
  const paragraph: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("@")) break;
    // A list ("- item", "* item", "1. item") ends the summary: the intro line is enough.
    if (paragraph.length > 0 && /^([-*+]|\d+[.)])\s/.test(trimmed)) break;
    if (trimmed === "") {
      if (paragraph.length > 0) break; // end of the first paragraph
      continue; // skip leading blank lines
    }
    paragraph.push(trimmed);
  }

  const text = paragraph
    .join(" ")
    .replace(/\{@\w+\s+([^}]*)\}/g, "$1") // {@link Foo} / {@code x} → Foo / x
    .replace(/<[^>]+>/g, "") // HTML tags (common in Javadoc)
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return null;

  // First sentence: up to a ".", "!" or "?" followed by a space or the end.
  const sentence = /^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
  return sentence.length > MAX_DOC_LENGTH ? `${sentence.slice(0, MAX_DOC_LENGTH - 1)}…` : sentence;
}
