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
 *   English and Spanish words are dropped: they match everything (in Saleor, the Spanish ones match
 *   the language list in `core/languages.py`) and only add noise.
 *
 * Accents: the query terms are folded (`qué` → `que`, `pagó` → `pago`). FTS5's `unicode61`
 * tokenizer already removes diacritics from the indexed text and from each query term
 * (`remove_diacritics=1`, its default), so the match itself does not change; folding here keeps the
 * stopword list to one spelling per word, avoids sending the same term twice, and shows the user the
 * terms that are actually searched. Keeping the accents would only be right if the tokenizer kept
 * them too, and changing the tokenizer would mean rebuilding every stored keyword index.
 */

/**
 * Version of the query side of BM25 (`queryTerms`). It does not change what is stored (the indexed
 * text is `keywordBody`, versioned by `EMBED_VERSION`), but it changes which chunks a query finds:
 * evaluation runs record it, so runs with different versions are known not to be comparable in the
 * `bm25` and `hybrid` modes. 1 = the phase 11 query (English stopwords, split non-ASCII words);
 * 2 = Spanish stopwords and folded accents.
 */
export const KEYWORD_QUERY_VERSION = "2";

const ENGLISH_STOPWORDS =
  "a about all an and any are as at be been but by can could did do does for from get gets got has have " +
  "how i if in into is it its me my no not of on one or our should so than that the their them then there " +
  "these they this to us use used using was we were what when where which who why will with without " +
  "would you your";

/**
 * Spanish function words and the verbs every question uses ("¿qué pasa con…?", "¿cómo se hace…?"),
 * written without accents (terms are folded before the lookup). Content words stay, even common
 * ones like "pedido": in a Spanish codebase they are what the user is looking for.
 */
const SPANISH_STOPWORDS =
  "a al algo algun alguna algunas alguno algunos ante antes aqui asi cada como con contra cual cuales " +
  "cuando cuanta cuantas cuanto cuantos de del desde donde durante e el ella ellas ellos en entre era " +
  "es esa esas ese eso esos esta estan estar estas este esto estos fue fueron ha hace hacen hacer han " +
  "hasta hay la las le les lo los mas me mi mis muy ni no nos o otra otras otro otros para pero poco por " +
  "porque puede pueden que quien quienes se sea ser si sin sobre son su sus tambien te tiene tienen todo " +
  "todos tu tus un una unas uno unos y ya yo";

const STOPWORDS = new Set(`${ENGLISH_STOPWORDS} ${SPANISH_STOPWORDS}`.split(" "));

/** "Qué" → "que", "pagó" → "pago", "año" → "ano": what FTS5's unicode61 tokenizer does to the indexed text. */
export function foldDiacritics(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").normalize("NFC");
}

/**
 * "insertInFosterParent" → ["insert", "in", "foster", "parent"]; "HTTPAdapter" → ["http", "adapter"].
 * Letters outside ASCII are letters too ("configuraciónDePrecios" → ["configuración", "de",
 * "precios"]); before, "qué" came out as "qu". On ASCII input the result is the same as always,
 * which matters because `keywordBody` (the stored text) uses it.
 */
export function splitIdentifier(word: string): string[] {
  return word
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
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

/**
 * The words of a query that are worth searching for: lowercase, accents folded, without stopwords,
 * deduplicated. An identifier yields itself and its parts (`deleteExpired` → "deleteexpired",
 * "delete", "expired"; `delete_expired` → "delete", "expired", as FTS5 splits on "_").
 */
export function queryTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const word of foldDiacritics(query).match(/[\p{L}\p{N}_]+/gu) ?? []) {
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
