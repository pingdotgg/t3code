import {
  AuthTerminalOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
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
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import { canOpenLinksInApp } from "./browserLinkTarget";

import { resolveWebSystemBrowserUrl, tunnelsEnvironmentLoopback } from "./browserTargetResolver";
import { openUrlInPreview } from "./openFileInPreview";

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
  threadRef?: ScopedThreadRef | null,
): (url: string) => Promise<void> {
  const environment = useEnvironment(environmentId);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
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
      // No forward on the web: open the environment's private address or this machine's loopback.
      let target: Awaited<ReturnType<typeof resolveWebSystemBrowserUrl>>;
      try {
        target = await resolveWebSystemBrowserUrl(environmentId, url);
      } catch {
        throw unreachable();
      }
      if ("url" in target) {
        await api.shell.openExternal(target.url);
        return;
      }
      const reason = m(
        target.refusal === "refused"
          ? msg`Nothing answers at ${{ address: target.address }}. The server for localhost:${{ port }} may only accept connections from its own machine.`
          : msg`An https page can't check ${{ address: target.address }} before opening it. The server for localhost:${{ port }} may only accept connections from its own machine.`,
      );
      if (!threadRef || !canOpenLinksInApp(threadRef)) throw new Error(reason);
      // The environment's browser runs on its machine, so its localhost is the right one.
      const id = toastManager.add({
        type: "error",
        title: m(msg("Unable to open in browser")),
        description: reason,
        actionProps: {
          children: m(msg("Open preview")),
          onClick: () => {
            toastManager.close(id);
            void openUrlInPreview({ threadRef, url, openPreview });
          },
        },
      });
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
