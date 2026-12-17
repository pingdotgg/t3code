import type { RuntimeMessageSender } from "../shared/browserApi.ts";
import { browserApi } from "../shared/browserApi.ts";
import { pngSize } from "../shared/image.ts";
import { SUPPORTED_OPERATIONS, type BridgeRequest } from "../shared/protocol.ts";
import {
  asRecord,
  numberOr,
  stringOr,
  stripDataUrlPrefix,
  withoutDataPayload,
} from "../shared/values.ts";
import { BridgeClient } from "./bridgeClient.ts";
import { DiagnosticsRecorder } from "./diagnostics.ts";
import { FrameStream } from "./frameStream.ts";
import { BridgeOperationError, executionError, PolicyGate } from "./policyGate.ts";
import { TabRegistry, type ManagedTab } from "./tabRegistry.ts";

const POLICY_KEY = "t3.bridge.policy";
const MAX_EVALUATE_BYTES = 64 * 1024;
// The bridge rejects messages over 8 MB; leave room for the tree and response envelope.
const MAX_SNAPSHOT_BASE64_CHARS = 6 * 1024 * 1024;
const PAGE_ACTIONS = new Set(["click", "type", "press", "scroll", "hover", "select", "waitFor"]);

const api = browserApi();
const policy = new PolicyGate();

let bridge: BridgeClient | undefined;
let frames: FrameStream | undefined;

const registry = new TabRegistry({
  api,
  policy,
  emit: (event) => bridge?.sendTabEvent(event),
  onCapture: (threadId, tabId) => frames?.requestCapture(threadId, tabId),
  onClosed: (tab) => {
    frames?.release(tab.threadId, tab.tabId);
    diagnostics.forget(tab.browserTabId);
  },
});

frames = new FrameStream({
  api,
  resolveBrowserTab: (threadId, tabId) => registry.browserTabIdFor(threadId, tabId),
  isPaused: () => policy.isPaused,
  sendFrame: (frame) => bridge?.send(frame),
  canCaptureTab: async (threadId, tabId) => {
    const tab = registry.find(threadId, tabId);
    if (tab === undefined) return false;
    const fresh = await api.tabs.get(tab.browserTabId).catch(() => undefined);
    const currentUrl = fresh?.url ?? tab.url;
    return policy.isContainerAuthorized(tab.cookieStoreId) && policy.isUrlAllowed(currentUrl);
  },
});

const diagnostics = new DiagnosticsRecorder({
  api,
  lookup: (browserTabId, requestUrl) => {
    const tab = registry.findManagedTab(browserTabId);
    if (
      tab === undefined ||
      policy.isPaused ||
      !policy.isContainerAuthorized(tab.cookieStoreId) ||
      !policy.isUrlAllowed(tab.url) ||
      !policy.isUrlAllowed(requestUrl)
    )
      return undefined;
    return { threadId: tab.threadId, tabId: tab.tabId };
  },
  emit: (target, entry) =>
    bridge?.sendTabEvent({
      threadId: target.threadId,
      tabId: target.tabId,
      event: "consoleError",
      networkEntry: entry,
    }),
});

bridge = new BridgeClient({
  api,
  policy,
  supportedOperations: new Set<string>(SUPPORTED_OPERATIONS),
  containers: () => registry.authorizedContainers(),
  requestContext: async (request) => {
    const input = asRecord(request.input) ?? {};
    const tab =
      request.tabId === undefined ? undefined : registry.find(request.threadId, request.tabId);
    if (tab !== undefined) {
      const fresh = await api.tabs.get(tab.browserTabId).catch(() => undefined);
      if (fresh?.url !== undefined) tab.url = fresh.url;
    }
    const profileId = typeof input.profileId === "string" ? input.profileId : undefined;
    const fallbackContainerId =
      profileId === undefined &&
      tab !== undefined &&
      request.operation !== "close" &&
      request.operation !== "status"
        ? tab.cookieStoreId
        : undefined;
    return {
      ...(typeof input.url === "string" ? { url: input.url } : {}),
      ...(profileId !== undefined
        ? { containerId: profileId }
        : fallbackContainerId !== undefined
          ? { containerId: fallbackContainerId }
          : {}),
      ...(tab === undefined ? {} : { currentUrl: tab.url }),
    };
  },
  dispatch: (request) => dispatch(request),
  onViewerState: (message) => frames?.setViewerState(message),
  onDisconnect: () => frames?.stop(),
});

const client = bridge;

const stringField = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const stringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];

const tabIdOf = (request: BridgeRequest): string => {
  if (request.tabId === undefined) throw executionError("This preview operation needs a tabId.");
  return request.tabId;
};

