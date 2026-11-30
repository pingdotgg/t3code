import {
  PREVIEW_AUTOMATION_V1_OPERATIONS,
  PreviewAutomationClientDisconnectedError,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationControlReason,
  PreviewAutomationExecutionError,
  SERVER_BROWSER_AUTOMATION_CLIENT_ID,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationMalformedResponseError,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationRemoteUnavailableError,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingTooLargeError,
  PreviewAutomationRecordingDeadlineExpiredError,
  PreviewAutomationRequestQueueClosedError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTabNotFoundError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationTimeoutError,
  PreviewAutomationTimeoutDetail,
  PreviewAutomationUnsupportedClientError,
  PreviewTabId,
  type PreviewControlState,
  type PreviewAutomationError,
  type PreviewAutomationOperation,
  type PreviewAutomationHost,
  type PreviewAutomationHostFocus,
  type PreviewAutomationResponse,
  type PreviewAutomationStreamEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as McpInvocationContext from "./McpInvocationContext.ts";

const HOST_RESPONSE_GRACE_MS = 1_000;

export interface PreviewAutomationInvokeInput {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly operation: PreviewAutomationOperation;
  readonly input: unknown;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs?: number;
  /** Background metadata reads must not change the agent's current tab. */
  readonly updateCurrentTab?: boolean;
  readonly onTargetTab?: (tabId: PreviewTabId | undefined) => void;
}

export interface PreviewAutomationConnectOptions {
  readonly preferred?: boolean;
}

export class PreviewAutomationBroker extends Context.Service<
  PreviewAutomationBroker,
  {
    readonly connect: (
      host: PreviewAutomationHost,
      options?: PreviewAutomationConnectOptions,
    ) => Effect.Effect<Stream.Stream<PreviewAutomationStreamEvent>>;
    readonly focusHost: (host: PreviewAutomationHostFocus) => Effect.Effect<void>;
    readonly respond: (
      response: PreviewAutomationResponse,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly invoke: <A = unknown>(
      request: PreviewAutomationInvokeInput,
    ) => Effect.Effect<A, PreviewAutomationError>;
    /** Human "Take the Wheel" control: refuses agent preview calls (never queues) while human drives. */
    readonly takeControl: (input: {
      readonly environmentId: PreviewAutomationHost["environmentId"];
      readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
    }) => Effect.Effect<PreviewControlState>;
    readonly releaseControl: (input: {
      readonly environmentId: PreviewAutomationHost["environmentId"];
      readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
      readonly humanNote?: string;
    }) => Effect.Effect<PreviewControlState>;
    readonly getControlState: (input: {
      readonly environmentId: PreviewAutomationHost["environmentId"];
      readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
    }) => Effect.Effect<PreviewControlState>;
  }
>()("t3/mcp/PreviewAutomationBroker") {}

interface ClientConnection {
  readonly clientId: string;
  readonly connectionId: string;
  readonly environmentId: PreviewAutomationHost["environmentId"];
  readonly supportedOperations: ReadonlySet<PreviewAutomationOperation>;
  readonly focused: boolean;
  readonly preferred: boolean;
  readonly liveTabs: NonNullable<PreviewAutomationHostFocus["liveTabs"]>;
  readonly focusOrder: number;
  readonly queue: Queue.Queue<PreviewAutomationStreamEvent, Cause.Done>;
}

interface PendingRequest {
  readonly queue: ClientConnection["queue"];
  readonly deferred: Deferred.Deferred<unknown, PreviewAutomationError>;
  readonly context: PreviewAutomationRequestErrorContext;
}

/** A lease belongs to this exact connectionId/queue; replacing the host invalidates it. */
interface HostAssignment {
  readonly clientId: ClientConnection["clientId"];
  readonly connectionId: ClientConnection["connectionId"];
  readonly queue: ClientConnection["queue"];
  readonly tabId?: PreviewTabId;
  readonly tabSequence?: number;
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

interface HumanControlEntry {
  readonly state: PreviewControlState;
  readonly releaseGeneration: number;
}

interface BrokerState {
  readonly clients: ReadonlyMap<string, ClientConnection>;
  readonly assignments: ReadonlyMap<string, HostAssignment>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  readonly humanControls: ReadonlyMap<string, HumanControlEntry>;
  readonly requestSequence: number;
  readonly focusSequence: number;
}

const isBlockedByHumanControl = (
  entry: HumanControlEntry | undefined,
  operation: PreviewAutomationOperation,
): boolean => {
  if (entry === undefined) return false;
  if (entry.state.holder === "human") return true;
  return entry.state.requiresFreshSnapshot && !SNAPSHOT_REFRESH_OPERATIONS.has(operation);
};

const MAX_HUMAN_NOTE_CHARS = 1000;
const MAX_HUMAN_CONTROL_ENTRIES = 500;

function sanitizeHumanNote(note: string | undefined): string | null {
  if (note === undefined) return null;
  const trimmed = note.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= MAX_HUMAN_NOTE_CHARS ? trimmed : trimmed.slice(0, MAX_HUMAN_NOTE_CHARS);
}

function setBoundedHumanControl(
  current: ReadonlyMap<string, HumanControlEntry>,
  key: string,
  entry: HumanControlEntry,
): Map<string, HumanControlEntry> {
  const next = new Map(current);
  next.delete(key);
  next.set(key, entry);
  while (next.size > MAX_HUMAN_CONTROL_ENTRIES) {
    let evictedKey: string | undefined;
    for (const [candidateKey, candidate] of next) {
      if (candidate.state.holder === "agent" && !candidate.state.requiresFreshSnapshot) {
        evictedKey = candidateKey;
        break;
      }
    }
    // Never evict an active human hold or a released entry still awaiting a fresh snapshot.
    if (evictedKey === undefined) break;
    next.delete(evictedKey);
  }
  return next;
}

const DEFAULT_AGENT_CONTROL_STATE: PreviewControlState = {
  holder: "agent",
  takenAt: null,
  releasedAt: null,
  humanNote: null,
  requiresFreshSnapshot: false,
};

const humanControlKey = (
  environmentId: PreviewAutomationHost["environmentId"],
  threadId: McpInvocationContext.McpThreadCaller["threadId"],
): string => `${environmentId}\u0000${threadId}`;

const SNAPSHOT_REFRESH_OPERATIONS: ReadonlySet<string> = new Set([
  "snapshot",
  "screenshot",
  "state",
]);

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
const decodeTimeoutDetail = Schema.decodeUnknownOption(PreviewAutomationTimeoutDetail);

const classifyResponseError = (
  context: PreviewAutomationRequestErrorContext,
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
          ? { reason: remoteReason.slice(0, MAX_REASON_CHARS) }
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
        ...(context.clientId === SERVER_BROWSER_AUTOMATION_CLIENT_ID
          ? { reason: error.message.slice(0, MAX_REASON_CHARS) }
          : {}),
      });
  }
};

