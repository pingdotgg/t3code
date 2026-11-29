import * as Schema from "effect/Schema";

export interface SeededRng {
  readonly next: () => number;
  readonly int: (min: number, max: number) => number;
  readonly bool: (probability?: number) => boolean;
  readonly pick: <T>(items: ReadonlyArray<T>) => T;
}

function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number): number => {
    if (max <= min) return min;
    return min + Math.floor(next() * (max - min + 1));
  };
  const bool = (probability = 0.5): boolean => next() < probability;
  const pick = <T>(items: ReadonlyArray<T>): T => {
    if (items.length === 0) {
      throw new Error("Cannot pick from an empty array.");
    }
    return items[int(0, items.length - 1)]!;
  };
  return { next, int, bool, pick };
}

export interface Arbitrary<T> {
  readonly generate: (rng: SeededRng, size: number) => T;
  readonly shrink: (value: T) => Iterable<T>;
}

function* shrinkInteger(value: number, target: number): Iterable<number> {
  if (value === target) return;
  let step = value - target;
  while (step !== 0) {
    yield value - step;
    step = Math.trunc(step / 2);
  }
}

function* shrinkArray<T>(
  items: ReadonlyArray<T>,
  minLength: number,
  shrinkItem: (item: T) => Iterable<T>,
): Iterable<ReadonlyArray<T>> {
  if (items.length > minLength) {
    const half = Math.max(minLength, Math.floor(items.length / 2));
    if (half < items.length) {
      yield items.slice(0, half);
      yield items.slice(items.length - half);
    }
    for (let index = 0; index < items.length; index += 1) {
      yield [...items.slice(0, index), ...items.slice(index + 1)];
    }
  }
  for (let index = 0; index < items.length; index += 1) {
    for (const candidate of shrinkItem(items[index]!)) {
      const next = items.slice();
      next[index] = candidate;
      yield next;
    }
  }
}

const ASCII_ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_./:@!?,()[] ";

const UNICODE_TOKENS: ReadonlyArray<string> = [
  "a",
  "Z",
  "0",
  " ",
  "-",
  "_",
  ".",
  "/",
  ":",
  "\n",
  "\r",
  "\r\n",
  "\t",
  "\uFEFF",
  "\u200B",
  "é",
  "ç",
  "ã",
  "中",
  "🚀",
  "🔥",
  "🧪",
  "👨‍👩‍👧‍👦",
  "🇺🇸",
  "e\u0301",
  "(",
  ")",
  "[",
  "]",
  "@",
];

const PATH_SEGMENTS: ReadonlyArray<string> = [
  "bot",
  "Bot",
  "BOT",
  "memory.md",
  "MEMORY.md",
  "notes",
  "..",
  ".",
  "sub-dir",
  "a b",
  "café",
  "🚀",
  "file\0name",
  "",
];

const EDGE_TIMESTAMPS_MS: ReadonlyArray<number> = [
  Date.parse("2024-02-28T23:59:00.000Z"),
  Date.parse("2024-02-29T00:00:00.000Z"),
  Date.parse("2024-02-29T23:59:59.000Z"),
  Date.parse("2024-03-10T01:30:00.000Z"),
  Date.parse("2024-03-10T06:59:00.000Z"),
  Date.parse("2024-03-10T07:00:00.000Z"),
  Date.parse("2024-03-31T00:59:00.000Z"),
  Date.parse("2024-11-03T05:30:00.000Z"),
  Date.parse("2024-11-03T06:30:00.000Z"),
  Date.parse("2024-12-31T23:59:00.000Z"),
  Date.parse("2025-01-01T00:00:00.000Z"),
  Date.parse("2026-03-08T06:59:30.000Z"),
  Date.parse("2026-11-01T05:30:00.000Z"),
  Date.parse("2028-02-29T12:00:00.000Z"),
];

