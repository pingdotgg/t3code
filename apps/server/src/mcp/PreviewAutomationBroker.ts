import {
  EnvironmentId,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  BUILTIN_BROWSER_HOST_ID,
  type ExternalBrowserHostSummary,
  type ExternalBrowserTabSummary,
  ExternalBrowserThreadBinding,
} from "@t3tools/contracts/externalBrowser";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  PREVIEW_AUTOMATION_V1_OPERATIONS,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationControlReason,
  type PreviewAutomationError,
  PreviewAutomationExecutionError,
  type PreviewAutomationHost,
  type PreviewAutomationHostFocus,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationMalformedResponseError,
  PreviewAutomationNoAvailableHostError,
  type PreviewAutomationOperation,
  PreviewAutomationRecordingDeadlineExpiredError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingTooLargeError,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRemoteUnavailableError,
  PreviewAutomationRequestQueueClosedError,
  type PreviewAutomationResponse,
  PreviewAutomationResultTooLargeError,
  type PreviewAutomationStreamEvent,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationTimeoutDetail,
  PreviewAutomationTimeoutError,
  PreviewAutomationUnsupportedClientError,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
} from "@t3tools/contracts/previewAutomation";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import type * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const HOST_RESPONSE_GRACE_MS = 1_000;
const THREAD_BINDINGS_FILE = "external-browser-bindings.json";
const PAIRED_HOSTS_FILE = "external-browser-paired.json";

const ThreadBindingsJson = Schema.fromJsonString(Schema.Array(ExternalBrowserThreadBinding));
const decodeThreadBindings = Schema.decodeUnknownEffect(ThreadBindingsJson);
const encodeThreadBindings = Schema.encodeSync(ThreadBindingsJson);

const SavedPairedHost = Schema.Struct({
  clientId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  sessionId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  browserName: TrimmedNonEmptyString,
  os: TrimmedNonEmptyString,
  loopbackShared: Schema.Boolean,
  instanceId: Schema.optional(TrimmedNonEmptyString),
  productName: Schema.optional(TrimmedNonEmptyString),
  lastSeenAt: Schema.String,
});
const PairedHostsJson = Schema.fromJsonString(Schema.Array(SavedPairedHost));
const decodePairedHosts = Schema.decodeUnknownEffect(PairedHostsJson);
const encodePairedHosts = Schema.encodeSync(PairedHostsJson);

/** What a browser of the user's says about itself; the built-in preview hosts have none. */
export type ExternalBrowserHost = Pick<
  ExternalBrowserHostSummary,
  "sessionId" | "label" | "browserName" | "os" | "loopbackShared" | "instanceId" | "productName"
>;

// Carry an explicit preview_open reveal through navigation only on the in-process host.
export const explicitReveal = Symbol("explicitReveal");

/**
 * A browser of the user's that connected at least once while its paired session lasts, kept
 * across restarts so a closed browser is told apart from one that was never paired.
 */
export interface PairedExternalBrowser extends ExternalBrowserHost {
  readonly clientId: string;
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  /** When it last disconnected, or first connected; ISO 8601. */
  readonly lastSeenAt: string;
}

// Only the in-process browser can report its resolved tab separately from page data.
export const onEvaluationTarget = Symbol("onEvaluationTarget");

export interface PreviewAutomationInvokeInput {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly operation: PreviewAutomationOperation;
  readonly input: unknown;
  readonly tabId?: PreviewTabId;
  /**
   * The user's browser to run this in, and nowhere else. Without it the request stays in the
   * built-in preview. Only a caller that checked the thread may use that browser sets it.
   */
  readonly browserHostId?: string;
  /** Lets the user's browser reach a new site without asking; a full-access thread's setting. */
  readonly autoAllowOrigins?: boolean;
  readonly timeoutMs?: number;
  /** Background metadata reads must not change the agent's current tab. */
  readonly updateCurrentTab?: boolean;
  readonly onTargetTab?: (tabId: PreviewTabId | undefined) => void;
}

export interface PreviewAutomationConnectOptions {
  readonly preferred?: boolean;
  /** Marks a browser of the user's: it serves only requests that name it. */
  readonly external?: ExternalBrowserHost;
}

