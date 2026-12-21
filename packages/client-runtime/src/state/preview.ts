import {
  HtmlPreviewColor,
  WS_METHODS,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { HtmlRenderTheme } from "@t3tools/shared/htmlRender";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import { ConnectionBlockedError, ConnectionTransientError } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "../rpc/client.ts";
import {
  type AtomCommandResult,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { leftOutEnvironmentIds, type WorkspaceEnvironment } from "./workspace.ts";

const idleHtmlPreviewTheme = Atom.make(null);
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
  };
}

const isEnvironmentUnreachable = Schema.is(
  Schema.Union([ConnectionTransientError, ConnectionBlockedError, EnvironmentRpcUnavailableError]),
);

/** Environments whose copy of a browser profile's data was not deleted. */
export interface BrowserProfileDataOutcome {
  /** The environment answered but could not delete its copy. */
  readonly failed: ReadonlyArray<EnvironmentId>;
  /** The connection failed or dropped, so the copy there remains. */
  readonly unreachable: ReadonlyArray<EnvironmentId>;
  /** Server copies not asked for because the machine was not expected to answer. */
  readonly skipped: ReadonlyArray<EnvironmentId>;
}

/**
 * Server copies a clear does not ask for. Removal skips every machine that is not connected, since
 * its dialog names them first; a plain clear skips only the machines the workspace leaves out.
 */
export function browserProfileSkippedServers(
  purpose: "remove" | "clear",
  environments: ReadonlyArray<WorkspaceEnvironment>,
  serverEnvironmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentId> {
  if (purpose === "clear") {
    const leftOut = leftOutEnvironmentIds(environments);
    return serverEnvironmentIds.filter((environmentId) => leftOut.has(environmentId));
  }
  return serverEnvironmentIds.filter(
    (environmentId) =>
      environments.find((environment) => environment.environmentId === environmentId)
        ?.connectionState !== "connected",
  );
}

/** Clears every copy it can reach; a hard failure on an environment outranks a lost connection. */
export async function clearBrowserProfileData(input: {
  readonly profileId: string;
  readonly local: {
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
    readonly clear: (environmentId: EnvironmentId, profileId: string) => Promise<void>;
  } | null;
  readonly server: {
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
    readonly skip: ReadonlyArray<EnvironmentId>;
    readonly clear: (
      environmentId: EnvironmentId,
      profileId: string,
    ) => Promise<AtomCommandResult<unknown, unknown>>;
  };
}): Promise<BrowserProfileDataOutcome> {
  const failed = new Set<EnvironmentId>();
  const unreachable = new Set<EnvironmentId>();
  const record = (environmentId: EnvironmentId, cause: unknown) =>
    (isEnvironmentUnreachable(cause) ? unreachable : failed).add(environmentId);
  const asked = input.server.environmentIds.filter(
    (environmentId) => !input.server.skip.includes(environmentId),
  );
  await Promise.all([
    ...(input.local?.environmentIds ?? []).map((environmentId) =>
      input.local!.clear(environmentId, input.profileId).catch((cause: unknown) => {
        record(environmentId, cause);
      }),
    ),
    ...asked.map(async (environmentId) => {
      const result = await input.server.clear(environmentId, input.profileId);
      if (result._tag === "Success") return;
      // A socket drop or session close mid-call fails as an interrupt or RpcClientError.
      if (isLostTransportCause(result.cause)) unreachable.add(environmentId);
      else record(environmentId, Cause.squash(result.cause));
    }),
  ]);
  const remains = (environmentId: EnvironmentId) =>
    !failed.has(environmentId) && !unreachable.has(environmentId);
  return {
    failed: [...failed],
    unreachable: [...unreachable].filter((environmentId) => !failed.has(environmentId)),
    skipped: input.server.environmentIds.filter(
      (environmentId) => input.server.skip.includes(environmentId) && remains(environmentId),
    ),
  };
}
