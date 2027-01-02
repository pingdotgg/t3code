import type {
  AuthAccessSnapshot,
  AuthApproveConnectDeviceInput,
  AuthRevokeConnectDeviceInput,
  AuthAccessStreamEvent,
  AuthAccessStreamSnapshotEvent,
  AuthCreatePairingCredentialInput,
  AuthRevokeClientSessionInput,
  AuthRevokePairingLinkInput,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import type * as HttpClient from "effect/http/HttpClient";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { subscribeDynamic } from "../rpc/client.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

const ACCESS_REQUEST_TIMEOUT_MS = 8_000;

export const EMPTY_AUTH_ACCESS_SNAPSHOT: AuthAccessSnapshot = {
  pairingLinks: [],
  clientSessions: [],
};

function upsertByKey<A>(
  values: ReadonlyArray<A>,
  next: A,
  key: (value: A) => string,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function applyAuthAccessStreamEvent(
  current: AuthAccessSnapshot,
  event: AuthAccessStreamEvent,
): AuthAccessSnapshot {
  switch (event.type) {
    case "snapshot":
      return event.payload;
    case "pairingLinkUpserted":
      return {
        ...current,
        pairingLinks: upsertByKey(current.pairingLinks, event.payload, (value) => value.id),
      };
    case "pairingLinkRemoved":
      return {
        ...current,
        pairingLinks: current.pairingLinks.filter((value) => value.id !== event.payload.id),
      };
    case "clientUpserted":
      return {
        ...current,
        clientSessions: upsertByKey(
          current.clientSessions,
          event.payload,
          (value) => value.sessionId,
        ),
      };
    case "clientRemoved":
      return {
        ...current,
        clientSessions: current.clientSessions.filter(
          (value) => value.sessionId !== event.payload.sessionId,
        ),
      };
  }
}

function projectAuthAccessSnapshot(
  current: AuthAccessSnapshot,
  event: AuthAccessStreamEvent,
): readonly [AuthAccessSnapshot, ReadonlyArray<AuthAccessStreamEvent>] {
  const snapshot = applyAuthAccessStreamEvent(current, event);
  const projected: AuthAccessStreamSnapshotEvent = {
    version: 1,
    revision: event.revision,
    type: "snapshot",
    payload: snapshot,
  };
  return [snapshot, [projected]];
}

/**
 * Asks for the access snapshot again and returns the one held until the answer arrives. Every
 * other snapshot from then on was read after this call.
 */
export function rereadAuthAccess<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<AuthAccessStreamEvent, E>>,
): AuthAccessSnapshot | null {
  registry.refresh(atom);
  const event = AsyncResult.getOrElse(registry.get(atom), () => null);
  return event?.type === "snapshot" ? event.payload : null;
}

type AccessTarget = { readonly environmentId: EnvironmentId; readonly input: null };

/**
 * One access list per host, for a client that watches them all and another reader that cannot
 * wait. On each new socket the list waits for `beforeWatched` or for a reader. It waits in the
 * stream because a socket can be swapped in beside a live one, with the list still mounted.
 */
function createWatchedAccessAtoms<A>(
  createList: (
    beforeSubscribe: (environmentId: EnvironmentId) => Effect.Effect<void>,
    idleTtlMs: number,
  ) => (target: AccessTarget) => Atom.Atom<A>,
  beforeWatched: Effect.Effect<void>,
) {
  // Lasts while a wait or a reader holds it.
  const readLatch = Atom.family((_environmentId: EnvironmentId) => Latch.makeUnsafe());
  const watched = createList(
    (environmentId) => Effect.raceFirst(beforeWatched, readLatch(environmentId).await),
    // Everyone lets go of a host that disconnects. Kept, its old list would show until the wait
    // ends, and ask again about a device that was answered meanwhile.
    0,
  );
  // Apart from the list, so that an update of the list does not close the latch.
  const reading = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const latch = readLatch(environmentId);
      latch.openUnsafe();
      get.addFinalizer(() => latch.closeUnsafe());
    }),
  );
  const read = Atom.family((environmentId: EnvironmentId) => {
    const list = watched({ environmentId, input: null });
    return Atom.readable(
      (get) => {
        get(reading(environmentId));
        return get(list);
      },
      (refresh) => refresh(list),
    );
  });
  return { watched, read: ({ environmentId }: AccessTarget) => read(environmentId) };
}

/** Access management runs on the chosen environment with this client's own session there. */
export function createAuthEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options?: {
    /** What `watchedAccessChanges` waits for on each new socket. */
    readonly beforeWatchedAccess?: Effect.Effect<void>;
  },
) {
  const deviceKeyResultAtom = runtime.atom(
    Effect.serviceOption(ManagedRelayDpopSigner).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(null),
          onSome: (signer) => signer.thumbprint,
        }),
      ),
    ),
  );
  const createList = (
    beforeSubscribe: (environmentId: EnvironmentId) => Effect.Effect<void>,
    idleTtlMs?: number,
  ) =>
    createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:auth-access-changes",
      ...(idleTtlMs === undefined ? {} : { idleTtlMs }),
      subscribe: (_input: null, environmentId) =>
        subscribeDynamic(WS_METHODS.subscribeAuthAccess, () =>
          beforeSubscribe(environmentId).pipe(Effect.as({})),
        ).pipe(Stream.mapAccum(() => EMPTY_AUTH_ACCESS_SNAPSHOT, projectAuthAccessSnapshot)),
    });
  const beforeWatched = options?.beforeWatchedAccess;
  const access =
    beforeWatched === undefined ? undefined : createWatchedAccessAtoms(createList, beforeWatched);
  const accessChanges = access?.read ?? createList(() => Effect.void);
  return {
    /** Tells a key that is still loading from one this client does not have. */
    deviceKeyResultAtom,
    /** This client's device key, which an environment knows it by; null while unknown. */
    deviceKeyAtom: deviceKeyResultAtom.pipe(
      Atom.map((result) => AsyncResult.getOrElse(result, () => null)),
    ),
    createPairingCredential: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-create-pairing-credential",
      execute: (input: AuthCreatePairingCredentialInput) =>
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.pairingCredential(),
          timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.pairingCredential({ headers, payload: input }),
        }),
    }),
    revokePairingLink: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-revoke-pairing-link",
      execute: (input: AuthRevokePairingLinkInput) =>
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.revokePairingLink(),
          timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.revokePairingLink({ headers, payload: input }),
        }),
    }),
    revokeClient: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-revoke-client",
      execute: (input: AuthRevokeClientSessionInput) =>
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.revokeClient(),
          timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.revokeClient({ headers, payload: input }),
        }),
    }),
    revokeOtherClients: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-revoke-other-clients",
      execute: (_input: null) =>
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.revokeOtherClients(),
          timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.revokeOtherClients({ headers }),
        }).pipe(Effect.map((result) => result.revokedCount)),
    }),
    approveConnectDevice: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-approve-connect-device",
      execute: (input: AuthApproveConnectDeviceInput) =>
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.approveConnectDevice(),
          timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) =>
            client.approveConnectDevice({ headers, payload: input }),
        }),
    }),
    revokeConnectDevice: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-revoke-connect-device",
      execute: (input: AuthRevokeConnectDeviceInput) =>
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.revokeConnectDevice(),
          timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.revokeConnectDevice({ headers, payload: input }),
        }),
    }),
    accessChanges,
    /** The same list, for a reader that can wait for `beforeWatchedAccess`. */
    watchedAccessChanges: access?.watched ?? accessChanges,
  };
}
