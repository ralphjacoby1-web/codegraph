/**
 * Keyword search helpers (the BM25 half of the hybrid search).
 *
 * BM25 is the classic ranking of search engines: a chunk scores higher the more times it contains
 * the query's words, weighted by how RARE each word is in the whole repo (a word that appears
 * everywhere, like "self", says little). SQLite's FTS5 implements it (`bm25()`); this module only
 * prepares the text going in and the query going out:
 *
 * - Indexed text: the chunk's text plus its camelCase identifiers split into words
 *   (`insertInFosterParent` → "insert in foster parent"), so a query in plain words matches Java
 *   or TypeScript names. snake_case needs nothing: FTS5's tokenizer already splits on "_". The
 *   table uses the Porter stemmer, so "allocate", "allocation" and "allocated" are one word.
 * - Query: the words of the question joined with OR (any word may match; BM25 ranks), quoted so
 *   characters that mean something to FTS5 (`-`, `:`, `*`, `"`) cannot break the query. Very common
 *   English words are dropped: they match everything and only slow the search down.
 */

const STOPWORDS = new Set(
  (
    "a an and are as at be by can do does for from has have how i if in into is it its of on or so " +
    "that the their then there these this to was what when where which who why will with without " +
    "you your does did get gets got use used using"
  ).split(" "),
);

/** "insertInFosterParent" → ["insert", "in", "foster", "parent"]; "HTTPAdapter" → ["http", "adapter"]. */
export function splitIdentifier(word: string): string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/** The text indexed for keywords: the chunk's text plus the parts of its camelCase identifiers. */
export function keywordBody(text: string): string {
  const parts = new Set<string>();
  for (const word of text.match(/[A-Za-z][A-Za-z0-9]*[a-z][A-Z][A-Za-z0-9]*/g) ?? []) {
    for (const p of splitIdentifier(word)) parts.add(p);
  }
  return parts.size > 0 ? `${text}\n${[...parts].join(" ")}` : text;
}

/** The words of a query that are worth searching for (lowercase, without stopwords, deduplicated). */
export function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const word of query.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    for (const part of [word, ...splitIdentifier(word)]) {
      for (const t of part.toLowerCase().split("_")) {
        if (t.length >= 2 && !STOPWORDS.has(t)) terms.add(t);
      }
    }
  }
  return [...terms];
}

/** An FTS5 MATCH expression: the terms quoted and joined with OR, or null if nothing is left. */
export function ftsQuery(query: string): string | null {
  const terms = queryTerms(query);
  return terms.length === 0 ? null : terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}
