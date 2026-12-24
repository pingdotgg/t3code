import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

/** One query on several environments as one atom; the same environments share one. */
export function createEnvironmentQueriesAtom<A, E>(
  query: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) {
  const family = Atom.family((key: string) => {
    const ids = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
    return Atom.make(
      (get): ReadonlyMap<EnvironmentId, AsyncResult.AsyncResult<A, E>> =>
        new Map(
          ids.map((environmentId) => [environmentId, get(query({ environmentId, input: {} }))]),
        ),
    );
  });
  return (environmentIds: ReadonlyArray<EnvironmentId>) => family(JSON.stringify(environmentIds));
}
