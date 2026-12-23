import { useAtomValue } from "@effect/atom-react";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { type M, msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";

import { readLocalApi } from "~/localApi";
import { environmentPresentations } from "~/state/presentation";
import {
  canForwardPorts,
  forwardedUrl,
  forwardPort,
  useForwardLocality,
} from "~/state/portForwards";
import { useEnvironmentScope } from "~/state/session";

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

/** A public or relay address says nothing about where the server runs, so the user decides. */
function offerOriginalLink(url: string, port: number, open: (url: string) => Promise<void>, m: M) {
  const fail = (title: string) => toastManager.add({ type: "error", title });
  const id = toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg`localhost:${{ port }} may be on another machine`),
      description: m(
        msg(
          "T3 Code can't tell whether this browser is on the same computer as the server. If it is, open the link.",
        ),
      ),
      actionProps: {
        children: m(msg("Open link")),
        onClick: () => {
          toastManager.close(id);
          void open(url).catch(() => fail(m(msg("Unable to open link"))));
        },
      },
      data: {
        secondaryActionProps: {
          children: m(msg("Copy link")),
          onClick: () => {
            toastManager.close(id);
            void writeTextToClipboard(url).catch(() => fail(m(msg("Could not copy the link"))));
          },
        },
        secondaryActionVariant: "outline",
      },
    }),
  );
}

/**
 * Opens a URL from an environment's output in the system browser. That browser reaches another
 * machine's loopback only through a desktop forward or the environment's private address. On the
 * web, with neither, a toast offers the original link instead.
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
    if (environmentId === null || port === null) {
      await api.shell.openExternal(url);
      return;
    }
    if (!isElectron) {
      let reachable: string;
      try {
        reachable = resolveReachableExternalServerUrl(environmentId, url);
      } catch {
        const link = new URL(url);
        // Windows browsers cannot open the wildcard address.
        if (isWildcardHost(link.hostname)) link.hostname = "localhost";
        offerOriginalLink(link.href, port, api.shell.openExternal, m);
        return;
      }
      await api.shell.openExternal(reachable);
      return;
    }
    if (locality === "local" || !tunnelsLoopback) {
      await api.shell.openExternal(url);
      return;
    }
    if (!forwardable) {
      throw new Error(
        m(
          msg`localhost:${{ port }} runs on another machine, and port forwarding isn't available for it right now.`,
        ),
      );
    }
    // Starting a forward runs the probe; only a confirmed local environment opens directly.
    const forward = await forwardPort(environmentId, port, m);
    await api.shell.openExternal(forwardedUrl(forward, url));
  };
}