export const make = Effect.gen(function* PreviewAutomationBrokerMake() {
  const random = yield* SecureRandom.SecureRandom;
  const state = yield* SynchronizedRef.make<BrokerState>({
    clients: new Map(),
    assignments: new Map(),
    pending: new Map(),
    humanControls: new Map(),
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
    yield* SynchronizedRef.modifyEffect(state, (current) => {
      if (current.clients.get(clientId)?.queue !== queue) {
        return Effect.succeed([undefined, current] as const);
      }
      const removed = removeConnectionFromState(current, clientId, queue);
      return closeConnection(queue, removed.disconnected, completeStream).pipe(
        Effect.as([undefined, removed.state] as const),
      );
    });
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
      liveTabs: [],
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
          ? classifyResponseError(pending.context, response.error)
          : new PreviewAutomationMalformedResponseError(pending.context),
      );
    }
  });

  const takeControl = Effect.fn("PreviewAutomationBroker.takeControl")(function* (input: {
    readonly environmentId: PreviewAutomationHost["environmentId"];
    readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  }) {
    const takenAt = DateTime.formatIso(yield* DateTime.now);
    const next: PreviewControlState = {
      holder: "human",
      takenAt,
      releasedAt: null,
      humanNote: null,
      requiresFreshSnapshot: false,
    };
    const key = humanControlKey(input.environmentId, input.threadId);
    const interrupted = yield* SynchronizedRef.modify(state, (current) => {
      const prev = current.humanControls.get(key);
      const humanControls = setBoundedHumanControl(current.humanControls, key, {
        state: next,
        releaseGeneration: (prev?.releaseGeneration ?? 0) + 1,
      });
      const pending = new Map(current.pending);
      const matching: PendingRequest[] = [];
      for (const [requestId, req] of pending) {
        if (
          req.context.environmentId === input.environmentId &&
          req.context.threadId === input.threadId
        ) {
          pending.delete(requestId);
          matching.push(req);
        }
      }
      return [matching, { ...current, humanControls, pending }] as const;
    });
    yield* Effect.forEach(
      interrupted,
      ({ deferred, context }) =>
        Deferred.fail(
          deferred,
          new PreviewAutomationControlInterruptedError({
            ...context,
            remoteTag: "PreviewAutomationControlInterruptedError",
            remoteMessageLength: 0,
            cause: new Error("Human took browser control"),
            reason: "humanControl",
          }),
        ),
      { discard: true },
    );
    return next;
  });

  const releaseControl = Effect.fn("PreviewAutomationBroker.releaseControl")(function* (input: {
    readonly environmentId: PreviewAutomationHost["environmentId"];
    readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
    readonly humanNote?: string;
  }) {
    const releasedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* SynchronizedRef.modify(state, (current) => {
      const key = humanControlKey(input.environmentId, input.threadId);
      const prev = current.humanControls.get(key);
      const next: PreviewControlState = {
        holder: "agent",
        takenAt: prev?.state.takenAt ?? null,
        releasedAt,
        humanNote: sanitizeHumanNote(input.humanNote),
        requiresFreshSnapshot: true,
      };
      const humanControls = setBoundedHumanControl(current.humanControls, key, {
        state: next,
        releaseGeneration: (prev?.releaseGeneration ?? 0) + 1,
      });
      return [next, { ...current, humanControls }] as const;
    });
  });

  const getControlState = Effect.fn("PreviewAutomationBroker.getControlState")(function* (input: {
    readonly environmentId: PreviewAutomationHost["environmentId"];
    readonly threadId: McpInvocationContext.McpThreadCaller["threadId"];
  }) {
    const current = yield* SynchronizedRef.get(state);
    return (
      current.humanControls.get(humanControlKey(input.environmentId, input.threadId))?.state ??
      DEFAULT_AGENT_CONTROL_STATE
    );
  });

  const invoke = Effect.fn("PreviewAutomationBroker.invoke")(function* <A = unknown>(
    input: Parameters<PreviewAutomationBroker["Service"]["invoke"]>[0],
  ): Effect.fn.Return<A, PreviewAutomationError> {
    const controlKey = humanControlKey(input.scope.environmentId, input.scope.thread.threadId);
    const makeControlInterruptedError = () =>
      new PreviewAutomationControlInterruptedError({
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.thread.threadId,
        providerSessionId: input.scope.thread.providerSessionId,
        providerInstanceId: input.scope.thread.providerInstanceId,
        clientId: "human-control",
        connectionId: "human-control",
        requestId: "human-control-refused",
        ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
        timeoutMs: input.timeoutMs ?? 15_000,
        remoteTag: "PreviewAutomationControlInterruptedError",
        remoteMessageLength: 0,
        cause: new Error("Human holds browser control"),
        reason: "humanControl",
      });
    const initialControl = yield* SynchronizedRef.get(state).pipe(
      Effect.map((current) => current.humanControls.get(controlKey)),
    );
    if (isBlockedByHumanControl(initialControl, input.operation)) {
      return yield* makeControlInterruptedError();
    }
    const invokeReleaseGeneration = initialControl?.releaseGeneration ?? 0;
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
      const hasLiveAssignment = assignedConnection?.environmentId === input.scope.environmentId;
      // Pin interactions to one desktop runtime so cookie/DOM state cannot jump between hosts.
      const ownsTargetTab = (host: ClientConnection, visibleOnly = false) =>
        host.liveTabs.some(
          (tab) =>
            tab.threadId === input.scope.thread.threadId &&
            (!visibleOnly || tab.visible === true) &&
            (input.tabId === undefined || tab.tabId === input.tabId),
        );
      const connection =
        hasLiveAssignment && supportsOperation(assignedConnection, input.operation)
          ? assignedConnection
          : hasLiveAssignment
            ? undefined
            : Array.from(current.clients.values())
                .filter(
                  (host) =>
                    host.environmentId === input.scope.environmentId &&
                    supportsOperation(host, input.operation),
                )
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
      if (!connection) {
        if (!hasLiveAssignment) assignments.delete(assignmentKey);
        return [undefined, { ...current, assignments }] as const;
      }
      // First open may install Chromium for ten minutes; keep it alive without replaying effects.
      const timeoutMs =
        input.timeoutMs ?? (input.operation === "open" && connection.preferred ? 660_000 : 15_000);
      const canReuseAssignedTab =
        assigned !== undefined &&
        assigned.connectionId === connection.connectionId &&
        assigned.queue === connection.queue;
      assignments.set(assignmentKey, {
        clientId: connection.clientId,
        connectionId: connection.connectionId,
        queue: connection.queue,
        ...(canReuseAssignedTab && assigned.tabId !== undefined ? { tabId: assigned.tabId } : {}),
        ...(canReuseAssignedTab && assigned.tabSequence !== undefined
          ? { tabSequence: assigned.tabSequence }
          : {}),
      });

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
      pending.set(requestId, { queue: connection.queue, deferred, context });
      return [
        { connection, requestId, requestContext: context, requestSequence },
        { ...current, assignments, pending, requestSequence: current.requestSequence + 1 },
      ] as const;
    });
    if (!route) {
      return yield* new PreviewAutomationNoAvailableHostError({
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.thread.threadId,
        providerSessionId: input.scope.thread.providerSessionId,
        providerInstanceId: input.scope.thread.providerInstanceId,
      });
    }
    const { connection, requestId, requestContext, requestSequence } = route;
    const { timeoutMs } = requestContext;
    input.onTargetTab?.(requestContext.tabId);
    const removePending = SynchronizedRef.update(state, (next) => {
      if (!next.pending.has(requestId)) return next;
      const pending = new Map(next.pending);
      pending.delete(requestId);
      return { ...next, pending };
    });
    const awaitResponse = Effect.fn("PreviewAutomationBroker.awaitResponse")(function* () {
      const offered = yield* SynchronizedRef.modifyEffect(state, (current) => {
        // Serialize generation checks, human-control checks, and offers with queue closure.
        if (isBlockedByHumanControl(current.humanControls.get(controlKey), input.operation)) {
          const pending = new Map(current.pending);
          pending.delete(requestId);
          return Effect.succeed(["human_blocked" as const, { ...current, pending }] as const);
        }
        if (
          current.clients.get(connection.clientId)?.queue !== connection.queue ||
          !current.pending.has(requestId)
        ) {
          return Effect.succeed(["closed" as const, current] as const);
        }
        return Queue.offer(connection.queue, {
          type: "request",
          connectionId: connection.connectionId,
          request: {
            requestId,
            threadId: input.scope.thread.threadId,
            tabId: requestContext.tabId,
            tabIdExplicit: input.tabId !== undefined,
            agentSessionId: hostAssignmentKey(input.scope),
            operation: input.operation,
            input: input.input,
            timeoutMs,
          },
        }).pipe(
          Effect.map((ok) => [ok ? ("offered" as const) : ("closed" as const), current] as const),
        );
      });
      if (offered === "human_blocked") {
        return yield* makeControlInterruptedError();
      }
      if (offered === "closed") {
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
          if (
            input.updateCurrentTab !== false &&
            connection.clientId !== SERVER_BROWSER_AUTOMATION_CLIENT_ID
          ) {
            yield* disconnect(connection.clientId, connection.queue, true);
          }
          return yield* new PreviewAutomationTimeoutError(requestContext);
        }),
        onSome: (value) => Effect.succeed(value as A),
      });
    });
    const assignmentKey = hostAssignmentKey(input.scope);
    const rememberCurrentTab = (tabId: PreviewTabId | null, replacing?: PreviewTabId) =>
      SynchronizedRef.update(state, (current) => {
        const assignment = current.assignments.get(assignmentKey);
        if (
          !assignment ||
          assignment.connectionId !== connection.connectionId ||
          assignment.queue !== connection.queue ||
          (assignment.tabSequence ?? -1) > requestSequence ||
          (replacing !== undefined && assignment.tabId !== replacing)
        ) {
          return current;
        }
        const { tabId: _tabId, ...withoutTabId } = assignment;
        const assignments = new Map(current.assignments);
        assignments.set(assignmentKey, {
          ...withoutTabId,
          ...(tabId === null ? {} : { tabId }),
          tabSequence: requestSequence,
        });
        return { ...current, assignments };
      });
    const result = yield* awaitResponse().pipe(
      Effect.ensuring(removePending),
      Effect.catchTags({
        PreviewAutomationTabNotFoundError: (error) => {
          if (input.tabId !== undefined || error.tabId === undefined) return Effect.fail(error);
          // The tab came from the assignment, so neither name it nor keep targeting it.
          const { tabId: _tabId, ...fields } = error;
          const implicitError = new PreviewAutomationTabNotFoundError({
            ...fields,
            cause: error.cause,
          });
          return input.updateCurrentTab === false
            ? Effect.fail(implicitError)
            : rememberCurrentTab(null, error.tabId).pipe(
                Effect.andThen(Effect.fail(implicitError)),
              );
        },
      }),
    );
    if (SNAPSHOT_REFRESH_OPERATIONS.has(input.operation)) {
      // Clear fresh-snapshot gate only after a real snapshot/screenshot started under this release generation succeeded.
      yield* SynchronizedRef.update(state, (current) => {
        const entry = current.humanControls.get(controlKey);
        if (
          entry === undefined ||
          entry.state.holder !== "agent" ||
          !entry.state.requiresFreshSnapshot ||
          entry.releaseGeneration !== invokeReleaseGeneration
        ) {
          return current;
        }
        const humanControls = new Map(current.humanControls);
        humanControls.set(controlKey, {
          ...entry,
          state: { ...entry.state, requiresFreshSnapshot: false },
        });
        return { ...current, humanControls };
      });
    }
    if (input.updateCurrentTab === false) return result;
    if (input.operation === "close") {
      // A closed tab never becomes current; closing the current one leaves none.
      if (requestContext.tabId !== undefined) yield* rememberCurrentTab(null, requestContext.tabId);
      return result;
    }
    const responseTabId = readResultTabId(result);
    const resultTabId = responseTabId === undefined ? input.tabId : responseTabId;
    if (resultTabId !== undefined) yield* rememberCurrentTab(resultTabId);
    return result;
  });

  return PreviewAutomationBroker.of({
    connect,
    focusHost,
    respond,
    invoke,
    takeControl,
    releaseControl,
    getControlState,
  });
}).pipe(Effect.withSpan("PreviewAutomationBroker.make"));

export const layer = Layer.effect(PreviewAutomationBroker, make);