export const arb = {
  boolean: (): Arbitrary<boolean> => ({
    generate: (rng) => rng.bool(),
    shrink: function* (value) {
      if (value) yield false;
    },
  }),

  integer: (min: number, max: number): Arbitrary<number> => {
    const target = min <= 0 && max >= 0 ? 0 : min;
    return {
      generate: (rng) => rng.int(min, max),
      shrink: (value) => shrinkInteger(value, target),
    };
  },

  constantFrom: <T>(...values: ReadonlyArray<T>): Arbitrary<T> => {
    if (values.length === 0) {
      throw new Error("constantFrom requires at least one value.");
    }
    return {
      generate: (rng) => rng.pick(values),
      shrink: function* (value) {
        const index = values.indexOf(value);
        if (index > 0) yield values[0]!;
      },
    };
  },

  oneOf: <T>(...arbitraries: ReadonlyArray<Arbitrary<T>>): Arbitrary<T> => {
    if (arbitraries.length === 0) {
      throw new Error("oneOf requires at least one arbitrary.");
    }
    return {
      generate: (rng, size) => rng.pick(arbitraries).generate(rng, size),
      shrink: (value) => arbitraries[0]!.shrink(value),
    };
  },

  array: <T>(
    item: Arbitrary<T>,
    options: { readonly minLength?: number; readonly maxLength?: number } = {},
  ): Arbitrary<ReadonlyArray<T>> => {
    const minLength = options.minLength ?? 0;
    const maxLength = options.maxLength ?? 12;
    return {
      generate: (rng, size) => {
        const upper = Math.max(minLength, Math.min(maxLength, minLength + size));
        const length = rng.int(minLength, upper);
        const result: Array<T> = [];
        for (let index = 0; index < length; index += 1) {
          result.push(item.generate(rng, size));
        }
        return result;
      },
      shrink: (value) => shrinkArray(value, minLength, item.shrink),
    };
  },

  record: <Shape extends Record<string, unknown>>(shape: {
    readonly [K in keyof Shape]: Arbitrary<Shape[K]>;
  }): Arbitrary<{ readonly [K in keyof Shape]: Shape[K] }> => {
    type Output = { readonly [K in keyof Shape]: Shape[K] };
    const keys = Object.keys(shape) as Array<keyof Shape>;
    return {
      generate: (rng, size) => {
        const result = {} as { [K in keyof Shape]: Shape[K] };
        for (const key of keys) {
          result[key] = shape[key].generate(rng, size);
        }
        return result as Output;
      },
      shrink: function* (value) {
        for (const key of keys) {
          for (const candidate of shape[key].shrink(value[key])) {
            yield { ...value, [key]: candidate };
          }
        }
      },
    };
  },

  string: (
    options: {
      readonly minLength?: number;
      readonly maxLength?: number;
      readonly alphabet?: string;
    } = {},
  ): Arbitrary<string> => {
    const minLength = options.minLength ?? 0;
    const maxLength = options.maxLength ?? 24;
    const alphabet = options.alphabet ?? ASCII_ALPHABET;
    return {
      generate: (rng, size) => {
        const upper = Math.max(minLength, Math.min(maxLength, minLength + size));
        const length = rng.int(minLength, upper);
        let out = "";
        for (let index = 0; index < length; index += 1) {
          out += alphabet[rng.int(0, alphabet.length - 1)]!;
        }
        return out;
      },
      shrink: function* (value) {
        if (value.length <= minLength) return;
        const half = Math.max(minLength, Math.floor(value.length / 2));
        if (half < value.length) yield value.slice(0, half);
        for (let index = 0; index < value.length; index += 1) {
          yield value.slice(0, index) + value.slice(index + 1);
        }
      },
    };
  },

  unicodeString: (
    options: { readonly minLength?: number; readonly maxLength?: number } = {},
  ): Arbitrary<string> => {
    const minLength = options.minLength ?? 0;
    const maxLength = options.maxLength ?? 20;
    const tokenArb = arb.array(arb.constantFrom(...UNICODE_TOKENS), { minLength, maxLength });
    return {
      generate: (rng, size) => tokenArb.generate(rng, size).join(""),
      shrink: function* (value) {
        const units = Array.from(value);
        if (units.length <= minLength) return;
        const half = Math.max(minLength, Math.floor(units.length / 2));
        if (half < units.length) yield units.slice(0, half).join("");
        for (let index = 0; index < units.length; index += 1) {
          yield [...units.slice(0, index), ...units.slice(index + 1)].join("");
        }
      },
    };
  },

  pathString: (): Arbitrary<string> => ({
    generate: (rng, size) => {
      const count = rng.int(1, Math.max(2, Math.min(6, size)));
      const prefix = rng.bool(0.25) ? "/" : "";
      const parts: Array<string> = [];
      for (let index = 0; index < count; index += 1) {
        parts.push(rng.pick(PATH_SEGMENTS));
      }
      return `${prefix}${parts.join("/")}`;
    },
    shrink: function* (value) {
      const parts = value.split("/");
      if (parts.length <= 1) return;
      for (let index = 0; index < parts.length; index += 1) {
        const next = [...parts.slice(0, index), ...parts.slice(index + 1)].join("/");
        if (next.length > 0 && next !== value) yield next;
      }
    },
  }),

  timestampMs: (
    options: { readonly minMs?: number; readonly maxMs?: number } = {},
  ): Arbitrary<number> => {
    const minMs = options.minMs ?? Date.parse("2020-01-01T00:00:00.000Z");
    const maxMs = options.maxMs ?? Date.parse("2030-12-31T23:59:59.000Z");
    return {
      generate: (rng) => {
        if (rng.bool(0.35)) {
          return rng.pick(EDGE_TIMESTAMPS_MS);
        }
        return minMs + Math.floor(rng.next() * (maxMs - minMs));
      },
      shrink: (value) => shrinkInteger(value, EDGE_TIMESTAMPS_MS[0]!),
    };
  },

  parentGraph: (
    nodeCount: number,
    options: { readonly allowCycles?: boolean } = {},
  ): Arbitrary<ReadonlyArray<number | null>> => ({
    generate: (rng) => {
      const parents: Array<number | null> = [];
      for (let node = 0; node < nodeCount; node += 1) {
        if (options.allowCycles) {
          parents.push(rng.bool(0.25) ? null : rng.int(0, nodeCount - 1));
        } else {
          parents.push(node === 0 || rng.bool(0.3) ? null : rng.int(0, node - 1));
        }
      }
      return parents;
    },
    shrink: function* (parents) {
      for (let node = 0; node < parents.length; node += 1) {
        if (parents[node] !== null) {
          const next = parents.slice();
          next[node] = null;
          yield next;
        }
      }
    },
  }),

  map: <A, B>(base: Arbitrary<A>, mapFn: (value: A) => B): Arbitrary<B> => ({
    generate: (rng, size) => mapFn(base.generate(rng, size)),
    shrink: function* () {
      // Mapped values without inverse cannot shrink directly; prefer shrinking pre-map records.
    },
  }),
};

