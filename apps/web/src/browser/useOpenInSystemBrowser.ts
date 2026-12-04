import { AuthTerminalOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { msg } from "gt-react";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { useEnvironment } from "~/state/environments";
import {
  canForwardPorts,
  forwardedUrl,
  forwardPort,
  useForwardLocality,
} from "~/state/portForwards";
import { useEnvironmentScope } from "~/state/session";
import { toastManager } from "~/components/ui/toast";

import {
  probeBrowserRoute,
  resolveReachableExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "./browserTargetResolver";

/** The port of an http(s) URL on localhost, 127.0.0.1 or ::1; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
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
  const environment = useEnvironment(environmentId);
  const forwardable =
    useEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
    environment?.connection.phase === "connected" &&
    canForwardPorts(environment);
  const locality = useForwardLocality(forwardable ? environmentId : null);
  return async (url) => {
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
      // The private address is a guess: a server bound only to its own loopback refuses it.
      const address = new URL(reachable);
      const route = isLoopbackHost(address.hostname)
        ? "unknown"
        : await probeBrowserRoute(reachable);
      if (route === "refused") {
        throw new Error(
          m(
            msg`Nothing answers at ${{ address: address.host }}. The server for localhost:${{ port }} may only accept connections from its own machine.`,
          ),
        );
      }
      if (route === "blocked") {
        // The toast button is a fresh click, so the browser still lets it open a tab.
        const id = toastManager.add({
          type: "warning",
          title: m(msg("This link may not load")),
          description: m(
            msg`An https page can't check ${{ address: address.host }} before opening it. The server for localhost:${{ port }} may only accept connections from its own machine.`,
          ),
          actionProps: {
            children: m(msg("Open anyway")),
            onClick: () => {
              toastManager.close(id);
              void api.shell.openExternal(reachable);
            },
          },
        });
        return;
      }
      await api.shell.openExternal(reachable);
      return;
    }
    if (locality === "local" || !tunnelsEnvironmentLoopback(environment?.entry.target)) {
      await api.shell.openExternal(url);
      return;
    }
    if (!forwardable) throw unreachable();
    // Starting a forward runs the probe; only a confirmed local environment opens directly.
    const forward = await forwardPort(environmentId, port);
    await api.shell.openExternal(forwardedUrl(forward, url));
  };
}
