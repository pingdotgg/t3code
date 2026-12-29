import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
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
  type PreviewAutomationActBatchStep,
  PreviewAutomationActInputs,
  type PreviewAutomationAction,
  type PreviewAutomationCompactSnapshot,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  type PreviewAutomationOpenInput,
  type PreviewAutomationOperation,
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
  type PreviewAutomationStatus,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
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
  resolvePreviewHost,
  type PreviewHost,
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

const websiteIcon = (pageUrl: string | null | undefined) =>
  pageUrl && /^https?:\/\//i.test(pageUrl) && pageUrl.length <= 4096
    ? { toolIcon: { _tag: "website" as const, pageUrl } }
    : {};

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  timeoutMs?: number,
  tabId?: PreviewTabId,
  /** Already chosen by a handler that needed it first; otherwise the thread's binding decides. */
  chosenHost?: PreviewHost,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@t3tools/contracts/previewAutomation").PreviewAutomationError | OrchestratorMcpFailure,
  | McpInvocationContext.McpInvocationContext
  | PreviewAutomationBroker.PreviewAutomationBroker
  | ThreadManagementService.ThreadManagementService
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const host = chosenHost ?? (yield* resolvePreviewHost(scope, { tabId }));
  const route =
    host.kind === "external"
      ? { browserHostId: host.clientId, autoAllowOrigins: host.autoAllowOrigins }
      : {};
  let targetTabId = tabId;
  const result = yield* broker.invoke<A>({
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    scope,
    operation,
    input,
    ...route,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
  });
  // A thread that took a handed tab goes on in that browser, unless it had chosen another.
  if (host.kind === "external" && host.handed === true) {
    yield* broker.bindThread(scope.thread.threadId, host.clientId, { ifStill: null });
  }
  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };
  // The user's browser reports the page with each result, which saves a round trip to it.
  if (
    host.kind === "external" &&
    operation !== "evaluate" &&
    typeof result === "object" &&
    result !== null &&
    "url" in result &&
    typeof result.url === "string"
  ) {
    return { result, ...websiteIcon(result.url) };
  }
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  const page = yield* broker
    .invoke<Pick<PreviewAutomationStatus, "url">>({
      scope,
      operation: "status",
      input: { urlOnly: true },
      ...route,
      timeoutMs: 500,
      updateCurrentTab: false,
      ...(statusTabId === undefined ? {} : { tabId: statusTabId }),
    })
    .pipe(Effect.orElseSucceed(() => null));
  return { result, ...websiteIcon(page?.url) };
});

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
  chosenHost?: PreviewHost,
) => {
  const { tabId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId, chosenHost).pipe(
    Effect.map(({ result, toolIcon }) => ({
      ...result,
      ...(toolIcon ? { toolIcon } : {}),
    })),
  );
};

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);
const decodeNavigateInput = Schema.decodeUnknownEffect(PreviewAutomationNavigateInput);
const decodeWaitForInput = Schema.decodeUnknownEffect(PreviewAutomationWaitForInput);
const decodeEvaluateInput = Schema.decodeUnknownEffect(PreviewAutomationEvaluateInput);

const COMPACT_SNAPSHOT_MAX_TREE_CHARS = 14_000;
const COMPACT_SNAPSHOT_MAX_TEXT_CHARS = 6_000;
const COMPACT_SNAPSHOT_MAX_DIAGNOSTICS = 8;
const COMPACT_SNAPSHOT_MAX_DIAG_TEXT_CHARS = 240;
const BATCH_EVALUATE_MAX_BYTES = 16_384;

