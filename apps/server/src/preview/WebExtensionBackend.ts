// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect, effecttsgo/global-timers-in-effect, effecttsgo/effect-fn-opportunity, effecttsgo/run-effect-inside-effect, effecttsgo/abort-controller-in-effect -- The bridge relays an extension runtime: its UUIDs, timers, and AbortSignals live outside Effect.
import {
  DEFAULT_SERVER_SETTINGS,
  FILL_PREVIEW_VIEWPORT,
  WEB_EXTENSION_SUPPORTED_OPERATIONS,
  type BrowserBridgeClientMessage,
  type BrowserBridgeContainer,
  type BrowserBridgeHello,
  type BrowserBridgeServerMessage,
  type PreviewAutomationConsoleEntry,
  type PreviewAutomationHandoffResult,
  type PreviewAutomationHandoffInput,
  type PreviewAutomationNetworkEntry,
  type PreviewAutomationOperation,
  type PreviewAutomationProfile,
  type PreviewAutomationRunInput,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotInput,
  type PreviewAutomationStatus,
  type PreviewBackendSummary,
  type PreviewHandoffState,
  type PreviewListBackendsResult,
  type PreviewTabId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
import * as NodeCrypto from "node:crypto";

import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  BrowserBackendError,
  type BrowserBackend,
  type BrowserBackendDescriptor,
} from "./BrowserBackend.ts";
import * as BrowserBackendRegistry from "./BrowserBackendRegistry.ts";
import * as PreviewManager from "./Manager.ts";
import { runScript, type ScriptPageHost, type ScriptTarget } from "./ScriptRunner.ts";
import { ServerBrowserOperationError, withoutDataPayload } from "./ServerBrowserPage.ts";
import { BrowserControlInterrupted, SessionControl } from "./SessionControl.ts";
import { compactAccessibilityTree, SnapshotTabState } from "./SnapshotPipeline.ts";

const EXTENSION_BACKEND_PREFIX = "ext:";
const HUMAN_VIEWER = "extension-human";
const DEFAULT_VIEWER_MAX_WIDTH = 1280;
const DEFAULT_VIEWER_MAX_HEIGHT = 800;
const DEFAULT_VIEWER_QUALITY = 70;
const MASKED_VALUE = "••••••••";

export interface ExtensionFrame {
  readonly data: string;
  readonly width: number;
  readonly height: number;
  readonly mimeType: "image/jpeg";
}

const extensionOperations = new Set<string>(WEB_EXTENSION_SUPPORTED_OPERATIONS);

/** Operations an extension tab can serve; everything outside this set is rejected loudly. */
const UNSUPPORTED_OPERATION_MESSAGE =
  "This WebExtension backend does not support this preview operation. Use preview_handoff for the user to act in the browser, or open a server tab.";

const operationError = (
  tag: string,
  message: string,
  detail?: unknown,
): ServerBrowserOperationError =>
  new ServerBrowserOperationError({
    tag,
    message,
    ...(detail === undefined ? {} : { detail }),
  });

const tabKey = (threadId: string, tabId: string) => `${threadId}\u0000${tabId}`;

interface PendingRequest {
  readonly deferred: Deferred.Deferred<unknown, ServerBrowserOperationError>;
}

interface ViewerState {
  readonly id: string;
  readonly push: (frame: ExtensionFrame) => void;
  readonly lastSize: { width: number; height: number } | null;
  readonly onGone?: () => void;
  paused: boolean;
}

interface ExtensionTabState {
  readonly threadId: ThreadId;
  readonly tabId: PreviewTabId;
  readonly connection: BridgeConnection;
  readonly containerId: string | undefined;
  readonly agentId: string | undefined;
  url: string | null;
  title: string | null;
  loading: boolean;
  loadError: PreviewAutomationStatus["loadError"] | undefined;
  readonly consoleEntries: Array<PreviewAutomationConsoleEntry>;
  readonly networkEntries: Array<PreviewAutomationNetworkEntry>;
  readonly control: SessionControl;
  readonly viewers: Map<string, ViewerState>;
  readonly scriptAborts: Set<AbortController>;
  readonly snapshotState: SnapshotTabState;
  handoff: PreviewHandoffState | null;
  handoffWaiter: ((outcome: PreviewAutomationHandoffResult["outcome"]) => void) | null;
}

interface BridgeConnection {
  readonly bridgeId: string;
  readonly backendId: string;
  readonly connectionId: string;
  /** The authenticated server session, when the socket carried one. */
  readonly sessionId: string | undefined;
  readonly hello: BrowserBridgeHello;
  containers: ReadonlyArray<BrowserBridgeContainer>;
  readonly operations: ReadonlySet<PreviewAutomationOperation>;
  readonly outbound: Queue.Queue<BrowserBridgeServerMessage>;
  readonly pending: Map<string, PendingRequest>;
  readonly closed: Deferred.Deferred<void>;
  environmentId: string;
}

const profilesOf = (
  connection: Pick<BridgeConnection, "backendId" | "hello" | "containers">,
): ReadonlyArray<PreviewAutomationProfile> =>
  connection.containers.map((container) => ({
    id: `${connection.backendId}/${container.id}`,
    name: `${connection.hello.browserName} · ${container.name}`,
  }));

const descriptorOf = (connection: BridgeConnection): BrowserBackendDescriptor => ({
  id: connection.backendId,
  kind: "extension",
  label: connection.hello.browserName,
  available: true,
  capabilities: {
    operations: [...connection.operations],
    handoff: connection.operations.has("handoff"),
    screenshots: connection.operations.has("snapshot"),
  },
});

const redactTreeDataPayloads = (tree: string) =>
  tree
    .split("\n")
    .map((line) => {
      const match = /^(\s*- \/url: )(.*)$/s.exec(line);
      return match ? match[1]! + withoutDataPayload(match[2]!) : line;
    })
    .join("\n");

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const maskValues = (text: string, values: ReadonlyArray<string>) =>
  values.reduce(
    (masked, value) =>
      value.length === 0
        ? masked
        : masked.replace(new RegExp(escapeRegExp(value), "g"), MASKED_VALUE),
    text,
  );

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const stringOf = (value: unknown, fallback: string): string =>
  typeof value === "string" ? value : fallback;

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const arrayOf = <A>(value: unknown): ReadonlyArray<A> => (Array.isArray(value) ? value : []);

