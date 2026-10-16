/**
 * Token counting for the repo map.
 *
 * The real count depends on the model's tokenizer (cl100k, o200k, Claude's…), and loading one is
 * slow and adds a dependency to `core`. So the default is an approximation, and the real tokenizer
 * can be injected through `RepoMapOptions.countTokens`.
 *
 * Why chars / 3: measured on maps of this repo and of express, real tokenizers give 3.3 to 3.7
 * characters per token for this kind of text (paths, identifiers, signatures). Dividing by 3
 * OVERestimates by about 10-22%: a map built with this budget fits in the real one. It is a margin
 * on purpose; underestimating would overflow the model's context. (Non-ASCII text, like CJK docs,
 * has fewer characters per token: inject a real tokenizer for it.)
 */
import type { TokenCounter } from "./types.ts";

export const CHARS_PER_TOKEN = 3;

/** ceil(characters / 3). Subadditive: approx(a + b) <= approx(a) + approx(b), which the map relies on. */
export const approxTokens: TokenCounter = (text) => Math.ceil(text.length / CHARS_PER_TOKEN);
