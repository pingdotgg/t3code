import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  BUILTIN_BROWSER_HOST_ID,
  externalBrowserStreamId,
  isExternalBrowserTabId,
} from "@t3tools/contracts/externalBrowser";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  type PreviewAutomationOpenInput,
  PreviewAutomationRecordingArtifact,
  type PreviewAutomationRecordingArtifact as RecordingArtifact,
  type PreviewAutomationRecordingCheckpointResult,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  type PreviewAutomationRecordingStartInput,
  type PreviewAutomationRecordingStatus,
  PreviewAutomationRecordingTransferError,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationSnapshotPixels,
  type PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as ServerConfig from "../../../config.ts";
import * as PreviewActions from "../../../preview/PreviewActions.ts";
import {
  captureCompactSnapshot,
  invoke,
  invokeTargeted,
  navigate,
  websiteIcon,
} from "../../../preview/PreviewActions.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SurfaceProofRecorder from "../../../surface/SurfaceProofRecorder.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import {
  externalBrowserAccess,
  forExternalBrowser,
  isLoopbackNavigation,
  listExternalHostsFor,
  type PreviewHost,
  resolvePreviewHost,
} from "./browserHost.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";

/** Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
function normalizePreviewOpenInput(input: PreviewAutomationOpenInput): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;
  return {
    ...input,
    ...(open === undefined ? {} : { open, show: open }),
    reuseExistingTab: input.reuseExistingTab ?? true,
  };
}

const UploadedRecordingArtifact = Schema.Struct({
  ...PreviewAutomationRecordingArtifact.fields,
  uploadedAttachmentId: Schema.optional(Schema.String),
});
const decodeUploadedRecordingArtifact = Schema.decodeUnknownEffect(UploadedRecordingArtifact);

export const claimPreviewRecording = Effect.fn("PreviewToolkit.claimRecording")(function* (
  threadId: ThreadId,
  response: unknown,
) {
  const artifact = yield* decodeUploadedRecordingArtifact(response).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewAutomationRecordingTransferError({
          threadId,
          cause,
        }),
    ),
  );
  if (!artifact.uploadedAttachmentId) {
    return yield* new PreviewAutomationRecordingDesktopUpdateRequiredError({ threadId });
  }
  const config = yield* ServerConfig.ServerConfig;
  const uuid = parseAttachmentUuid(artifact.uploadedAttachmentId);
  const extension = parseAttachmentFileExtension(artifact.uploadedAttachmentId);
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}-${extension}`;
  if (!uuid || !extension || !threadSegment || artifact.uploadedAttachmentId !== pendingId) {
    return yield* new PreviewAutomationRecordingTransferError({
      threadId,
    });
  }
  const finalId = `${threadSegment}-${uuid}-${extension}`;
  const currentPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${pendingId}.${extension}`,
  });
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${finalId}.${extension}`,
  });
  if (!currentPath || !finalPath) {
    return yield* new PreviewAutomationRecordingTransferError({ threadId });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const validateFile = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail(
        (stat) =>
          stat.type === "File" &&
          Number(stat.size) === artifact.sizeBytes &&
          artifact.sizeBytes > 0 &&
          artifact.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        () => new PreviewAutomationRecordingTransferError({ threadId }),
      ),
    );
  yield* Effect.gen(function* () {
    yield* validateFile(currentPath);
    yield* fileSystem.rename(currentPath, finalPath);
  }).pipe(
    Effect.catchIf(
      (cause) =>
        cause._tag !== "PreviewAutomationRecordingTransferError" &&
        cause.reason._tag === "NotFound",
      () => validateFile(finalPath),
    ),
    Effect.mapError((cause) => new PreviewAutomationRecordingTransferError({ threadId, cause })),
  );
  const { uploadedAttachmentId: _uploadedAttachmentId, ...recording } = artifact;
  return { ...recording, id: finalId, path: finalPath };
});

// The user's browsers have no encoder of their own: this server records the live view they send.
const externalRecordingPrefix = (threadId: ThreadId) => `preview:${threadId}:`;

const LOW_FRAME_RATE_NOTE =
  "This browser sends about two frames a second, and Safari none while another tab is in front, so the video is choppy. Tell the user if that matters.";

const recordingFailure = (error: SurfaceProofRecorder.SurfaceProofRecordingError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "not_active" || error.code === "limit_reached"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });

const recordingNotActive = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "No recording is active for this tab.",
  });

/** The thread's recording of a tab in one of the user's browsers, when there is one. */
const findExternalRecording = Effect.fnUntraced(function* (
  threadId: ThreadId,
  tabId: PreviewTabId | undefined,
) {
  const recorder = yield* Effect.serviceOption(SurfaceProofRecorder.SurfaceProofRecorder);
  if (Option.isNone(recorder) || (tabId !== undefined && !isExternalBrowserTabId(tabId))) {
    return undefined;
  }
  const prefix = externalRecordingPrefix(threadId);
  const key =
    tabId === undefined ? yield* recorder.value.findKeyByPrefix(prefix) : `${prefix}${tabId}`;
  if (key === null || !(yield* recorder.value.hasActive(key))) return undefined;
  return {
    recorder: recorder.value,
    key,
    tabId: PreviewTabId.make(key.slice(prefix.length)),
  };
});

