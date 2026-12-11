import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthAccessWriteScope,
  AuthBrowserHostServeScope,
  type EnvironmentId,
  type ExternalBrowserHandoverEvent,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { authEnvironment } from "~/state/auth";
import { readPrimaryEnvironmentId, useEnvironments } from "~/state/environments";
import {
  takeNextExternalBrowserHandover,
  useExternalBrowserEventPump,
  useQueuedExternalBrowserAnnotations,
  useQueuedExternalBrowserHandovers,
} from "~/state/externalBrowser";
import { readEnvironmentScope, readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

export interface T3BrowserHostBridgeEnv {
  readonly environmentId: string;
  readonly label: string;
  readonly routes: ReadonlyArray<string>;
  readonly loopbackShared: boolean;
  readonly isPrimary: boolean;
}

export interface T3BrowserHostBridgeBundle {
  readonly routes: ReadonlyArray<string>;
  readonly token: string;
  readonly environmentId: string;
  readonly label: string;
  readonly loopbackShared: boolean;
}

export interface T3BrowserHostBridge {
  readonly version: 1;
  readonly listEnvironments: () => ReadonlyArray<T3BrowserHostBridgeEnv>;
  readonly mintPairingBundle: (environmentId: string) => Promise<T3BrowserHostBridgeBundle>;
}

declare global {
  interface Window {
    __T3_BROWSER_HOST_BRIDGE__?: T3BrowserHostBridge;
  }
}

const LOOPBACK_URL_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

function claimHandoverOnce(handoverId: string): boolean {
  const storageKey = `t3:ext-handover:${handoverId}`;
  try {
    if (window.localStorage.getItem(storageKey)) return false;
    window.localStorage.setItem(storageKey, String(Date.now()));
  } catch {
    // Storage unavailable; proceed with single-tab handling.
  }
  return true;
}

export function buildExternalBrowserPairingUrl(input: {
  readonly baseOrigin: string;
  readonly routes: ReadonlyArray<string>;
  readonly token: string;
  readonly environmentId: string;
  readonly label: string;
  readonly loopbackShared: boolean;
}): string {
  const payload = JSON.stringify({
    r: input.routes,
    t: input.token,
    e: input.environmentId,
    l: input.label,
    b: input.loopbackShared,
  });
  const bytes = new TextEncoder().encode(payload);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const cleanOrigin = input.baseOrigin.replace(/\/+$/g, "");
  return `${cleanOrigin}/settings/browser#t3-browser-pair=${encoded}`;
}

function collectRoutesForEnvironment(input: {
  readonly environmentId: EnvironmentId;
  readonly displayUrl: string | null;
  readonly isPrimary: boolean;
}): ReadonlyArray<string> {
  const candidates: Array<string> = [];
  const pageOrigin = window.location.origin;
  if (
    input.isPrimary &&
    /^https?:\/\//i.test(pageOrigin) &&
    pageOrigin !== "https://app.t3.codes"
  ) {
    candidates.push(pageOrigin);
  }
  const prepared = readPreparedConnection(input.environmentId);
  if (prepared?.httpBaseUrl) candidates.push(prepared.httpBaseUrl);
  if (input.displayUrl && /^https?:\/\//i.test(input.displayUrl)) {
    candidates.push(input.displayUrl);
  }
  const unique = new Set<string>();
  for (const raw of candidates) {
    try {
      unique.add(new URL(raw).origin);
    } catch {
      // ignore invalid URLs
    }
  }
  return Array.from(unique);
}

function EnvironmentExternalBrowserPump({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  useExternalBrowserEventPump(environmentId);
  return null;
}

/**
 * Exposes a page-local bridge read by the T3 Code browser extension on explicit user click
 * (activeTab + scripting, zero content scripts) so pairing requires one click and zero copy-paste.
 */
export function ExternalBrowserBridge() {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const queuedAnnotations = useQueuedExternalBrowserAnnotations();
  const queuedHandovers = useQueuedExternalBrowserHandovers();
  const navigatedAnnotationIdsRef = useRef<Set<string>>(new Set());
  const { openScratchProject, scratchWorkspaceRootFor } = useScratchProject();
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });

  const openHandoverThread = useEffectEvent(
    async (environmentId: EnvironmentId, handover: ExternalBrowserHandoverEvent) => {
      const titlePart = handover.title ? `"${handover.title}" (` : "(";
      const prompt = `Using the handed-over ${handover.browserName} tab ${titlePart}${handover.url}, tabId: ${handover.tabId}): `;
      let targetProjectRef =
        scratchWorkspaceRootFor(environmentId) !== null
          ? await openScratchProject(environmentId).then((project) =>
              project ? scopeProjectRef(project.environmentId, project.id) : null,
            )
          : null;
      if (targetProjectRef === null && defaultProjectRef?.environmentId === environmentId) {
        targetProjectRef = defaultProjectRef;
      }
      if (!targetProjectRef) {
        toastManager.add({
          type: "info",
          title: gt`Page handed over from ${{ browser: handover.browserName }}`,
          description: gt`Add a project or start a thread to work with this tab.`,
        });
        return;
      }
      await handleNewThread(targetProjectRef, { prompt });
      toastManager.add({
        type: "success",
        title: gt`Page handed over from ${{ browser: handover.browserName }}`,
        description: handover.title || handover.url,
      });
    },
  );

  const listEnvironments = useEffectEvent((): ReadonlyArray<T3BrowserHostBridgeEnv> => {
    const primaryId = readPrimaryEnvironmentId();
    const out: Array<T3BrowserHostBridgeEnv> = [];
    for (const env of environments) {
      const canPair =
        readEnvironmentScope(env.environmentId, AuthAccessWriteScope) &&
        readEnvironmentScope(env.environmentId, AuthBrowserHostServeScope);
      if (!canPair) continue;
      const isPrimary = env.environmentId === primaryId;
      const routes = collectRoutesForEnvironment({
        environmentId: env.environmentId,
        displayUrl: env.displayUrl,
        isPrimary,
      });
      if (routes.length === 0) continue;
      out.push({
        environmentId: env.environmentId,
        label: env.label || "T3 Code",
        routes,
        loopbackShared: routes.some((route) => LOOPBACK_URL_RE.test(route)),
        isPrimary,
      });
    }
    return out.sort((left, right) => Number(right.isPrimary) - Number(left.isPrimary));
  });

  const mintPairingBundle = useEffectEvent(
    async (environmentId: string): Promise<T3BrowserHostBridgeBundle> => {
      const target = listEnvironments().find((item) => item.environmentId === environmentId);
      if (!target) {
        throw new Error("Environment is not available for browser pairing.");
      }
      const result = await createPairingCredential({
        environmentId: environmentId as EnvironmentId,
        input: {
          label: gt`T3 Code Browser Extension`,
          scopes: [AuthBrowserHostServeScope],
        },
      });
      if (result._tag !== "Success") {
        throw new Error("Could not create browser pairing credential.");
      }
      return {
        routes: target.routes,
        token: result.value.credential,
        environmentId: target.environmentId,
        label: target.label,
        loopbackShared: target.loopbackShared,
      };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigates to the target thread when a thread-scoped annotation arrives from any connected environment
  useEffect(() => {
    for (const item of queuedAnnotations) {
      const id = item.event.annotation.id;
      if (navigatedAnnotationIdsRef.current.has(id)) continue;
      navigatedAnnotationIdsRef.current.add(id);
      if (item.event.threadId !== null) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams({
            environmentId: item.environmentId,
            threadId: item.event.threadId,
          }),
        });
      }
    }
  }, [navigate, queuedAnnotations]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a new thread when the user hands over a browser tab from any connected environment
  useEffect(() => {
    if (queuedHandovers.length === 0) return;
    while (true) {
      const next = takeNextExternalBrowserHandover();
      if (!next) break;
      if (!claimHandoverOnce(next.event.handoverId)) continue;
      void openHandoverThread(next.environmentId, next.event);
    }
  }, [queuedHandovers]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronizes the browser extension window bridge on mount/unmount.
  useEffect(() => {
    const bridge: T3BrowserHostBridge = {
      version: 1,
      listEnvironments: () => listEnvironments(),
      mintPairingBundle: (environmentId) => mintPairingBundle(environmentId),
    };

    window.__T3_BROWSER_HOST_BRIDGE__ = bridge;
    return () => {
      if (window.__T3_BROWSER_HOST_BRIDGE__ === bridge) {
        delete window.__T3_BROWSER_HOST_BRIDGE__;
      }
    };
  }, []);

  return (
    <>
      {environments.map((env) => (
        <EnvironmentExternalBrowserPump key={env.environmentId} environmentId={env.environmentId} />
      ))}
    </>
  );
}
