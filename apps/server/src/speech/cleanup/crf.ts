export type Crf = {
  readonly start: ReadonlyArray<number>;
  readonly end: ReadonlyArray<number>;
  /** Indexed `[from][to]`. */
  readonly trans: ReadonlyArray<ReadonlyArray<number>>;
};

const NEG = Number.NEGATIVE_INFINITY;

function argmax(values: ReadonlyArray<number>): number {
  let best = 0;
  let score = NEG;
  values.forEach((value, i) => {
    if (value > score) {
      best = i;
      score = value;
    }
  });
  return best;
}

function lse(values: ReadonlyArray<number>): number {
  let acc = NEG;
  for (const value of values) {
    if (acc === NEG) acc = value;
    else if (value !== NEG)
      acc = Math.max(acc, value) + Math.log1p(Math.exp(-Math.abs(acc - value)));
  }
  return acc;
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

type Sparse = readonly [Int32Array, Float64Array];
const compiled = new WeakMap<Crf, { in: Sparse[]; out: Sparse[] }>();
const actionCache = new WeakMap<Crf, Map<number, Crf>>();

function compile(crf: Crf) {
  const hit = compiled.get(crf);
  if (hit) return hit;
  const s = range(crf.start.length);
  const mk = (fn: (a: number, b: number) => number): Sparse[] =>
    s.map((a) => {
      const ids = Int32Array.from(s.filter((b) => fn(a, b) !== NEG));
      return [ids, Float64Array.from(ids, (b) => fn(a, b))];
    });
  const c = { in: mk((j, i) => crf.trans[i]![j]!), out: mk((i, j) => crf.trans[i]![j]!) };
  compiled.set(crf, c);
  return c;
}

function logSum([ids, w]: Sparse, prev: ArrayLike<number>, row?: ArrayLike<number>): number {
  let max = NEG;
  for (let k = 0; k < ids.length; k += 1)
    max = Math.max(max, w[k]! + prev[ids[k]!]! + (row ? row[ids[k]!]! : 0));
  if (max === NEG) return NEG;
  let sum = 0;
  for (let k = 0; k < ids.length; k += 1)
    sum += Math.exp(w[k]! + prev[ids[k]!]! + (row ? row[ids[k]!]! : 0) - max);
  return max + Math.log(sum);
}

function viterbi(crf: Crf, emissions: ReadonlyArray<ReadonlyArray<number>>): number[] {
  if (emissions.length === 0) return [];
  const n = crf.start.length;
  const states = range(n);
  const c = compile(crf);
  let prev = states.map((j) => crf.start[j]! + emissions[0]![j]!);
  const back: number[][] = [states.map(() => 0)];
  for (let t = 1; t < emissions.length; t += 1) {
    const row = emissions[t]!;
    const pointers: number[] = [];
    prev = c.in.map(([from, w], j) => {
      let best = 0;
      let score = NEG;
      for (let k = 0; k < from.length; k += 1) {
        const v = prev[from[k]!]! + w[k]!;
        if (v > score) {
          best = from[k]!;
          score = v;
        }
      }
      pointers.push(best);
      return score + row[j]!;
    });
    back.push(pointers);
  }
  const path = emissions.map(() => 0);
  path[path.length - 1] = argmax(states.map((i) => prev[i]! + crf.end[i]!));
  for (let t = path.length - 1; t > 0; t -= 1) path[t - 1] = back[t]![path[t]!]!;
  return path;
}

function forward(
  crf: Crf,
  row: ReadonlyArray<number>,
  prev: ReadonlyArray<number>,
  deleted: boolean,
): number[] {
  const c = compile(crf);
  return c.in.map((s, j) => (deleted && j === 0 ? NEG : row[j]! + logSum(s, prev)));
}

function posteriors(crf: Crf, emissions: ReadonlyArray<ReadonlyArray<number>>) {
  const n = emissions.length;
  const states = range(crf.start.length);
  const c = compile(crf);
  const alpha: number[][] = [states.map((j) => crf.start[j]! + emissions[0]![j]!)];
  for (let t = 1; t < n; t += 1) alpha.push(forward(crf, emissions[t]!, alpha[t - 1]!, false));
  const beta = Array.from({ length: n }, () => new Float64Array(states.length));
  beta[n - 1]!.set(crf.end);
  for (let t = n - 2; t >= 0; t -= 1)
    for (let i = 0; i < states.length; i += 1)
      beta[t]![i] = logSum(c.out[i]!, beta[t + 1]!, emissions[t + 1]!);
  const z = lse(states.map((i) => alpha[n - 1]![i]! + crf.end[i]!));
  return Number.isFinite(z) ? { alpha, beta, z } : undefined;
}

/**
 * Viterbi, then each maximal non-KEEP run is kept only when the joint posterior that every
 * position in it is non-KEEP (summed over legal paths, not token marginals) clears `floor`.
 */
export function gated(
  crf: Crf,
  emissions: ReadonlyArray<ReadonlyArray<number>>,
  floor: number,
): number[] {
  const path = viterbi(crf, emissions);
  if (path.every((state) => state === 0)) return path;
  const post = posteriors(crf, emissions);
  if (!post) return path.map(() => 0);
  const n = path.length;
  const states = range(crf.start.length);
  let a = 0;
  while (a < n) {
    if (path[a] === 0) {
      a += 1;
      continue;
    }
    let b = a;
    while (b < n && path[b] !== 0) b += 1;
    let restricted = [...post.alpha[a]!];
    restricted[0] = NEG;
    for (let t = a + 1; t < b; t += 1) restricted = forward(crf, emissions[t]!, restricted, true);
    const mass = lse(states.slice(1).map((j) => restricted[j]! + post.beta[b - 1]![j]!));
    if (Math.exp(mass - post.z) < floor) path.fill(0, a, b);
    a = b;
  }
  return path;
}

/** Gates each BIO run `[B_k, I_k, ...]` by its exact marginal posterior. */
export function gatedBio(
  crf: Crf,
  emissions: ReadonlyArray<ReadonlyArray<number>>,
  floor: number,
): number[] {
  const path = viterbi(crf, emissions);
  if (path.every((state) => state % 2 === 0)) return path.fill(0);
  const post = posteriors(crf, emissions);
  if (!post) return path.map(() => 0);
  const n = path.length;
  let a = 0;
  while (a < n) {
    if (path[a]! % 2 === 0) {
      path[a] = 0;
      a += 1;
      continue;
    }
    const inside = path[a]! + 1;
    let b = a + 1;
    let internal = 0;
    while (b < n && path[b] === inside) {
      internal += crf.trans[path[b - 1]!]![inside]! + emissions[b]![inside]!;
      b += 1;
    }
    // The run must stop at `b`, so the right boundary excludes paths that continue `inside`.
    const last = path[b - 1]!;
    const exit =
      b === n
        ? crf.end[last]!
        : lse(
            range(crf.start.length)
              .filter((j) => j !== inside)
              .map((j) => crf.trans[last]![j]! + emissions[b]![j]! + post.beta[b]![j]!),
          );
    const mass = post.alpha[a]![path[a]!]! + internal + exit;
    if (Math.exp(mass - post.z) < floor) path.fill(0, a, b);
    a = b;
  }
  return path;
}

const begins = (j: number) => [0, 1, 3, 4, 7, 8, 11].includes(j);

function actionAllowed(i: number, j: number): boolean {
  switch (i) {
    case 4:
    case 5:
      return j === 5 || j === 6;
    case 8:
    case 9:
      return j === 9 || j === 10;
    case 11:
    case 12:
      return j === 12 || j === 13;
    case 1:
    case 2:
      return j === 2 || begins(j);
    case 13:
    case 14:
      return j === 14 || begins(j);
    default:
      return begins(j);
  }
}

/** The learned action CRF with its hard structure and a once-per-span KEEP exit bias. */
export function actionCrf(weights: Crf, keepBias: number): Crf {
  const hit = actionCache.get(weights)?.get(keepBias);
  if (hit) return hit;
  const states = range(15);
  const built = {
    start: states.map((j) => (begins(j) ? weights.start[j]! - (j !== 0 ? keepBias : 0) : NEG)),
    end: states.map((j) => ([4, 5, 8, 9, 11, 12].includes(j) ? NEG : weights.end[j]!)),
    trans: states.map((i) =>
      states.map((j) =>
        actionAllowed(i, j) ? weights.trans[i]![j]! - (i === 0 && j !== 0 ? keepBias : 0) : NEG,
      ),
    ),
  };
  actionCache.set(weights, (actionCache.get(weights) ?? new Map()).set(keepBias, built));
  return built;
}

const SPAN_STATES = range(11);
const isInsideSpan = (j: number) => j >= 2 && j % 2 === 0;
const STATIC_SPAN_CRF: Crf = {
  start: SPAN_STATES.map((j) => (isInsideSpan(j) ? NEG : 0)),
  end: SPAN_STATES.map(() => 0),
  trans: SPAN_STATES.map((i) =>
    SPAN_STATES.map((j) => (isInsideSpan(j) && i !== j && i !== j - 1 ? NEG : 0)),
  ),
};

/** Zero-weight BIO CRF: an inside tag only follows its own begin or inside tag. */
export function spanCrf(): Crf {
  return STATIC_SPAN_CRF;
}