const readOperations = (hello: BrowserBridgeHello): ReadonlySet<PreviewAutomationOperation> =>
  new Set(hello.supportedOperations.filter((operation) => extensionOperations.has(operation)));

export interface WebExtensionRegistration {
  readonly connectionId: string;
  readonly backendId: string;
  readonly environmentId: string;
  readonly messages: Queue.Dequeue<BrowserBridgeServerMessage>;
  readonly handleMessage: (message: BrowserBridgeClientMessage) => Effect.Effect<void>;
}

export interface ExtensionViewerInput {
  readonly threadId: string;
  readonly tabId: string;
  readonly paused: boolean;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
  readonly push: (frame: ExtensionFrame) => void;
  /** Called when the tab disappears, so the stream can close instead of hanging. */
  readonly onGone?: () => void;
}

export class WebExtensionBackend extends Context.Service<
  WebExtensionBackend,
  {
    readonly register: (
      hello: BrowserBridgeHello,
      options?: { readonly sessionId?: string | undefined },
    ) => Effect.Effect<WebExtensionRegistration, never, Scope.Scope>;
    readonly isOnline: (backendId: string) => Effect.Effect<boolean>;
    readonly listBackends: Effect.Effect<PreviewListBackendsResult>;
    readonly hasTab: (threadId: string, tabId?: string) => Effect.Effect<boolean>;
    readonly latestTabId: (threadId: string) => Effect.Effect<string | undefined>;
    readonly resolveOpenTarget: (input: {
      readonly profileId?: string | undefined;
      readonly url?: string | undefined;
    }) => Effect.Effect<ResolvedOpenTarget | null, ServerBrowserOperationError>;
    readonly openTab: (input: {
      readonly threadId: ThreadId;
      readonly url?: string | undefined;
      readonly profileId?: string | undefined;
      readonly agentSessionId?: string | undefined;
    }) => Effect.Effect<PreviewAutomationStatus, ServerBrowserOperationError>;
    readonly status: (
      threadId: string,
      tabId?: string,
      agentSessionId?: string,
    ) => Effect.Effect<PreviewAutomationStatus, ServerBrowserOperationError>;
    readonly runOperation: (request: {
      readonly threadId: ThreadId;
      readonly tabId?: PreviewTabId | undefined;
      readonly operation: PreviewAutomationOperation;
      readonly input: unknown;
      readonly agentSessionId?: string | undefined;
      readonly timeoutMs: number;
    }) => Effect.Effect<unknown, ServerBrowserOperationError>;
    readonly addViewer: (
      input: ExtensionViewerInput,
    ) => Effect.Effect<string, ServerBrowserOperationError, Scope.Scope>;
    readonly setViewerPaused: (viewerId: string, paused: boolean) => Effect.Effect<void>;
    readonly resolveHandoff: (
      threadId: string,
      tabId: string,
      outcome: "resumed" | "cancelled",
    ) => Effect.Effect<boolean>;
    readonly notifyTurn: (threadId: string, active: boolean) => Effect.Effect<void>;
  }
>()("t3/preview/WebExtensionBackend") {}

export interface ResolvedOpenTarget {
  readonly connection: BridgeConnection;
  readonly containerId: string | undefined;
}

