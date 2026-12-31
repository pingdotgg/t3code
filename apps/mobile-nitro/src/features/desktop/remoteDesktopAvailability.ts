import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  remoteDesktopAvailability,
  type RemoteDesktopAvailability,
} from "@t3tools/client-runtime/remote-desktop";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";

const NO_PREPARED_CONNECTION = Atom.make(Option.none<PreparedConnection>());

/** Whether this device may open the environment's desktop, or why it may not. */
export function useRemoteDesktopAvailability(
  environmentId: EnvironmentId | null,
): RemoteDesktopAvailability {
  const prepared = useAtomValue(
    environmentId === null
      ? NO_PREPARED_CONNECTION
      : environmentSession.preparedConnectionValueAtom(environmentId),
  );
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  // Selected, so a provider status push that replaces the config re-renders no one.
  return useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    remoteDesktopAvailability({
      connection: Option.getOrNull(prepared),
      config,
      canOperateTerminal,
    }),
  );
}
