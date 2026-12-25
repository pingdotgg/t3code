import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

// Diffs run to megabytes each, so what stays for offline review is limited by size, not count.
const MAX_KEPT_CHARS = 8_000_000;

interface KeptAnswer<T> {
  readonly value: T;
  readonly chars: number;
}

/**
 * The last answers review showed, by key, kept while no query is mounted. Past the size limit the
 * ones answered longest ago go first; the newest always stays, however large.
 */
export function createReviewAnswers<T>(options: {
  readonly label: string;
  readonly empty: T;
  readonly chars: (value: T) => number;
}) {
  const answersAtom = Atom.make<ReadonlyMap<string, KeptAnswer<T>>>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel(options.label),
  );
  const answerAtom = Atom.family((key: string) =>
    Atom.make((get) => get(answersAtom).get(key)?.value ?? options.empty).pipe(
      Atom.withLabel(`${options.label}:${key}`),
    ),
  );
  return {
    answerAtom,
    record: (registry: AtomRegistry.AtomRegistry, key: string, value: T) => {
      const answers = new Map(registry.get(answersAtom));
      answers.delete(key);
      answers.set(key, { value, chars: options.chars(value) });
      let total = 0;
      for (const answer of answers.values()) total += answer.chars;
      for (const [oldest, answer] of answers) {
        if (total <= MAX_KEPT_CHARS || oldest === key) break;
        answers.delete(oldest);
        total -= answer.chars;
      }
      registry.set(answersAtom, answers);
    },
  };
}