const make = Effect.gen(function* () {
  const registry = yield* BrowserBackendRegistry.BrowserBackendRegistry;
  const manager = yield* PreviewManager.PreviewManager;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  const connections = new Map<string, BridgeConnection>();
  const connectionsByBackend = new Map<string, BridgeConnection>();
  const tabs = new Map<string, ExtensionTabState>();
  let connectionSequence = 0;
  let requestSequence = 0;

  const profilesFor = (connection: BridgeConnection) => profilesOf(connection);

  const viewerBounds = new Map<string, { maxWidth: number; maxHeight: number; quality: number }>();

  const send = (connection: BridgeConnection, message: BrowserBridgeServerMessage) =>
    Queue.offer(connection.outbound, message).pipe(Effect.asVoid);

  const sendViewerState = (tab: ExtensionTabState) => {
    const sample = tab.viewers.values().next().value as ViewerState | undefined;
    const bounds = sample ? viewerBounds.get(sample.id) : undefined;
    const viewers = [...tab.viewers.values()];
    const activeViewers = viewers.filter((viewer) => !viewer.paused).length;
    return send(tab.connection, {
      type: "bridge.viewerState",
      threadId: tab.threadId,
      tabId: tab.tabId,
      activeViewers,
      paused: activeViewers === 0,
      maxWidth: bounds?.maxWidth ?? DEFAULT_VIEWER_MAX_WIDTH,
      maxHeight: bounds?.maxHeight ?? DEFAULT_VIEWER_MAX_HEIGHT,
      quality: bounds?.quality ?? DEFAULT_VIEWER_QUALITY,
    });
  };

  const failPending = (connection: BridgeConnection) =>
    Effect.forEach(
      [...connection.pending.values()],
      ({ deferred }) =>
        Deferred.fail(
          deferred,
          operationError(
            "PreviewAutomationClientDisconnectedError",
            "The WebExtension bridge disconnected during this preview operation.",
          ),
        ),
      { discard: true },
    ).pipe(Effect.andThen(Effect.sync(() => connection.pending.clear())));

  /**
   * Removes one extension tab and releases everything attached to it: running scripts, a
   * pending handoff, the control queue, and every viewer (which must be told the tab is gone).
   * The identity check keeps a reconnected tab that reused this key from being torn down.
   */
  const teardownTab = (tab: ExtensionTabState): void => {
    const key = tabKey(tab.threadId, tab.tabId);
    if (tabs.get(key) !== tab) return;
    tabs.delete(key);
    for (const controller of tab.scriptAborts) controller.abort();
    tab.scriptAborts.clear();
    tab.handoffWaiter?.("cancelled");
    tab.handoffWaiter = null;
    void tab.control.close().catch(() => {});
    for (const [viewerId, viewer] of tab.viewers) {
      viewerBounds.delete(viewerId);
      viewer.onGone?.();
    }
    tab.viewers.clear();
  };

  const closeConnectionTabs = Effect.fn("WebExtensionBackend.closeConnectionTabs")(function* (
    connection: BridgeConnection,
  ) {
    for (const tab of tabs.values()) {
      if (tab.connection.connectionId !== connection.connectionId) continue;
      teardownTab(tab);
      yield* manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore);
    }
  });

  const register: WebExtensionBackend["Service"]["register"] = Effect.fn(
    "WebExtensionBackend.register",
  )(function* (hello, options) {
    const environmentId = yield* environment.getEnvironmentId;
    connectionSequence += 1;
    const connectionId = `${hello.bridgeId}-${connectionSequence}`;
    const backendId = `${EXTENSION_BACKEND_PREFIX}${hello.bridgeId}`;
    const outbound = yield* Queue.unbounded<BrowserBridgeServerMessage>();
    const closed = yield* Deferred.make<void>();
    const connection: BridgeConnection = {
      bridgeId: hello.bridgeId,
      backendId,
      connectionId,
      sessionId: options?.sessionId,
      hello,
      containers: hello.containers,
      operations: readOperations(hello),
      outbound,
      pending: new Map(),
      closed,
      environmentId,
    };
    connections.set(connectionId, connection);
    connectionsByBackend.set(backendId, connection);

    const backend: BrowserBackend = {
      get descriptor() {
        return descriptorOf(connection);
      },
      get profiles() {
        return profilesFor(connection);
      },
    };
    yield* registry.register(backend);
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (connections.get(connectionId) === connection) connections.delete(connectionId);
        if (connectionsByBackend.get(backendId) === connection)
          connectionsByBackend.delete(backendId);
        yield* failPending(connection);
        yield* closeConnectionTabs(connection);
        yield* Deferred.succeed(closed, undefined);
        yield* Queue.shutdown(outbound);
      }),
    );

    const handleTabEvent = (
      event: Extract<BrowserBridgeClientMessage, { type: "bridge.tabEvent" }>,
    ) => {
      const tab = tabs.get(tabKey(event.threadId, event.tabId));
      if (!tab || tab.connection.connectionId !== connectionId) return Effect.void;
      switch (event.event) {
        case "navigated":
        case "loading": {
          tab.url = event.url ?? tab.url;
          tab.title = event.title ?? tab.title;
          tab.loading = event.event === "loading";
          tab.loadError = undefined;
          tab.snapshotState.resetTree();
          return manager
            .reportStatus({
              threadId: tab.threadId,
              tabId: tab.tabId,
              navStatus: tab.loading
                ? { _tag: "Loading", url: tab.url ?? "", title: tab.title ?? "" }
                : { _tag: "Success", url: tab.url ?? "", title: tab.title ?? "" },
              canGoBack: false,
              canGoForward: false,
              serverControlled: true,
            })
            .pipe(Effect.ignore);
        }
        case "loadFailed": {
          tab.loading = false;
          tab.loadError = {
            url: event.url ?? tab.url ?? "",
            code: event.code ?? 0,
            description: event.description ?? "The page failed to load.",
          };
          tab.url = tab.loadError.url;
          tab.title = event.title ?? tab.title;
          return manager
            .reportStatus({
              threadId: tab.threadId,
              tabId: tab.tabId,
              navStatus: {
                _tag: "LoadFailed",
                url: tab.loadError.url,
                title: tab.title ?? "",
                code: tab.loadError.code,
                description: tab.loadError.description,
              },
              canGoBack: false,
              canGoForward: false,
              serverControlled: true,
            })
            .pipe(Effect.ignore);
        }
        case "consoleError": {
          if (event.consoleEntry) tab.consoleEntries.push(event.consoleEntry);
          if (event.networkEntry) tab.networkEntries.push(event.networkEntry);
          if (tab.consoleEntries.length > 200)
            tab.consoleEntries.splice(0, tab.consoleEntries.length - 200);
          if (tab.networkEntries.length > 200)
            tab.networkEntries.splice(0, tab.networkEntries.length - 200);
          return Effect.void;
        }
        case "humanInput": {
          return Effect.promise(async () => {
            const inHandoff = tab.handoff !== null;
            if (!inHandoff) {
              for (const controller of tab.scriptAborts) controller.abort();
            }
            if (tab.control.controller === null) {
              try {
                await tab.control.take(HUMAN_VIEWER);
              } catch {
                return;
              }
            }
            if (!inHandoff) {
              // Input already landed; return control so the agent can read the page again.
              await tab.control.release(HUMAN_VIEWER).catch(() => {});
            }
          });
        }
        case "closed": {
          teardownTab(tab);
          return manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore);
        }
      }
    };

    const handleMessage: WebExtensionRegistration["handleMessage"] = (message) => {
      switch (message.type) {
        case "bridge.containersChanged":
          connection.containers = message.containers;
          return Effect.void;
        case "bridge.response": {
          const pending = connection.pending.get(message.requestId);
          if (!pending) return Effect.void;
          connection.pending.delete(message.requestId);
          return (
            message.ok
              ? Deferred.succeed(pending.deferred, message.result)
              : Deferred.fail(
                  pending.deferred,
                  message.error
                    ? operationError(
                        message.error._tag,
                        message.error.message,
                        message.error.detail,
                      )
                    : operationError(
                        "PreviewAutomationMalformedResponseError",
                        "The WebExtension returned a malformed response.",
                      ),
                )
          ).pipe(Effect.asVoid);
        }
        case "bridge.tabEvent":
          return handleTabEvent(message);
        case "bridge.frame": {
          const tab = tabs.get(tabKey(message.threadId, message.tabId));
          if (!tab || tab.connection.connectionId !== connectionId) return Effect.void;
          const frame = {
            data: message.data,
            width: message.width,
            height: message.height,
            mimeType: message.mimeType,
          } as ExtensionFrame;
          for (const viewer of tab.viewers.values()) {
            if (!viewer.paused) viewer.push(frame);
          }
          return Effect.void;
        }
        case "bridge.pong":
        case "bridge.hello":
          return Effect.void;
      }
    };

    return {
      connectionId,
      backendId,
      environmentId,
      messages: outbound,
      handleMessage,
    };
  });

  const isOnline = (backendId: string) => Effect.sync(() => connectionsByBackend.has(backendId));

  const findConnection = (backendId: string) => connectionsByBackend.get(backendId);

  const readDefaultBackendId = settings.getSettings.pipe(
    Effect.map((current) => current.defaultBrowserBackendId),
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS.defaultBrowserBackendId),
  );

  const splitProfileId = (profileId: string) => {
    const separator = profileId.indexOf("/");
    if (separator <= 0) return undefined;
    const backendId = profileId.slice(0, separator);
    if (!backendId.startsWith(EXTENSION_BACKEND_PREFIX)) return undefined;
    return { backendId, containerId: profileId.slice(separator + 1) };
  };

  const resolveOpenTarget: WebExtensionBackend["Service"]["resolveOpenTarget"] = Effect.fn(
    "WebExtensionBackend.resolveOpenTarget",
  )(function* (input) {
    if (input.profileId !== undefined) {
      const split = splitProfileId(input.profileId);
      if (split) {
        const connection = findConnection(split.backendId);
        if (!connection)
          return yield* operationError(
            "PreviewAutomationNoAvailableHostError",
            `The browser backend ${split.backendId} is offline. Reconnect the extension or pick another backend.`,
            new BrowserBackendError({ backendId: split.backendId, reason: "unavailable" }),
          );
        return { connection, containerId: split.containerId };
      }
    }
    const defaultBackendId = yield* readDefaultBackendId;
    if (
      defaultBackendId !== null &&
      defaultBackendId.startsWith(EXTENSION_BACKEND_PREFIX) &&
      input.url !== undefined
    ) {
      // Local dev servers stay in the built-in browser: routing localhost into Zen would break
      // the common case where the user's external browser is the general-purpose default.
      const parsed = URL.parse(input.url);
      if (
        parsed !== null &&
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !isLocalLoopbackHost(parsed.hostname)
      ) {
        const connection = findConnection(defaultBackendId);
        if (connection) return { connection, containerId: undefined };
      }
    }
    return null;
  });

  const findTab = (threadId: string, tabId?: string): ExtensionTabState | undefined => {
    if (tabId !== undefined) return tabs.get(tabKey(threadId, tabId));
    let latest: ExtensionTabState | undefined;
    for (const tab of tabs.values()) if (tab.threadId === threadId) latest = tab;
    return latest;
  };

  const requireTab = (
    threadId: string,
    tabId?: string,
  ): Effect.Effect<ExtensionTabState, ServerBrowserOperationError> =>
    Effect.suspend(() => {
      const tab = findTab(threadId, tabId);
      return tab
        ? Effect.succeed(tab)
        : Effect.fail(
            operationError(
              "PreviewAutomationTabNotFoundError",
              tabId === undefined
                ? "No extension preview tab is open for this thread. Call preview_open first."
                : `Extension preview tab ${tabId} was not found.`,
            ),
          );
    });

  const controlOwner = (tab: ExtensionTabState) =>
    tab.control.controller !== null
      ? ("human" as const)
      : tab.agentId !== undefined
        ? ("agent" as const)
        : ("unclaimed" as const);

  const statusOf = (tab: ExtensionTabState, agentSessionId?: string): PreviewAutomationStatus => ({
    available: true,
    visible: [...tab.viewers.values()].some((viewer) => !viewer.paused),
    ...(tab.viewers.size === 0
      ? { notVisibleReason: "Open the preview panel to watch this tab." }
      : {}),
    tabId: tab.tabId,
    url: tab.url,
    title: tab.title,
    loading: tab.loading,
    ...(tab.loadError === undefined ? {} : { loadError: tab.loadError }),
    backendId: tab.connection.backendId,
    backendKind: "extension",
    control: {
      owner: controlOwner(tab),
      ownedByCaller: tab.agentId !== undefined && tab.agentId === agentSessionId,
      generation: tab.control.generation,
    },
    viewportSetting: FILL_PREVIEW_VIEWPORT,
    handoff: tab.handoff,
    tabs: [...tabs.values()]
      .filter((candidate) => candidate.threadId === tab.threadId)
      .map((candidate) => ({
        tabId: candidate.tabId,
        url: candidate.url,
        owner: controlOwner(candidate),
        visible: [...candidate.viewers.values()].some((viewer) => !viewer.paused),
        ...(candidate.containerId === undefined
          ? {}
          : { profileId: `${candidate.connection.backendId}/${candidate.containerId}` }),
      })),
    profiles: profilesFor(tab.connection),
  });

  const emptyStatus = (threadId: string, agentSessionId?: string): PreviewAutomationStatus => ({
    available: true,
    visible: false,
    tabId: null,
    url: null,
    title: null,
    loading: false,
    profiles: [],
    ...(agentSessionId === undefined
      ? {}
      : {
          control: {
            owner: "unclaimed" as const,
            ownedByCaller: false,
            generation: 0,
          },
        }),
  });

  const sendRequest = Effect.fn("WebExtensionBackend.sendRequest")(function* (
    connection: BridgeConnection,
    input: {
      readonly threadId: string;
      readonly tabId?: string | undefined;
      readonly operation: PreviewAutomationOperation;
      readonly input: unknown;
      readonly timeoutMs: number;
    },
  ) {
    const deferred = yield* Deferred.make<unknown, ServerBrowserOperationError>();
    requestSequence += 1;
    const requestId = `${connection.connectionId}:${requestSequence}`;
    connection.pending.set(requestId, { deferred });
    return yield* Effect.gen(function* () {
      yield* send(connection, {
        type: "bridge.request",
        requestId,
        threadId: input.threadId as ThreadId,
        ...(input.tabId === undefined ? {} : { tabId: input.tabId as PreviewTabId }),
        operation: input.operation,
        input: input.input,
        timeoutMs: Math.max(1, Math.floor(input.timeoutMs)),
      });
      const settled = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(Math.max(1, Math.floor(input.timeoutMs))),
      );
      if (Option.isNone(settled)) {
        return yield* operationError(
          "PreviewAutomationTimeoutError",
          `Preview automation ${input.operation} timed out after ${Math.max(1, Math.floor(input.timeoutMs))}ms.`,
          { timeoutMs: Math.max(1, Math.floor(input.timeoutMs)) },
        );
      }
      return settled.value;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          connection.pending.delete(requestId);
        }),
      ),
    );
  });

  const requireOperation = (tab: ExtensionTabState, operation: string) =>
    extensionOperations.has(operation) && tab.connection.operations.has(operation as never)
      ? Effect.void
      : Effect.fail(
          operationError("PreviewAutomationUnsupportedClientError", UNSUPPORTED_OPERATION_MESSAGE, {
            operation,
          }),
        );

  const shapeSnapshot = (
    tab: ExtensionTabState,
    input: PreviewAutomationSnapshotInput | undefined,
    raw: unknown,
  ): PreviewAutomationSnapshot => {
    const record = asRecord(raw) ?? {};
    const maskedValues = arrayOf<unknown>(record.maskedValues).filter(
      (value): value is string => typeof value === "string",
    );
    const rawTree = stringOf(record.accessibilityTree, "");
    const redacted = maskValues(redactTreeDataPayloads(rawTree), maskedValues);
    const compact = compactAccessibilityTree(redacted, {
      includeBoxes: input?.includeBoxes,
      interactiveOnly: input?.interactiveOnly,
    });
    const tree = input?.diff === true ? tab.snapshotState.tree(compact, true) : null;
    if (tree === null) {
      tab.snapshotState.commitTree(compact);
    } else if (!tree.isDiff) {
      tab.snapshotState.commitTree(compact);
    }
    const mode = input?.diagnosticsMode ?? "delta-errors";
    const diagnostics = tab.snapshotState.diagnostics(
      { consoleEntries: tab.consoleEntries, networkEntries: tab.networkEntries },
      mode,
    );
    tab.snapshotState.commitDiagnostics(diagnostics);
    const screenshotRecord = asRecord(record.screenshot) ?? {};
    const screenshotWidth = Math.max(1, Math.round(numberOr(screenshotRecord.width, 1)));
    const screenshotHeight = Math.max(1, Math.round(numberOr(screenshotRecord.height, 1)));
    const metadataOnly = input?.pixelsRequired === false;
    const screenshot = metadataOnly
      ? { width: screenshotWidth, height: screenshotHeight }
      : {
          mimeType: "image/png" as const,
          data: stringOf(screenshotRecord.data, ""),
          width: screenshotWidth,
          height: screenshotHeight,
        };
    return {
      url: withoutDataPayload(stringOf(record.url, tab.url ?? "")),
      title: stringOf(record.title, tab.title ?? ""),
      loading: record.loading === true,
      ...(tab.loadError === undefined ? {} : { loadError: tab.loadError }),
      visibleText: maskValues(stringOf(record.visibleText, ""), maskedValues),
      accessibilityTree: tree?.tree ?? compact,
      consoleEntries: [...diagnostics.consoleEntries],
      networkEntries: [...diagnostics.networkEntries],
      actionTimeline: arrayOf(record.actionTimeline),
      screenshot,
      ...(tree?.isDiff === true ? { isDiff: true } : {}),
    } as unknown as PreviewAutomationSnapshot;
  };

  /** The one snapshot path, shared by `preview_snapshot` and a script's `page.snapshot()`. */
  const takeSnapshot = Effect.fn("WebExtensionBackend.takeSnapshot")(function* (
    tab: ExtensionTabState,
    snapshotInput: PreviewAutomationSnapshotInput,
    requestInput: unknown,
    timeoutMs: number,
  ) {
    const raw = yield* sendRequest(tab.connection, {
      threadId: tab.threadId,
      tabId: tab.tabId,
      operation: "snapshot",
      input: requestInput,
      timeoutMs,
    });
    const snapshot = shapeSnapshot(tab, snapshotInput, raw);
    const rawRecord = asRecord(raw);
    if (rawRecord) {
      tab.url = withoutDataPayload(stringOf(rawRecord.url, tab.url ?? ""));
      tab.title = stringOf(rawRecord.title, tab.title ?? "");
      tab.loading = rawRecord.loading === true;
    }
    return snapshot;
  });

  const requestHandoff = Effect.fn("WebExtensionBackend.requestHandoff")(function* (
    tab: ExtensionTabState,
    input: PreviewAutomationHandoffInput,
  ) {
    if (tab.handoffWaiter !== null)
      return yield* operationError(
        "PreviewAutomationExecutionError",
        "A handoff is already pending for this tab. Wait for it to finish.",
      );
    const handoff: PreviewHandoffState = {
      id: NodeCrypto.randomUUID(),
      kind: input.kind ?? "other",
      reason: input.reason,
      requestedAt: new Date().toISOString(),
    };
    tab.handoff = handoff;
    const timeoutMs = Math.min(300_000, Math.max(1, input.timeoutMs ?? 60_000));
    yield* manager
      .setHandoff({ threadId: tab.threadId, tabId: tab.tabId, handoff })
      .pipe(Effect.ignore);
    const outcome = yield* Effect.callback<PreviewAutomationHandoffResult["outcome"]>((resume) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (value: PreviewAutomationHandoffResult["outcome"]) => {
        if (tab.handoffWaiter !== settle) return;
        tab.handoffWaiter = null;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        resume(Effect.succeed(value));
      };
      timer = setTimeout(() => settle("timed_out"), timeoutMs);
      tab.handoffWaiter = settle;
      return Effect.sync(() => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        if (tab.handoffWaiter === settle) tab.handoffWaiter = null;
      });
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          tab.handoff = null;
          if (tab.control.controller === HUMAN_VIEWER) {
            yield* Effect.promise(() => tab.control.release(HUMAN_VIEWER).catch(() => {})).pipe(
              Effect.ignore,
            );
          }
          yield* manager
            .setHandoff({ threadId: tab.threadId, tabId: tab.tabId, handoff: null })
            .pipe(Effect.ignore);
        }),
      ),
    );
    return {
      resumed: outcome === "resumed",
      outcome,
      url: tab.url,
      title: tab.title,
    };
  });

  const scriptHostFor = (
    tab: ExtensionTabState,
    signal: AbortSignal,
    deadlineMs: number,
  ): ScriptPageHost => {
    const request = (operation: PreviewAutomationOperation, input: unknown, timeoutMs = 15_000) =>
      new Promise<unknown>((resolve, reject) => {
        if (signal.aborted) {
          reject(new BrowserControlInterrupted({ message: "Browser control changed." }));
          return;
        }
        Effect.runPromise(
          sendRequest(tab.connection, {
            threadId: tab.threadId,
            tabId: tab.tabId,
            operation,
            input,
            timeoutMs,
          }),
          { signal },
        ).then(resolve, reject);
      });
    const targetOf = (target: ScriptTarget) => ({
      ...(target.locator === undefined ? {} : { locator: target.locator }),
      ...(target.selector === undefined ? {} : { selector: target.selector }),
      ...(target.x === undefined ? {} : { x: target.x }),
      ...(target.y === undefined ? {} : { y: target.y }),
    });
    return {
      goto: (url, options) =>
        request("navigate", { url, readiness: options?.readiness, timeoutMs: options?.timeoutMs }),
      snapshot: (options) => {
        if (signal.aborted) {
          return Promise.reject(
            new BrowserControlInterrupted({ message: "Browser control changed." }),
          );
        }
        const snapshotInput: PreviewAutomationSnapshotInput = {
          ...(options?.scope === undefined ? {} : { scope: options.scope }),
          ...(options?.rootLocator === undefined ? {} : { rootLocator: options.rootLocator }),
          ...(options?.interactiveOnly === undefined
            ? {}
            : { interactiveOnly: options.interactiveOnly }),
          ...(options?.diff === undefined ? {} : { diff: options.diff }),
          ...(options?.includeVisibleText === undefined
            ? {}
            : { includeVisibleText: options.includeVisibleText }),
          // Script snapshots never need pixels; the compact tree is the point.
          pixelsRequired: false,
        };
        return Effect.runPromise(takeSnapshot(tab, snapshotInput, snapshotInput, 15_000), {
          signal,
        });
      },
      click: (target, options) =>
        request("click", {
          ...targetOf(target),
          ...(options?.button === undefined ? {} : { button: options.button }),
          ...(options?.clickCount === undefined ? {} : { clickCount: options.clickCount }),
          timeoutMs: options?.timeoutMs,
        }),
      fill: (target, text, options) =>
        request("type", {
          ...targetOf(target),
          text,
          clear: options?.clear ?? true,
          timeoutMs: options?.timeoutMs,
        }),
      press: (key, modifiers) => request("press", { key, modifiers }),
      select: (target, values) => request("select", { ...targetOf(target), values }),
      scroll: (options) =>
        request("scroll", {
          ...(options.deltaX === undefined ? {} : { deltaX: options.deltaX }),
          ...(options.deltaY === undefined ? {} : { deltaY: options.deltaY }),
          ...(options.locator === undefined ? {} : { locator: options.locator }),
          ...(options.selector === undefined ? {} : { selector: options.selector }),
        }),
      waitFor: (options) => request("waitFor", options),
      eval: (expression) => request("evaluate", { expression }),
      handoff: (reason, kind) => {
        if (signal.aborted) {
          return Promise.reject(
            new BrowserControlInterrupted({ message: "Browser control changed." }),
          );
        }
        return Effect.runPromise(
          requestHandoff(tab, {
            reason,
            ...(kind === undefined ? {} : { kind: kind as never }),
            timeoutMs: Math.max(1, Math.floor(deadlineMs - performance.now())),
          }),
          { signal },
        );
      },
    };
  };

  const runOnTab = Effect.fn("WebExtensionBackend.runOnTab")(function* (
    tab: ExtensionTabState,
    request: {
      readonly operation: PreviewAutomationOperation;
      readonly input: unknown;
      readonly timeoutMs: number;
      readonly agentSessionId?: string | undefined;
    },
    deadlineMs: number,
  ) {
    yield* requireOperation(tab, request.operation);
    const agentSessionId = request.agentSessionId;
    if (
      agentSessionId === undefined &&
      !["status", "snapshot", "waitFor"].includes(request.operation)
    )
      return yield* operationError(
        "PreviewAutomationControlInterruptedError",
        "The agent session is missing. Reconnect the provider.",
        "interrupted",
      );
    if (
      agentSessionId !== undefined &&
      !["status", "snapshot", "waitFor"].includes(request.operation) &&
      !tab.control.agentMayAct(agentSessionId)
    )
      return yield* operationError(
        "PreviewAutomationControlInterruptedError",
        "This tab belongs to another agent session.",
        "agentMismatch",
      );
    if (
      agentSessionId !== undefined &&
      !["status", "snapshot", "waitFor"].includes(request.operation) &&
      tab.control.controller !== null
    )
      return yield* operationError(
        "PreviewAutomationControlInterruptedError",
        "A human controls this tab.",
        "humanControl",
      );

    const remainingMs = () => Math.max(1, Math.floor(deadlineMs - performance.now()));
    const input = request.input;

    switch (request.operation) {
      case "status":
        return statusOf(tab, agentSessionId);
      case "navigate": {
        const navigateInput = asRecord(input) ?? {};
        const url = stringOf(navigateInput.url, "");
        yield* sendRequest(tab.connection, {
          threadId: tab.threadId,
          tabId: tab.tabId,
          operation: "navigate",
          input,
          timeoutMs: remainingMs(),
        });
        if (url.length > 0) {
          tab.url = url;
          tab.loading = true;
          tab.loadError = undefined;
          tab.snapshotState.resetTree();
        }
        return statusOf(tab, agentSessionId);
      }
      case "snapshot": {
        const snapshotInput = (input ?? {}) as PreviewAutomationSnapshotInput;
        return yield* takeSnapshot(tab, snapshotInput, input, remainingMs());
      }
      case "run": {
        const runInput = input as PreviewAutomationRunInput;
        const controller = new AbortController();
        tab.scriptAborts.add(controller);
        const scriptTimeoutMs = Math.min(120_000, Math.max(1, runInput.timeoutMs ?? 30_000));
        const scriptDeadlineMs = Math.min(deadlineMs, performance.now() + scriptTimeoutMs);
        const result = yield* Effect.tryPromise({
          try: () =>
            runScript({
              script: runInput.script,
              timeoutMs: runInput.timeoutMs,
              signal: controller.signal,
              host: scriptHostFor(tab, controller.signal, scriptDeadlineMs),
            }),
          catch: (cause) =>
            cause instanceof Error && cause.name === "PreviewAutomationTimeoutError"
              ? operationError("PreviewAutomationTimeoutError", cause.message, {
                  timeoutMs: runInput.timeoutMs ?? 30_000,
                })
              : operationError(
                  cause instanceof Error && cause.name === "PreviewScriptAbortedError"
                    ? "PreviewAutomationControlInterruptedError"
                    : "PreviewAutomationExecutionError",
                  cause instanceof Error ? cause.message : String(cause),
                ),
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              controller.abort();
              tab.scriptAborts.delete(controller);
            }),
          ),
        );
        return { ...result, url: tab.url ?? "", title: tab.title ?? "" };
      }
      case "handoff": {
        const handoffInput = input as PreviewAutomationHandoffInput;
        return yield* requestHandoff(tab, {
          ...handoffInput,
          timeoutMs: Math.min(remainingMs(), handoffInput.timeoutMs ?? 60_000),
        });
      }
      case "close": {
        yield* sendRequest(tab.connection, {
          threadId: tab.threadId,
          tabId: tab.tabId,
          operation: "close",
          input: {},
          timeoutMs: remainingMs(),
        }).pipe(Effect.ignore);
        teardownTab(tab);
        yield* manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore);
        return undefined;
      }
      case "click":
      case "type":
      case "press":
      case "scroll":
      case "hover":
      case "select":
      case "evaluate":
      case "waitFor":
        return yield* sendRequest(tab.connection, {
          threadId: tab.threadId,
          tabId: tab.tabId,
          operation: request.operation,
          input,
          timeoutMs: remainingMs(),
        });
      default:
        return yield* operationError(
          "PreviewAutomationUnsupportedClientError",
          UNSUPPORTED_OPERATION_MESSAGE,
          { operation: request.operation },
        );
    }
  });

  const openTab: WebExtensionBackend["Service"]["openTab"] = Effect.fn(
    "WebExtensionBackend.openTab",
  )(function* (input) {
    const target = yield* resolveOpenTarget({ profileId: input.profileId, url: input.url });
    if (!target)
      return yield* operationError(
        "PreviewAutomationNoAvailableHostError",
        "No WebExtension browser backend is connected for this open request.",
      );
    const snapshot = yield* manager
      .open({
        threadId: input.threadId,
        ...(input.url === undefined ? {} : { url: input.url }),
        runtime: "server",
        ...(input.agentSessionId === undefined ? {} : { automationOwner: input.agentSessionId }),
        backendId: target.connection.backendId,
        backendKind: "extension" as const,
        supportedOperations: [...target.connection.operations],
      })
      .pipe(
        Effect.mapError((cause) =>
          operationError(
            cause._tag,
            cause._tag === "PreviewInvalidUrlError"
              ? cause.message
              : "The extension tab could not be opened.",
            cause,
          ),
        ),
      );
    const tab: ExtensionTabState = {
      threadId: input.threadId,
      tabId: snapshot.tabId,
      connection: target.connection,
      containerId: target.containerId,
      agentId: input.agentSessionId,
      url: input.url ?? null,
      title: null,
      loading: input.url !== undefined,
      loadError: undefined,
      consoleEntries: [],
      networkEntries: [],
      control: new SessionControl(input.agentSessionId ?? null),
      viewers: new Map(),
      scriptAborts: new Set(),
      snapshotState: new SnapshotTabState(),
      handoff: null,
      handoffWaiter: null,
    };
    tabs.set(tabKey(tab.threadId, tab.tabId), tab);
    const opened = yield* sendRequest(target.connection, {
      threadId: tab.threadId,
      tabId: tab.tabId,
      operation: "open",
      input: {
        tabId: tab.tabId,
        url: input.url,
        ...(target.containerId === undefined ? {} : { profileId: target.containerId }),
      },
      timeoutMs: 60_000,
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          tabs.delete(tabKey(tab.threadId, tab.tabId));
          yield* manager.close({ threadId: tab.threadId, tabId: tab.tabId }).pipe(Effect.ignore);
          yield* sendRequest(target.connection, {
            threadId: tab.threadId,
            tabId: tab.tabId,
            operation: "close",
            input: {},
            timeoutMs: 5_000,
          }).pipe(Effect.ignore);
        }),
      ),
    );
    const openedRecord = asRecord(opened);
    if (openedRecord) {
      tab.url = withoutDataPayload(stringOf(openedRecord.url, tab.url ?? ""));
      tab.title = stringOf(openedRecord.title, tab.title ?? "");
      tab.loading = false;
    }
    yield* manager
      .reportStatus({
        threadId: tab.threadId,
        tabId: tab.tabId,
        navStatus:
          tab.url === null
            ? { _tag: "Idle" }
            : { _tag: "Success", url: tab.url, title: tab.title ?? "" },
        canGoBack: false,
        canGoForward: false,
        serverControlled: true,
      })
      .pipe(Effect.ignore);
    yield* sendViewerState(tab).pipe(Effect.ignore);
    return statusOf(tab, input.agentSessionId);
  });

  const status: WebExtensionBackend["Service"]["status"] = Effect.fn("WebExtensionBackend.status")(
    (threadId, tabId, agentSessionId) =>
      Effect.sync(() => {
        const tab = findTab(threadId, tabId);
        return tab ? statusOf(tab, agentSessionId) : emptyStatus(threadId, agentSessionId);
      }),
  );

  const runOperation: WebExtensionBackend["Service"]["runOperation"] = Effect.fn(
    "WebExtensionBackend.runOperation",
  )(function* (request) {
    const tab = yield* requireTab(request.threadId, request.tabId);
    if (!extensionOperations.has(request.operation))
      return yield* operationError(
        "PreviewAutomationUnsupportedClientError",
        UNSUPPORTED_OPERATION_MESSAGE,
        { operation: request.operation },
      );
    return yield* runOnTab(
      tab,
      {
        operation: request.operation,
        input: request.input,
        timeoutMs: request.timeoutMs,
        agentSessionId: request.agentSessionId,
      },
      performance.now() + request.timeoutMs,
    );
  });

  const addViewer: WebExtensionBackend["Service"]["addViewer"] = Effect.fn(
    "WebExtensionBackend.addViewer",
  )(function* (input) {
    const tab = yield* requireTab(input.threadId, input.tabId);
    const viewerId = NodeCrypto.randomUUID();
    const viewer: ViewerState = {
      id: viewerId,
      push: input.push,
      lastSize: null,
      ...(input.onGone === undefined ? {} : { onGone: input.onGone }),
      paused: input.paused,
    };
    viewerBounds.set(viewerId, {
      maxWidth: Math.max(1, Math.round(input.maxWidth)),
      maxHeight: Math.max(1, Math.round(input.maxHeight)),
      quality: Math.min(100, Math.max(1, Math.round(input.quality))),
    });
    tab.viewers.set(viewerId, viewer);
    yield* sendViewerState(tab).pipe(Effect.ignore);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        tab.viewers.delete(viewerId);
        viewerBounds.delete(viewerId);
        void Effect.runPromise(sendViewerState(tab).pipe(Effect.ignore));
      }),
    );
    return viewerId;
  });

  const setViewerPaused: WebExtensionBackend["Service"]["setViewerPaused"] = (viewerId, paused) =>
    Effect.sync(() => {
      for (const tab of tabs.values()) {
        const viewer = tab.viewers.get(viewerId);
        if (!viewer) continue;
        viewer.paused = paused;
        void Effect.runPromise(sendViewerState(tab).pipe(Effect.ignore));
        return;
      }
    });

  const resolveHandoff: WebExtensionBackend["Service"]["resolveHandoff"] = (
    threadId,
    tabId,
    outcome,
  ) =>
    Effect.sync(() => {
      const tab = findTab(threadId, tabId);
      const settle = tab?.handoffWaiter;
      if (!tab || !settle) return false;
      settle(outcome);
      return true;
    });

  const notifyTurn: WebExtensionBackend["Service"]["notifyTurn"] = (threadId, active) =>
    Effect.suspend(() => {
      const message = { type: "bridge.turn" as const, threadId: threadId as ThreadId, active };
      const targets = [...connections.values()].filter((connection) =>
        [...tabs.values()].some(
          (tab) =>
            tab.threadId === threadId && tab.connection.connectionId === connection.connectionId,
        ),
      );
      return Effect.forEach(
        targets.length > 0 ? targets : [...connections.values()],
        (connection) => send(connection, message),
        { discard: true },
      );
    });

  const listBackends: WebExtensionBackend["Service"]["listBackends"] = Effect.gen(function* () {
    const descriptors = yield* registry.descriptors;
    const defaultBackendId = yield* readDefaultBackendId;
    const summaries: Array<PreviewBackendSummary> = descriptors.map((descriptor) => {
      const connection = connectionsByBackend.get(descriptor.id);
      return {
        id: descriptor.id,
        kind: descriptor.kind,
        label: descriptor.label,
        available: descriptor.available,
        supportedOperations: [...descriptor.capabilities.operations],
        profiles: connection ? [...profilesFor(connection)] : [],
        ...(connection?.sessionId === undefined ? {} : { sessionId: connection.sessionId }),
      };
    });
    return { backends: summaries, defaultBackendId };
  }).pipe(
    Effect.orElseSucceed(
      () => ({ backends: [], defaultBackendId: null }) satisfies PreviewListBackendsResult,
    ),
  );

  const hasTab: WebExtensionBackend["Service"]["hasTab"] = (threadId, tabId) =>
    Effect.sync(() => findTab(threadId, tabId) !== undefined);

  const latestTabId: WebExtensionBackend["Service"]["latestTabId"] = (threadId) =>
    Effect.sync(() => findTab(threadId)?.tabId);

  // A manager close from the web UI must close the real extension tab too.
  yield* Stream.runForEach(manager.events, (event) =>
    Effect.sync(() => {
      if (event.type !== "closed") return;
      const tab = tabs.get(tabKey(event.threadId, event.tabId));
      if (!tab) return;
      teardownTab(tab);
      void Effect.runPromise(
        sendRequest(tab.connection, {
          threadId: tab.threadId,
          tabId: tab.tabId,
          operation: "close",
          input: {},
          timeoutMs: 5_000,
        }).pipe(Effect.ignore),
      );
    }),
  ).pipe(Effect.forkScoped);

  return WebExtensionBackend.of({
    register,
    isOnline,
    listBackends,
    hasTab,
    latestTabId,
    resolveOpenTarget,
    openTab,
    status,
    runOperation,
    addViewer,
    setViewerPaused,
    resolveHandoff,
    notifyTurn,
  });
}).pipe(Effect.withSpan("WebExtensionBackend.make"));

