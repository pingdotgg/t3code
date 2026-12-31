import { useAtomValue } from "@effect/atom-react";
import {
  remoteDesktopAvailability,
  type RemoteDesktopAvailability,
} from "@t3tools/client-runtime/remote-desktop";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";

/** Whether this device may open the environment's desktop, or why it may not. */
export function useRemoteDesktopAvailability(
  environmentId: EnvironmentId | null,
): RemoteDesktopAvailability {
  const prepared = usePreparedConnection(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  return remoteDesktopAvailability({
    connection: Option.getOrNull(prepared),
    config,
    canOperateTerminal,
  });
}
