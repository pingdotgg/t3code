import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  EXTERNAL_BROWSER_SHARED_HANDOVER_THREAD_ID,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationActInputs,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationWaitForInput,
  OrchestratorMcpFailure,
  type PreviewAutomationCompactSnapshot,
  type ToolActivityIcon,
  type ThreadId,
  type PreviewAutomationOperation,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRecordingCheckpointResult,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
  type PreviewTabId,
  type RunId,
} from "@t3tools/contracts";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as ExternalBrowserGateway from "../../../preview/ExternalBrowserGateway.ts";
import * as SurfacePolicy from "../../../surface/SurfacePolicy.ts";
import * as SurfaceProofRecorder from "../../../surface/SurfaceProofRecorder.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";

const isLoopbackHostname = (hostname: string): boolean => {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return (
    lower === "localhost" ||
    /^127(?:\.\d{1,3}){3}$/.test(lower) ||
    /^::ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(lower) ||
    lower === "::1" ||
    lower === "0.0.0.0" ||
    lower === "::ffff:0:0" ||
    lower.endsWith(".localhost")
  );
};

const isLoopbackNavigationInput = (input: unknown): boolean => {
  if (typeof input !== "object" || input === null) return false;
  if (
    "target" in input &&
    typeof input.target === "object" &&
    input.target !== null &&
    "kind" in input.target &&
    input.target.kind === "environment-port"
  ) {
    return true;
  }
  if ("url" in input && typeof input.url === "string") {
    const raw = input.url.trim();
    if (raw.length === 0) return false;
    try {
      const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
      return isLoopbackHostname(parsed.hostname);
    } catch {
      return false;
    }
  }
  return false;
};

const DENIED_EXTERNAL_ACCESS = {
  allowExternalHost: false,
  autoAllowOrigins: false,
  planMode: false,
} as const;

/** Whether the caller's active run is positively verified as a person-started run (fails closed). */
const isInteractiveRun = Effect.fn("PreviewToolkit.isInteractiveRun")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"], {
    runIds: [runId],
  });
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return false;
  const messages = yield* threadManagement.getMessagesById(threadId, [run.userMessageId]);
  const userMessage = messages.get(run.userMessageId);
  return userMessage !== undefined && userMessage.scheduledTaskId === undefined;
});

// The user's own browser is only for work a person started locally: never outside MCP clients,
// peer links, workflows, scheduled runs, or threads whose provenance cannot be verified.
export const resolveExternalBrowserAccess = Effect.fn(
  "PreviewToolkit.resolveExternalBrowserAccess",
)(function* (scope: McpInvocationContext.McpThreadInvocationScope) {
  if (scope.client !== undefined) return DENIED_EXTERNAL_ACCESS;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const maxRuntimeMode = Option.match(settingsOption, {
    onNone: () => undefined,
    onSome: (service) => service.managedPolicy?.limits?.maxRuntimeMode,
  });
  const access = yield* Effect.gen(function* () {
    const shell = yield* threadManagement.getThreadShell(scope.thread.threadId);
    if (shell === null || shell.linkOrigin !== undefined || shell.workflowRun !== undefined) {
      return DENIED_EXTERNAL_ACCESS;
    }
    if (
      shell.activeRunId === null ||
      !(yield* isInteractiveRun(scope.thread.threadId, shell.activeRunId))
    ) {
      return DENIED_EXTERNAL_ACCESS;
    }
    const fullAccessPermitted = maxRuntimeMode === undefined || maxRuntimeMode === "full-access";
    return {
      allowExternalHost: true,
      autoAllowOrigins: shell.runtimeMode === "full-access" && fullAccessPermitted,
      planMode: shell.interactionMode === "plan",
    } as const;
  }).pipe(Effect.orElseSucceed(() => DENIED_EXTERNAL_ACCESS));
  return access;
});

const formatEnvironmentPortUrl = (target: {
  readonly kind: "environment-port";
  readonly port: number;
  readonly protocol?: "http" | "https" | undefined;
  readonly path?: string | undefined;
}): string => {
  const protocol = target.protocol ?? "http";
  const rawPath = target.path ?? "/";
  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return `${protocol}://localhost:${target.port}${normalizedPath}`;
};

const BUILTIN_BROWSER_HOST_ID = "builtin";