/** Stands in for the bridge where no extension can connect, such as focused test layers. */
export const empty = WebExtensionBackend.of({
  register: () => Effect.die("No WebExtension bridge is connected."),
  isOnline: () => Effect.succeed(false),
  listBackends: Effect.succeed({ backends: [], defaultBackendId: null }),
  hasTab: () => Effect.succeed(false),
  latestTabId: () => Effect.sync(() => undefined as string | undefined),
  resolveOpenTarget: () => Effect.succeed(null),
  openTab: () =>
    Effect.fail(
      operationError(
        "PreviewAutomationNoAvailableHostError",
        "No WebExtension browser backend is connected.",
      ),
    ),
  status: (threadId, _tabId, agentSessionId) =>
    Effect.succeed({
      available: true,
      visible: false,
      tabId: null,
      url: null,
      title: null,
      loading: false,
      ...(agentSessionId === undefined
        ? {}
        : { control: { owner: "unclaimed" as const, ownedByCaller: false, generation: 0 } }),
    }),
  runOperation: () =>
    Effect.fail(
      operationError(
        "PreviewAutomationNoAvailableHostError",
        "No WebExtension browser backend is connected.",
      ),
    ),
  addViewer: () =>
    Effect.fail(
      operationError("PreviewAutomationTabNotFoundError", "No WebExtension preview tab is open."),
    ),
  setViewerPaused: () => Effect.void,
  resolveHandoff: () => Effect.succeed(false),
  notifyTurn: () => Effect.void,
});

export const layer = Layer.effect(WebExtensionBackend, make);
