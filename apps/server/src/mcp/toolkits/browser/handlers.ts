import {
  OrchestratorMcpFailure,
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type PreviewAutomationOperation,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationStatus,
  type PreviewTabId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as PreviewManager from "../../../preview/Manager.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { claimPreviewRecording } from "../preview/handlers.ts";
import { saveScreenshot } from "./screenshotArtifact.ts";
import { BrowserToolkit, type BrowserRunInput } from "./tools.ts";

const access = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  return { scope, broker, invoke: invokeFor(scope, broker) };
});

const recoveryMessages = {
  preview_status: "browser_run with control.kind status",
  preview_open: "browser_run",
  preview_dialog: "browser_run with control.kind dialog",
  preview_recording_stop: "browser_run with control.kind recordingStop",
  preview_close: "browser_run with control.kind close",
  t3_preview_close: "browser_run with control.kind close",
};
const browserError = (error: { readonly message: string }) => {
  const message = error.message.replace(
    /preview_status|preview_open|preview_dialog|preview_recording_stop|t3_preview_close|preview_close/g,
    (name) => recoveryMessages[name as keyof typeof recoveryMessages],
  );
  return message;
};

const invokeFor =
  (
    scope: McpInvocationContext.McpThreadInvocationScope,
    broker: PreviewAutomationBroker.PreviewAutomationBroker["Service"],
  ) =>
  <A>(
    operation: PreviewAutomationOperation,
    input: object,
    tabId?: PreviewTabId,
    timeoutMs?: number,
  ) =>
    broker
      .invoke<A>({
        scope,
        operation,
        input,
        ...(tabId === undefined ? {} : { tabId }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      .pipe(
        Effect.mapError((error) => {
          const message = browserError(error);
          return message === error.message
            ? error
            : new OrchestratorMcpFailure({ code: "invalid_request", message });
        }),
      );

const runControl = Effect.fn("BrowserToolkit.runControl")(function* (
  control: NonNullable<BrowserRunInput["control"]>,
  tabId?: PreviewTabId,
) {
  const { scope, invoke } = yield* access;
  if (control.kind === "help") {
    return {
      value: {
        tabId: "Pass at the run level to choose one tab.",
        controls: {
          status: {},
          list: { limit: 20, cursor: 0 },
          close: {},
          navigate: { target: { kind: "environment-port", port: 3000, path: "/" } },
          resize: { mode: "freeform", width: 1280, height: 800 },
          appearance: { colorScheme: "dark" },
          diagnostics: { limit: 15 },
          dialog: { accept: true, promptText: "For a prompt; optional" },
          recordingStart: {},
          recordingStop: {},
          upload: { paths: ["/absolute/file"], locator: "input[type=file]" },
          drag: { source: "#source", target: "#target" },
          evaluate: { expression: "document.title", awaitPromise: true },
          waitFor: { locator: "h1", text: "Ready", timeoutMs: 10_000 },
        },
      },
    };
  }
  if (control.kind === "list") {
    const manager = yield* PreviewManager.PreviewManager;
    const listed = yield* manager.list({ threadId: scope.thread.threadId });
    const start = control.cursor ?? 0;
    const end = start + (control.limit ?? 20);
    return {
      value: {
        ...listed,
        sessions: listed.sessions.slice(start, end),
        nextCursor: end < listed.sessions.length ? end : null,
      },
    };
  }
  if (control.kind === "recordingStop") {
    const recording = yield* invoke(
      "recordingStop",
      { transferToEnvironment: true },
      tabId,
      PREVIEW_RECORDING_STOP_TIMEOUT_MS,
    );
    const artifact = yield* claimPreviewRecording(scope.thread.threadId, recording);
    return { value: artifact, recordingId: artifact.id };
  }
  if (control.kind === "recordingStart") {
    const recording = yield* invoke<PreviewAutomationRecordingStatus>("recordingStart", {}, tabId);
    return { value: { ...recording, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES } };
  }
  const { kind, ...input } = control;
  const operation =
    kind === "appearance"
      ? "setColorScheme"
      : kind === "diagnostics"
        ? "stagehandDiagnostics"
        : kind;
  const timeoutMs =
    "timeoutMs" in input && typeof input.timeoutMs === "number" ? input.timeoutMs : undefined;
  const value = yield* invoke(operation, input, tabId, timeoutMs);
  return { value: value ?? null };
});

const run = Effect.fn("BrowserToolkit.run")(function* ({
  control,
  code,
  actions,
  tabId,
  url,
  target,
  profileId,
  background,
  newTab,
  close,
}: BrowserRunInput) {
  if (control !== undefined) {
    return {
      ...(yield* runControl(control, tabId)),
      ...(tabId === undefined ? {} : { tabId }),
      ...(control.kind === "close" ? { closed: true as const } : {}),
    };
  }

  const { scope, broker, invoke } = yield* access;
  const executing = code !== undefined || actions !== undefined;
  const opens =
    !executing ||
    newTab === true ||
    url !== undefined ||
    target !== undefined ||
    profileId !== undefined;
  const current =
    !opens && tabId === undefined
      ? yield* broker.invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
          updateCurrentTab: false,
        })
      : undefined;

  let opened: PreviewAutomationStatus | undefined;
  if (opens || (!current?.control?.ownedByCaller && tabId === undefined && actions === undefined)) {
    opened = yield* invoke<PreviewAutomationStatus>(
      "open",
      {
        ...(url === undefined ? {} : { url }),
        ...(profileId === undefined ? {} : { profileId }),
        ...(background === undefined ? {} : { open: !background }),
        ...(newTab === true ? { reuseExistingTab: false } : {}),
      },
      tabId,
    );
    if (opened.tabId === null)
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The Browser panel did not open a tab.",
      });
    tabId = opened.tabId;
    if (target !== undefined) {
      opened = yield* invoke<PreviewAutomationStatus>("navigate", { target }, tabId);
    }
  }
  const executed = executing
    ? yield* invoke<{ readonly tabId: PreviewTabId; readonly value: unknown }>(
        "stagehandRun",
        code === undefined ? { actions } : { code },
        tabId,
        60_000,
      )
    : { tabId, value: opened ?? null };
  if (close === true) {
    const closeResult = yield* Effect.result(invoke("close", {}, executed.tabId));
    return Result.isSuccess(closeResult)
      ? { ...executed, closed: true as const }
      : { ...executed, closed: false as const, closeError: closeResult.failure.message };
  }
  return executed;
});

