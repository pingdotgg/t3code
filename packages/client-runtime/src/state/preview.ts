import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HtmlPreviewColor,
  type PreviewDeclineRevealInput,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts/preview";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { scopedThreadKey } from "../environment/scoped.ts";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "./runtime.ts";

const idleHtmlPreviewTheme = Atom.make(null);
const isHtmlPreviewColor = Schema.is(HtmlPreviewColor);

// How many places on this client can show each thread's browser tabs right now: a chat, a
// browser panel or a browser screen that is on screen.
const presentedThreads = new Map<string, number>();

/** Counts a place that can show the thread's browser tabs, until the returned cleanup runs. */
export function presentPreviewThread(ref: ScopedThreadRef): () => void {
  const key = scopedThreadKey(ref);
  presentedThreads.set(key, (presentedThreads.get(key) ?? 0) + 1);
  return () => {
    const remaining = (presentedThreads.get(key) ?? 1) - 1;
    if (remaining > 0) presentedThreads.set(key, remaining);
    else presentedThreads.delete(key);
  };
}

/**
 * The forced reveals among `sessions` that this client shows nowhere, as the answers to send the
 * server. A client can read a thread without showing it (the desktop keeps running threads
 * loaded, a phone reads one for its terminal), and the agent's call waits for every reader.
 * `hostRef` is the thread whose panel shows this thread's tabs, when another one does.
 */
export function unshownForcedReveals(
  ref: ScopedThreadRef,
  sessions: ReadonlyArray<PreviewSessionSnapshot>,
  hostRef: ScopedThreadRef = ref,
): ReadonlyArray<PreviewDeclineRevealInput> {
  if (presentedThreads.has(scopedThreadKey(ref)) || presentedThreads.has(scopedThreadKey(hostRef)))
    return [];
  return sessions.flatMap((session) =>
    session.revealRequest?.force === true
      ? [{ threadId: ref.threadId, tabId: session.tabId, requestId: session.revealRequest.id }]
      : [],
  );
}

export function createPreviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const lifecycleScheduler = createAtomCommandScheduler();
  const statusScheduler = createAtomCommandScheduler();
  const htmlPreviewTheme = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:preview:html-theme",
    tag: WS_METHODS.subscribeHtmlPreviewTheme,
    idleTtlMs: 0,
  });
  const lifecycleConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
  const declineReveal = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:preview:decline-reveal",
    tag: WS_METHODS.previewDeclineReveal,
  });
  return {
    /** Answers the freshly revealed `sessions` this client shows nowhere; see `unshownForcedReveals`. */
    declineUnshownReveals: (
      registry: AtomRegistry.AtomRegistry,
      ref: ScopedThreadRef,
      sessions: ReadonlyArray<PreviewSessionSnapshot>,
      hostRef?: ScopedThreadRef,
    ) => {
      for (const input of unshownForcedReveals(ref, sessions, hostRef)) {
        // An older server has no such method; it then waits as before.
        void runAtomCommand(
          registry,
          declineReveal,
          { environmentId: ref.environmentId, input },
          { reportFailure: false },
        );
      }
    },
    htmlPreviewTheme: (ref: ScopedThreadRef | null, theme: HtmlRenderTheme) =>
      ref === null
        ? idleHtmlPreviewTheme
        : htmlPreviewTheme({
            environmentId: ref.environmentId,
            input: {
              threadId: ref.threadId,
              theme: {
                appearance: theme.appearance,
                colors: Object.fromEntries(
                  Object.entries(theme.variables).filter(([, value]) => isHtmlPreviewColor(value)),
                ),
              },
            },
          }),
    list: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:preview:list",
      tag: WS_METHODS.previewList,
      // Web's `previewSessionSyncAtom` and mobile/Nitro's `threadPreviewTabsAtom` keep this mounted
      // while live preview events keep state current.
      idleTtlMs: 0,
      staleTimeMs: 5 * 60_000,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:events",
      tag: WS_METHODS.subscribePreviewEvents,
      // Stream atoms publish only the last value per chunk; every preview event must arrive.
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
    }),
    discoveredServers: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:preview:discovered-servers",
      tag: WS_METHODS.subscribeDiscoveredLocalServers,
      // Configured URLs are part of this atom's key. Dispose immediately so
      // unmounted projects stop contributing probe candidates on the server.
      idleTtlMs: 0,
    }),
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:open",
      tag: WS_METHODS.previewOpen,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    resize: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:resize",
      tag: WS_METHODS.previewResize,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    adjust: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:adjust",
      tag: WS_METHODS.previewAdjust,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    close: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:close",
      tag: WS_METHODS.previewClose,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    clearProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:clear-profile",
      tag: WS_METHODS.previewClearProfile,
    }),
    reportProfiles: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:report-profiles",
      tag: WS_METHODS.previewReportProfiles,
      concurrency: { mode: "latest", key: ({ environmentId }) => environmentId },
    }),
    stopLocalServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:stop-local-server",
      tag: WS_METHODS.previewStopLocalServer,
    }),
    reportStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:report-status",
      tag: WS_METHODS.previewReportStatus,
      scheduler: statusScheduler,
      concurrency: {
        mode: "latest",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.tabId]),
      },
    }),
  };
}
