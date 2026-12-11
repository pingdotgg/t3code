import { type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ComputerControlService from "../../../computer/ComputerControlService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ExternalBrowserGateway from "../../../preview/ExternalBrowserGateway.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import type { SurfaceProvenance } from "../../../surface/SurfacePolicy.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerSnapshotToolkit, ComputerStandardToolkit } from "./tools.ts";

const isInteractiveRun = Effect.fn("ComputerToolkit.isInteractiveRun")(
  function* (threadId: ThreadId, runId: RunId) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"], {
      runIds: [runId],
    });
    const run = runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return false;
    const messages = yield* threadManagement.getMessagesById(threadId, [run.userMessageId]);
    const userMessage = messages.get(run.userMessageId);
    return userMessage !== undefined && userMessage.scheduledTaskId === undefined;
  },
  Effect.orElseSucceed(() => false),
);

const resolveCallerContext = Effect.fn("ComputerToolkit.resolveCallerContext")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const maxRuntimeMode = Option.match(settingsOption, {
    onNone: () => undefined,
    onSome: (service) => service.managedPolicy?.limits?.maxRuntimeMode,
  });

  if (scope.client !== undefined) {
    const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
    if (scope.client.linked === true) {
      const sender = scope.client.senderThread;
      return {
        ...(sender !== undefined
          ? { peerSenderKey: `${sender.environmentId}:${sender.threadId}` }
          : {}),
        runtimeMode: ceiling.runtimeMode,
        interactionMode: ceiling.interactionMode,
        maxRuntimeMode,
        provenance: {
          kind: "peer",
          linkOrigin: scope.client.sessionId,
          remoteAllowed: false,
        } as SurfaceProvenance,
      };
    }
    return {
      runtimeMode: ceiling.runtimeMode,
      interactionMode: ceiling.interactionMode,
      maxRuntimeMode,
      provenance: { kind: "external-client" } as SurfaceProvenance,
    };
  }

  if (scope.thread === undefined) {
    return {
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      maxRuntimeMode,
      provenance: { kind: "external-client" } as SurfaceProvenance,
    };
  }

  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threadManagement
    .getThreadShell(scope.thread.threadId)
    .pipe(Effect.orElseSucceed(() => null));

  if (shell === null) {
    return {
      threadId: scope.thread.threadId,
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      maxRuntimeMode,
      provenance: { kind: "external-client" } as SurfaceProvenance,
    };
  }

  let provenance: SurfaceProvenance = { kind: "local-person" };
  if (shell.workflowRun !== undefined) {
    provenance = { kind: "workflow" };
  } else if (shell.linkOrigin !== undefined) {
    provenance = {
      kind: "peer",
      linkOrigin: shell.linkOrigin.sessionId,
      remoteAllowed: false,
    };
  } else if (
    shell.activeRunId === null ||
    !(yield* isInteractiveRun(scope.thread.threadId, shell.activeRunId))
  ) {
    provenance = { kind: "scheduled" };
  }

  return {
    threadId: scope.thread.threadId,
    ...(shell.activeRunId !== null ? { runId: shell.activeRunId } : {}),
    projectId: shell.projectId,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    refreshInteractionMode: () =>
      threadManagement.getThreadShell(scope.thread!.threadId).pipe(
        Effect.map((live) => live?.interactionMode),
        Effect.orElseSucceed(() => undefined),
      ),
    maxRuntimeMode,
    provenance,
  };
});

const browserRoutingHint = Effect.fn("ComputerToolkit.browserRoutingHint")(function* (
  appName?: string,
) {
  if (!appName || !ComputerControlService.isLikelyBrowserAppName(appName)) return undefined;
  const externalGateway = yield* Effect.serviceOption(
    ExternalBrowserGateway.ExternalBrowserGateway,
  );
  if (Option.isNone(externalGateway)) return undefined;
  const snapshot = yield* externalGateway.value.snapshot;
  if (snapshot.hosts.length === 0) return undefined;
  const names = snapshot.hosts.map((host) => `${host.label} (${host.browserName})`).join(", ");
  return `Paired external browser detected (${names}). Prefer preview_* tools for DOM inspection, navigation, and clicks inside web pages.`;
});

const statusHandler = McpToolAccess.operatesComputer(() =>
  Effect.gen(function* () {
    const computer = yield* ComputerControlService.ComputerControlService;
    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const externalGateway = yield* Effect.serviceOption(
      ExternalBrowserGateway.ExternalBrowserGateway,
    );
    const caller = yield* resolveCallerContext();
    const serverSettings = Option.isSome(settingsOption)
      ? yield* settingsOption.value.getSettings.pipe(Effect.orElseSucceed(() => null))
      : null;
    const remoteBlocked =
      caller.provenance.kind === "peer" && serverSettings?.allowRemoteComputerControl !== true;

    const [state, externalSnapshot] = yield* Effect.all([
      computer.snapshotState,
      remoteBlocked || Option.isNone(externalGateway)
        ? Effect.succeed({
            hosts: [] as ReadonlyArray<{ readonly label: string; readonly browserName: string }>,
          })
        : externalGateway.value.snapshot,
    ]);
    const pairedExternalBrowsers = externalSnapshot.hosts.map(
      (host) => `${host.label} (${host.browserName})`,
    );

    if (remoteBlocked) {
      return {
        enabled: state.enabled,
        host: state.host,
        control: {
          controller: state.control.controller,
          generation: state.control.generation,
          pausedByHandoff: state.control.pausedByHandoff,
          updatedAt: state.control.updatedAt,
        },
        windows: [],
        apps: [],
        pairedExternalBrowsers: [],
        hint: "Remote Computer Use is disabled on this machine. Ask the user to enable Allow linked environments in Settings → Control.",
      };
    }

    const inventory =
      state.enabled && state.host.running
        ? yield* computer.appOperation(caller, { action: "list" }).pipe(
            Effect.orElseSucceed(() => ({
              ok: true,
              detail: "",
              apps: [],
              windows: [],
            })),
          )
        : { apps: [], windows: [] };

    return {
      enabled: state.enabled,
      host: state.host,
      control: state.control,
      windows: [...(inventory.windows ?? [])],
      apps: [...(inventory.apps ?? [])],
      pairedExternalBrowsers,
      ...(!state.enabled
        ? {
            hint: "Computer Use is turned off on this machine. Ask the user to enable it in Settings → Control.",
          }
        : {}),
    };
  }),
);

