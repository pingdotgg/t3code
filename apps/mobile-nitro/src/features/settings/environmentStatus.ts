import {
  AVAILABLE_CONNECTION_STATE,
  connectionErrorText,
  type ConnectionDiagnosis,
  connectionRoutes,
  connectionStatusText,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
  hasRelayRoute,
  presentConnectionDiagnosis,
} from "@t3tools/client-runtime/connection";
import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import {
  catalogEntryDisplayLabel,
  isSandboxCatalogEntry,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { MessageResolver } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";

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

/** apps/mobile's useConnectionDiagnosis: null while connected, off, or not failed. */
export function connectionDiagnosis(
  presentation: EnvironmentPresentation | null,
  state: SupervisorConnectionState,
  script: SandboxNameScript,
  resolve: MessageResolver,
): ConnectionDiagnosis | null {
  if (presentation === null || !presentation.entry.enabled) return null;
  const phase = presentation.connection.phase;
  if (phase === "connected" || phase === "unsupported") return null;
  const relayOnly =
    connectionRoutes(presentation.entry).length === 1 && hasRelayRoute(presentation.entry);
  return presentConnectionDiagnosis(
    {
      hostLabel: catalogEntryDisplayLabel(presentation.entry, script),
      state,
      via: relayOnly ? "relay" : "direct",
      clientVersion: t3Platform().appVersion(),
      serverVersion: presentation.serverConfig?.environment.serverVersion,
      isSandbox: isSandboxCatalogEntry(presentation.entry),
    },
    resolve,
  );
}