const startExternalRecording = Effect.fnUntraced(function* (
  host: Extract<PreviewHost, { readonly kind: "external" }>,
  input: PreviewAutomationRecordingStartInput,
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const recorder = yield* Effect.serviceOption(SurfaceProofRecorder.SurfaceProofRecorder);
  if (Option.isNone(recorder)) return undefined;
  const { result: status } = yield* invoke<PreviewAutomationStatus>(
    "status",
    {},
    undefined,
    input.tabId,
    host,
  );
  if (status.tabId === null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Open a tab with preview_open before recording.",
    });
  }
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const browser = (yield* broker.listExternalHosts(scope.environmentId)).find(
    (candidate) => candidate.clientId === host.clientId,
  );
  // Being a viewer of the tab's live view is what makes the browser send it.
  const started = yield* recorder.value
    .startMediaHub({
      key: `${externalRecordingPrefix(scope.thread.threadId)}${status.tabId}`,
      threadId: scope.thread.threadId,
      surface: "browser",
      streamId: externalBrowserStreamId(host.clientId, status.tabId),
      endsWithStream: true,
      ...(input.title === undefined ? {} : { title: input.title }),
    })
    .pipe(Effect.mapError(recordingFailure));
  return {
    tabId: status.tabId,
    recording: true,
    startedAt: started.startedAt,
    maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    ...(browser?.screencast === false ? { note: LOW_FRAME_RATE_NOTE } : {}),
    ...websiteIcon(status.url),
  };
});

const stopRecording = Effect.fnUntraced(function* (input: {
  readonly tabId?: PreviewTabId | undefined;
  readonly title?: string | undefined;
}) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const { threadId } = scope.thread;
  const { tabId, ...operationInput } = input;
  const external = yield* findExternalRecording(threadId, tabId);
  if (external !== undefined) {
    const stopped = yield* external.recorder
      .stop({
        key: external.key,
        ...(input.title === undefined ? {} : { title: input.title }),
      })
      .pipe(Effect.mapError(recordingFailure));
    const artifact: RecordingArtifact = {
      id: stopped.id,
      tabId: external.tabId,
      path: stopped.path,
      mimeType: stopped.mimeType,
      sizeBytes: stopped.sizeBytes,
      createdAt: stopped.createdAt,
      ...(stopped.title === undefined ? {} : { title: stopped.title }),
      durationMs: stopped.durationMs,
      ...(stopped.width === undefined ? {} : { width: stopped.width }),
      ...(stopped.height === undefined ? {} : { height: stopped.height }),
      ...(stopped.checkpoints.length === 0 ? {} : { checkpoints: stopped.checkpoints }),
    };
    return { artifact, toolIcon: undefined };
  }
  const host = yield* resolvePreviewHost(scope, { tabId });
  if (host.kind === "external") return yield* recordingNotActive();
  const response = yield* invoke<unknown>(
    "recordingStop",
    { ...operationInput, transferToEnvironment: true },
    PREVIEW_RECORDING_STOP_TIMEOUT_MS,
    tabId,
    host,
  );
  const artifact: RecordingArtifact = yield* claimPreviewRecording(threadId, response.result);
  return { artifact, toolIcon: response.toolIcon };
});