const snapshotHandler = McpToolAccess.operatesComputer(
  (params: {
    readonly app?: string | undefined;
    readonly windowId?: string | undefined;
    readonly query?: string | undefined;
    readonly includeImage?: boolean | undefined;
    readonly includeTree?: boolean | undefined;
    readonly maxElements?: number | undefined;
    readonly maxImageDimension?: number | undefined;
  }) =>
    Effect.gen(function* () {
      const computer = yield* ComputerControlService.ComputerControlService;
      const caller = yield* resolveCallerContext();
      const [result, hint] = yield* Effect.all([
        computer.takeSnapshot(caller, params),
        browserRoutingHint(params.app),
      ]);
      return {
        target: result.target,
        ...(result.appName !== undefined ? { appName: result.appName } : {}),
        ...(result.windowId !== undefined ? { windowId: result.windowId } : {}),
        ...(result.windowTitle !== undefined ? { windowTitle: result.windowTitle } : {}),
        generation: result.generation,
        width: result.width,
        height: result.height,
        scaleFactor: result.scaleFactor,
        elements: result.elements,
        ...(result.treeMarkdown !== undefined ? { treeMarkdown: result.treeMarkdown } : {}),
        captureDiagnostic: result.captureDiagnostic,
        ...(result.diagnosticHint !== undefined ? { diagnosticHint: result.diagnosticHint } : {}),
        ...(result.imageBase64 !== undefined
          ? {
              screenshot: {
                data: result.imageBase64,
                mimeType: result.mimeType ?? "image/png",
                width: result.width,
                height: result.height,
              },
            }
          : {}),
        capturedAt: result.capturedAt,
        ...(hint !== undefined ? { hint } : {}),
      };
    }),
);

const actHandler = McpToolAccess.operatesComputer(
  (params: {
    readonly actions: ReadonlyArray<
      Parameters<
        ComputerControlService.ComputerControlService["Service"]["act"]
      >[1]["actions"][number]
    >;
    readonly app?: string | undefined;
    readonly windowId?: string | undefined;
    readonly dispatch?: "background" | "foreground" | undefined;
    readonly batchId?: string | undefined;
  }) =>
    Effect.gen(function* () {
      const computer = yield* ComputerControlService.ComputerControlService;
      const caller = yield* resolveCallerContext();
      const [result, hint] = yield* Effect.all([
        computer.act(caller, params),
        browserRoutingHint(params.app),
      ]);
      return {
        ok: result.ok,
        completedCount: result.completedCount,
        ...(result.failedIndex !== undefined ? { failedIndex: result.failedIndex } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        generation: result.generation,
        ...(result.replayedFromBatchId !== undefined
          ? { replayedFromBatchId: result.replayedFromBatchId }
          : {}),
        ...(hint !== undefined ? { hint } : {}),
      };
    }),
);

const appHandler = McpToolAccess.operatesComputer(
  (params: {
    readonly action: "list" | "launch" | "focus" | "quit";
    readonly app?: string | undefined;
    readonly windowId?: string | undefined;
  }) =>
    Effect.gen(function* () {
      const computer = yield* ComputerControlService.ComputerControlService;
      const caller = yield* resolveCallerContext();
      const res = yield* computer.appOperation(caller, params);
      return {
        ok: res.ok,
        detail: res.detail,
        ...(res.apps !== undefined ? { apps: res.apps } : {}),
        ...(res.windows !== undefined ? { windows: res.windows } : {}),
      };
    }),
);

const handoffHandler = McpToolAccess.operatesComputer(
  (params: {
    readonly action: "pause" | "request_resume" | "status";
    readonly reason?: string | undefined;
  }) =>
    Effect.gen(function* () {
      const computer = yield* ComputerControlService.ComputerControlService;
      const caller = yield* resolveCallerContext();
      return yield* computer.handoff(caller, params);
    }),
);

export const layerStandard = McpToolAccess.toLayer(ComputerStandardToolkit, {
  computer_status: statusHandler,
  computer_act: actHandler,
  computer_app: appHandler,
  computer_handoff: handoffHandler,
});

export const layerSnapshot = McpToolAccess.toLayer(ComputerSnapshotToolkit, {
  computer_snapshot: snapshotHandler,
});