const sendContent = async (tab: ManagedTab, message: unknown): Promise<unknown> => {
  const attempt = () => api.tabs.sendMessage(tab.browserTabId, message, { frameId: 0 });
  let response: unknown;
  try {
    response = await attempt();
  } catch {
    await registry.ensureContent(tab);
    response = await attempt();
  }
  const record = asRecord(response);
  if (record === null) throw executionError("The page did not answer the browser bridge.");
  if (record.ok !== true) {
    const error = asRecord(record.error);
    throw new BridgeOperationError(
      stringOr(error?.tag, "PreviewAutomationExecutionError"),
      stringOr(error?.message, "The page action failed."),
      error?.detail,
    );
  }
  return record.result;
};

const capturePng = async (
  browserTabId: number,
  viewport: { readonly width: number; readonly height: number },
): Promise<{ readonly data: string; readonly width: number; readonly height: number }> => {
  const capture = api.tabs.captureTab;
  const fallback = { data: "", width: viewport.width, height: viewport.height };
  if (capture === undefined) return fallback;
  try {
    const dataUrl = await capture.call(api.tabs, browserTabId, { format: "png" });
    if (typeof dataUrl !== "string" || dataUrl.length === 0) return fallback;
    const data = stripDataUrlPrefix(dataUrl);
    if (data.length > MAX_SNAPSHOT_BASE64_CHARS) return fallback;
    const size = pngSize(data);
    return size === null ? fallback : { data, ...size };
  } catch {
    return fallback;
  }
};