const handlers = {
  preview_dialog: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("dialog", input),
  ),
  preview_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      // Routing the call and listing the browsers ask the same question of the thread.
      const access = yield* Effect.cached(externalBrowserAccess(scope));
      const host = yield* resolvePreviewHost(scope, { tabId: input?.tabId, access });
      const status = yield* invokeTargeted<PreviewAutomationStatus>(
        "status",
        input ?? {},
        undefined,
        host,
      );
      const externalHosts = yield* listExternalHostsFor(scope, access);
      return externalHosts.length === 0 ? status : { ...status, externalHosts };
    }),
  ),
  // Models often pass a dev server as both `url` and `target`; the target knows the environment.
  preview_open: McpToolAccess.actsAsCaller(({ target, url, browserHostId, snapshot, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const settings = yield* ServerSettings.ServerSettingsService;
      const prefer = yield* settings.getSettings.pipe(
        Effect.map((current) => current.preferExternalBrowser),
        Effect.orElseSucceed(() => false),
      );
      const page: Parameters<typeof isLoopbackNavigation>[0] =
        target === undefined ? { url } : { target };
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const bound = yield* broker.getThreadBinding(scope.thread.threadId);
      const host = yield* resolvePreviewHost(scope, {
        tabId: input.tabId,
        browserHostId,
        loopback: isLoopbackNavigation(page),
        prefer,
      });
      const first = host.kind === "external" ? forExternalBrowser(page) : page;
      const opened = yield* invokeTargeted<PreviewAutomationStatus>(
        "open",
        normalizePreviewOpenInput(first.url === undefined ? input : { ...input, url: first.url }),
        undefined,
        host,
      );
      // Being sent to the user's browser, or naming the built-in preview in a turn that could
      // have used it, is the thread's choice from here on, unless the user chose while it opened.
      const choice =
        host.kind === "external"
          ? host.clientId
          : host.chosen === true
            ? BUILTIN_BROWSER_HOST_ID
            : undefined;
      if (choice !== undefined) {
        yield* broker.bindThread(scope.thread.threadId, choice, { ifStill: bound });
      }
      const status =
        first.target === undefined || opened.tabId === null
          ? opened
          : yield* invokeTargeted<PreviewAutomationStatus>(
              "navigate",
              {
                target: first.target,
                tabId: opened.tabId,
                ...((input.open ?? input.show) === true
                  ? { [PreviewAutomationBroker.explicitReveal]: true }
                  : {}),
              },
              undefined,
              host,
            );
      if (snapshot !== true || status.tabId === null) return status;
      return { ...status, snapshot: yield* captureCompactSnapshot(status.tabId, host) };
    }),
  ),
  preview_navigate: McpToolAccess.actsAsCaller(({ snapshot, ...input }) =>
    Effect.gen(function* () {
      const status = yield* navigate(input);
      if (snapshot !== true) return status;
      return {
        ...status,
        snapshot: yield* captureCompactSnapshot(status.tabId ?? input.tabId),
      };
    }),
  ),
  preview_resize: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationResizeResult>("resize", input, input.timeoutMs),
  ),
  preview_set_appearance: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationSetColorSchemeResult>("setColorScheme", input),
  ),
  preview_snapshot: McpToolAccess.readsAsCaller((input) => {
    const { includeImage, save, ...operationInput } = input ?? {};
    // The saved file is for people, so it keeps the resolution the agent's image is capped below.
    return invokeTargeted<
      | PreviewAutomationSnapshot
      | PreviewAutomationSnapshotMetadata
      | PreviewAutomationSnapshotPixels
    >("snapshot", {
      ...operationInput,
      ...(save === true ? { fullScreenshot: true } : {}),
      ...(includeImage === true || save === true ? {} : { pixelsRequired: false }),
      ...(save === true && includeImage !== true ? { pageDetailsRequired: false } : {}),
    });
  }),
  preview_evaluate: McpToolAccess.actsAsCaller(({ tabId, ...input }) =>
    invoke<unknown>("evaluate", input, undefined, tabId).pipe(
      Effect.map(({ result, toolIcon }) => ({
        value: result ?? null,
        ...(toolIcon ? { toolIcon } : {}),
      })),
    ),
  ),
  preview_wait_for: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<object>("waitFor", input, input.timeoutMs),
  ),
  preview_recording_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const host = yield* resolvePreviewHost(scope, { tabId: input.tabId });
      if (host.kind === "external") {
        const started = yield* startExternalRecording(host, input);
        if (started !== undefined) return started;
      }
      const status = yield* invokeTargeted<PreviewAutomationRecordingStatus>(
        "recordingStart",
        input,
        undefined,
        host,
      );
      return { ...status, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES };
    }),
  ),
  preview_recording_checkpoint: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const external = yield* findExternalRecording(scope.thread.threadId, input.tabId);
      if (external === undefined) {
        const host = yield* resolvePreviewHost(scope, { tabId: input.tabId });
        if (host.kind === "external") return yield* recordingNotActive();
        return yield* invokeTargeted<PreviewAutomationRecordingCheckpointResult>(
          "recordingCheckpoint",
          input,
          undefined,
          host,
        );
      }
      const marked = yield* external.recorder
        .checkpoint({
          key: external.key,
          title: input.title,
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        })
        .pipe(Effect.mapError(recordingFailure));
      return { tabId: external.tabId, ...marked };
    }),
  ),
  preview_recording_stop: McpToolAccess.actsAsCaller(({ showInChat, ...input }) =>
    Effect.gen(function* () {
      const { artifact, toolIcon } = yield* stopRecording(input);
      const {
        title: proofTitle,
        durationMs,
        width,
        height,
        checkpoints: rawCheckpoints,
        ...baseArtifact
      } = artifact;
      const checkpoints = rawCheckpoints ?? [];
      const shouldShowInChat =
        showInChat !== false &&
        (showInChat === true || proofTitle !== undefined || checkpoints.length > 0);
      if (!shouldShowInChat) {
        return {
          ...artifact,
          ...(toolIcon ? { toolIcon } : {}),
        };
      }
      // Keep proof metadata only inside `recordingProof` so tool output never duplicates checkpoints.
      const recordingProof = {
        attachmentId: artifact.id,
        mimeType: artifact.mimeType,
        surface: "browser" as const,
        ...(proofTitle !== undefined ? { title: proofTitle } : {}),
        sizeBytes: artifact.sizeBytes,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        checkpoints,
      };
      return {
        ...baseArtifact,
        recordingProof,
        message:
          "Proof recording shown inline above your reply. Don't repeat every checkpoint in prose; reply briefly with only what the recording doesn't already show.",
        ...(toolIcon ? { toolIcon } : {}),
      };
    }),
  ),
} satisfies Omit<McpToolAccess.Handlers<typeof PreviewToolkit.tools>, "preview_act">;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(
  PreviewStandardToolkit,
  Effect.map(PreviewActions.PreviewActions, (previewActions) => ({
    ...standardHandlers,
    preview_act: McpToolAccess.actsAsCaller(({ action, actions, ...input }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (action !== undefined) return yield* previewActions.act(scope, { ...input, action });
        if (actions) return yield* previewActions.actInOrder(scope, { ...input, actions });
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide either `action` or `actions`.",
        });
      }).pipe(
        Effect.catchTags({
          SchemaError: ({ message }) =>
            Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message })),
          PreviewActionUnavailableError: ({ message }) =>
            Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message })),
        }),
      ),
    ),
  })),
);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
