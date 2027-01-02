import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ExternalBrowserStateSnapshot } from "@t3tools/contracts/externalBrowser";
import { HtmlPreviewColor } from "@t3tools/contracts/preview";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type EnvironmentRpcInput, subscribe } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "./runtime.ts";

const idleHtmlPreviewTheme = Atom.make(null);
const idleExternalBrowserSnapshot = Atom.make<ExternalBrowserStateSnapshot | null>(null);
const isHtmlPreviewColor = Schema.is(HtmlPreviewColor);

/**
 * What one thread sees of the user's own browsers: the one it is bound to, its tabs there, and
 * every site it is waiting to open. A thread asks before it is bound, so its requests are read
 * from every connected browser.
 */
export function externalBrowserThreadState(
  snapshot: ExternalBrowserStateSnapshot | null,
  threadId: ThreadId,
) {
  const hosts = snapshot?.hosts ?? [];
  const clientId =
    snapshot?.threadBindings.find((binding) => binding.threadId === threadId)?.clientId ?? null;
  const host =
    clientId === null ? null : (hosts.find((candidate) => candidate.clientId === clientId) ?? null);
  return {
    clientId,
    host,
    offline: clientId !== null && host === null,
    tabs: host?.tabs.filter((tab) => tab.threadId === threadId) ?? [],
    pendingApprovals: hosts.flatMap((candidate) =>
      candidate.pendingApprovals
        .filter((approval) => approval.threadId === threadId)
        .map((approval) => ({ ...approval, browserLabel: candidate.label })),
    ),
  };
}
export type ExternalBrowserThreadState = ReturnType<typeof externalBrowserThreadState>;

export function createPreviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly externalBrowsersEnabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  },
) {
  const lifecycleScheduler = createAtomCommandScheduler();
  const statusScheduler = createAtomCommandScheduler();
  const htmlPreviewTheme = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:preview:html-theme",
    tag: WS_METHODS.subscribeHtmlPreviewTheme,
    idleTtlMs: 0,
  });
  const externalBrowserEvents = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:preview:external-browser-events",
    // A server from before this method answers with a defect. Reporting it parks the
    // subscription until the next session, so it starts once that server is updated.
    subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.subscribeExternalBrowserEvents>) =>
      subscribe(WS_METHODS.subscribeExternalBrowserEvents, input, {
        onDefect: (cause) =>
          Effect.logWarning("The environment could not report the user's browsers.", {
            cause: Cause.pretty(cause),
          }),
      }),
  });
  const externalBrowserBindThread = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:preview:external-browser-bind-thread",
    tag: WS_METHODS.externalBrowserBindThread,
  });
  // The server gives what the user's browsers have open only to a client that may operate
  // previews, the scope binding a thread needs, so any other client does not subscribe. While
  // the Labs setting is off this stays null, which hides the browsers from every thread.
  const externalBrowserSnapshot = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(input.externalBrowsersEnabledAtom(environmentId)) &&
      get(externalBrowserBindThread.permissionAtom(environmentId))
        ? (AsyncResult.getOrElse(
            get(externalBrowserEvents({ environmentId, input: {} })),
            () => null,
          )?.snapshot ?? null)
        : null,
    ),
  );
  const lifecycleConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
      JSON.stringify([environmentId, input.threadId]),
  };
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
    externalBrowserSnapshot: (environmentId: EnvironmentId | null) =>
      environmentId === null ? idleExternalBrowserSnapshot : externalBrowserSnapshot(environmentId),
    externalBrowserBindThread,
    externalBrowserResolveOriginApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:external-browser-resolve-origin-approval",
      tag: WS_METHODS.externalBrowserResolveOriginApproval,
    }),
    externalBrowserInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:preview:external-browser-install",
      tag: WS_METHODS.externalBrowserInstall,
    }),
  };
}
