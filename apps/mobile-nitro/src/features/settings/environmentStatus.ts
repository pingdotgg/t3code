import {
  AVAILABLE_CONNECTION_STATE,
  connectionErrorText,
  type ConnectionDiagnosis,
  connectionRoutes,
  connectionStatusText,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
  failsOnlyThroughConnect,
  hasRelayRoute,
  presentConnectionDiagnosis,
} from "@t3tools/client-runtime/connection";
import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import type { MessageResolver } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";

import type { Theme } from "../../ui/theme.ts";

type Phase = EnvironmentPresentation["connection"]["phase"];

/** apps/mobile's ConnectionStatusDot colors. */
export function phaseColor(theme: Theme, phase: Phase): string {
  switch (phase) {
    case "connected":
      return theme.online;
    case "connecting":
    case "reconnecting":
      return theme.warningForeground;
    case "error":
    case "offline":
      return theme.danger;
    case "available":
    case "unsupported":
      return theme.iconMuted;
  }
}

/** apps/mobile's environmentStatusText: an unsupported client names its error, others their phase. */
export function environmentStatusText(
  connection: EnvironmentConnectionPresentation,
  resolve: MessageResolver,
): string {
  const error = connectionErrorText(connection, resolve);
  return connection.phase === "unsupported" && error !== null
    ? error
    : connectionStatusText(connection, resolve);
}

export function connectionState(
  result: AsyncResult.AsyncResult<SupervisorConnectionState, unknown>,
): SupervisorConnectionState {
  return AsyncResult.getOrElse(result, () => AVAILABLE_CONNECTION_STATE);
}

/** For `connectionDiagnosis`. Reads the account listing only for a row it can explain. */
export function useRemovedFromAccount(
  presentation: EnvironmentPresentation | null,
  state: SupervisorConnectionState,
): boolean {
  return useAtomValue(
    relayEnvironmentDiscovery.removedFromAccountAtom(
      presentation !== null && failsOnlyThroughConnect(presentation.entry, state)
        ? presentation.entry.target.environmentId
        : null,
    ),
  );
}

/** apps/mobile's useConnectionDiagnosis: null while connected, off, or not failed. */
export function connectionDiagnosis(
  presentation: EnvironmentPresentation | null,
  state: SupervisorConnectionState,
  removedFromAccount: boolean,
  resolve: MessageResolver,
): ConnectionDiagnosis | null {
  if (presentation === null || !presentation.entry.enabled) return null;
  const phase = presentation.connection.phase;
  if (phase === "connected" || phase === "unsupported") return null;
  const relayOnly =
    connectionRoutes(presentation.entry).length === 1 && hasRelayRoute(presentation.entry);
  return presentConnectionDiagnosis(
    {
      hostLabel: presentation.entry.target.label,
      state,
      via: relayOnly ? "relay" : "direct",
      removedFromAccount,
      clientVersion: t3Platform().appVersion(),
      serverVersion: presentation.serverConfig?.environment.serverVersion,
    },
    resolve,
  );
}