export const layer = McpToolAccess.toLayer(BrowserToolkit, {
  browser_run: McpToolAccess.actsAsCaller(run),
  browser_snapshot: McpToolAccess.readsAsCaller(({ tabId, includeIframes }) =>
    Effect.gen(function* () {
      const { invoke } = yield* access;
      return yield* invoke<{
        readonly tabId: PreviewTabId;
        readonly url: string;
        readonly tree: string;
      }>("stagehandSnapshot", includeIframes === undefined ? {} : { includeIframes }, tabId);
    }),
  ),
  browser_screenshot: McpToolAccess.readsAsCaller(({ tabId, fullPage, save, includeImage }) =>
    Effect.gen(function* () {
      const { invoke } = yield* access;
      const { screenshot, ...page } = yield* invoke<{
        readonly tabId: PreviewTabId;
        readonly url: string;
        readonly screenshot: {
          readonly data: string;
          readonly mimeType: "image/png";
          readonly height: number;
          readonly width: number;
        };
      }>("stagehandScreenshot", fullPage === undefined ? {} : { fullPage }, tabId);
      const screenshotPath =
        save === true
          ? yield* saveScreenshot(page.url, Buffer.from(screenshot.data, "base64"))
          : undefined;
      return {
        ...page,
        ...(screenshotPath === undefined ? {} : { screenshotPath }),
        ...((includeImage ?? !save) ? { screenshot } : {}),
      };
    }),
  ),
});
