import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { BUILTIN_BROWSER_HOST_ID } from "@t3tools/contracts/externalBrowser";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  type PreviewAutomationOpenInput,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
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
} from "../../../preview/PreviewActions.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import {
  externalBrowserAccess,
  forExternalBrowser,
  isLoopbackNavigation,
  listExternalHostsFor,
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
    invokeTargeted<PreviewAutomationRecordingStatus>("recordingStart", input ?? {}).pipe(
      Effect.map((status) => ({ ...status, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES })),
    ),
  ),
  preview_recording_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const { tabId, ...operationInput } = input;
      const response = yield* invoke<unknown>(
        "recordingStop",
        { ...operationInput, transferToEnvironment: true },
        PREVIEW_RECORDING_STOP_TIMEOUT_MS,
        tabId,
      );
      const artifact = yield* claimPreviewRecording(scope.thread.threadId, response.result);
      return { ...artifact, ...(response.toolIcon ? { toolIcon: response.toolIcon } : {}) };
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
