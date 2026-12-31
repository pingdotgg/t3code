import { useAtomValue } from "@effect/atom-react";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isLocalLoopbackHost,
  isMachineLocalUrlHost,
  isWildcardHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { msg, useMessages } from "gt-react";

import { isElectron } from "~/env";

import { readLocalApi } from "~/localApi";
import { environmentPresentations } from "~/state/presentation";
import {
  canForwardPorts,
  forwardedUrl,
  forwardPort,
  useForwardLocality,
} from "~/state/portForwards";
import { readPreparedConnection, useEnvironmentScope } from "~/state/session";

import {
  resolveReachableExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "./browserTargetResolver";

const urlPort = (url: URL): number => Number(url.port || (url.protocol === "https:" ? 443 : 80));

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname) && !isWildcardHost(parsed.hostname)) return null;
    return urlPort(parsed);
  } catch {
    return null;
  }
}

/**
 * Over an SSH forward the environment's own origin is a loopback port on this machine, and
 * signed asset URLs point at it. Restrict the direct bypass to `/api/assets/` so remote apps
 * that happen to share the tunnel port still go through port forwarding.
 */
function isEnvironmentLoopbackAssetUrl(environmentId: EnvironmentId, url: string): boolean {
  const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
  if (!httpBaseUrl) return false;
  try {
    const parsed = new URL(url);
    const base = new URL(httpBaseUrl);
    if (parsed.protocol !== base.protocol) return false;
    if (!isLocalLoopbackHost(parsed.hostname) || !isLocalLoopbackHost(base.hostname)) return false;
    if (
      parsed.hostname !== base.hostname &&
      normalizeHostname(parsed.hostname) !== "localhost" &&
      normalizeHostname(base.hostname) !== "localhost"
    ) {
      return false;
    }
    return urlPort(parsed) === urlPort(base) && parsed.pathname.startsWith("/api/assets/");
  } catch {
    return false;
  }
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
  return async (url) => {
    const api = readLocalApi();
    if (!api) throw new Error(m(msg("Link opening is unavailable.")));
    const port = loopbackWebPort(url);
    if (
      environmentId === null ||
      port === null ||
      isEnvironmentLoopbackAssetUrl(environmentId, url)
    ) {
      await api.shell.openExternal(url);
      return;
    }
    const unreachable = () =>
      new Error(
        m(
          msg`localhost:${{ port }} runs on another machine, and port forwarding isn't available for it right now.`,
        ),
      );
    if (!isElectron || (!forwardable && locality !== "local" && tunnelsLoopback)) {
      // No forward: use the environment's own private address, or refuse.
      let reachable: string;
      try {
        reachable = resolveReachableExternalServerUrl(environmentId, url);
      } catch {
        throw unreachable();
      }
      if (isElectron && isMachineLocalUrlHost(new URL(reachable).hostname)) throw unreachable();
      await api.shell.openExternal(reachable);
      return;
    }
    if (locality === "local" || !tunnelsLoopback) {
      await api.shell.openExternal(url);
      return;
    }
    // Starting a forward runs the probe; only a confirmed local environment opens directly.
    const forward = await forwardPort(environmentId, port, m);
    await api.shell.openExternal(forwardedUrl(forward, url));
  };
}
