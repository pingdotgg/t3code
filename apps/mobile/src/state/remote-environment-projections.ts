import type {
  ConnectionCatalogEntry,
  EnvironmentPresentation,
  PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { catalogEntryDisplayLabel } from "@t3tools/client-runtime/state/sandbox-logic";
import type { SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import type { SavedRemoteConnection } from "../lib/connection";
import type { EnvironmentRuntimeState } from "./remote-runtime-types";

export function createRemoteEnvironmentProjectionAtoms(input: {
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
  readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const savedConnectionAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousEntry: EnvironmentPresentation["entry"] | null = null;
    let previousPrepared: PreparedConnection | null = null;
    let previous: SavedRemoteConnection | null = null;

    return Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));
      if (presentation === null) {
        previousEntry = null;
        previousPrepared = null;
        previous = null;
        return null;
      }

      const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));
      if (
        previous !== null &&
        presentation.entry === previousEntry &&
        prepared === previousPrepared
      ) {
        return previous;
      }

      const displayUrl = connectionCatalogDisplayUrl(presentation.entry) ?? "";
      const httpBaseUrl = prepared?.httpBaseUrl ?? displayUrl;
      const socketUrl = prepared?.socketUrl ?? "";
      const wsBaseUrl =
        socketUrl === ""
          ? displayUrl.startsWith("https://")
            ? displayUrl.replace(/^https:/, "wss:")
            : displayUrl.replace(/^http:/, "ws:")
          : new URL(socketUrl).origin;
      const authorization = prepared?.httpAuthorization ?? null;
      // Credentials follow the route in use, which may not be the preferred one.
      const relayManaged = prepared
        ? prepared.target._tag === "RelayConnectionTarget"
        : presentation.entry.target._tag === "RelayConnectionTarget";

      previousEntry = presentation.entry;
      previousPrepared = prepared;
      previous = {
        environmentId,
        environmentLabel: presentation.entry.target.label,
        pairingUrl: displayUrl,
        displayUrl,
        httpBaseUrl,
        wsBaseUrl,
        bearerToken: authorization?._tag === "Bearer" ? authorization.token : null,
        ...(relayManaged
          ? {
              authenticationMethod: "dpop" as const,
              relayManaged: true as const,
              ...(authorization?._tag === "Dpop"
                ? { dpopAccessToken: authorization.accessToken }
                : {}),
            }
          : { authenticationMethod: "bearer" as const }),
      };
      return previous;
    }).pipe(Atom.withLabel(`mobile:saved-connection:${environmentId}`));
  });

  const runtimeStateAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousConnection: EnvironmentPresentation["connection"] | null = null;
    let previousServerConfig: ServerConfig | null = null;
    let previous: EnvironmentRuntimeState | null = null;

    return Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));
      if (presentation === null) {
        previousConnection = null;
        previousServerConfig = null;
        previous = null;
        return null;
      }

      const connection = presentation.connection;
      const serverConfig = get(input.serverConfigAtom(environmentId));
      if (
        previous !== null &&
        connection.phase === previousConnection?.phase &&
        connection.error === previousConnection?.error &&
        connection.i18nError === previousConnection?.i18nError &&
        connection.traceId === previousConnection?.traceId &&
        connection.awaitingApproval === previousConnection?.awaitingApproval &&
        serverConfig === previousServerConfig
      ) {
        return previous;
      }

      previousConnection = connection;
      previousServerConfig = serverConfig;
      previous = {
        connectionState: connection.phase,
        connectionError: connection.error,
        ...(connection.i18nError !== undefined
          ? { i18nConnectionError: connection.i18nError }
          : {}),
        connectionErrorTraceId: connection.traceId,
        ...(connection.awaitingApproval ? { connectionAwaitingApproval: true as const } : {}),
        serverConfig,
      };
      return previous;
    }).pipe(Atom.withLabel(`mobile:environment-runtime-state:${environmentId}`));
  });

  return { savedConnectionAtom, runtimeStateAtom };
}

function sameEnvironmentLabels(
  left: ReadonlyMap<EnvironmentId, string>,
  right: ReadonlyMap<EnvironmentId, string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, label] of left) {
    if (!right.has(environmentId) || right.get(environmentId) !== label) return false;
  }
  return true;
}

export function createSavedEnvironmentLabelsAtom(
  catalogValueAtom: Atom.Atom<{
    readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  }>,
  sandboxNameScriptAtom: Atom.Atom<SandboxNameScript>,
): Atom.Atom<ReadonlyMap<EnvironmentId, string>> {
  let previous: ReadonlyMap<EnvironmentId, string> = new Map();
  return Atom.make((get) => {
    const { entries } = get(catalogValueAtom);
    const script = get(sandboxNameScriptAtom);
    const next = new Map<EnvironmentId, string>();
    for (const [environmentId, entry] of entries) {
      next.set(environmentId, catalogEntryDisplayLabel(entry, script));
    }
    if (!sameEnvironmentLabels(previous, next)) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.withLabel("mobile:saved-environment-labels"));
}
