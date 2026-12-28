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
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { authEnvironment } from "../../state/auth.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { environmentSession, useEnvironmentScope } from "../../state/server.ts";

/** Who can reach an environment, and what this phone's session may do about it. */
export function useEnvironmentAccess(environmentId: EnvironmentId) {
  const m = useMessages();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const connected =
    presentation?.entry.enabled === true && presentation.connection.phase === "connected";
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const changes = useOptionalAtomValue(
    connected && canRead ? authEnvironment.accessChanges({ environmentId, input: null }) : null,
  );
  const event = changes === null ? null : AsyncResult.getOrElse(changes, () => null);
  const payload = event?.type === "snapshot" ? event.payload : null;
  const lists = useMemo(
    () => (payload === null ? null : environmentAccessLists(payload)),
    [payload],
  );
  const config = presentation?.serverConfig ?? null;
  return {
    presentation,
    connected,
    session,
    sessionResult,
    canRead,
    canWrite,
    /** The server's own answer behind `lists`. */
    snapshot: payload,
    lists,
    deviceKey: useAtomValue(authEnvironment.deviceKeyAtom),
    error: changes?._tag === "Failure" ? formatQueryError(changes.cause, m) : null,
    unavailable: accessUnavailableMessage(
      { connected, session, sessionFailed: sessionResult._tag === "Failure" },
      m,
    ),
    pairingDenial: managedCapabilityDenial(config?.managedPolicy, "remoteClients", m),
    approvalRequired: config?.settings.requireConnectDeviceApproval,
  };
}

/** One pairing URL per address another device could use, best first; empty when none is known. */
export function usePairingShareOptions(
  environmentId: EnvironmentId,
  credential: string | null,
): ReadonlyArray<PairingShareOption> {
  const m = useMessages();
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const prepared = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  const connectHttpBaseUrl = useAtomValue(
    relayEnvironmentDiscovery.stateValueAtom,
  ).environments.get(environmentId)?.environment.endpoint.httpBaseUrl;
  const e2eeTunnelPin = presentation?.serverConfig?.environment.e2eeTunnelPin;
  if (entry === undefined || credential === null) return [];
  return pairingShareOptions(
    {
      endpoints: connectedPairingEndpoints(
        {
          entry,
          directEndpoints: presentation?.serverConfig?.directEndpoints,
          prepared,
          connectHttpBaseUrl,
        },
        m,
      ),
      credential,
      ...(e2eeTunnelPin === undefined ? {} : { e2eeTunnelPin }),
      hostedAppUrl: DEFAULT_HOSTED_APP_URL,
    },
    m,
  );
}
