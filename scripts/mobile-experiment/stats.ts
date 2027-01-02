/**
 * Compares two arms from pairs of runs. Each pair is one run of both arms, one after the other on
 * the same phone, so what differs between phones and over time drops out. Times are in ms, and a
 * negative difference means B is faster.
 */
export interface Pair {
  readonly a: number;
  readonly b: number;
}

export type Verdict = "faster" | "slower" | "same" | "not enough evidence";

export interface Comparison {
  readonly pairs: number;
  readonly medianA: number;
  readonly medianB: number;
  /** The slow tail: the 90th percentile of each arm. */
  readonly tailA: number;
  readonly tailB: number;
  readonly difference: number;
  /** Where the real difference lies, at 95% over the whole experiment. */
  readonly low: number;
  readonly high: number;
  readonly tailLow: number;
  readonly tailHigh: number;
  readonly verdict: Verdict;
}

/** The value below which `rank` of the sorted values lie, between its two neighbours. */
export function quantile(values: ReadonlyArray<number>, rank: number): number {
  const sorted = values.toSorted((left, right) => left - right);
  const at = (sorted.length - 1) * rank;
  const low = sorted[Math.floor(at)] ?? Number.NaN;
  const high = sorted[Math.ceil(at)] ?? Number.NaN;
  return low === high ? low : low + (high - low) * (at - Math.floor(at));
}
export const median = (values: ReadonlyArray<number>) => quantile(values, 0.5);

// Looking at the data several times gives chance more turns. These are Pocock's limits: with this
// level at each of n looks, a false "faster" or "slower" happens in 5% of experiments in total.
const LEVELS = [0.05, 0.0294, 0.0221, 0.0182, 0.0158];
const LOOKS = [8, 12, 16, 24, 32];

/** How many pairs to have before each look, ending at `most`. */
export function planLooks(most: number): number[] {
  const early = LOOKS.filter((pairs) => pairs < most).slice(0, LEVELS.length - 1);
  return [...early, most];
}
export const levelFor = (looks: ReadonlyArray<number>) => LEVELS[looks.length - 1]!;

/**
 * How far into the sorted averages of a Wilcoxon signed-rank test its confidence interval starts.
 * 0 when this few pairs cannot reach the level.
 */
function signedRankDepth(pairs: number, level: number): number {
  // ways[w] counts the sign patterns whose positive ranks sum to w.
  const ways = [1];
  for (let rank = 1; rank <= pairs; rank++) {
    for (let sum = (rank * (rank + 1)) / 2; sum >= 0; sum--)
      ways[sum] = (ways[sum] ?? 0) + (ways[sum - rank] ?? 0);
  }
  let depth = 0;
  for (let below = ways[0]!; (2 * below) / 2 ** pairs <= level; below += ways[depth] ?? 0)
    depth += 1;
  return depth;
}

/** The typical difference and its interval. It assumes no distribution, and outliers barely move it. */
export function pairedDifference(differences: ReadonlyArray<number>, level: number) {
  const averages: number[] = [];
  for (const [index, left] of differences.entries())
    for (const right of differences.slice(index)) averages.push((left + right) / 2);
  averages.sort((left, right) => left - right);
  const depth = signedRankDepth(differences.length, level);
  return {
    difference: median(averages),
    low: depth === 0 ? -Infinity : averages[depth - 1]!,
    high: depth === 0 ? Infinity : averages[averages.length - depth]!,
  };
}

/** Repeatable random numbers, so a report never changes when it is printed again. */
export function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The interval for the tail's difference, by drawing the pairs again and again. */
function tailDifference(pairs: ReadonlyArray<Pair>, level: number) {
  const next = random(pairs.length);
  const differences = Array.from({ length: 1_000 }, () => {
    const drawn = pairs.map(() => pairs[Math.floor(next() * pairs.length)]!);
    return (
      quantile(
        drawn.map(({ b }) => b),
        0.9,
      ) -
      quantile(
        drawn.map(({ a }) => a),
        0.9,
      )
    );
  });
  return { low: quantile(differences, level / 2), high: quantile(differences, 1 - level / 2) };
}

/** `worthwhile` is the smallest difference in ms that matters. Anything smaller counts as the same. */
export function judge(
  { low, high }: { readonly low: number; readonly high: number },
  worthwhile: number,
): Verdict {
  if (low >= -worthwhile && high <= worthwhile) return "same";
  if (high < 0) return "faster";
  return low > 0 ? "slower" : "not enough evidence";
}

export function compare(pairs: ReadonlyArray<Pair>, level: number, worthwhile: number): Comparison {
  const a = pairs.map((pair) => pair.a);
  const b = pairs.map((pair) => pair.b);
  const { difference, low, high } = pairedDifference(
    pairs.map((pair) => pair.b - pair.a),
    level,
  );
  const tail = tailDifference(pairs, level);
  return {
    pairs: pairs.length,
    medianA: median(a),
    medianB: median(b),
    tailA: quantile(a, 0.9),
    tailB: quantile(b, 0.9),
    difference,
    low,
    high,
    tailLow: tail.low,
    tailHigh: tail.high,
    verdict: judge({ low, high }, worthwhile),
  };
}