const buildCompactSnapshot = (
  raw: PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata,
): PreviewAutomationCompactSnapshot => {
  const rawTree =
    typeof raw.accessibilityTree === "string"
      ? raw.accessibilityTree.replace(/ \[cursor=pointer\]/g, "").trim()
      : "";
  const hasTree = rawTree.length > 0;
  let truncated = false;
  const accessibilityTree = hasTree
    ? rawTree.length > COMPACT_SNAPSHOT_MAX_TREE_CHARS
      ? ((truncated = true), rawTree.slice(0, COMPACT_SNAPSHOT_MAX_TREE_CHARS))
      : rawTree
    : undefined;
  const visibleText = !hasTree
    ? raw.visibleText.length > COMPACT_SNAPSHOT_MAX_TEXT_CHARS
      ? ((truncated = true), raw.visibleText.slice(0, COMPACT_SNAPSHOT_MAX_TEXT_CHARS))
      : raw.visibleText
    : undefined;
  const consoleErrors = raw.consoleEntries
    .filter((entry) => entry.level === "error" || entry.level === "warning")
    .slice(-COMPACT_SNAPSHOT_MAX_DIAGNOSTICS)
    .map((entry) => ({
      ...entry,
      text:
        entry.text.length > COMPACT_SNAPSHOT_MAX_DIAG_TEXT_CHARS
          ? entry.text.slice(0, COMPACT_SNAPSHOT_MAX_DIAG_TEXT_CHARS)
          : entry.text,
    }));
  const failedRequests = raw.networkEntries
    .filter((entry) => entry.failed || (entry.status !== null && entry.status >= 400))
    .slice(-COMPACT_SNAPSHOT_MAX_DIAGNOSTICS);

  return {
    url: raw.url,
    title: raw.title,
    loading: raw.loading,
    ...(raw.loadError !== undefined ? { loadError: raw.loadError } : {}),
    ...(accessibilityTree !== undefined ? { accessibilityTree } : {}),
    ...(visibleText !== undefined ? { visibleText } : {}),
    ...(consoleErrors.length > 0 ? { consoleErrors } : {}),
    ...(failedRequests.length > 0 ? { failedRequests } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
};

const captureCompactSnapshot = Effect.fn("PreviewToolkit.captureCompactSnapshot")(
  function* (tabId: PreviewTabId | undefined, chosenHost?: PreviewHost) {
    const readOnce = () =>
      invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>(
        "snapshot",
        {
          ...(tabId !== undefined ? { tabId } : {}),
          pixelsRequired: false,
        },
        undefined,
        chosenHost,
      );
    let raw = yield* readOnce();
    if (raw.loading) {
      yield* Effect.sleep(Duration.millis(150));
      raw = yield* readOnce().pipe(Effect.orElseSucceed(() => raw));
    }
    return buildCompactSnapshot(raw);
  },
  Effect.orElseSucceed((): PreviewAutomationCompactSnapshot => ({
    url: "",
    title: "",
    loading: false,
  })),
);

const boundEvaluateValue = (value: unknown): unknown => {
  if (value === undefined) return null;
  try {
    const serialized = JSON.stringify(value);
    if (
      serialized !== undefined &&
      Buffer.byteLength(serialized, "utf8") > BATCH_EVALUATE_MAX_BYTES
    ) {
      return `${serialized.slice(0, 4_000)}… (truncated)`;
    }
    return value;
  } catch {
    return String(value);
  }
};

const navigate = Effect.fnUntraced(function* (input: PreviewAutomationNavigateInput) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const host = yield* resolvePreviewHost(scope, {
    tabId: input.tabId,
    loopback: isLoopbackNavigation(input),
  });
  return yield* invokeTargeted<PreviewAutomationStatus>(
    "navigate",
    host.kind === "external" ? forExternalBrowser(input) : input,
    input.timeoutMs,
    host,
  );
});

// How long one call waits for the user. An agent whose call ends first calls again.
const HANDOFF_WAIT_MS = 120_000;
const HANDOFF_PENDING =
  "The user has not handed the tab back yet. Repeat the handoff to keep waiting.";

const invalidAction = (cause: Schema.SchemaError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message });