export interface PropertyCheckOptions {
  readonly runs?: number;
  readonly seed?: number;
  readonly maxShrinkSteps?: number;
}

export class PropertyCheckError extends Schema.TaggedError<PropertyCheckError>()(
  "PropertyCheckError",
  {
    seed: Schema.Number,
    runIndex: Schema.Number,
    originalInput: Schema.Unknown,
    shrunkInput: Schema.Unknown,
    failureMessage: Schema.String,
  },
) {
  override get message(): string {
    return `Property failed after ${this.runIndex + 1} run(s) (seed=${this.seed}): ${this.failureMessage}\nShrunk counterexample: ${JSON.stringify(this.shrunkInput)}`;
  }
}

function failureMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function forAll<T>(
  arbitrary: Arbitrary<T>,
  property: (value: T) => void | boolean,
  options: PropertyCheckOptions = {},
): void {
  const runs = options.runs ?? 150;
  const seed = options.seed ?? 0x5eed1234;
  const maxShrinkSteps = options.maxShrinkSteps ?? 200;
  const rng = createSeededRng(seed);

  const check = (candidate: T): string | null => {
    try {
      const outcome = property(candidate);
      return outcome === false ? "Property predicate returned false." : null;
    } catch (error) {
      return failureMessageOf(error);
    }
  };

  for (let runIndex = 0; runIndex < runs; runIndex += 1) {
    const size = Math.min(24, 2 + Math.floor((runIndex / Math.max(1, runs)) * 22));
    const original = arbitrary.generate(rng, size);
    const initialFailure = check(original);
    if (initialFailure === null) continue;

    let best = original;
    let bestFailure = initialFailure;
    let shrinkSteps = 0;
    let improved = true;
    while (improved && shrinkSteps < maxShrinkSteps) {
      improved = false;
      for (const candidate of arbitrary.shrink(best)) {
        shrinkSteps += 1;
        if (shrinkSteps > maxShrinkSteps) break;
        const candidateFailure = check(candidate);
        if (candidateFailure !== null) {
          best = candidate;
          bestFailure = candidateFailure;
          improved = true;
          break;
        }
      }
    }

    throw new PropertyCheckError({
      seed,
      runIndex,
      originalInput: original,
      shrunkInput: best,
      failureMessage: bestFailure,
    });
  }
}

