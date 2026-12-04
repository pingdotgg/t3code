import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";
import { useContext, useState } from "react";

import { m, type MessageResolver } from "../i18n/messages";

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
  resolve: MessageResolver = m,
): string {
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

type QueryField = "data" | "dataUpdatedAt" | "error" | "failure" | "isPending" | "isSuccess";
type AnyResult = AsyncResult.AsyncResult<unknown, unknown>;

const sameQueryField: Record<QueryField, (left: AnyResult, right: AnyResult) => boolean> = {
  data: (left, right) =>
    AsyncResult.getOrElse(left, () => null) === AsyncResult.getOrElse(right, () => null),
  dataUpdatedAt: (left, right) => queryUpdatedAt(left) === queryUpdatedAt(right),
  error: sameQueryFailure,
  failure: sameQueryFailure,
  isPending: (left, right) => left.waiting === right.waiting,
  isSuccess: (left, right) => (left._tag === "Success") === (right._tag === "Success"),
};

function sameQueryFailure(left: AnyResult, right: AnyResult): boolean {
  return left._tag === "Failure"
    ? right._tag === "Failure" && left.cause === right.cause
    : right._tag !== "Failure";
}

// A refetch moves `waiting` and `timestamp` on every result, so a view re-renders its component
// only for a change in a field the component has read.
class QueryFieldReads {
  private readonly read = new Set<QueryField>();
  private seen: AnyResult | null = null;
  private kept: AnyResult | null = null;

  /** Keeps the previous result while no read field differs from the result before this one. */
  readonly select = <R extends AnyResult>(result: R): R => {
    const seen = this.seen;
    this.seen = result;
    if (this.kept === null || seen === null) {
      this.kept = result;
    } else if (seen !== result) {
      for (const field of this.read) {
        if (!sameQueryField[field](seen, result)) {
          this.kept = result;
          break;
        }
      }
    }
    return this.kept as R;
  };

  /** The atom's latest result, which is newer than `rendered` in a field read for the first time. */
  latest<R extends AnyResult>(field: QueryField, rendered: R): R {
    this.read.add(field);
    return (this.seen as R | null) ?? rendered;
  }
}

/**
 * The fields are own enumerable getters, so a spread copies every one of them. Each kept result
 * gets a new view, so a reader memoized on the whole view runs again.
 */
function environmentQueryView<A, E>(
  reads: QueryFieldReads,
  rendered: AsyncResult.AsyncResult<A, E>,
  enabled: boolean,
  resolve: MessageResolver,
  refresh: () => void,
): EnvironmentQueryView<A, E> {
  const field = <B>(name: QueryField, get: (result: AsyncResult.AsyncResult<A, E>) => B) => ({
    enumerable: true,
    get: () => get(reads.latest(name, rendered)),
  });
  return Object.defineProperties({ refresh } as EnvironmentQueryView<A, E>, {
    data: field("data", (result) => AsyncResult.getOrElse(result, () => null)),
    dataUpdatedAt: field("dataUpdatedAt", queryUpdatedAt),
    error: field("error", (result) =>
      result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : null,
    ),
    failure: field("failure", (result) =>
      result._tag === "Failure" ? Option.getOrNull(Cause.findErrorOption(result.cause)) : null,
    ),
    isPending: field("isPending", (result) => enabled && result.waiting),
    isSuccess: field("isSuccess", (result) => result._tag === "Success"),
  });
}

export function useEnvironmentQuery<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  resolve: MessageResolver = m,
): EnvironmentQueryView<A, E> {
  const selectedAtom: Atom.Atom<AsyncResult.AsyncResult<A, E>> = atom ?? EMPTY_ASYNC_RESULT_ATOM;
  const [reads] = useState(() => new QueryFieldReads());
  const result = useAtomValue(selectedAtom, reads.select);
  const refresh = useAtomRefresh(selectedAtom);
  return environmentQueryView(reads, result, atom !== null, resolve, refresh);
}

/** Keep select outside the component; a new function rebuilds the derived atom on every render. */
export function useEnvironmentQuerySelector<A, E, B>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  select: (result: AsyncResult.AsyncResult<A, E>) => B,
): B {
  return useAtomValue(atom ?? EMPTY_ASYNC_RESULT_ATOM, select);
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
