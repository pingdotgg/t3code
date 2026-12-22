import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages, msg } from "gt-react";
import { useContext } from "react";

import type { MessageResolver } from "../i18n/messages";

const EMPTY_ASYNC_RESULT_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("web-environment-query:empty"),
);

export interface EnvironmentQueryView<A, E = unknown> {
  readonly data: A | null;
  readonly dataUpdatedAt: number;
  readonly error: string | null;
  readonly failure: E | null;
  readonly isPending: boolean;
  readonly isSuccess: boolean;
  readonly refresh: () => void;
}

export function formatEnvironmentQueryError(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver,
): string {
  if (Cause.hasInterruptsOnly(cause)) {
    return resolve(msg("The connection dropped before this finished."));
  }
  const error = Cause.squash(cause);
  return (
    (error instanceof Error ? errorDisplayMessage(error, resolve) : null) ??
    resolve(msg("The environment request failed."))
  );
}

function queryUpdatedAt(result: AsyncResult.AsyncResult<unknown, unknown>): number {
  return result._tag === "Success"
    ? result.timestamp
    : result._tag === "Failure"
      ? (Option.getOrNull(result.previousSuccess)?.timestamp ?? 0)
      : 0;
}

export function useEnvironmentQuery<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  providedResolve?: MessageResolver,
): EnvironmentQueryView<A, E> {
  const currentMessages = useMessages();
  const resolve = providedResolve ?? currentMessages;
  const selectedAtom = atom ?? EMPTY_ASYNC_RESULT_ATOM;
  const result = useAtomValue(selectedAtom);
  const refresh = useAtomRefresh(selectedAtom);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    dataUpdatedAt: queryUpdatedAt(result),
    error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : null,
    failure:
      result._tag === "Failure" ? Option.getOrNull(Cause.findErrorOption(result.cause)) : null,
    isPending: atom !== null && result.waiting,
    isSuccess: result._tag === "Success",
    refresh,
  };
}

/** Keep select outside the component; a new function rebuilds the derived atom on every render. */
export function useEnvironmentQuerySelector<A, E, B>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  select: (result: AsyncResult.AsyncResult<A, E>) => B,
): B {
  return useAtomValue(atom ?? EMPTY_ASYNC_RESULT_ATOM, select);
}

const queryDataAtoms = new WeakMap<object, Atom.Atom<unknown>>();

/**
 * A query's data compared by value, so it holds through a refetch's `waiting` and `timestamp`
 * changes and through a refetch that brings the same data back. For small results: comparing
 * walks the whole value.
 */
export function environmentQueryDataAtom<A, E>(
  query: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): Atom.Atom<A | null> {
  let atom = queryDataAtoms.get(query) as Atom.Atom<A | null> | undefined;
  if (atom === undefined) {
    atom = Atom.map(query, (result): A | null => AsyncResult.getOrElse(result, () => null)).pipe(
      Atom.withEquality<A | null>(Equal.equals),
    );
    queryDataAtoms.set(query, atom);
  }
  return atom;
}

/** Reads `environmentQueryDataAtom`: a reader of the data alone renders only when it changes. */
export function useEnvironmentQueryData<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): A | null {
  return useAtomValue(environmentQueryDataAtom<A, E>(atom ?? EMPTY_ASYNC_RESULT_ATOM));
}

type QueryResultAtom = Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
const queryIsNewerAtoms = new WeakMap<
  QueryResultAtom,
  WeakMap<QueryResultAtom, Atom.Atom<boolean>>
>();
function queryIsNewerAtom(query: QueryResultAtom, than: QueryResultAtom): Atom.Atom<boolean> {
  let byThan = queryIsNewerAtoms.get(query);
  if (byThan === undefined) {
    byThan = new WeakMap();
    queryIsNewerAtoms.set(query, byThan);
  }
  let atom = byThan.get(than);
  if (atom === undefined) {
    atom = Atom.make((get) => queryUpdatedAt(get(query)) >= queryUpdatedAt(get(than)));
    byThan.set(than, atom);
  }
  return atom;
}

export function useEnvironmentQueryIsNewer(
  query: QueryResultAtom | null,
  than: QueryResultAtom | null,
): boolean {
  return useAtomValue(
    queryIsNewerAtom(query ?? EMPTY_ASYNC_RESULT_ATOM, than ?? EMPTY_ASYNC_RESULT_ATOM),
  );
}

/** Returns refresh and call-time pending state without subscribing to it. */
export function useEnvironmentQueryRefresh<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): { readonly refresh: () => void; readonly isPending: () => boolean } {
  const registry = useContext(RegistryContext);
  const selectedAtom = atom ?? EMPTY_ASYNC_RESULT_ATOM;
  const refresh = useAtomRefresh(selectedAtom);
  return { refresh, isPending: () => atom !== null && registry.get(selectedAtom).waiting };
}
