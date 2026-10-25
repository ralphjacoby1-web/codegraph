/**
 * The statistics the eval needs, written out (no dependency) because each one is a few lines and
 * reading them is part of understanding the numbers:
 *
 * - mean and sample standard deviation;
 * - a seeded random generator, so a bootstrap gives the same interval every time it runs;
 * - a hierarchical bootstrap for the mean difference between two configurations;
 * - the two-sided sign test (how surprising is "7 improved, 2 got worse" if nothing changed);
 * - Cohen's kappa and its quadratically weighted version, for judge-vs-human agreement.
 */

export function mean(values: readonly number[]): number {
  return values.length === 0 ? Number.NaN : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Sample standard deviation (n − 1); 0 for a single value: one repetition shows no spread. */
export function sd(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1));
}

/** The value at quantile q (0–1) of an already sorted array, interpolating between neighbors. */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

/**
 * mulberry32: a tiny, fast, seeded generator of numbers in [0, 1). Not for cryptography; enough so
 * that the same data and seed always give the same bootstrap interval (reports are reproducible).
 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One case of a paired comparison: the repetitions of configuration A and of configuration B. */
export type PairedCase = { a: readonly number[]; b: readonly number[] };

/**
 * 95% (by default) interval of the mean, over cases, of (mean of B − mean of A), by hierarchical
 * bootstrap: each iteration resamples the CASES with replacement and, inside each chosen case, its
 * repetitions of A and of B. That way the interval includes both sources of variation: which
 * questions happen to be in the dataset, and how much each answer varies between repetitions.
 * With a handful of cases it is the honest tool: it does not assume a normal distribution.
 */
export function bootstrapMeanDiff(
  cases: readonly PairedCase[],
  options: { iterations?: number; seed?: number; level?: number } = {},
): { mean: number; low: number; high: number } {
  const usable = cases.filter((c) => c.a.length > 0 && c.b.length > 0);
  const observed = mean(usable.map((c) => mean(c.b) - mean(c.a)));
  if (usable.length === 0) return { mean: Number.NaN, low: Number.NaN, high: Number.NaN };
  const iterations = options.iterations ?? 10_000;
  const level = options.level ?? 0.95;
  const random = seededRandom(options.seed ?? 1);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)] as T;
  const resampledMean = (xs: readonly number[]) => {
    let sum = 0;
    for (let i = 0; i < xs.length; i++) sum += pick(xs);
    return sum / xs.length;
  };
  const diffs: number[] = [];
  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    for (let i = 0; i < usable.length; i++) {
      const c = pick(usable);
      sum += resampledMean(c.b) - resampledMean(c.a);
    }
    diffs.push(sum / usable.length);
  }
  diffs.sort((x, y) => x - y);
  const tail = (1 - level) / 2;
  return { mean: observed, low: quantile(diffs, tail), high: quantile(diffs, 1 - tail) };
}

/**
 * Two-sided exact sign test: with `up` cases that improved and `down` that got worse (ties left
 * out), the probability of a split at least this lopsided if improving and worsening were equally
 * likely. 1 when there is nothing to test.
 */
export function signTest(up: number, down: number): number {
  const n = up + down;
  if (n === 0) return 1;
  const k = Math.min(up, down);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binomial(n, i);
  return Math.min(1, (2 * tail) / 2 ** n);
}

function binomial(n: number, k: number): number {
  let result = 1;
  for (let i = 1; i <= k; i++) result = (result * (n - k + i)) / i;
  return result;
}

/**
 * Cohen's kappa between two raters over the same items, with categories 0..k-1: agreement corrected
 * for the agreement expected by chance (1 = perfect, 0 = no better than chance). `weights:
 * "quadratic"` is the weighted version for ordinal scales (scores 0/1/2): disagreeing by two steps
 * costs four times as much as by one. NaN when every item falls in a single category (undefined).
 */
export function cohenKappa(a: readonly number[], b: readonly number[], categories: number, options: { weights?: "none" | "quadratic" } = {}): number {
  if (a.length !== b.length || a.length === 0) return Number.NaN;
  const n = a.length;
  const k = categories;
  const weight = (i: number, j: number) => (options.weights === "quadratic" ? ((i - j) / Math.max(1, k - 1)) ** 2 : i === j ? 0 : 1);
  const observed = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  for (let i = 0; i < n; i++) (observed[a[i] as number] as number[])[b[i] as number] = ((observed[a[i] as number] as number[])[b[i] as number] as number) + 1;
  const rowSums = observed.map((row) => row.reduce((s, v) => s + v, 0));
  const colSums = Array.from({ length: k }, (_, j) => observed.reduce((s, row) => s + (row[j] as number), 0));
  let disagreeObserved = 0;
  let disagreeExpected = 0;
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      disagreeObserved += weight(i, j) * ((observed[i] as number[])[j] as number);
      disagreeExpected += (weight(i, j) * (rowSums[i] as number) * (colSums[j] as number)) / n;
    }
  }
  if (disagreeExpected === 0) return Number.NaN;
  return 1 - disagreeObserved / disagreeExpected;
}