export async function forAllAsync<T>(
  arbitrary: Arbitrary<T>,
  property: (value: T) => Promise<void | boolean>,
  options: PropertyCheckOptions = {},
): Promise<void> {
  const runs = options.runs ?? 100;
  const seed = options.seed ?? 0x5eed1234;
  const maxShrinkSteps = options.maxShrinkSteps ?? 100;
  const rng = createSeededRng(seed);

  const check = async (candidate: T): Promise<string | null> => {
    try {
      const outcome = await property(candidate);
      return outcome === false ? "Property predicate returned false." : null;
    } catch (error) {
      return failureMessageOf(error);
    }
  };

  for (let runIndex = 0; runIndex < runs; runIndex += 1) {
    const size = Math.min(24, 2 + Math.floor((runIndex / Math.max(1, runs)) * 22));
    const original = arbitrary.generate(rng, size);
    const initialFailure = await check(original);
    if (initialFailure === null) continue;

    let best = original;
    let bestFailure = initialFailure;
    let shrinkSteps = 0;
    let improved = true;
    while (improved && shrinkSteps < maxShrinkSteps) {
      improved = false;
      for (const candidate of arbitrary.shrink(best)) {
        shrinkSteps += 1;
        if (shrinkSteps > maxShrinkSteps) break;
        const candidateFailure = await check(candidate);
        if (candidateFailure !== null) {
          best = candidate;
          bestFailure = candidateFailure;
          improved = true;
          break;
        }
      }
    }

    throw new PropertyCheckError({
      seed,
      runIndex,
      originalInput: original,
      shrunkInput: best,
      failureMessage: bestFailure,
    });
  }
}

export interface StateSpaceTransition<State> {
  readonly label: string;
  readonly next: State;
}

export interface StateSpaceCounterexample<State> {
  readonly invariant: string;
  readonly trace: ReadonlyArray<string>;
  readonly state: State;
}

export interface StateSpaceSpec<State, Faults = Record<string, never>> {
  readonly initial: State;
  readonly serialize: (state: State) => string;
  readonly checkInvariants: (state: State) => string | undefined;
  readonly transitions: (
    state: State,
    faults: Faults,
  ) => ReadonlyArray<StateSpaceTransition<State>>;
  readonly maxStates?: number;
  readonly maxDepth?: number;
}

export interface StateSpaceResult<State> {
  readonly exploredStates: number;
  readonly exploredEdges: number;
  readonly truncated: boolean;
  readonly counterexample: StateSpaceCounterexample<State> | null;
}

function exploreStateSpace<State, Faults = Record<string, never>>(
  spec: StateSpaceSpec<State, Faults>,
  faults: Faults = {} as Faults,
): StateSpaceResult<State> {
  const maxStates = spec.maxStates ?? 25_000;
  const maxDepth = spec.maxDepth ?? 32;
  const visited = new Set<string>([spec.serialize(spec.initial)]);
  const queue: Array<{ readonly state: State; readonly trace: ReadonlyArray<string> }> = [
    { state: spec.initial, trace: [] },
  ];

  let head = 0;
  let exploredEdges = 0;
  let truncated = false;

  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;

    const violation = spec.checkInvariants(current.state);
    if (violation !== undefined) {
      return {
        exploredStates: visited.size,
        exploredEdges,
        truncated,
        counterexample: {
          invariant: violation,
          trace: current.trace,
          state: current.state,
        },
      };
    }

    if (current.trace.length >= maxDepth) {
      truncated = true;
      continue;
    }

    for (const edge of spec.transitions(current.state, faults)) {
      exploredEdges += 1;
      const key = spec.serialize(edge.next);
      if (visited.has(key)) continue;
      if (visited.size >= maxStates) {
        truncated = true;
        continue;
      }
      visited.add(key);
      queue.push({ state: edge.next, trace: [...current.trace, edge.label] });
    }
  }

  return {
    exploredStates: visited.size,
    exploredEdges,
    truncated,
    counterexample: null,
  };
}

export function assertFormalInvariants<State, Faults = Record<string, never>>(
  spec: StateSpaceSpec<State, Faults>,
  faults: Faults = {} as Faults,
): StateSpaceResult<State> {
  const result = exploreStateSpace(spec, faults);
  if (result.counterexample !== null) {
    throw new Error(
      `Formal invariant '${result.counterexample.invariant}' violated after ${result.exploredStates} states via [${result.counterexample.trace.join(" -> ")}]: ${JSON.stringify(result.counterexample.state)}`,
    );
  }
  if (result.exploredStates <= 1) {
    throw new Error("Formal model explorer visited <= 1 state; check transition generator.");
  }
  return result;
}

export function assertMutantViolatesInvariant<State, Faults>(
  spec: StateSpaceSpec<State, Faults>,
  faults: Faults,
  expectedInvariant: string,
): StateSpaceCounterexample<State> {
  const result = exploreStateSpace(spec, faults);
  if (result.counterexample === null) {
    throw new Error(
      `Fault mutant did not violate '${expectedInvariant}' across ${result.exploredStates} explored states.`,
    );
  }
  if (result.counterexample.invariant !== expectedInvariant) {
    throw new Error(
      `Expected mutant to violate '${expectedInvariant}', got '${result.counterexample.invariant}' via [${result.counterexample.trace.join(" -> ")}].`,
    );
  }
  return result.counterexample;
}