export class PreviewAutomationBroker extends Context.Service<
  PreviewAutomationBroker,
  {
    readonly connect: (
      host: PreviewAutomationHost,
      options?: PreviewAutomationConnectOptions,
    ) => Effect.Effect<Stream.Stream<PreviewAutomationStreamEvent>>;
    readonly focusHost: (host: PreviewAutomationHostFocus) => Effect.Effect<void>;
    /** What a browser of the user's says of its agent tabs and handed tabs; each call replaces the last. */
    readonly setTabs: (
      host: Pick<PreviewAutomationHostFocus, "clientId" | "connectionId">,
      tabs: ReadonlyArray<ExternalBrowserTabSummary>,
    ) => Effect.Effect<void>;
    readonly listExternalHosts: (
      environmentId: PreviewAutomationHost["environmentId"],
    ) => Effect.Effect<
      ReadonlyArray<
        Omit<ExternalBrowserHost, "sessionId" | "instanceId"> & {
          readonly clientId: string;
          /** Threads' tabs there, and the user's own tabs they handed to an agent. */
          readonly tabs: ReadonlyArray<ExternalBrowserTabSummary>;
          /** False for a browser that takes no agent work, such as one that cannot open a tab. */
          readonly canOpen: boolean;
          /**
           * Whether it shows a tab by the debugger's screencast. Only that engine also emulates a
           * viewport; the others send a screenshot every half second.
           */
          readonly screencast: boolean;
        }
      >
    >;
    /**
     * Where a thread's preview calls go, kept across restarts: a browser's id, or
     * `BUILTIN_BROWSER_HOST_ID` to stay in T3's own preview. `null` leaves the thread to the
     * user's default. `ifStill` drops the write when the binding has changed from that value.
     */
    readonly bindThread: (
      threadId: ThreadId,
      clientId: string | null,
      options?: { readonly ifStill: string | null },
    ) => Effect.Effect<void>;
    /** Forgets every thread's choice of these browsers, which can never connect again. */
    readonly unbindHosts: (isGone: (clientId: string) => boolean) => Effect.Effect<void>;
    readonly getThreadBinding: (threadId: ThreadId) => Effect.Effect<string | null>;
    /** Every browser of the user's that is paired, connected or not. */
    readonly listPairedHosts: Effect.Effect<ReadonlyArray<PairedExternalBrowser>>;
    /** The paired browsers, then every change to them. */
    readonly pairedHostChanges: Stream.Stream<ReadonlyArray<PairedExternalBrowser>>;
    /** Forgets the paired browsers that can never connect again. */
    readonly forgetPairedHosts: (isGone: (clientId: string) => boolean) => Effect.Effect<void>;
    /**
     * Waits for a paired browser to connect, up to `timeout`. False when it did not, or when it
     * was forgotten meanwhile.
     */
    readonly awaitConnected: (clientId: string, timeout: Duration.Input) => Effect.Effect<boolean>;
    /** Threads bound to a browser; a thread that chose the built-in preview is not listed. */
    readonly listThreadBindings: Effect.Effect<ReadonlyArray<ExternalBrowserThreadBinding>>;
    /** The current browser bindings, then every change to them. */
    readonly threadBindingChanges: Stream.Stream<ReadonlyArray<ExternalBrowserThreadBinding>>;
    readonly respond: (
      response: PreviewAutomationResponse,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly invoke: <A = unknown>(
      request: PreviewAutomationInvokeInput,
    ) => Effect.Effect<A, PreviewAutomationError>;
  }
>()("t3/mcp/PreviewAutomationBroker") {}

interface ClientConnection {
  readonly clientId: string;
  readonly connectionId: string;
  readonly environmentId: PreviewAutomationHost["environmentId"];
  readonly supportedOperations: ReadonlySet<PreviewAutomationOperation>;
  readonly focused: boolean;
  readonly preferred: boolean;
  readonly external?: ExternalBrowserHost;
  readonly tabs: ReadonlyArray<ExternalBrowserTabSummary>;
  readonly liveTabs: NonNullable<PreviewAutomationHostFocus["liveTabs"]>;
  readonly focusOrder: number;
  readonly queue: Queue.Queue<PreviewAutomationStreamEvent, Cause.Done>;
}

interface PendingRequest {
  readonly queue: ClientConnection["queue"];
  readonly deferred: Deferred.Deferred<unknown, PreviewAutomationError>;
  readonly context: PreviewAutomationRequestErrorContext;
  /** The host words its own refusals for the agent: the server's browser, or the user's. */
  readonly showsReason: boolean;
}

/** A lease belongs to this exact connectionId/queue; replacing the host invalidates it. */
interface HostAssignment {
  readonly clientId: ClientConnection["clientId"];
  readonly connectionId: ClientConnection["connectionId"];
  readonly queue: ClientConnection["queue"];
  readonly tabId?: PreviewTabId | undefined;
  /** An answer that only reports a tab is outdated when its request is older than this. */
  readonly tabSequence?: number;
  /** Newest request where the agent opened or named the tab itself. */
  readonly pickSequence?: number;
  /** Closed or missing tabs; requests older than the number cannot bring them back. */
  readonly goneTabs?: ReadonlyMap<PreviewTabId, number>;
}

interface PreviewAutomationRequestErrorContext {
  readonly operation: PreviewAutomationOperation;
  readonly environmentId: McpInvocationContext.McpInvocationScope["environmentId"];
  readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  readonly providerSessionId: string;
  readonly providerInstanceId: McpInvocationContext.McpThreadCaller["providerInstanceId"];
  readonly clientId: string;
  readonly connectionId: ClientConnection["connectionId"];
  readonly requestId: string;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs: number;
  readonly selectorKind?: "locator" | "selector";
  readonly selectorLength?: number;
}

interface BrokerState {
  readonly clients: ReadonlyMap<string, ClientConnection>;
  readonly assignments: ReadonlyMap<string, HostAssignment>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  readonly requestSequence: number;
  readonly focusSequence: number;
}

const removeConnectionFromState = (
  current: BrokerState,
  clientId: string,
  queue: ClientConnection["queue"],
): { readonly state: BrokerState; readonly disconnected: ReadonlyArray<PendingRequest> } => {
  const clients = new Map(current.clients);
  const assignments = new Map(current.assignments);
  const pending = new Map(current.pending);
  const disconnected: PendingRequest[] = [];
  if (current.clients.get(clientId)?.queue === queue) clients.delete(clientId);
  for (const [assignmentKey, assignment] of assignments) {
    if (assignment.queue === queue) assignments.delete(assignmentKey);
  }
  for (const [requestId, entry] of pending) {
    if (entry.queue !== queue) continue;
    pending.delete(requestId);
    disconnected.push(entry);
  }
  return {
    state: { ...current, clients, assignments, pending },
    disconnected,
  };
};

const selectorDiagnosticsFromInput = (
  input: unknown,
): Pick<PreviewAutomationRequestErrorContext, "selectorKind" | "selectorLength"> => {
  if (typeof input !== "object" || input === null) return {};
  if ("locator" in input && typeof input.locator === "string") {
    return { selectorKind: "locator", selectorLength: input.locator.length };
  }
  if ("selector" in input && typeof input.selector === "string") {
    return { selectorKind: "selector", selectorLength: input.selector.length };
  }
  return {};
};

/** Codex/OpenCode share sessions across threads; include thread id to isolate tabs and ownership. */
const hostAssignmentKey = (scope: McpInvocationContext.McpThreadInvocationScope): string =>
  `${scope.environmentId}\u0000${scope.thread.providerSessionId}\u0000${scope.thread.threadId}`;

const isPreviewTabId = Schema.is(PreviewTabId);
const decodeControlReason = Schema.decodeUnknownOption(PreviewAutomationControlReason);

const readResultTabId = (result: unknown): PreviewTabId | null | undefined => {
  if (typeof result !== "object" || result === null || !("tabId" in result)) return undefined;
  const tabId = result.tabId;
  return tabId === null || isPreviewTabId(tabId) ? tabId : undefined;
};

const supportsOperation = (
  connection: ClientConnection,
  operation: PreviewAutomationOperation,
): boolean => connection.supportedOperations.has(operation);

/**
 * The host a request goes to. A request that names the user's browser goes there or nowhere, and
 * every other request stays among the built-in hosts, on the one already assigned if any.
 */
const routeRequest = (
  clients: BrokerState["clients"],
  assigned: ClientConnection | undefined,
  input: Pick<PreviewAutomationInvokeInput, "scope" | "operation" | "tabId" | "browserHostId">,
): ClientConnection | undefined => {
  const serves = (host: ClientConnection) =>
    host.environmentId === input.scope.environmentId && supportsOperation(host, input.operation);
  if (input.browserHostId !== undefined) {
    const host = clients.get(input.browserHostId);
    return host?.external !== undefined && serves(host) ? host : undefined;
  }
  // Pin interactions to one desktop runtime so cookie/DOM state cannot jump between hosts.
  if (assigned !== undefined) return serves(assigned) ? assigned : undefined;
  const ownsTargetTab = (host: ClientConnection, visibleOnly = false) =>
    host.liveTabs.some(
      (tab) =>
        tab.threadId === input.scope.thread.threadId &&
        (!visibleOnly || tab.visible === true) &&
        (input.tabId === undefined || tab.tabId === input.tabId),
    );
  return Array.from(clients.values())
    .filter((host) => host.external === undefined && serves(host))
    .sort(
      (left, right) =>
        Number(input.tabId !== undefined && ownsTargetTab(right)) -
          Number(input.tabId !== undefined && ownsTargetTab(left)) ||
        Number(right.preferred) - Number(left.preferred) ||
        Number(ownsTargetTab(right, true)) - Number(ownsTargetTab(left, true)) ||
        Number(ownsTargetTab(right)) - Number(ownsTargetTab(left)) ||
        Number(right.focused) - Number(left.focused) ||
        right.focusOrder - left.focusOrder,
    )[0];
};

type RemoteDetailKind = "null" | "array" | "object" | "string" | "number" | "boolean";

function remoteDetailKind(detail: unknown): RemoteDetailKind {
  if (detail === null) return "null";
  if (Array.isArray(detail)) return "array";
  switch (typeof detail) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "object";
  }
}

