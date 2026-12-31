import { useAtomValue } from "@effect/atom-react";
import {
  remoteDesktopAvailability,
  type RemoteDesktopAvailability,
} from "@t3tools/client-runtime/remote-desktop";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";

const UNSELECTED_ATOM = Atom.make<RemoteDesktopAvailability>("disconnected").pipe(
  Atom.withLabel("web-remote-desktop:unselected"),
);

const remoteDesktopAvailabilityAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    remoteDesktopAvailability({
      connection: Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      ),
      config: get(serverEnvironment.configValueAtom(environmentId)),
      canOperateTerminal: sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthTerminalOperateScope,
      ),
    }),
  ).pipe(Atom.withLabel(`web-remote-desktop:${environmentId}`)),
);

/** Whether this client may open the environment's desktop, and what is in the way if not. */
export function useRemoteDesktopAvailability(
  environmentId: EnvironmentId | null,
): RemoteDesktopAvailability {
  return useAtomValue(
    environmentId === null ? UNSELECTED_ATOM : remoteDesktopAvailabilityAtom(environmentId),
  );
}