const invokeAction = Effect.fnUntraced(function* (
  action: PreviewAutomationAction,
  input: Omit<PreviewAutomationActBatchStep, "action"> & {
    readonly tabId?: PreviewTabId | undefined;
  },
) {
  // The flat schema offers modifiers to every action; decoding would silently drop them.
  if (
    input.modifiers !== undefined &&
    !("modifiers" in PreviewAutomationActInputs[action].fields)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${action} does not take modifiers; only press does.`,
    });
  }
  const decoded = yield* decodeActInput[action](input).pipe(Effect.mapError(invalidAction));
  if (action === "handoff") {
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    const host = yield* resolvePreviewHost(scope, { tabId: decoded.tabId });
    if (host.kind !== "external") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "handoff hands a tab to the person at the user's own browser. T3's built-in preview has no one there: ask the user in chat instead.",
      });
    }
    return yield* invokeTargeted<Record<string, unknown>>(action, decoded, HANDOFF_WAIT_MS, host);
  }
  return yield* invokeTargeted<Record<string, unknown>>(
    action,
    decoded,
    "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
  );
});

const runBatchStep = Effect.fnUntraced(function* (
  { action, ...fields }: PreviewAutomationActBatchStep,
  tabId: PreviewTabId | undefined,
  index: number,
) {
  const input = { ...fields, ...(tabId === undefined ? {} : { tabId }) };
  switch (action) {
    case "navigate": {
      const decoded = yield* decodeNavigateInput(input).pipe(Effect.mapError(invalidAction));
      const { toolIcon } = yield* navigate(decoded);
      return { toolIcon };
    }
    case "waitFor": {
      const decoded = yield* decodeWaitForInput(input).pipe(Effect.mapError(invalidAction));
      const { toolIcon } = yield* invokeTargeted<object>("waitFor", decoded, decoded.timeoutMs);
      return { toolIcon };
    }
    case "evaluate": {
      const { tabId: target, ...body } = yield* decodeEvaluateInput(input).pipe(
        Effect.mapError(invalidAction),
      );
      const { result, toolIcon } = yield* invoke<unknown>("evaluate", body, undefined, target);
      return { toolIcon, entry: { index, action, value: boundEvaluateValue(result) } };
    }
    default: {
      const result = yield* invokeAction(action, input);
      const { toolIcon } = result;
      if (action === "select") {
        const selectedValues = result.selected ?? result.selectedValues;
        if (selectedValues !== undefined)
          return { toolIcon, entry: { index, action, selectedValues } };
      }
      if (action === "handoff") {
        const { toolIcon: _toolIcon, ...handoff } = result;
        return {
          toolIcon,
          entry: { index, action, ...handoff },
          waiting: handoff.resumed !== true,
        };
      }
      return { toolIcon };
    }
  }
});

const finishAct = Effect.fnUntraced(function* (
  tabId: PreviewTabId | undefined,
  snapshot: boolean | undefined,
  close: boolean | undefined,
) {
  const compact = snapshot ? yield* captureCompactSnapshot(tabId) : undefined;
  const closed =
    close &&
    (yield* invokeTargeted<object>("close", tabId === undefined ? {} : { tabId }).pipe(
      Effect.isSuccess,
    ));
  return {
    ...(compact ? { snapshot: compact } : {}),
    ...(closed ? { closed: true } : {}),
  };
});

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
    return invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>(
      "snapshot",
      {
        ...operationInput,
        ...(save === true ? { fullScreenshot: true } : {}),
        ...(includeImage === true || save === true ? {} : { pixelsRequired: false }),
      },
    );
  }),
  preview_act: McpToolAccess.actsAsCaller(({ action, actions, snapshot, close, ...input }) =>
    Effect.gen(function* () {
      const { tabId } = input;
      if (action !== undefined) {
        const result = yield* invokeAction(action, input);
        // The user still has the tab, so it is neither read nor closed.
        if (action === "handoff" && result.resumed !== true) return result;
        return { ...result, ...(yield* finishAct(tabId, snapshot, close)) };
      }
      if (!actions) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide either `action` or `actions`.",
        });
      }

      const results: unknown[] = [];
      let toolIcon: ToolActivityIcon | undefined;
      const progress = (completedCount: number) => ({
        completedCount,
        ...(results.length > 0 ? { results } : {}),
        ...(toolIcon ? { toolIcon } : {}),
      });
      for (const [index, step] of actions.entries()) {
        const outcome = yield* Effect.result(runBatchStep(step, tabId, index));
        if (Result.isFailure(outcome)) {
          return {
            ok: false,
            ...progress(index),
            failedIndex: index,
            failedAction: step.action,
            error: outcome.failure.message,
            ...(yield* finishAct(tabId, snapshot, false)),
          };
        }
        const value = outcome.success;
        toolIcon = value.toolIcon ?? toolIcon;
        if ("entry" in value) results.push(value.entry);
        if ("waiting" in value && value.waiting) {
          return {
            ok: false,
            ...progress(index),
            failedIndex: index,
            failedAction: step.action,
            error: HANDOFF_PENDING,
          };
        }
      }
      return {
        ok: true,
        ...progress(actions.length),
        ...(yield* finishAct(tabId, snapshot, close)),
      };
    }),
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
} satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(PreviewStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