const readRemoteTimeoutMs = (detail: unknown): number | undefined => {
  if (typeof detail !== "object" || detail === null || !("timeoutMs" in detail)) return undefined;
  const timeoutMs = detail.timeoutMs;
  return typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : undefined;
};

const readRemoteReason = (detail: unknown): string | undefined =>
  typeof detail === "object" &&
  detail !== null &&
  "reason" in detail &&
  typeof detail.reason === "string"
    ? detail.reason
    : undefined;

const MAX_REASON_CHARS = 500;

const truncateReason = (reason: string): string => {
  const last = reason.charCodeAt(MAX_REASON_CHARS - 1);
  const next = reason.charCodeAt(MAX_REASON_CHARS);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return reason.slice(0, splitsPair ? MAX_REASON_CHARS - 1 : MAX_REASON_CHARS);
};
const decodeTimeoutDetail = Schema.decodeUnknownOption(PreviewAutomationTimeoutDetail);

const classifyResponseError = (
  { context, showsReason }: PendingRequest,
  error: NonNullable<PreviewAutomationResponse["error"]>,
): PreviewAutomationError => {
  const remoteDiagnostics = {
    remoteTag: error._tag,
    remoteMessageLength: error.message.length,
    ...(error.detail === undefined ? {} : { remoteDetailKind: remoteDetailKind(error.detail) }),
    cause: error,
  };
  switch (error._tag) {
    case "PreviewAutomationRecordingDesktopUpdateRequiredError":
      return new PreviewAutomationRecordingDesktopUpdateRequiredError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationRecordingTooLargeError":
      return new PreviewAutomationRecordingTooLargeError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationRecordingDeadlineExpiredError":
      return new PreviewAutomationRecordingDeadlineExpiredError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationRecordingTransferError":
      return new PreviewAutomationRecordingTransferError({
        threadId: context.threadId,
        cause: error,
      });
    case "PreviewAutomationNoAvailableHostError":
      return new PreviewAutomationNoAvailableHostError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationUnsupportedClientError":
      return new PreviewAutomationUnsupportedClientError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationTabNotFoundError":
      return new PreviewAutomationTabNotFoundError({
        ...context,
        ...remoteDiagnostics,
      });
    case "PreviewAutomationTimeoutError": {
      const remoteTimeoutMs = readRemoteTimeoutMs(error.detail);
      const detail = decodeTimeoutDetail(error.detail);
      const remoteReason = readRemoteReason(error.detail);
      return new PreviewAutomationTimeoutError({
        ...context,
        ...remoteDiagnostics,
        ...(context.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID && remoteReason !== undefined
          ? { reason: truncateReason(remoteReason) }
          : {}),
        ...(remoteTimeoutMs === undefined
          ? {}
          : { timeoutMs: Math.min(context.timeoutMs, remoteTimeoutMs) }),
        ...(Option.isSome(detail) ? { pendingStages: detail.value.pendingStages } : {}),
      });
    }
    case "PreviewAutomationControlInterruptedError": {
      const reason = decodeControlReason(error.detail);
      return new PreviewAutomationControlInterruptedError({
        ...context,
        ...remoteDiagnostics,
        ...(Option.isSome(reason) ? { reason: reason.value } : {}),
      });
    }
    case "PreviewAutomationInvalidSelectorError": {
      const staleRef =
        typeof error.detail === "object" &&
        error.detail !== null &&
        "staleRef" in error.detail &&
        error.detail.staleRef === true;
      return new PreviewAutomationInvalidSelectorError({
        ...context,
        ...remoteDiagnostics,
        ...(staleRef ? { staleRef } : {}),
      });
    }
    case "PreviewAutomationTargetNotEditableError": {
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const remoteSelectorKind =
        detail &&
        "selectorKind" in detail &&
        (detail.selectorKind === "focused-element" ||
          detail.selectorKind === "locator" ||
          detail.selectorKind === "selector")
          ? detail.selectorKind
          : undefined;
      const remoteSelectorLength =
        detail &&
        "selectorLength" in detail &&
        typeof detail.selectorLength === "number" &&
        Number.isInteger(detail.selectorLength) &&
        detail.selectorLength >= 0
          ? detail.selectorLength
          : undefined;
      return new PreviewAutomationTargetNotEditableError({
        ...context,
        ...remoteDiagnostics,
        ...(remoteSelectorKind === undefined && context.selectorKind === undefined
          ? {}
          : { selectorKind: remoteSelectorKind ?? context.selectorKind }),
        ...(remoteSelectorLength === undefined && context.selectorLength === undefined
          ? {}
          : { selectorLength: remoteSelectorLength ?? context.selectorLength }),
      });
    }
    case "PreviewAutomationResultTooLargeError": {
      const detail =
        typeof error.detail === "object" && error.detail !== null ? error.detail : undefined;
      const maximumBytes =
        detail &&
        "maximumBytes" in detail &&
        typeof detail.maximumBytes === "number" &&
        Number.isInteger(detail.maximumBytes) &&
        detail.maximumBytes > 0
          ? detail.maximumBytes
          : undefined;
      return new PreviewAutomationResultTooLargeError({
        ...context,
        ...remoteDiagnostics,
        ...(maximumBytes === undefined ? {} : { maximumBytes }),
      });
    }
    case "PreviewAutomationUnavailableError":
      return new PreviewAutomationRemoteUnavailableError({
        ...context,
        ...remoteDiagnostics,
      });
    default:
      return new PreviewAutomationExecutionError({
        ...context,
        ...remoteDiagnostics,
        ...(showsReason ? { reason: truncateReason(error.message) } : {}),
      });
  }
};

