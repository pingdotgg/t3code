import { useAtomValue } from "@effect/atom-react";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { getMessages, type M, msg, useMessages } from "gt-react";

import { isElectron } from "~/env";

import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import {
  canForwardPorts,
  type ForwardLocality,
  forwardedUrl,
  forwardPort,
  readForwardLocality,
  useForwardLocality,
} from "~/state/portForwards";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

import {
  resolveReachableExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "./browserTargetResolver";

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname) && !isWildcardHost(parsed.hostname)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

interface OpenInSystemBrowserContext {
  readonly environmentId: EnvironmentId | null;
  readonly tunnelsLoopback: boolean;
  readonly forwardable: boolean;
  readonly locality: ForwardLocality;
  readonly m: M;
}

async function openUrlInSystemBrowserWithContext(
  url: string,
  { environmentId, tunnelsLoopback, forwardable, locality, m }: OpenInSystemBrowserContext,
): Promise<void> {
  const api = readLocalApi();
  if (!api) throw new Error(m(msg("Link opening is unavailable.")));
  const port = loopbackWebPort(url);
  if (environmentId === null || port === null) {
    await api.shell.openExternal(url);
    return;
  }
  const unreachable = () =>
    new Error(
      m(
        msg`localhost:${{ port }} runs on another machine, and port forwarding isn't available for it right now.`,
      ),
    );
  if (!isElectron) {
    // No forward on the web: use the environment's own private address, or refuse.
    let reachable: string;
    try {
      reachable = resolveReachableExternalServerUrl(environmentId, url);
    } catch {
      throw unreachable();
    }
    await api.shell.openExternal(reachable);
    return;
  }
  if (locality === "local" || !tunnelsLoopback) {
    await api.shell.openExternal(url);
    return;
  }
  if (!forwardable) throw unreachable();
  // Starting a forward runs the probe; only a confirmed local environment opens directly.
  const forward = await forwardPort(environmentId, port, m);
  await api.shell.openExternal(forwardedUrl(forward, url));
}

/** Imperative counterpart to `useOpenInSystemBrowser` for non-React desktop bridge handlers. */
export async function openInSystemBrowser(
  environmentId: EnvironmentId | null,
  url: string,
): Promise<void> {
  const m = await getMessages();
  const environment =
    environmentId === null
      ? undefined
      : appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);
  const connectedForwardable =
    environment?.connection.phase === "connected" && canForwardPorts(environment);
  const tunnelsLoopback = tunnelsEnvironmentLoopback(environment?.entry.target);
  const forwardable =
    environmentId !== null &&
    readEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
    connectedForwardable;
  const locality = forwardable ? readForwardLocality(environmentId) : "unknown";
  return openUrlInSystemBrowserWithContext(url, {
    environmentId,
    tunnelsLoopback,
    forwardable,
    locality,
    m,
  });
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
    openUrlInSystemBrowserWithContext(url, {
      environmentId,
      tunnelsLoopback,
      forwardable,
      locality,
      m,
    });
}
