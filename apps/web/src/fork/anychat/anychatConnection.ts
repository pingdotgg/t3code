import { useAtomValue } from "@effect/atom-react";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import { ANYCHAT_ROUTE_PREFIX, AnychatStatus, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";

// How this client reaches an environment's `/api/anychat` routes, and whether Chat threads are on.

/** Connection base URL and credentials for an environment's `/api/anychat` routes. */
export type AnychatAccess = DeviceHubAccess;

class AnychatStatusError extends Schema.TaggedError<AnychatStatusError>()("AnychatStatusError", {
  cause: Schema.Defect(),
}) {}

const decodeStatus = Schema.decodeUnknownEffect(AnychatStatus);

const accessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: ANYCHAT_ROUTE_PREFIX });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`anychat-access:${environmentId}`)),
);

const readAtom = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>): Promise<A | null> =>
  Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );

/**
 * Resolves the `/api/anychat` base URL and credentials for an environment, or returns null when
 * the environment cannot be reached. Connections without cookies pass a media ticket in the query
 * string; set `refresh` to true to mint a new ticket.
 */
export function anychatAccess(
  environmentId: EnvironmentId,
  refresh: boolean,
): Promise<AnychatAccess | null> {
  const atom = accessAtom(environmentId);
  if (refresh) appAtomRegistry.refresh(atom);
  return readAtom(atom);
}

/** Builds a full `/api/anychat` URL for `path`, including any required query credentials. */
export const anychatUrl = (access: AnychatAccess, path: string): string =>
  withDeviceHubQuery(`${access.httpBase}${path}`, access);

async function fetchStatus(access: AnychatAccess): Promise<unknown> {
  const response = await fetch(anychatUrl(access, "/status"), {
    credentials: access.credentials ? "include" : "same-origin",
  });
  if (!response.ok) throw new Error(`Chat status failed: ${response.status}`);
  return response.json();
}

const anychatStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: ANYCHAT_ROUTE_PREFIX }).pipe(
        Effect.flatMap((access) =>
          Effect.tryPromise({
            try: () => fetchStatus(access),
            catch: (cause) => new AnychatStatusError({ cause }),
          }),
        ),
        Effect.flatMap(decodeStatus),
      );
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`anychat-status:${environmentId}`)),
);

const NO_STATUS_ATOM = Atom.make(AsyncResult.initial<AnychatStatus, never>()).pipe(
  Atom.withLabel("anychat-status:none"),
);

/** Returns the `anychat-web` project name for Chat threads, or null when Chat threads are off or loading. */
export const anychatProject = (status: AnychatStatus | null): string | null =>
  status?.enabled && status.project ? status.project : null;

/** Reads the environment's Chat thread status in React, or returns null while loading or unavailable. */
export function useAnychatStatus(environmentId: EnvironmentId | null): AnychatStatus | null {
  const result = useAtomValue(
    environmentId === null ? NO_STATUS_ATOM : anychatStatusAtom(environmentId),
  );
  return AsyncResult.isSuccess(result) ? result.value : null;
}

// Undefined while the status loads; null when Chat threads are off or the status read failed.
export function useAnychatProject(environmentId: EnvironmentId | null): string | null | undefined {
  const result = useAtomValue(
    environmentId === null ? NO_STATUS_ATOM : anychatStatusAtom(environmentId),
  );
  if (AsyncResult.isSuccess(result)) return anychatProject(result.value);
  return AsyncResult.isFailure(result) ? null : undefined;
}

// The current access, which `anychatAccess(environmentId, true)` renews for every reader.
export function useAnychatAccess(environmentId: EnvironmentId): AnychatAccess | null {
  const result = useAtomValue(accessAtom(environmentId));
  return Option.getOrNull(AsyncResult.value(result));
}

/** Resolves the environment's Chat thread status outside React, or returns null when it cannot be read. */
export const readAnychatStatus = (environmentId: EnvironmentId): Promise<AnychatStatus | null> =>
  readAtom(anychatStatusAtom(environmentId));
