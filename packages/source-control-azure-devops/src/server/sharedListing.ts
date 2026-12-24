import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

const CONCURRENT_READS_ALONE = 4;
/** How long a read the listing could not answer, such as a merged pull request's, skips it. */
const UNLISTED_FOR_MS = 30 * 60_000;
const UNLISTED_CAPACITY = 1024;

interface Repository<Listing> {
  readonly turns: Semaphore.Semaphore;
  waiting: number;
  arrivals: number;
  /** The last listing, with the arrivals it began after; none when it failed. */
  listed?: { readonly arrivals: number; readonly listing: Option.Option<Listing> };
}

/**
 * Lets a sweep's reads of one repository share an `az` process. A read with no company runs `alone`
 * at once; those that arrive meanwhile wait for it, then share one `list` that began after all of
 * them. A read the listing cannot answer still runs `alone`, a few at a time.
 */
export const make = <Listing>() => {
  const repositories = new Map<string, Repository<Listing>>();
  const unlistedUntil = new Map<string, number>();
  const readsAlone = Semaphore.makeUnsafe(CONCURRENT_READS_ALONE);

  const markUnlisted = (key: string, nowMs: number) => {
    unlistedUntil.delete(key);
    const oldest = unlistedUntil.keys().next();
    if (unlistedUntil.size >= UNLISTED_CAPACITY && !oldest.done) unlistedUntil.delete(oldest.value);
    unlistedUntil.set(key, nowMs + UNLISTED_FOR_MS);
  };

  return Effect.fnUntraced(function* <A, E, R, E2, R2>(input: {
    readonly repository: string;
    /** What is read, within the repository. */
    readonly subject: string;
    readonly list: Effect.Effect<Listing, E2, R2>;
    readonly pick: (listing: Listing) => A | undefined;
    readonly alone: Effect.Effect<A, E, R>;
  }) {
    const alone = readsAlone.withPermits(1)(input.alone);
    const key = `${input.repository} ${input.subject}`;
    const nowMs = yield* Clock.currentTimeMillis;
    if ((unlistedUntil.get(key) ?? 0) > nowMs) return yield* alone;

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const repository: Repository<Listing> = repositories.get(input.repository) ?? {
          turns: Semaphore.makeUnsafe(1),
          waiting: 0,
          arrivals: 0,
        };
        repositories.set(input.repository, repository);
        repository.waiting += 1;
        repository.arrivals += 1;
        return { repository, arrival: repository.arrivals };
      }),
      ({ repository, arrival }) => {
        const answerFrom = (listing: Option.Option<Listing>) =>
          Option.flatMap(listing, (value) => {
            const answer = input.pick(value);
            if (answer === undefined) markUnlisted(key, nowMs);
            return Option.fromUndefinedOr(answer);
          });
        const turn = Effect.suspend((): Effect.Effect<Option.Option<A>, E, R | R2> => {
          const { listed, arrivals } = repository;
          if (listed !== undefined && listed.arrivals >= arrival) {
            return Effect.succeed(answerFrom(listed.listing));
          }
          if (repository.waiting === 1) return Effect.asSome(alone);
          return Effect.option(input.list).pipe(
            Effect.map((listing) => {
              repository.listed = { arrivals, listing };
              return answerFrom(listing);
            }),
          );
        });
        return repository.turns
          .withPermits(1)(turn)
          .pipe(
            Effect.flatMap(
              Option.match({ onNone: () => alone, onSome: (answer) => Effect.succeed(answer) }),
            ),
          );
      },
      ({ repository }) =>
        Effect.sync(() => {
          repository.waiting -= 1;
          if (repository.waiting === 0) repositories.delete(input.repository);
        }),
    );
  });
};
