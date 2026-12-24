import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

interface Repository<Listing> {
  readonly turns: Semaphore.Semaphore;
  waiting: number;
  arrivals: number;
  /** The last listing, with the arrivals it began after; none when it failed. */
  listed?: { readonly arrivals: number; readonly listing: Option.Option<Listing> };
}

/**
 * Lets reads of one repository share an `az` process. A read with no company runs `alone` at once;
 * those that arrive meanwhile wait for it, then share one `list` that began after all of them. A
 * read the listing cannot answer still runs `alone`.
 */
export const make = <Listing>() => {
  const repositories = new Map<string, Repository<Listing>>();

  return <A, E, R, E2, R2>(input: {
    readonly repository: string;
    readonly list: Effect.Effect<Listing, E2, R2>;
    readonly pick: (listing: Listing) => A | undefined;
    readonly alone: Effect.Effect<A, E, R>;
  }): Effect.Effect<A, E, R | R2> =>
    Effect.acquireUseRelease(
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
          Option.flatMap(listing, (value) => Option.fromUndefinedOr(input.pick(value)));
        const turn = Effect.suspend((): Effect.Effect<Option.Option<A>, E, R | R2> => {
          const { listed, arrivals } = repository;
          if (listed !== undefined && listed.arrivals >= arrival) {
            return Effect.succeed(answerFrom(listed.listing));
          }
          if (repository.waiting === 1) return Effect.asSome(input.alone);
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
              Option.match({
                onNone: () => input.alone,
                onSome: (answer) => Effect.succeed(answer),
              }),
            ),
          );
      },
      ({ repository }) =>
        Effect.sync(() => {
          repository.waiting -= 1;
          if (repository.waiting === 0) repositories.delete(input.repository);
        }),
    );
};