const formatExternalHostList = (
  hosts: ReadonlyArray<PreviewAutomationBroker.ExternalBrowserHostDescriptor>,
): string =>
  hosts
    .map(
      (host) =>
        `${host.label} (${host.browserName} on ${host.os}, browserHostId="${host.clientId}")`,
    )
    .join("; ");

const resolvePreferredExternalHost = Effect.fn("PreviewToolkit.resolvePreferredExternalHost")(
  function* (scope: McpInvocationContext.McpThreadInvocationScope, isLoopback: boolean) {
    const serverSettings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!serverSettings?.preferExternalBrowser) return { kind: "none" } as const;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    if ((yield* broker.getThreadBinding(scope.thread.threadId)) !== null) {
      return { kind: "none" } as const;
    }
    const access = yield* resolveExternalBrowserAccess(scope);
    if (!access.allowExternalHost) return { kind: "none" } as const;
    const hosts = yield* broker.listExternalHosts(scope.environmentId);
    const eligible = hosts.filter((host) => !host.paused && (!isLoopback || host.loopbackShared));
    if (eligible.length === 0) return { kind: "none" } as const;
    if (eligible.length === 1) {
      return { kind: "selected", clientId: eligible[0]!.clientId } as const;
    }
    return { kind: "ambiguous", hosts: eligible } as const;
  },
);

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
  browserHostId?: string,
  forceBuiltin = false,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@t3tools/contracts").PreviewAutomationError | OrchestratorMcpFailure,
  | McpInvocationContext.McpInvocationContext
  | PreviewAutomationBroker.PreviewAutomationBroker
  | ThreadManagementService.ThreadManagementService
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const explicitExternalTarget =
    !forceBuiltin &&
    (browserHostId !== undefined ||
      (tabId !== undefined && PreviewAutomationBroker.isExternalBrowserTabId(tabId)));
  const threadBinding = forceBuiltin ? null : yield* broker.getThreadBinding(scope.thread.threadId);
  const boundClientId = forceBuiltin ? null : (browserHostId ?? threadBinding);
  const targetingExternal =
    !forceBuiltin && (explicitExternalTarget || (tabId === undefined && boundClientId !== null));
  // Built-in preview calls skip the thread lookups and can never reach an external host.
  const { allowExternalHost, autoAllowOrigins, planMode } = targetingExternal
    ? yield* resolveExternalBrowserAccess(scope)
    : DENIED_EXTERNAL_ACCESS;
  const routeToBuiltinBecauseFenced =
    targetingExternal && !allowExternalHost && !explicitExternalTarget;
  if (targetingExternal && !allowExternalHost && explicitExternalTarget) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "External browser hosts are restricted to local threads a person started. Peer-linked, workflow and scheduled runs cannot drive them.",
    });
  }
  const effectiveForceBuiltin = forceBuiltin || routeToBuiltinBecauseFenced;
  const effectiveTargetingExternal = targetingExternal && !effectiveForceBuiltin;
  const isReadOnlyExternalOperation = operation === "status" || operation === "snapshot";
  if (effectiveTargetingExternal && planMode && !isReadOnlyExternalOperation) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "External browser mutations are blocked in plan mode. Switch to default mode to interact with signed-in tabs.",
    });
  }
  if (operation === "handoff" && !effectiveTargetingExternal) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "handoff pauses a tab in the user's external browser. In the built-in preview, ask the user in chat instead.",
    });
  }
  const hosts = effectiveTargetingExternal
    ? yield* broker.listExternalHosts(scope.environmentId)
    : [];
  const offlineBoundClientId =
    effectiveTargetingExternal &&
    boundClientId !== null &&
    !hosts.some((host) => host.clientId === boundClientId)
      ? boundClientId
      : null;
  if (offlineBoundClientId !== null) {
    const synced =
      browserHostId === undefined ? yield* broker.getSyncedThread(scope.thread.threadId) : null;
    const syncedTab = synced?.tabs.find((tab) => tab.active) ?? synced?.tabs[0];
    const needsLoopback =
      isLoopbackNavigationInput(input) ||
      (syncedTab ? isLoopbackNavigationInput({ url: syncedTab.url }) : false);
    const onlineCandidates = syncedTab
      ? hosts.filter((host) => !host.paused && (!needsLoopback || host.loopbackShared))
      : [];
    if (syncedTab && onlineCandidates.length > 0 && operation !== "status") {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message:
          onlineCandidates.length === 1
            ? `Thread was on ${offlineBoundClientId} (now offline), and its synced page (${syncedTab.url}) is ready on ${onlineCandidates[0]!.label}. Call preview_open with browserHostId="${onlineCandidates[0]!.clientId}" to restore it and take a fresh snapshot before continuing.`
            : `Thread was on ${offlineBoundClientId} (now offline), and its synced page (${syncedTab.url}) is ready to continue on another browser: ${formatExternalHostList(onlineCandidates)}. Ask the user which browser to continue on, then call preview_open with its browserHostId.`,
      });
    }
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message:
        browserHostId === undefined
          ? `Thread is bound to ${offlineBoundClientId}, which is offline. Reconnect the browser extension or unbind in the Browser panel.`
          : `Browser host ${browserHostId} is not connected. Pick one from preview_status.externalHosts.`,
    });
  }
  if (
    effectiveTargetingExternal &&
    (operation === "open" || operation === "navigate") &&
    typeof input === "object" &&
    input !== null &&
    "url" in input &&
    typeof (input as { url?: unknown }).url === "string"
  ) {
    const targetUrl = (input as { url: string }).url;
    const surfacePolicy = yield* Effect.serviceOption(SurfacePolicy.SurfacePolicyService);
    const hardDenyReason = Option.isSome(surfacePolicy)
      ? yield* surfacePolicy.value.checkHardDenyUrl(targetUrl)
      : SurfacePolicy.checkHardDeny({
          surface: "browser",
          target: targetUrl,
        });
    if (hardDenyReason !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: hardDenyReason,
      });
    }
  }
  if (
    effectiveTargetingExternal &&
    (operation === "open" || operation === "navigate") &&
    isLoopbackNavigationInput(input)
  ) {
    const matched =
      boundClientId !== null
        ? hosts.find((host) => host.clientId === boundClientId)
        : hosts.length === 1
          ? hosts[0]
          : undefined;
    if (matched && !matched.loopbackShared) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `${matched.label} is not sharing loopback with this environment. Use T3's built-in preview (without browserHostId) for localhost or dev-server ports.`,
      });
    }
  }
  let targetTabId = tabId;
  const result = yield* broker.invoke<A>({
    onTargetTab: (resolvedTabId) => {
      targetTabId = resolvedTabId;
    },
    scope,
    operation,
    input,
    forceBuiltin: effectiveForceBuiltin,
    allowExternalHost: effectiveTargetingExternal && allowExternalHost,
    autoAllowOrigins,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(tabId === undefined ? {} : { tabId }),
    ...(browserHostId === undefined || effectiveForceBuiltin ? {} : { browserHostId }),
  });
  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };
  // External hosts inline `url` on action results so we skip a redundant WAN status round-trip.
  const inlineUrl =
    operation !== "evaluate" &&
    typeof result === "object" &&
    result !== null &&
    "url" in result &&
    typeof result.url === "string"
      ? result.url
      : undefined;
  if (inlineUrl && /^https?:\/\//i.test(inlineUrl) && inlineUrl.length <= 4096) {
    return { result, toolIcon: { _tag: "website" as const, pageUrl: inlineUrl } };
  }
  const statusTabId =
    (operation !== "evaluate" && typeof result === "object" && result !== null
      ? (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;
  const page = yield* broker
    .invoke<PreviewAutomationStatus>({
      scope,
      operation: "status",
      input: {},
      forceBuiltin: effectiveForceBuiltin,
      allowExternalHost: effectiveTargetingExternal && allowExternalHost,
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
    readonly browserHostId?: string | undefined;
    readonly [key: string]: unknown;
  },
  timeoutMs?: number,
  forceBuiltin = false,
) => {
  const { tabId, browserHostId, ...operationInput } = input;
  return invoke<A>(operation, operationInput, timeoutMs, tabId, browserHostId, forceBuiltin).pipe(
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
  function* (tabId: PreviewTabId | undefined, forceBuiltin = false) {
    const readOnce = () =>
      invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>(
        "snapshot",
        {
          ...(tabId !== undefined ? { tabId } : {}),
          pixelsRequired: false,
        },
        undefined,
        forceBuiltin,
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

const resolveExternalNavigateInput = Effect.fn("PreviewToolkit.resolveExternalNavigateInput")(
  function* (input: PreviewAutomationNavigateInput) {
    if (input.target === undefined || input.target.kind !== "environment-port") {
      return input;
    }
    const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const binding = yield* broker.getThreadBinding(scope.thread.threadId);
    const isExternal =
      (input.tabId !== undefined && PreviewAutomationBroker.isExternalBrowserTabId(input.tabId)) ||
      (input.tabId === undefined && binding !== null);
    if (!isExternal) return input;
    const access = yield* resolveExternalBrowserAccess(scope);
    const hosts = access.allowExternalHost
      ? yield* broker.listExternalHosts(scope.environmentId)
      : [];
    const host =
      binding !== null
        ? hosts.find((candidate) => candidate.clientId === binding)
        : hosts.length === 1
          ? hosts[0]
          : undefined;
    if (access.allowExternalHost && host?.loopbackShared) {
      const { target: portTarget, ...rest } = input;
      return { ...rest, url: formatEnvironmentPortUrl(portTarget) };
    }
    return input;
  },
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

const externalBrowserRecordingKey = (threadId: ThreadId, tabId: PreviewTabId) =>
  `ext-browser:${threadId}:${tabId}`;

const mapProofError = (error: SurfaceProofRecorder.SurfaceProofRecordingError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "not_active" || error.code === "limit_reached"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });

const resolveActiveExternalRecording = Effect.fn("PreviewToolkit.resolveActiveExternalRecording")(
  function* (threadId: ThreadId, tabId: PreviewTabId | undefined) {
    const recorderOption = yield* Effect.serviceOption(SurfaceProofRecorder.SurfaceProofRecorder);
    if (Option.isNone(recorderOption)) return null;
    const recorder = recorderOption.value;
    if (tabId !== undefined) {
      const key = externalBrowserRecordingKey(threadId, tabId);
      return (yield* recorder.hasActive(key)) ? { recorder, key, tabId } : null;
    }
    const prefix = `ext-browser:${threadId}:`;
    const key = yield* recorder.findKeyByPrefix(prefix);
    if (key === null) return null;
    return { recorder, key, tabId: key.slice(prefix.length) as PreviewTabId };
  },
);

const resolveExternalBrowserRecordingTarget = Effect.fn(
  "PreviewToolkit.resolveExternalBrowserRecordingTarget",
)(function* (
  scope: McpInvocationContext.McpThreadInvocationScope,
  requestedTabId: PreviewTabId | undefined,
) {
  const gatewayOption = yield* Effect.serviceOption(ExternalBrowserGateway.ExternalBrowserGateway);
  if (Option.isNone(gatewayOption)) return null;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const explicitExternal =
    requestedTabId !== undefined && PreviewAutomationBroker.isExternalBrowserTabId(requestedTabId);
  const boundClientId = yield* broker.getThreadBinding(scope.thread.threadId);
  if (!explicitExternal && (requestedTabId !== undefined || boundClientId === null)) {
    return null;
  }
  const access = yield* resolveExternalBrowserAccess(scope);
  if (!access.allowExternalHost) return null;
  const externalHosts = yield* broker.listExternalHosts(scope.environmentId);
  const allowedClientIds = new Set(externalHosts.map((host) => host.clientId));
  const snapshot = yield* gatewayOption.value.snapshot;
  for (const host of snapshot.hosts) {
    if (!allowedClientIds.has(host.clientId)) continue;
    if (!explicitExternal && host.clientId !== boundClientId) continue;
    const matched = requestedTabId
      ? host.tabs.find(
          (tab) =>
            tab.tabId === requestedTabId &&
            (tab.threadId === scope.thread.threadId ||
              tab.threadId === EXTERNAL_BROWSER_SHARED_HANDOVER_THREAD_ID),
        )
      : host.tabs.findLast((tab) => tab.threadId === scope.thread.threadId);
    if (matched) {
      return {
        gateway: gatewayOption.value,
        clientId: host.clientId,
        tabId: matched.tabId,
        tabThreadId: matched.threadId,
      };
    }
  }
  return null;
});

const handlers = {
  preview_dialog: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("dialog", input),
  ),
  preview_status: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      if (!(yield* resolveExternalBrowserAccess(scope)).allowExternalHost) {
        return yield* invokeTargeted<PreviewAutomationStatus>("status", input ?? {});
      }
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const [externalHosts, boundBrowserHostId] = yield* Effect.all([
        broker.listExternalHosts(scope.environmentId),
        broker.getThreadBinding(scope.thread.threadId),
      ]);
      const external = {
        ...(externalHosts.length === 0
          ? {}
          : {
              externalHosts: externalHosts.map((host) => ({
                clientId: host.clientId,
                label: host.label,
                browserName: host.browserName,
                os: host.os,
                loopbackShared: host.loopbackShared,
                paused: host.paused,
              })),
            }),
        ...(boundBrowserHostId === null ? {} : { boundBrowserHostId }),
      };
      // An offline bound host or a missing tab must not hide which browsers the agent can pick.
      const status = yield* invokeTargeted<PreviewAutomationStatus>("status", input ?? {}).pipe(
        Effect.catch((error) =>
          Object.keys(external).length === 0
            ? Effect.fail(error)
            : Effect.succeed({
                available: false,
                visible: false,
                tabId: null,
                url: null,
                title: null,
                loading: false,
              } satisfies PreviewAutomationStatus),
        ),
      );
      return { ...status, ...external };
    }),
  ),
  // Models often pass a dev server as both `url` and `target`; the target knows the environment.
  preview_open: McpToolAccess.actsAsCaller(({ target, url, browserHostId, snapshot, ...input }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const explicitBuiltin = browserHostId === BUILTIN_BROWSER_HOST_ID;
      let forceBuiltin = explicitBuiltin;
      let resolvedBrowserHostId: string | undefined = explicitBuiltin ? undefined : browserHostId;
      const isLoopback = target !== undefined || isLoopbackNavigationInput({ url });
      if (!forceBuiltin && resolvedBrowserHostId === undefined && input.tabId === undefined) {
        const existingBinding = yield* broker.getThreadBinding(scope.thread.threadId);
        if (existingBinding !== null) {
          const access = yield* resolveExternalBrowserAccess(scope);
          const hosts = yield* broker.listExternalHosts(scope.environmentId);
          const boundHost = hosts.find((host) => host.clientId === existingBinding);
          if (target !== undefined && (!boundHost || !boundHost.loopbackShared)) {
            // Remote external hosts cannot reach environment-local dev ports; route dev target to built-in preview.
            forceBuiltin = true;
          } else if (access.allowExternalHost && !boundHost) {
            // If the bound browser went offline and a synced page has one clear online successor, continue there on open.
            const synced = yield* broker.getSyncedThread(scope.thread.threadId);
            const syncedTab = synced?.tabs.find((tab) => tab.active) ?? synced?.tabs[0];
            const needsLoopback =
              isLoopback || (syncedTab ? isLoopbackNavigationInput({ url: syncedTab.url }) : false);
            const candidates = syncedTab
              ? hosts.filter((host) => !host.paused && (!needsLoopback || host.loopbackShared))
              : [];
            if (syncedTab && candidates.length === 1) {
              resolvedBrowserHostId = candidates[0]!.clientId;
            }
          }
        } else {
          const preferred = yield* resolvePreferredExternalHost(scope, isLoopback);
          if (preferred.kind === "ambiguous") {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Multiple external browsers are connected: ${formatExternalHostList(preferred.hosts)}. Ask the user which browser to start, then call preview_open again with its browserHostId (or browserHostId="${BUILTIN_BROWSER_HOST_ID}" for T3's built-in preview).`,
            });
          }
          if (preferred.kind === "selected") {
            resolvedBrowserHostId = preferred.clientId;
          }
        }
      }
      // If continuing a synced thread onto a new external browser without specifying a URL, restore it.
      let effectiveUrl = url;
      let effectiveTarget = target;
      let restoreScroll: { x: number; y: number } | null = null;
      if (
        !forceBuiltin &&
        effectiveTarget !== undefined &&
        effectiveTarget.kind === "environment-port"
      ) {
        const targetHostId =
          resolvedBrowserHostId ?? (yield* broker.getThreadBinding(scope.thread.threadId));
        if (targetHostId !== null) {
          const access = yield* resolveExternalBrowserAccess(scope);
          const hosts = access.allowExternalHost
            ? yield* broker.listExternalHosts(scope.environmentId)
            : [];
          const targetHost = hosts.find((host) => host.clientId === targetHostId);
          // Only rewrite structured environment-port targets when actually routing to a permitted loopback-sharing external host.
          if (access.allowExternalHost && targetHost?.loopbackShared) {
            effectiveUrl = formatEnvironmentPortUrl(effectiveTarget);
            effectiveTarget = undefined;
          }
        }
      }
      if (
        resolvedBrowserHostId !== undefined &&
        effectiveTarget === undefined &&
        effectiveUrl === undefined
      ) {
        const synced = yield* broker.getSyncedThread(scope.thread.threadId);
        const syncedTab = synced?.tabs.find((tab) => tab.active) ?? synced?.tabs[0];
        if (synced && syncedTab && synced.sourceClientId !== resolvedBrowserHostId) {
          effectiveUrl = syncedTab.url;
          if ((syncedTab.scrollX ?? 0) > 0 || (syncedTab.scrollY ?? 0) > 0) {
            restoreScroll = { x: syncedTab.scrollX ?? 0, y: syncedTab.scrollY ?? 0 };
          }
        }
      }
      const opened = yield* invokeTargeted<PreviewAutomationStatus>(
        "open",
        {
          ...normalizePreviewOpenInput(
            effectiveTarget === undefined && effectiveUrl !== undefined
              ? { ...input, url: effectiveUrl }
              : input,
          ),
          ...(resolvedBrowserHostId === undefined ? {} : { browserHostId: resolvedBrowserHostId }),
        },
        undefined,
        forceBuiltin,
      );
      if (explicitBuiltin) {
        yield* broker.bindThread(scope.thread.threadId, null);
      } else if (!forceBuiltin && resolvedBrowserHostId !== undefined) {
        yield* broker.bindThread(scope.thread.threadId, resolvedBrowserHostId);
      }
      if (restoreScroll && opened.tabId !== null) {
        yield* invokeTargeted("scroll", {
          tabId: opened.tabId,
          ...(resolvedBrowserHostId === undefined ? {} : { browserHostId: resolvedBrowserHostId }),
          deltaX: restoreScroll.x,
          deltaY: restoreScroll.y,
        }).pipe(Effect.ignore);
      }
      const finalStatus =
        effectiveTarget === undefined || opened.tabId === null
          ? opened
          : yield* invokeTargeted<PreviewAutomationStatus>(
              "navigate",
              {
                target: effectiveTarget,
                tabId: opened.tabId,
              },
              undefined,
              forceBuiltin,
            );
      if (snapshot === true && finalStatus.tabId !== null) {
        const compact = yield* captureCompactSnapshot(finalStatus.tabId, forceBuiltin);
        return { ...finalStatus, snapshot: compact };
      }
      return finalStatus;
    }),
  ),
  preview_navigate: McpToolAccess.actsAsCaller(({ snapshot, ...input }) =>
    Effect.gen(function* () {
      const nextInput = yield* resolveExternalNavigateInput(input);
      const status = yield* invokeTargeted<PreviewAutomationStatus>(
        "navigate",
        nextInput,
        nextInput.timeoutMs,
      );
      if (snapshot === true) {
        const compact = yield* captureCompactSnapshot(status.tabId ?? nextInput.tabId);
        return { ...status, snapshot: compact };
      }
      return status;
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
      if (actions !== undefined) {
        const tabId = input.tabId;
        const results: Array<unknown> = [];
        let toolIcon: ToolActivityIcon | undefined;

        for (let index = 0; index < actions.length; index += 1) {
          const step = actions[index]!;
          const { action: stepAction, ...stepRest } = step;
          const stepInput = {
            ...stepRest,
            ...(tabId !== undefined ? { tabId } : {}),
          };

          const execStep = Effect.gen(function* () {
            if (stepAction === "navigate") {
              const decoded = yield* decodeNavigateInput(stepInput).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: cause.message,
                    }),
                ),
              );
              const nextNav = yield* resolveExternalNavigateInput(decoded);
              const navRes = yield* invokeTargeted<PreviewAutomationStatus>(
                "navigate",
                nextNav,
                nextNav.timeoutMs,
              );
              if (navRes && "toolIcon" in navRes && navRes.toolIcon) {
                toolIcon = navRes.toolIcon as ToolActivityIcon;
              }
              return { kind: "ok" as const };
            }

            if (stepAction === "waitFor") {
              const decoded = yield* decodeWaitForInput(stepInput).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: cause.message,
                    }),
                ),
              );
              const waitRes = yield* invokeTargeted<object>("waitFor", decoded, decoded.timeoutMs);
              if (waitRes && "toolIcon" in waitRes && waitRes.toolIcon) {
                toolIcon = waitRes.toolIcon as ToolActivityIcon;
              }
              return { kind: "ok" as const };
            }

            if (stepAction === "evaluate") {
              const decoded = yield* decodeEvaluateInput(stepInput).pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: cause.message,
                    }),
                ),
              );
              const { tabId: evalTabId, ...evalBody } = decoded;
              const evalRes = yield* invoke<unknown>("evaluate", evalBody, undefined, evalTabId);
              if (evalRes.toolIcon) toolIcon = evalRes.toolIcon;
              results.push({
                index,
                action: "evaluate",
                value: boundEvaluateValue(evalRes.result),
              });
              return { kind: "ok" as const };
            }

            if (
              stepInput.modifiers !== undefined &&
              !("modifiers" in PreviewAutomationActInputs[stepAction].fields)
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `${stepAction} does not take modifiers; only press does.`,
              });
            }
            const decoded = yield* decodeActInput[stepAction](stepInput).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: cause.message,
                  }),
              ),
            );
            const stepRes = yield* invokeTargeted<Record<string, unknown>>(
              stepAction,
              decoded,
              "timeoutMs" in decoded && decoded.timeoutMs !== undefined
                ? decoded.timeoutMs
                : stepAction === "handoff"
                  ? 300_000
                  : undefined,
            );
            if (typeof stepRes.toolIcon === "string") {
              toolIcon = stepRes.toolIcon as ToolActivityIcon;
            }
            if (stepAction === "select" && "selectedValues" in stepRes) {
              results.push({
                index,
                action: "select",
                selectedValues: stepRes.selectedValues,
              });
            } else if (stepAction === "handoff") {
              results.push({ index, action: "handoff", ...stepRes });
              if (stepRes.handedOff === true && stepRes.resumed !== true) {
                return { kind: "handoff-paused" as const };
              }
            }
            return { kind: "ok" as const };
          });

          const outcome = yield* Effect.result(execStep);
          if (Result.isFailure(outcome)) {
            const err = outcome.failure;
            const errMsg =
              "message" in err && typeof err.message === "string" ? err.message : String(err);
            const snap = snapshot === true ? yield* captureCompactSnapshot(tabId) : undefined;
            return {
              ok: false,
              completedCount: index,
              failedIndex: index,
              failedAction: stepAction,
              error: errMsg,
              ...(results.length > 0 ? { results } : {}),
              ...(snap !== undefined ? { snapshot: snap } : {}),
              ...(toolIcon ? { toolIcon } : {}),
            };
          }
          if (outcome.success.kind === "handoff-paused") {
            return {
              ok: false,
              completedCount: index + 1,
              failedIndex: index,
              failedAction: "handoff",
              error: "Paused for user handoff.",
              ...(results.length > 0 ? { results } : {}),
              ...(toolIcon ? { toolIcon } : {}),
            };
          }
        }

        const snap = snapshot === true ? yield* captureCompactSnapshot(tabId) : undefined;
        const closed =
          close === true
            ? yield* invokeTargeted<object>("close", tabId !== undefined ? { tabId } : {}).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              )
            : false;
        return {
          ok: true,
          completedCount: actions.length,
          ...(results.length > 0 ? { results } : {}),
          ...(snap !== undefined ? { snapshot: snap } : {}),
          ...(closed ? { closed: true } : {}),
          ...(toolIcon ? { toolIcon } : {}),
        };
      }

      if (action === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide either `action` or `actions`.",
        });
      }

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
      const decoded = yield* decodeActInput[action](input).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
        ),
      );
      const result = yield* invokeTargeted<object>(
        action,
        decoded,
        "timeoutMs" in decoded && decoded.timeoutMs !== undefined
          ? decoded.timeoutMs
          : action === "handoff"
            ? 300_000
            : undefined,
      );
      const snap = snapshot === true ? yield* captureCompactSnapshot(input.tabId) : undefined;
      const closed =
        close === true
          ? yield* invokeTargeted<object>(
              "close",
              input.tabId !== undefined ? { tabId: input.tabId } : {},
            ).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
          : false;
      return {
        ...result,
        ...(snap !== undefined ? { snapshot: snap } : {}),
        ...(closed ? { closed: true } : {}),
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
      const externalTarget = yield* resolveExternalBrowserRecordingTarget(scope, input?.tabId);
      const recorderOption = yield* Effect.serviceOption(SurfaceProofRecorder.SurfaceProofRecorder);
      if (externalTarget !== null && Option.isSome(recorderOption)) {
        const key = externalBrowserRecordingKey(scope.thread.threadId, externalTarget.tabId);
        const viewerId = `proof-recorder:${key}`;
        yield* externalTarget.gateway
          .setScreencast(
            {
              clientId: externalTarget.clientId,
              threadId: externalTarget.tabThreadId,
              tabId: externalTarget.tabId,
              enabled: true,
            },
            viewerId,
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: cause.message,
                }),
            ),
          );
        const started = yield* recorderOption.value
          .startMediaHub({
            key,
            threadId: scope.thread.threadId,
            surface: "browser",
            streamId: `external-browser:${externalTarget.clientId}:${externalTarget.tabId}`,
            ...(input?.title ? { title: input.title } : {}),
            onStopCleanup: () => externalTarget.gateway.releaseViewer(viewerId),
          })
          .pipe(
            Effect.tapError(() => externalTarget.gateway.releaseViewer(viewerId)),
            Effect.mapError(mapProofError),
          );
        return {
          tabId: externalTarget.tabId,
          recording: true,
          startedAt: started.startedAt,
          maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        };
      }
      const status = yield* invokeTargeted<PreviewAutomationRecordingStatus>(
        "recordingStart",
        input ?? {},
      );
      return { ...status, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES };
    }),
  ),
  preview_recording_checkpoint: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const activeExternal = yield* resolveActiveExternalRecording(
        scope.thread.threadId,
        input.tabId,
      );
      if (activeExternal !== null) {
        const result = yield* activeExternal.recorder
          .checkpoint({
            key: activeExternal.key,
            title: input.title,
            ...(input.status ? { status: input.status } : {}),
            ...(input.detail ? { detail: input.detail } : {}),
          })
          .pipe(Effect.mapError(mapProofError));
        return { tabId: activeExternal.tabId, ...result };
      }
      return yield* invokeTargeted<PreviewAutomationRecordingCheckpointResult>(
        "recordingCheckpoint",
        input,
      );
    }),
  ),
  preview_recording_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const activeExternal = yield* resolveActiveExternalRecording(
        scope.thread.threadId,
        input.tabId,
      );
      if (activeExternal !== null) {
        const stopped = yield* activeExternal.recorder
          .stop({
            key: activeExternal.key,
            ...(input.title ? { title: input.title } : {}),
            ...(input.showInChat !== undefined ? { showInChat: input.showInChat } : {}),
          })
          .pipe(Effect.mapError(mapProofError));
        return {
          id: stopped.id,
          tabId: activeExternal.tabId,
          path: stopped.path,
          mimeType: stopped.mimeType,
          sizeBytes: stopped.sizeBytes,
          createdAt: stopped.createdAt,
          ...(stopped.recordingProof
            ? {
                recordingProof: stopped.recordingProof,
                message:
                  "Proof recording shown inline above your reply. Don't repeat every checkpoint in prose; reply briefly with only what the recording doesn't already show.",
              }
            : {}),
        };
      }
      const { tabId, showInChat, ...operationInput } = input;
      const response = yield* invoke<unknown>(
        "recordingStop",
        { ...operationInput, transferToEnvironment: true },
        PREVIEW_RECORDING_STOP_TIMEOUT_MS,
        tabId,
      );
      const artifact = yield* claimPreviewRecording(scope.thread.threadId, response.result);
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
          ...(response.toolIcon ? { toolIcon: response.toolIcon } : {}),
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
        ...(response.toolIcon ? { toolIcon: response.toolIcon } : {}),
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(PreviewStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
