import { useAtomValue } from "@effect/atom-react";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type M, msg, useMessages } from "gt-react";

import { isElectron } from "~/env";

import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import {
  canForwardPorts,
  type ForwardLocality,
  forwardedUrl,
  forwardPort,
  isSameMachineForwardError,
  useForwardLocality,
} from "~/state/portForwards";
import { readEnvironmentScope, readPreparedConnection, useEnvironmentScope } from "~/state/session";

import {
  resolveReachableExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "./browserTargetResolver";
import { systemBrowserRoute } from "./systemBrowserRoute";

interface EnvironmentRoute {
  readonly tunnelsLoopback: boolean;
  readonly forwardable: boolean;
  readonly locality: ForwardLocality;
}

async function openThroughRoute(
  environmentId: EnvironmentId | null,
  url: string,
  m: M,
  readRoute: (environmentId: EnvironmentId) => EnvironmentRoute,
): Promise<void> {
  const api = readLocalApi();
  if (!api) throw new Error(m(msg("Link opening is unavailable.")));
  if (environmentId === null) {
    await api.shell.openExternal(url);
    return;
  }
  const { locality, ...environment } = readRoute(environmentId);
  const route = systemBrowserRoute({
    url,
    isElectron,
    httpBaseUrl: readPreparedConnection(environmentId)?.httpBaseUrl,
    ...environment,
    local: locality === "local",
    privateAddressUrl: () => resolveReachableExternalServerUrl(environmentId, url),
  });
  if (route.kind === "open") {
    await api.shell.openExternal(route.url);
    return;
  }
  const { port } = route;
  if (route.kind === "unreachable") {
    throw new Error(
      m(
        msg`localhost:${{ port }} runs on another machine, and port forwarding isn't available for it right now.`,
      ),
    );
  }
  const forward = await forwardPort(environmentId, port, m).catch((error: unknown) => {
    if (isSameMachineForwardError(error)) return null;
    throw error;
  });
  await api.shell.openExternal(forward === null ? url : forwardedUrl(forward, url));
}

/**
 * Opens a URL from an environment's output in the system browser. That browser reaches another
 * machine's loopback only through a desktop forward or the environment's private address, so
 * those URLs open through one or not at all.
 */
export function useOpenInSystemBrowser(
  environmentId: EnvironmentId | null,
): (url: string) => Promise<void> {
  const m = useMessages();
  // Select flags, not the presentation: its server config changes on every provider or settings push.
  const connectedForwardable = useAtomValue(environmentPresentations.presentationsAtom, (all) => {
    const environment = environmentId === null ? undefined : all.get(environmentId);
    return environment?.connection.phase === "connected" && canForwardPorts(environment);
  });
  const tunnelsLoopback = useAtomValue(environmentPresentations.presentationsAtom, (all) =>
    tunnelsEnvironmentLoopback(
      environmentId === null ? undefined : all.get(environmentId)?.entry.target,
    ),
  );
  const forwardable =
    useEnvironmentScope(environmentId, AuthTerminalOperateScope) && connectedForwardable;
  const locality = useForwardLocality(forwardable ? environmentId : null);
  return (url) =>
    openThroughRoute(environmentId, url, m, () => ({ tunnelsLoopback, forwardable, locality }));
}

/**
 * `useOpenInSystemBrowser` for a control that rarely opens anything: it reads the environment's
 * state when asked instead of subscribing, and lets starting the forward find a local environment.
 */
export function openInSystemBrowser(
  environmentId: EnvironmentId | null,
  url: string,
  m: M,
): Promise<void> {
  return openThroughRoute(environmentId, url, m, (id) => {
    const environment = appAtomRegistry.get(environmentPresentations.presentationsAtom).get(id);
    return {
      tunnelsLoopback: tunnelsEnvironmentLoopback(environment?.entry.target),
      forwardable:
        environment?.connection.phase === "connected" &&
        canForwardPorts(environment) &&
        readEnvironmentScope(id, AuthTerminalOperateScope),
      locality: "unknown",
    };
  });
}
