import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthBrowserHostServeScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { mSource, msg } from "gt-react";
import { useEffect } from "react";

import { useThreadRouteRef } from "~/hooks/useThreadRouteTarget";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { authEnvironment } from "~/state/auth";
import { usePrimaryEnvironmentId } from "~/state/environments";
import {
  readPreparedConnection,
  useEnvironmentScope,
  usePreparedConnection,
} from "~/state/session";

import { resolveDirectPairingUrl } from "@t3tools/client-runtime/environment-access";

declare global {
  interface Window {
    /** Read by the T3 Code browser extension when the user asks its popup to pair with this tab. */
    __T3_BROWSER_HOST_BRIDGE__?: {
      readonly version: 1;
      readonly createPairingLink: () => Promise<string>;
    };
  }
}

/** Whoever may share access and operate previews may pair a browser to serve them. */
export function useCanPairExternalBrowser(environmentId: EnvironmentId | null): boolean {
  const canShareAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  return canShareAccess && canOperatePreview;
}

/**
 * The extension dials the environment's own address. One reached through the relay does not have
 * one, and an SSH tunnel's is a local port that changes when the desktop app restarts.
 */
export function isReachableByExternalBrowser(
  connection: Option.Option<{ readonly target: { readonly _tag: string } }>,
): boolean {
  return Option.match(connection, {
    onNone: () => false,
    onSome: ({ target }) =>
      target._tag !== "RelayConnectionTarget" && target._tag !== "SshConnectionTarget",
  });
}

/** A one-time link that pairs a browser extension with the environment, to serve previews only. */
export async function createExternalBrowserPairingLink(
  environmentId: EnvironmentId,
  resolveUrl: (endpointUrl: string, credential: string) => string = resolveDirectPairingUrl,
): Promise<string | null> {
  const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
  if (httpBaseUrl === undefined) return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    authEnvironment.createPairingCredential,
    {
      environmentId,
      input: { label: mSource(msg("Browser extension")), scopes: [AuthBrowserHostServeScope] },
    },
    { reportFailure: false },
  );
  return result._tag === "Success" ? resolveUrl(httpBaseUrl, result.value.credential) : null;
}

/** Lets the extension pair with the open T3 Code tab in one click, without a pasted link. */
export function ExternalBrowserBridge() {
  // The extension takes a link only for the server that serves this page, which is the primary
  // environment. The hosted app has none, and may offer the environment on screen.
  const routeEnvironmentId = useThreadRouteRef()?.environmentId ?? null;
  const environmentId = usePrimaryEnvironmentId() ?? routeEnvironmentId;
  const canPair = useCanPairExternalBrowser(environmentId);
  // Until the connection is known, nothing is offered.
  const reachable = isReachableByExternalBrowser(usePreparedConnection(environmentId));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the bridge on `window`, where the extension's injected script looks for it
  useEffect(() => {
    if (environmentId === null || !canPair || !reachable) return;
    const bridge: NonNullable<Window["__T3_BROWSER_HOST_BRIDGE__"]> = {
      version: 1,
      createPairingLink: async () => {
        const link = await createExternalBrowserPairingLink(environmentId);
        if (link === null) throw new Error("Could not create a pairing link.");
        return link;
      },
    };
    window.__T3_BROWSER_HOST_BRIDGE__ = bridge;
    // The extension waits for this attribute to pair without a click.
    document.documentElement.dataset.t3BrowserHostBridge = "1";
    return () => {
      if (window.__T3_BROWSER_HOST_BRIDGE__ !== bridge) return;
      delete window.__T3_BROWSER_HOST_BRIDGE__;
      delete document.documentElement.dataset.t3BrowserHostBridge;
    };
  }, [environmentId, canPair, reachable]);

  return null;
}