export const make = Effect.gen(function* PreviewAutomationBrokerMake() {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bindingsPath = path.join((yield* ServerConfig.ServerConfig).stateDir, THREAD_BINDINGS_FILE);
  const bindings = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, string>>(
    yield* fileSystem.readFileString(bindingsPath).pipe(
      Effect.flatMap(decodeThreadBindings),
      Effect.map((saved) => new Map(saved.map((binding) => [binding.threadId, binding.clientId]))),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.succeed(new Map<ThreadId, string>()),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("external browser bindings could not be read", { cause }).pipe(
          Effect.as(new Map<ThreadId, string>()),
        ),
      ),
    ),
  );
  const toBindingList = (current: ReadonlyMap<ThreadId, string>) =>
    Array.from(current, ([threadId, clientId]) => ({ threadId, clientId }));
  const toBrowserBindingList = (current: ReadonlyMap<ThreadId, string>) =>
    toBindingList(current).filter((binding) => binding.clientId !== BUILTIN_BROWSER_HOST_ID);
  // A binding that could not be saved still holds until the server restarts.
  const saveBindings = (next: ReadonlyMap<ThreadId, string>) =>
    writeFileStringAtomically({
      filePath: bindingsPath,
      contents: `${encodeThreadBindings(toBindingList(next))}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("external browser bindings could not be saved", { cause }),
      ),
      Effect.as(next),
    );
  const pairedPath = path.join((yield* ServerConfig.ServerConfig).stateDir, PAIRED_HOSTS_FILE);
  const paired = yield* SubscriptionRef.make<ReadonlyMap<string, PairedExternalBrowser>>(
    yield* fileSystem.readFileString(pairedPath).pipe(
      Effect.flatMap(decodePairedHosts),
      Effect.map(
        (saved) =>
          new Map(saved.map((host) => [host.clientId, { ...host, connected: false }] as const)),
      ),
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.succeed(new Map<string, PairedExternalBrowser>()),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("paired external browsers could not be read", { cause }).pipe(
          Effect.as(new Map<string, PairedExternalBrowser>()),
        ),
      ),
    ),
  );
  // Suspended, so a record that does not encode is logged instead of failing the connection.
  const savePaired = (next: ReadonlyMap<string, PairedExternalBrowser>) =>
    Effect.suspend(() =>
      writeFileStringAtomically({
        filePath: pairedPath,
        contents: `${encodePairedHosts(Array.from(next.values(), ({ connected: _connected, ...host }) => host))}\n`,
      }),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause((cause) =>
        Effect.logWarning("paired external browsers could not be saved", { cause }),
      ),
      Effect.as(next),
    );
  /** Records a browser of the user's connecting, or the one that was connected going away. */
  const markPaired = Effect.fnUntraced(function* (
    clientId: string,
    environmentId: EnvironmentId,
    external: ExternalBrowserHost,
    connected: boolean,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.updateEffect(paired, (current) => {
      const known = current.get(clientId);
      // A record forgotten with its session is not brought back by the socket closing.
      if (known === undefined && !connected) return Effect.succeed(current);
      const record: PairedExternalBrowser = {
        clientId,
        environmentId,
        sessionId: external.sessionId,
        label: external.label,
        browserName: external.browserName,
        os: external.os,
        loopbackShared: external.loopbackShared,
        instanceId: external.instanceId,
        productName: external.productName,
        connected,
        lastSeenAt: connected && known !== undefined ? known.lastSeenAt : now,
      };
      const next = new Map(current).set(clientId, record);
      // Safari reconnects every minute; only what a restart needs is written.
      const unchanged =
        known !== undefined &&
        connected &&
        known.environmentId === record.environmentId &&
        known.sessionId === record.sessionId &&
        known.label === record.label &&
        known.browserName === record.browserName &&
        known.os === record.os &&
        known.loopbackShared === record.loopbackShared &&
        known.instanceId === record.instanceId &&
        known.productName === record.productName;
      return unchanged ? Effect.succeed(next) : savePaired(next);
    });
  });
  const state = yield* SynchronizedRef.make<BrokerState>({
    clients: new Map(),
    assignments: new Map(),
    pending: new Map(),
    requestSequence: 0,
    focusSequence: 0,
  });

  const closeConnection = Effect.fn("PreviewAutomationBroker.closeConnection")(function* (
    queue: ClientConnection["queue"],
    disconnected: ReadonlyArray<PendingRequest>,
    completeStream = false,
  ) {
    if (completeStream) {
      // Close the evicted generation's RPC stream so a responsive desktop can re-register.
      yield* Queue.clear(queue);
      yield* Queue.end(queue);
    } else {
      // Replaced registrations must not reconnect and displace their successor.
      yield* Queue.shutdown(queue);
    }
    yield* Effect.forEach(
      disconnected,
      ({ deferred, context }) =>
        Deferred.fail(deferred, new PreviewAutomationClientDisconnectedError(context)),
      { discard: true },
    );
  });

  const disconnect = Effect.fn("PreviewAutomationBroker.disconnect")(function* (
    clientId: string,
    queue: ClientConnection["queue"],
    completeStream = false,
  ) {
    const gone = yield* SynchronizedRef.modifyEffect(state, (current) => {
      const connection = current.clients.get(clientId);
      if (connection?.queue !== queue) {
        return Effect.succeed([undefined, current] as const);
      }
      const removed = removeConnectionFromState(current, clientId, queue);
      return closeConnection(queue, removed.disconnected, completeStream).pipe(
        Effect.as([connection, removed.state] as const),
      );
    });
    if (gone?.external !== undefined) {
      yield* markPaired(clientId, gone.environmentId, gone.external, false);
    }
  });

  const acquireConnection = Effect.fn("PreviewAutomationBroker.acquireConnection")(function* (
    host: PreviewAutomationHost,
    options: PreviewAutomationConnectOptions | undefined,
  ) {
    const clientId = host.clientId;
    const queue = yield* Queue.unbounded<PreviewAutomationStreamEvent, Cause.Done>();
    const connectionId = yield* random.uuidV4();
    yield* Queue.offer(queue, { type: "connected", connectionId });
    const connection: ClientConnection = {
      clientId,
      connectionId,
      environmentId: host.environmentId,
      supportedOperations: new Set(host.supportedOperations ?? PREVIEW_AUTOMATION_V1_OPERATIONS),
      focused: false,
      preferred: options?.preferred ?? false,
      ...(options?.external === undefined ? {} : { external: options.external }),
      liveTabs: [],
      tabs: [],
      focusOrder: 0,
      queue,
    };
    const registration = yield* SynchronizedRef.modify(state, (current) => {
      const previousConnection = current.clients.get(clientId);
      const removed = previousConnection
        ? removeConnectionFromState(current, clientId, previousConnection.queue)
        : { state: current, disconnected: [] };
      const clients = new Map(removed.state.clients);
      const focusSequence = removed.state.focusSequence + 1;
      const registeredConnection = { ...connection, focusOrder: focusSequence };
      clients.set(clientId, registeredConnection);
      return [
        {
          previousConnection,
          disconnected: removed.disconnected,
          registeredConnection,
        },
        { ...removed.state, clients, focusSequence },
      ] as const;
    });
    if (registration.previousConnection) {
      yield* closeConnection(registration.previousConnection.queue, registration.disconnected);
    }
    // After the connection is routable, so a caller waiting for it can send to it at once.
    if (options?.external !== undefined) {
      yield* markPaired(clientId, host.environmentId, options.external, true);
    }
    return registration.registeredConnection;
  });

  const connect: PreviewAutomationBroker["Service"]["connect"] = Effect.fn(
    "PreviewAutomationBroker.connect",
  )((host, options) =>
    Effect.succeed(
      Stream.unwrap(
        Effect.acquireRelease(acquireConnection(host, options), (connection) =>
          disconnect(connection.clientId, connection.queue),
        ).pipe(Effect.map((connection) => Stream.fromQueue(connection.queue))),
      ),
    ),
  );

  const focusHost: PreviewAutomationBroker["Service"]["focusHost"] = Effect.fn(
    "PreviewAutomationBroker.focusHost",
  )(function* (host) {
    yield* SynchronizedRef.update(state, (current) => {
      const currentHost = current.clients.get(host.clientId);
      if (
        !currentHost ||
        currentHost.environmentId !== host.environmentId ||
        currentHost.connectionId !== host.connectionId
      ) {
        return current;
      }
      const clients = new Map(current.clients);
      const focusSequence = host.focused ? current.focusSequence + 1 : current.focusSequence;
      clients.set(host.clientId, {
        ...currentHost,
        focused: host.focused,
        liveTabs: host.liveTabs ?? currentHost.liveTabs,
        focusOrder: host.focused ? focusSequence : currentHost.focusOrder,
      });
      return { ...current, clients, focusSequence };
    });
  });

  const setTabs: PreviewAutomationBroker["Service"]["setTabs"] = Effect.fn(
    "PreviewAutomationBroker.setTabs",
  )(function* (host, tabs) {
    yield* SynchronizedRef.update(state, (current) => {
      const known = current.clients.get(host.clientId);
      if (known?.connectionId !== host.connectionId) return current;
      return {
        ...current,
        clients: new Map(current.clients).set(host.clientId, { ...known, tabs }),
      };
    });
  });

  const listExternalHosts: PreviewAutomationBroker["Service"]["listExternalHosts"] = Effect.fn(
    "PreviewAutomationBroker.listExternalHosts",
  )(function* (environmentId) {
    const { clients } = yield* SynchronizedRef.get(state);
    return Array.from(clients.values()).flatMap((host) => {
      if (host.external === undefined || host.environmentId !== environmentId) return [];
      const { sessionId: _sessionId, instanceId: _instanceId, ...external } = host.external;
      return [
        {
          clientId: host.clientId,
          canOpen: supportsOperation(host, "open"),
          screencast: supportsOperation(host, "resize"),
          tabs: host.tabs,
          ...external,
        },
      ];
    });
  });

  const bindThread: PreviewAutomationBroker["Service"]["bindThread"] = Effect.fn(
    "PreviewAutomationBroker.bindThread",
  )(function* (threadId, clientId, options) {
    yield* SubscriptionRef.updateEffect(bindings, (current) => {
      const bound = current.get(threadId) ?? null;
      if (bound === clientId || (options !== undefined && bound !== options.ifStill)) {
        return Effect.succeed(current);
      }
      const next = new Map(current);
      if (clientId === null) next.delete(threadId);
      else next.set(threadId, clientId);
      return saveBindings(next);
    });
  });

  const unbindHosts: PreviewAutomationBroker["Service"]["unbindHosts"] = Effect.fn(
    "PreviewAutomationBroker.unbindHosts",
  )(function* (isGone) {
    yield* SubscriptionRef.updateEffect(bindings, (current) => {
      const next = new Map(Array.from(current).filter(([, clientId]) => !isGone(clientId)));
      return next.size === current.size ? Effect.succeed(current) : saveBindings(next);
    });
  });

  const getThreadBinding: PreviewAutomationBroker["Service"]["getThreadBinding"] = (threadId) =>
    SubscriptionRef.get(bindings).pipe(Effect.map((current) => current.get(threadId) ?? null));

  const forgetPairedHosts: PreviewAutomationBroker["Service"]["forgetPairedHosts"] = Effect.fn(
    "PreviewAutomationBroker.forgetPairedHosts",
  )(function* (isGone) {
    yield* SubscriptionRef.updateEffect(paired, (current) => {
      const next = new Map(Array.from(current).filter(([clientId]) => !isGone(clientId)));
      return next.size === current.size ? Effect.succeed(current) : savePaired(next);
    });
  });

  const awaitConnected: PreviewAutomationBroker["Service"]["awaitConnected"] = Effect.fn(
    "PreviewAutomationBroker.awaitConnected",
  )(function* (clientId, timeout) {
    yield* Effect.annotateCurrentSpan({ clientId });
    const settled = yield* SubscriptionRef.changes(paired).pipe(
      Stream.map((current) => current.get(clientId)?.connected),
      Stream.filter((connected) => connected !== false),
      Stream.runHead,
      Effect.timeoutOption(timeout),
    );
    const connected = Option.flatten(settled).pipe(Option.getOrUndefined) === true;
    yield* Effect.annotateCurrentSpan({ connected });
    return connected;
  });

  const respond: PreviewAutomationBroker["Service"]["respond"] = Effect.fn(
    "PreviewAutomationBroker.respond",
  )(function* (response) {
    const pending = yield* SynchronizedRef.modify(state, (current) => {
      const entry = current.pending.get(response.requestId);
      if (
        !entry ||
        entry.context.clientId !== response.clientId ||
        entry.context.connectionId !== response.connectionId
      ) {
        return [undefined, current] as const;
      }
      const next = new Map(current.pending);
      next.delete(response.requestId);
      return [entry, { ...current, pending: next }] as const;
    });
    if (!pending) return;
    if (response.ok) {
      yield* Deferred.succeed(pending.deferred, response.result);
    } else {
      yield* Deferred.fail(
        pending.deferred,
        response.error
          ? classifyResponseError(pending, response.error)
          : new PreviewAutomationMalformedResponseError(pending.context),
      );
    }
  });

  const invoke = Effect.fn("PreviewAutomationBroker.invoke")(function* <A = unknown>(
    input: Parameters<PreviewAutomationBroker["Service"]["invoke"]>[0],
  ): Effect.fn.Return<A, PreviewAutomationError> {
    const deferred = yield* Deferred.make<unknown, PreviewAutomationError>();
    const route = yield* SynchronizedRef.modify(state, (current) => {
      const assignments = new Map(
        Array.from(current.assignments).filter(([, assignment]) => {
          const connection = current.clients.get(assignment.clientId);
          return (
            connection?.connectionId === assignment.connectionId &&
            connection.queue === assignment.queue
          );
        }),
      );
      const assignmentKey = hostAssignmentKey(input.scope);
      const assigned = assignments.get(assignmentKey);
      const assignedConnection = assigned ? current.clients.get(assigned.clientId) : undefined;
      const liveAssignment =
        assignedConnection?.environmentId === input.scope.environmentId
          ? assignedConnection
          : undefined;
      const connection = routeRequest(current.clients, liveAssignment, input);
      if (!connection) {
        if (input.browserHostId === undefined && liveAssignment === undefined) {
          assignments.delete(assignmentKey);
        }
        return [undefined, { ...current, assignments }] as const;
      }
      // First open may install Chromium for ten minutes; keep it alive without replaying effects.
      const timeoutMs =
        input.timeoutMs ?? (input.operation === "open" && connection.preferred ? 660_000 : 15_000);
      const canReuseAssignedTab =
        assigned !== undefined &&
        assigned.connectionId === connection.connectionId &&
        assigned.queue === connection.queue;
      // The user's browser keeps its own current tab, and the built-in assignment outlives a visit there.
      if (connection.external === undefined && !canReuseAssignedTab) {
        assignments.set(assignmentKey, {
          clientId: connection.clientId,
          connectionId: connection.connectionId,
          queue: connection.queue,
        });
      }

      const requestSequence = current.requestSequence;
      const requestId = `preview-${requestSequence}`;
      const tabId = input.tabId ?? (canReuseAssignedTab ? assigned.tabId : undefined);
      const selectorDiagnostics = selectorDiagnosticsFromInput(input.input);
      const context: PreviewAutomationRequestErrorContext = {
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.thread.threadId,
        providerSessionId: input.scope.thread.providerSessionId,
        providerInstanceId: input.scope.thread.providerInstanceId,
        clientId: connection.clientId,
        connectionId: connection.connectionId,
        requestId,
        ...(tabId === undefined ? {} : { tabId }),
        timeoutMs,
        ...selectorDiagnostics,
      };
      const pending = new Map(current.pending);
      pending.set(requestId, {
        queue: connection.queue,
        deferred,
        context,
        showsReason:
          connection.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID ||
          connection.external !== undefined,
      });
      return [
        { connection, requestId, requestContext: context, requestSequence },
        { ...current, assignments, pending, requestSequence: current.requestSequence + 1 },
      ] as const;
    });
    if (!route) {
      const named =
        input.browserHostId === undefined
          ? undefined
          : (yield* SynchronizedRef.get(state)).clients.get(input.browserHostId);
      // A connected browser that lacks the operation will not gain it; only a missing one may return.
      const unsupportedBy =
        named?.environmentId === input.scope.environmentId
          ? named.external?.browserName
          : undefined;
      return yield* new PreviewAutomationNoAvailableHostError({
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.thread.threadId,
        providerSessionId: input.scope.thread.providerSessionId,
        providerInstanceId: input.scope.thread.providerInstanceId,
        ...(unsupportedBy === undefined ? {} : { unsupportedBy }),
      });
    }
    const { connection, requestId, requestContext, requestSequence } = route;
    const { timeoutMs } = requestContext;
    let targetTabId = requestContext.tabId;
    const resolveEvaluationTarget =
      input.operation === "evaluate" &&
      targetTabId === undefined &&
      connection.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID;
    if (!resolveEvaluationTarget) input.onTargetTab?.(targetTabId);
    const removePending = SynchronizedRef.update(state, (next) => {
      if (!next.pending.has(requestId)) return next;
      const pending = new Map(next.pending);
      pending.delete(requestId);
      return { ...next, pending };
    });
    const awaitResponse = Effect.fn("PreviewAutomationBroker.awaitResponse")(function* () {
      const offered = yield* SynchronizedRef.modifyEffect(state, (current) => {
        // Serialize generation checks and offers with queue closure; routes can outlive eviction.
        if (
          current.clients.get(connection.clientId)?.queue !== connection.queue ||
          !current.pending.has(requestId)
        ) {
          return Effect.succeed([false, current] as const);
        }
        return Queue.offer(connection.queue, {
          type: "request",
          connectionId: connection.connectionId,
          request: {
            requestId,
            threadId: input.scope.thread.threadId,
            tabId: requestContext.tabId,
            ...(resolveEvaluationTarget
              ? {
                  [onEvaluationTarget]: (tabId: PreviewTabId) => {
                    targetTabId = tabId;
                  },
                }
              : {}),
            tabIdExplicit: input.tabId !== undefined,
            agentSessionId: hostAssignmentKey(input.scope),
            ...(connection.external === undefined
              ? {}
              : { autoAllowOrigins: input.autoAllowOrigins === true }),
            operation: input.operation,
            input: input.input,
            timeoutMs,
          },
        }).pipe(Effect.map((offered) => [offered, current] as const));
      });
      if (!offered) {
        const completion = yield* Deferred.poll(deferred);
        if (Option.isSome(completion)) {
          return (yield* completion.value) as A;
        }
        return yield* new PreviewAutomationRequestQueueClosedError(requestContext);
      }
      // The browser timer starts on delivery; allow its timeout response before evicting the host.
      const responseTimeoutMs =
        input.updateCurrentTab === false ? timeoutMs : timeoutMs + HOST_RESPONSE_GRACE_MS;
      const result = yield* Deferred.await(deferred).pipe(Effect.timeoutOption(responseTimeoutMs));
      return yield* Option.match(result, {
        // The enclosing operation owns the span for this inline handler.
        onNone: Effect.fnUntraced(function* () {
          // Never replay possibly applied actions; slow metadata reads must not evict the host.
          // The in-process server browser is shared by every thread and cannot hang its stream.
          // The user's browser answers a heartbeat, so one slow page does not disconnect it.
          if (
            input.updateCurrentTab !== false &&
            connection.clientId !== SERVER_BROWSER_AUTOMATION_CLIENT_ID &&
            connection.external === undefined
          ) {
            yield* disconnect(connection.clientId, connection.queue, true);
          }
          return yield* new PreviewAutomationTimeoutError(requestContext);
        }),
        onSome: (value) => Effect.succeed(value as A),
      });
    });
    const assignmentKey = hostAssignmentKey(input.scope);
    const updateAssignment = (
      update: (assignment: HostAssignment, nextSequence: number) => HostAssignment,
    ) =>
      SynchronizedRef.update(state, (current) => {
        const assignment = current.assignments.get(assignmentKey);
        if (
          !assignment ||
          assignment.connectionId !== connection.connectionId ||
          assignment.queue !== connection.queue
        ) {
          return current;
        }
        const assignments = new Map(current.assignments);
        assignments.set(assignmentKey, update(assignment, current.requestSequence));
        return { ...current, assignments };
      });
    // The newest pick wins in any answer order; it also outdates every report asked before it landed.
    const rememberCurrentTab = (tabId: PreviewTabId | null) =>
      updateAssignment((assignment, nextSequence) => {
        const isPick =
          tabId !== null &&
          (input.operation === "open" ||
            (input.tabId !== undefined && input.operation !== "status"));
        const newest = isPick ? assignment.pickSequence : assignment.tabSequence;
        const goneAt = tabId === null ? undefined : assignment.goneTabs?.get(tabId);
        if (Math.max(newest ?? 0, goneAt ?? 0) > requestSequence) return assignment;
        return {
          ...assignment,
          tabId: tabId ?? undefined,
          ...(isPick
            ? { tabSequence: nextSequence, pickSequence: requestSequence }
            : { tabSequence: requestSequence }),
        };
      });
    const forgetTab = (tabId: PreviewTabId) =>
      updateAssignment((assignment, nextSequence) => ({
        ...assignment,
        goneTabs: new Map(assignment.goneTabs).set(tabId, nextSequence),
        ...(assignment.tabId === tabId ? { tabId: undefined } : {}),
      }));
    const result = yield* awaitResponse().pipe(
      Effect.ensuring(removePending),
      Effect.catchTags({
        PreviewAutomationTabNotFoundError: Effect.fnUntraced(function* (error) {
          if (error.tabId === undefined) return yield* error;
          if (input.updateCurrentTab !== false) yield* forgetTab(error.tabId);
          if (input.tabId !== undefined) return yield* error;
          // The tab came from the assignment, so do not name it.
          const { tabId: _tabId, ...fields } = error;
          return yield* new PreviewAutomationTabNotFoundError({ ...fields, cause: error.cause });
        }),
      }),
    );
    if (resolveEvaluationTarget) input.onTargetTab?.(targetTabId);
    if (input.updateCurrentTab === false) return result;
    // Evaluation returns arbitrary page data, including objects with their own tabId.
    const responseTabId = input.operation === "evaluate" ? targetTabId : readResultTabId(result);
    const resultTabId = responseTabId === undefined ? input.tabId : responseTabId;
    if (
      requestContext.tabId !== undefined &&
      (input.operation === "close" || responseTabId === null)
    ) {
      // The tab is gone: it never becomes current again, and if it was current, none is.
      yield* forgetTab(requestContext.tabId);
    } else if (input.operation !== "close" && resultTabId !== undefined) {
      yield* rememberCurrentTab(resultTabId);
    }
    return result;
  });

  return PreviewAutomationBroker.of({
    connect,
    focusHost,
    setTabs,
    listExternalHosts,
    bindThread,
    unbindHosts,
    getThreadBinding,
    listPairedHosts: SubscriptionRef.get(paired).pipe(
      Effect.map((current) => Array.from(current.values())),
    ),
    pairedHostChanges: SubscriptionRef.changes(paired).pipe(
      Stream.map((current) => Array.from(current.values())),
    ),
    forgetPairedHosts,
    awaitConnected,
    listThreadBindings: SubscriptionRef.get(bindings).pipe(Effect.map(toBrowserBindingList)),
    // A thread choosing the built-in preview changes the store but not this list.
    threadBindingChanges: SubscriptionRef.changes(bindings).pipe(
      Stream.map(toBrowserBindingList),
      Stream.changesWith(
        (previous, next) =>
          previous.length === next.length &&
          previous.every(
            (binding, index) =>
              binding.threadId === next[index]?.threadId &&
              binding.clientId === next[index]?.clientId,
          ),
      ),
    ),
    respond,
    invoke,
  });
}).pipe(Effect.withSpan("PreviewAutomationBroker.make"));

export const layer = Layer.effect(PreviewAutomationBroker, make);
