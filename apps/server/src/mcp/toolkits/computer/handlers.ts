import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PreviewAutomationRecordingCheckpointStatus } from "@t3tools/contracts/previewAutomation";
import { recordingProofFileName } from "@t3tools/shared/recordingProof";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as McpSchema from "effect/ai/McpSchema";

import * as ComputerControlService from "../../../computer/ComputerControlService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ExternalBrowserGateway from "../../../preview/ExternalBrowserGateway.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import type { SurfaceProvenance } from "../../../surface/SurfacePolicy.ts";
import * as SurfaceProofRecorder from "../../../surface/SurfaceProofRecorder.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerImageToolkit, ComputerStandardToolkit, computerActRetryHint } from "./tools.ts";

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
          ? { peerThread: { environmentId: sender.environmentId, threadId: sender.threadId } }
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
      provenance: {
        kind: "external-client",
        clientSessionId: scope.client.sessionId,
        clientLabel: scope.client.label,
      } as SurfaceProvenance,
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

// The user's own browsers are named only to a run a person started here, as `preview_*` does.
const browserRoutingHint = Effect.fn("ComputerToolkit.browserRoutingHint")(function* (
  provenance: SurfaceProvenance,
  appName?: string,
) {
  if (provenance.kind !== "local-person") return undefined;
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
      caller.provenance.kind !== "local-person" || Option.isNone(externalGateway)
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

const snapshotFields = (result: ComputerControlService.ComputerSnapshotOutput) => ({
  ...(result.windowId !== undefined ? { windowId: result.windowId } : {}),
  ...(result.windowTitle !== undefined ? { windowTitle: result.windowTitle } : {}),
  generation: result.generation,
  width: result.width,
  height: result.height,
  scaleFactor: result.scaleFactor,
  elements: result.elements,
  captureDiagnostic: result.captureDiagnostic,
  ...(result.diagnosticHint !== undefined ? { diagnosticHint: result.diagnosticHint } : {}),
  capturedAt: result.capturedAt,
});

const screenshotOf = (result: ComputerControlService.ComputerSnapshotOutput) =>
  result.imageBase64 !== undefined
    ? {
        screenshot: {
          data: result.imageBase64,
          mimeType: result.mimeType ?? "image/png",
          width: result.width,
          height: result.height,
        },
      }
    : {};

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
      const [result, routingHint] = yield* Effect.all([
        computer.takeSnapshot(caller, params),
        browserRoutingHint(caller.provenance, params.app),
      ]);
      const hint = [routingHint, result.hint].filter((part) => part !== undefined).join(" ");
      return {
        target: result.target,
        ...(result.appName !== undefined ? { appName: result.appName } : {}),
        ...snapshotFields(result),
        ...(result.treeMarkdown !== undefined ? { treeMarkdown: result.treeMarkdown } : {}),
        ...screenshotOf(result),
        ...(hint.length > 0 ? { hint } : {}),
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
    readonly snapshot?: boolean | undefined;
  }) =>
    Effect.gen(function* () {
      const computer = yield* ComputerControlService.ComputerControlService;
      const caller = yield* resolveCallerContext();
      const [result, hint] = yield* Effect.all([
        computer.act(caller, params),
        browserRoutingHint(caller.provenance, params.app),
      ]);
      // Image only: a tree costs tokens. The capture starts a new generation, so refs need computer_snapshot.
      // Its own request: a sessionless client calls again to answer one, which would repeat the actions.
      const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
      const after =
        params.snapshot === true
          ? yield* computer
              .takeSnapshot(caller, {
                app: params.app,
                windowId: params.windowId,
                includeImage: true,
                includeTree: false,
              })
              .pipe(
                Effect.provideService(McpClientInput.McpClientInput, { request }),
                Effect.result,
              )
          : undefined;
      const retryHint = computerActRetryHint(result.unverified, params.dispatch);
      const actHint = [hint, retryHint].filter((part) => part !== undefined).join(" ") || undefined;
      return {
        ok: result.ok,
        completedCount: result.completedCount,
        ...(result.failedIndex !== undefined ? { failedIndex: result.failedIndex } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        generation: result.generation,
        ...(result.replayedFromBatchId !== undefined
          ? { replayedFromBatchId: result.replayedFromBatchId }
          : {}),
        ...(result.unverified !== undefined ? { unverified: result.unverified } : {}),
        ...(actHint !== undefined ? { hint: actHint } : {}),
        ...(after === undefined
          ? {}
          : Result.isSuccess(after)
            ? { snapshot: snapshotFields(after.success), ...screenshotOf(after.success) }
            : {
                snapshotError:
                  (yield* Ref.get(request)) === undefined
                    ? after.failure.message
                    : "This window needs its own approval. Call computer_snapshot to ask for it.",
              }),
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

const recordHandler = McpToolAccess.operatesComputer(
  (params: {
    readonly action: "start" | "checkpoint" | "stop";
    readonly title?: string | undefined;
    readonly status?: PreviewAutomationRecordingCheckpointStatus | undefined;
    readonly detail?: string | undefined;
    readonly showInChat?: boolean | undefined;
  }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadId = scope.thread?.threadId;
      if (scope.client?.linked === true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "computer_record records only the computer its own caller runs on.",
        });
      }
      const recorderOption = yield* Effect.serviceOption(SurfaceProofRecorder.SurfaceProofRecorder);
      if (Option.isNone(recorderOption)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Proof recording service is unavailable on this server.",
        });
      }
      const computer = yield* ComputerControlService.ComputerControlService;
      const state = yield* computer.snapshotState;
      if (!state.enabled) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Computer Use is turned off for this environment.",
        });
      }
      const key =
        threadId === undefined
          ? `computer:client:${scope.client?.sessionId ?? ""}`
          : `computer:${threadId}`;
      const mapErr = (err: SurfaceProofRecorder.SurfaceProofRecordingError) =>
        new OrchestratorMcpFailure({
          code:
            err.code === "not_active" || err.code === "limit_reached"
              ? "invalid_request"
              : "orchestration_error",
          message: err.message,
        });

      if (params.action === "start") {
        const caller = yield* resolveCallerContext();
        const authorized = yield* computer.authorizeProofRecording(caller);
        // A thread's forgotten recording ends with its turn. A client has none, so a new start ends it.
        if (threadId === undefined) yield* recorderOption.value.abort(key);
        const started = yield* recorderOption.value
          .startMediaHub({
            key,
            threadId,
            surface: "computer",
            streamId: ComputerControlService.COMPUTER_MEDIA_STREAM_ID,
            allowFrame: authorized.allowFrame,
            ...(params.title ? { title: params.title } : {}),
          })
          .pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          action: "start" as const,
          startedAt: started.startedAt,
          message:
            "Recording this computer's desktop. Apps on a linked machine (environmentId) can't be recorded; if the proof is for one, stop and show a computer_snapshot instead.",
        };
      }

      if (params.action === "checkpoint") {
        if (!params.title) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Pass a short title when action='checkpoint'.",
          });
        }
        const marked = yield* recorderOption.value
          .checkpoint({
            key,
            title: params.title,
            ...(params.status ? { status: params.status } : {}),
            ...(params.detail ? { detail: params.detail } : {}),
          })
          .pipe(Effect.mapError(mapErr));
        return {
          ok: true,
          action: "checkpoint" as const,
          offsetMs: marked.offsetMs,
          checkpointCount: marked.checkpointCount,
        };
      }

      const stopped = yield* recorderOption.value
        .stop({
          key,
          ...(params.title ? { title: params.title } : {}),
          ...(params.showInChat !== undefined ? { showInChat: params.showInChat } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      if (threadId === undefined) {
        const attachment = {
          type: "file" as const,
          id: stopped.id,
          name: recordingProofFileName(stopped.title, stopped.mimeType),
          mimeType: stopped.mimeType,
          sizeBytes: stopped.sizeBytes,
        };
        return {
          ok: true,
          action: "stop" as const,
          id: stopped.id,
          path: stopped.path,
          attachment,
          message:
            "Saved on the T3 Code machine for 24 hours. To show it in a T3 Code thread, pass `attachment` to t3_thread_send_attachments.",
        };
      }
      return {
        ok: true,
        action: "stop" as const,
        id: stopped.id,
        path: stopped.path,
        ...(stopped.recordingProof
          ? {
              recordingProof: stopped.recordingProof,
              message:
                "Proof recording shown inline above your reply. Don't repeat every checkpoint in prose; reply briefly with only what the recording doesn't already show.",
            }
          : {}),
      };
    }),
);

export const layerStandard = McpToolAccess.toLayer(ComputerStandardToolkit, {
  computer_status: statusHandler,
  computer_app: appHandler,
  computer_handoff: handoffHandler,
  computer_record: recordHandler,
});

export const layerImage = McpToolAccess.toLayer(ComputerImageToolkit, {
  computer_snapshot: snapshotHandler,
  computer_act: actHandler,
});
