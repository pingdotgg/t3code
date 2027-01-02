import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  accessUnavailableMessage,
  connectedPairingEndpoints,
  environmentAccessLists,
  pairingShareOptions,
  type PairingShareOption,
} from "@t3tools/client-runtime/environment-access";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages } from "gt-react-native";
import { useMemo } from "react";

import { environmentCatalog } from "../../../connection/catalog";
import { authEnvironment } from "../../../state/auth";
import { useEnvironmentPresentation } from "../../../state/presentation";
import { useEnvironmentQuery } from "../../../state/query";
import { relayEnvironmentDiscovery } from "../../../state/relay";
import {
  environmentSession,
  useEnvironmentScope,
  usePreparedConnection,
} from "../../../state/session";

/** Who can reach an environment, and what this phone's session may do about it. */
export function useEnvironmentAccess(environmentId: EnvironmentId) {
  const messages = useMessages();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const connected =
    presentation?.entry.enabled === true && presentation.connection.phase === "connected";
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const changes = useEnvironmentQuery(
    connected && canRead ? authEnvironment.accessChanges({ environmentId, input: null }) : null,
  );
  const payload = changes.data?.type === "snapshot" ? changes.data.payload : null;
  const lists = useMemo(
    () => (payload === null ? null : environmentAccessLists(payload)),
    [payload],
  );
  const config = presentation?.serverConfig ?? null;
  return {
    presentation,
    connected,
    session,
    canRead,
    canWrite,
    /** The server's own answer behind `lists`. */
    snapshot: payload,
    lists,
    deviceKey: useAtomValue(authEnvironment.deviceKeyAtom),
    error: changes.error,
    unavailable: accessUnavailableMessage(
      { connected, session, sessionFailed: sessionResult._tag === "Failure" },
      messages,
    ),
    pairingDenial: managedCapabilityDenial(config?.managedPolicy, "remoteClients", messages),
    approvalRequired: config?.settings.requireConnectDeviceApproval,
  };
}

/** One pairing URL per address another device could use, best first; empty when none is known. */
export function usePairingShareOptions(
  environmentId: EnvironmentId,
  credential: string | null,
): ReadonlyArray<PairingShareOption> {
  const messages = useMessages();
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const { presentation } = useEnvironmentPresentation(environmentId);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const connectHttpBaseUrl = useAtomValue(
    relayEnvironmentDiscovery.stateValueAtom,
  ).environments.get(environmentId)?.environment.endpoint.httpBaseUrl;
  const e2eeTunnelPin = presentation?.serverConfig?.environment.e2eeTunnelPin;
  if (credential === null || entry === undefined) return [];
  return pairingShareOptions(
    {
      endpoints: connectedPairingEndpoints(
        {
          entry,
          directEndpoints: presentation?.serverConfig?.directEndpoints,
          prepared,
          connectHttpBaseUrl,
        },
        messages,
      ),
      credential,
      ...(e2eeTunnelPin === undefined ? {} : { e2eeTunnelPin }),
      hostedAppUrl: DEFAULT_HOSTED_APP_URL,
    },
    messages,
  );
}
