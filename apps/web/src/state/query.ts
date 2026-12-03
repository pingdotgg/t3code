import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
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

type QueryField = "data" | "dataUpdatedAt" | "cause" | "isPending" | "isSuccess";

interface QuerySnapshot<A, E> {
  readonly data: A | null;
  readonly dataUpdatedAt: number;
  readonly cause: Cause.Cause<E> | null;
  readonly isPending: boolean;
  readonly isSuccess: boolean;
}

// A refetch flips `waiting`, moves the timestamp and decodes equal data into new objects. A reader
// re-renders only when a field it has read changes, and equal data keeps its previous identity.
function makeQuerySnapshotSelector<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const read = new Set<QueryField>();
  let previous: QuerySnapshot<A, E> | null = null;
  const select = (result: AsyncResult.AsyncResult<A, E>): QuerySnapshot<A, E> => {
    const data = AsyncResult.getOrElse(result, () => null);
    const next: QuerySnapshot<A, E> = {
      data:
        previous?.data != null && data !== null && Equal.equals(previous.data, data)
          ? previous.data
          : data,
      dataUpdatedAt: queryUpdatedAt(result),
      cause: result._tag === "Failure" ? result.cause : null,
      isPending: result.waiting,
      isSuccess: result._tag === "Success",
    };
    if (previous !== null && [...read].every((field) => Object.is(previous![field], next[field]))) {
      return previous;
    }
    previous = next;
    return next;
  };
  return { atom, read, select };
}

// Getters record what a reader uses, so its selector compares only those fields.
class QueryView<A, E> implements EnvironmentQueryView<A, E> {
  constructor(
    private readonly snapshot: QuerySnapshot<A, E>,
    private readonly read: Set<QueryField>,
    private readonly resolve: MessageResolver,
    readonly refresh: () => void,
  ) {}
  get data() {
    this.read.add("data");
    return this.snapshot.data;
  }
  get dataUpdatedAt() {
    this.read.add("dataUpdatedAt");
    return this.snapshot.dataUpdatedAt;
  }
  get error() {
    this.read.add("cause");
    const { cause } = this.snapshot;
    return cause === null ? null : formatEnvironmentQueryError(cause, this.resolve);
  }
  get failure() {
    this.read.add("cause");
    const { cause } = this.snapshot;
    return cause === null ? null : Option.getOrNull(Cause.findErrorOption(cause));
  }
  get isPending() {
    this.read.add("isPending");
    return this.snapshot.isPending;
  }
  get isSuccess() {
    this.read.add("isSuccess");
    return this.snapshot.isSuccess;
  }
}

export function useEnvironmentQuery<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  resolve: MessageResolver = m,
): EnvironmentQueryView<A, E> {
  const selectedAtom = atom ?? EMPTY_ASYNC_RESULT_ATOM;
  const [selector, setSelector] = useState(() => makeQuerySnapshotSelector(selectedAtom));
  let current = selector;
  if (current.atom !== selectedAtom) {
    current = makeQuerySnapshotSelector(selectedAtom);
    setSelector(current);
  }
  const snapshot = useAtomValue(selectedAtom, current.select);
  const refresh = useAtomRefresh(selectedAtom);
  return new QueryView(snapshot, current.read, resolve, refresh);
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
