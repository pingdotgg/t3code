import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationActInputs,
  type PreviewAutomationOperation,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationSnapshotPixels,
  type PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerBrowser from "../../../preview/ServerBrowser.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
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

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@t3tools/contracts/previewAutomation").PreviewAutomationError,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  let targetTabId = tabId;
  const result = yield* broker.invoke<A>({
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    scope,
    operation,
    input,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  const page = yield* broker
    .invoke<Pick<PreviewAutomationStatus, "url">>({
      scope,
      operation: "status",
      input: { urlOnly: true },
      timeoutMs: 500,
      updateCurrentTab: false,
      ...(statusTabId === undefined ? {} : { tabId: statusTabId }),
    })
    .pipe(Effect.orElseSucceed(() => null));
  return {
    result,
    ...(page?.url && /^https?:\/\//i.test(page.url) && page.url.length <= 4096
      ? { toolIcon: { _tag: "website" as const, pageUrl: page.url } }
      : {}),
  };
});

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId).pipe(
    Effect.map(({ result, toolIcon }) => ({
      ...result,
      ...(toolIcon ? { toolIcon } : {}),
    })),
  );
};

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);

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

/** The calling bot's own profile, registered with the server browser; undefined off bot threads. */
const makeBotProfileOf = Effect.fn("PreviewToolkit.makeBotProfileOf")(function* () {
  const botThreads = yield* Effect.serviceOption(BotThreads.BotThreads);
  const serverBrowser = yield* Effect.serviceOption(ServerBrowser.ServerBrowser);
  return Effect.fn("PreviewToolkit.botProfile")(function* (requestedId?: string) {
    if (Option.isNone(botThreads)) return undefined;
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    const policy = yield* botThreads.value
      .forThread(scope.thread.threadId)
      .pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: cause.message }),
        ),
      );
    if (policy === undefined) return undefined;
    const profile = ServerBrowser.botBrowserProfile(policy);
    if (requestedId !== undefined && requestedId !== profile.id) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Bots can only use their own browser profile.",
      });
    }
    if (Option.isSome(serverBrowser)) {
      yield* serverBrowser.value.registerManagedProfile(profile);
    }
    return profile;
  });
});

const makeHandlers = Effect.fn("PreviewToolkit.makeHandlers")(function* () {
  const botProfile = yield* makeBotProfileOf();
  return {
    preview_dialog: McpToolAccess.actsAsCaller((input) =>
      invokeTargeted<PreviewAutomationStatus>("dialog", input),
    ),
    preview_status: McpToolAccess.readsAsCaller((input) =>
      botProfile().pipe(
        Effect.andThen(invokeTargeted<PreviewAutomationStatus>("status", input ?? {})),
      ),
    ),
    // Models often pass a dev server as both `url` and `target`; the target knows the environment.
    preview_open: McpToolAccess.actsAsCaller(({ target, url, ...input }) =>
      Effect.gen(function* () {
        const profile = yield* botProfile(input.profileId);
        const withProfile = profile === undefined ? input : { ...input, profileId: profile.id };
        const opened = yield* invokeTargeted<PreviewAutomationStatus>(
          "open",
          normalizePreviewOpenInput(
            target === undefined && url !== undefined ? { ...withProfile, url } : withProfile,
          ),
        );
        if (target === undefined || opened.tabId === null) return opened;
        return yield* invokeTargeted<PreviewAutomationStatus>("navigate", {
          target,
          tabId: opened.tabId,
          ...((input.open ?? input.show) === true
            ? { [PreviewAutomationBroker.explicitReveal]: true }
            : {}),
        });
      }),
    ),
    preview_navigate: McpToolAccess.actsAsCaller((input) =>
      invokeTargeted<PreviewAutomationStatus>("navigate", input, input.timeoutMs),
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
    preview_act: McpToolAccess.actsAsCaller(({ action, ...input }) =>
      // The flat schema offers modifiers to every action; decoding would silently drop them.
      (input.modifiers !== undefined && !("modifiers" in PreviewAutomationActInputs[action].fields)
        ? Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `${action} does not take modifiers; only press does.`,
            }),
          )
        : decodeActInput[action](input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
            ),
          )
      ).pipe(
        Effect.flatMap((decoded) =>
          invokeTargeted<object>(
            action,
            decoded,
            "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
          ),
        ),
      ),
    ),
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
  } satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;
});

export const layerStandard = McpToolAccess.toLayer(
  PreviewStandardToolkit,
  makeHandlers().pipe(
    Effect.map(({ preview_snapshot: _preview_snapshot, ...standardHandlers }) => standardHandlers),
  ),
);

export const layerSnapshot = McpToolAccess.toLayer(
  PreviewSnapshotToolkit,
  makeHandlers().pipe(Effect.map(({ preview_snapshot }) => ({ preview_snapshot }))),
);
