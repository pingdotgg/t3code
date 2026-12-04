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
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { resolveWebSystemBrowserUrl, tunnelsEnvironmentLoopback } from "./browserTargetResolver";

// Short enough that the new tab still opens on the click's user activation.
const LOCAL_SERVER_REACH_TIMEOUT_MS = 1_000;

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
  const localServerReach = useAtomCommand(previewEnvironment.localServerReach, {
    reportFailure: false,
    reportDefect: false,
  });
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
      const target = await resolveWebSystemBrowserUrl(environmentId, url, async () => {
        // An environment that cannot answer in time, or predates the question, proves nothing.
        const reach = await localServerReach(
          { environmentId, input: { port } },
          { signal: AbortSignal.timeout(LOCAL_SERVER_REACH_TIMEOUT_MS) },
        );
        return reach._tag === "Success" && reach.value.loopbackOnly;
      }).catch(() => {
        throw unreachable();
      });
      if (target.refused) {
        const host = new URL(target.url).host;
        throw new Error(
          m(
            msg`Nothing answers at ${{ host }}. The server on localhost:${{ port }} may only accept connections from its own machine.`,
          ),
        );
      }
      await api.shell.openExternal(target.url);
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