const evaluateInPage = async (browserTabId: number, input: Record<string, unknown>) => {
  const expression = stringField(input.expression);
  if (expression === undefined) throw executionError("evaluate requires an expression.");
  const awaitPromise = input.awaitPromise !== false;
  const results = await api.scripting.executeScript({
    target: { tabId: browserTabId },
    world: "MAIN",
    func: (source: string, waitForPromise: boolean) => {
      // oxlint-disable-next-line eslint/no-eval -- evaluate intentionally runs the agent's expression in the page.
      const run = () => globalThis.eval(source);
      const finish = (value: unknown) => {
        if (value === undefined) return null;
        try {
          return JSON.parse(JSON.stringify(value));
        } catch {
          return String(value);
        }
      };
      if (!waitForPromise) return finish(run());
      return Promise.resolve(run()).then(finish, (error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    },
    args: [expression, awaitPromise],
  });
  const failure = results[0]?.error;
  if (failure !== undefined) {
    const message =
      failure instanceof Error
        ? failure.message
        : typeof failure === "string"
          ? failure
          : String((failure as { message?: unknown })?.message ?? failure);
    const csp = failure instanceof Error && failure.name === "EvalError";
    throw executionError(
      csp
        ? `The page's Content Security Policy refused to evaluate the expression: ${message}`
        : `The page could not evaluate the expression: ${message}`,
      { csp },
    );
  }
  const value = results[0]?.result ?? null;
  const encoded = JSON.stringify(value) ?? "null";
  if (encoded.length > MAX_EVALUATE_BYTES) {
    throw new BridgeOperationError(
      "PreviewAutomationResultTooLargeError",
      `The evaluate result is larger than ${MAX_EVALUATE_BYTES} bytes.`,
      { maximumBytes: MAX_EVALUATE_BYTES },
    );
  }
  return value;
};

const dispatch = async (request: BridgeRequest): Promise<unknown> => {
  const input = asRecord(request.input) ?? {};
  switch (request.operation) {
    case "open": {
      const tabId = request.tabId ?? stringField(input.tabId);
      if (tabId === undefined) throw executionError("open needs a tabId.");
      return registry.openTab({
        threadId: request.threadId,
        tabId,
        url: typeof input.url === "string" ? input.url : undefined,
        containerId: typeof input.profileId === "string" ? input.profileId : undefined,
        timeoutMs: request.timeoutMs,
      });
    }
    case "navigate": {
      const tabId = tabIdOf(request);
      const url = stringField(input.url);
      if (url === undefined) throw executionError("navigate requires a URL.");
      const result = await registry.navigate({
        threadId: request.threadId,
        tabId,
        url,
        timeoutMs: request.timeoutMs,
      });
      frames?.requestCapture(request.threadId, tabId);
      return result;
    }
    case "snapshot": {
      const tabId = tabIdOf(request);
      const tab = registry.requireTab(request.threadId, tabId);
      const raw = asRecord(await sendContent(tab, { type: "t3:snapshot", options: input })) ?? {};
      const viewportRecord = asRecord(raw.viewport);
      const viewport = {
        width: Math.max(1, Math.round(numberOr(viewportRecord?.width, 1280))),
        height: Math.max(1, Math.round(numberOr(viewportRecord?.height, 800))),
      };
      const screenshot =
        input.pixelsRequired === false
          ? { data: "", ...viewport }
          : await capturePng(tab.browserTabId, viewport);
      return {
        url: withoutDataPayload(stringOr(raw.url, tab.url ?? "")),
        title: stringOr(raw.title, tab.title ?? ""),
        loading: raw.loading === true,
        accessibilityTree: stringOr(raw.accessibilityTree, ""),
        visibleText: stringOr(raw.visibleText, ""),
        maskedValues: [],
        actionTimeline: [],
        screenshot,
      };
    }
    case "evaluate":
      return evaluateInPage(
        registry.requireTab(request.threadId, tabIdOf(request)).browserTabId,
        input,
      );
    case "close": {
      const tabId = tabIdOf(request);
      await registry.close(request.threadId, tabId);
      frames?.release(request.threadId, tabId);
      return null;
    }
    default: {
      if (!PAGE_ACTIONS.has(request.operation)) {
        throw new BridgeOperationError(
          "PreviewAutomationUnsupportedClientError",
          `The Zen browser bridge does not support ${request.operation}.`,
          { operation: request.operation },
        );
      }
      const tabId = tabIdOf(request);
      const tab = registry.requireTab(request.threadId, tabId);
      const result = await sendContent(tab, {
        type: "t3:action",
        action: request.operation,
        input,
      });
      frames?.requestCapture(request.threadId, tabId);
      return result;
    }
  }
};

const savePolicy = async (): Promise<void> => {
  await api.storage.local
    .set({
      [POLICY_KEY]: {
        paused: policy.isPaused,
        authorizedContainerIds: policy.authorizedContainerIdsList(),
        denylist: policy.getUserDenylist(),
        allowlist: policy.getUserAllowlist(),
      },
    })
    .catch(() => undefined);
};

const loadPolicy = async (): Promise<void> => {
  const stored: Record<string, unknown> = await api.storage.local
    .get([POLICY_KEY])
    .catch(() => ({}));
  const record = asRecord(stored[POLICY_KEY]);
  if (record === null) return;
  policy.apply({
    paused: record.paused === true,
    authorizedContainerIds: stringArray(record.authorizedContainerIds),
    denylist: stringArray(record.denylist),
    allowlist: stringArray(record.allowlist),
  });
};

const popupState = async (): Promise<Record<string, unknown>> => ({
  ok: true,
  status: client.state,
  serverUrl: client.pairedServerUrl,
  paused: policy.isPaused,
  denylist: policy.getUserDenylist(),
  containers: await registry.allContainers().catch(() => []),
});

const handlePopupMessage = async (message: Record<string, unknown>): Promise<unknown> => {
  switch (message.type) {
    case "t3:popup:getState":
      return popupState();
    case "t3:popup:pair": {
      const serverUrl = stringField(message.serverUrl);
      const pairingCode = stringField(message.pairingCode);
      if (serverUrl === undefined || pairingCode === undefined) {
        return {
          ok: false,
          error: "Enter the server URL and a pairing code.",
          status: client.state,
        };
      }
      try {
        await client.pair(serverUrl, pairingCode);
        return {
          ok: client.state === "connected" || client.state === "connecting",
          ...(client.state === "revoked"
            ? { error: "The pairing code was rejected. Create a new one." }
            : {}),
          status: client.state,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          status: client.state,
        };
      }
    }
    case "t3:popup:disconnect":
      await client.disconnect();
      return { ok: true, status: client.state };
    case "t3:popup:setPaused": {
      const paused = message.paused === true;
      policy.setPaused(paused);
      if (paused) {
        frames?.suspend();
        client.abortPending("Agent operations are paused in the browser extension.");
      }
      await savePolicy();
      return { ok: true };
    }
    case "t3:popup:setContainer": {
      const cookieStoreId = stringField(message.cookieStoreId);
      if (cookieStoreId === undefined) return { ok: false, error: "No container id." };
      if (message.authorized === true) policy.authorizeContainer(cookieStoreId);
      else policy.revokeContainer(cookieStoreId);
      await savePolicy();
      await client.sendContainersChanged();
      return { ok: true };
    }
    case "t3:popup:createAgentContainer": {
      await registry.ensureAgentContainer();
      await savePolicy();
      await client.sendContainersChanged();
      return { ok: true };
    }
    case "t3:popup:setDenylist": {
      policy.apply({ denylist: stringArray(message.denylist) });
      await savePolicy();
      return { ok: true };
    }
    default:
      return { ok: false, error: "Unknown popup message." };
  }
};

const handleRuntimeMessage = async (
  raw: unknown,
  sender: RuntimeMessageSender,
): Promise<unknown> => {
  const message = asRecord(raw);
  if (message === null) return undefined;
  if (message.type === "t3:humanInput") {
    if (sender.tab?.id !== undefined) registry.emitHumanInput(sender.tab.id);
    return undefined;
  }
  // Popup messages carry pairing/privileged policy; no page or content script may send them.
  if (sender.tab !== undefined) return undefined;
  await ready;
  return handlePopupMessage(message);
};

const ready = (async () => {
  await loadPolicy();
  registry.install();
  diagnostics.install();
  const credentials = await client.loadCredentials().catch(() => null);
  if (credentials !== null) void client.connect();
})();

api.runtime.onMessage.addListener((message, sender) => handleRuntimeMessage(message, sender));
