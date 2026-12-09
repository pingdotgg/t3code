import {
  HtmlPreviewColor,
  WS_METHODS,
  type EnvironmentId,
  type ExternalBrowserStateSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const idleHtmlPreviewTheme = Atom.make(null);
const idleExternalBrowserSnapshot = Atom.make<ExternalBrowserStateSnapshot | null>(null);
const isHtmlPreviewColor = Schema.is(HtmlPreviewColor);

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
  const externalBrowserEvents = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:preview:external-browser-events",
    tag: WS_METHODS.subscribeExternalBrowserEvents,
    transform: (stream) => stream.pipe(Stream.rechunk(1)),
  });
  // Keeps only host snapshots so pointer and screencast frames do not re-render thread UI.
  const externalBrowserSnapshotFamily = Atom.family((environmentId: EnvironmentId) => {
    let snapshot: ExternalBrowserStateSnapshot | null = null;
    return Atom.make((get) => {
      const result = get(externalBrowserEvents({ environmentId, input: {} }));
      if (AsyncResult.isInitial(result)) snapshot = null;
      const event = AsyncResult.getOrElse(result, () => null);
      if (event?.type === "snapshot") snapshot = event.snapshot;
      return snapshot;
    });
  });
  return {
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
    externalBrowserEvents,
    externalBrowserSnapshot: (environmentId: EnvironmentId | null) =>
      environmentId === null
        ? idleExternalBrowserSnapshot
        : externalBrowserSnapshotFamily(environmentId),
    externalBrowserBindThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:external-browser-bind",
      tag: WS_METHODS.externalBrowserBindThread,
    }),
    externalBrowserResolveOriginApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:external-browser-approval",
      tag: WS_METHODS.externalBrowserResolveOriginApproval,
    }),
    externalBrowserControl: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:external-browser-control",
      tag: WS_METHODS.externalBrowserControl,
    }),
    externalBrowserSetScreencast: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:external-browser-screencast",
      tag: WS_METHODS.externalBrowserSetScreencast,
    }),
    externalBrowserInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:external-browser-install",
      tag: WS_METHODS.externalBrowserInstall,
    }),
  };
}
