// oxlint-disable effecttsgo/node-builtin-import -- Deterministic pool-key digesting uses node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpProtocol from "effect-acp/protocol";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { AgentScope, createScopeStopper, exitSignalFromCause } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type {
  AcpSessionActivationOptions,
  AcpSessionRequestLogEvent,
  AcpSessionRuntime,
  AcpSessionRuntimeEvent,
  AcpSessionRuntimeOptions,
  AcpSessionRuntimeStartResult,
} from "./AcpSessionRuntime.ts";
import {
  collectSessionConfigOptionValues,
  extractModelConfigId,
  findModelConfigOption,
  findSessionConfigOption,
  parseSessionModeState,
  sessionUpdateIsReplay,
  type AcpSessionModeState,
  type SessionLoadGate,
} from "./runtimeModel.ts";
import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";

const startupRequestTimeout = Duration.seconds(90);
const cancelTimeout = Duration.seconds(15);
const closeSessionTimeout = Duration.seconds(3);
const DEFAULT_SHARED_IDLE_CLOSE_MS = 15_000;
// Cap concurrent leases per shared ACP child process to limit single-process crash blast radius
// while still eliminating ~80% of ACP process duplication under 20+ active threads.
const DEFAULT_MAX_SESSIONS_PER_PROCESS = 5;
const maxStartupMetadataUpdates = 64;

function parseMaxSessionsPerProcess(explicit: number | undefined, env: NodeJS.ProcessEnv): number {
  if (explicit !== undefined && Number.isInteger(explicit) && explicit >= 1) {
    return explicit;
  }
  const raw = env.T3CODE_ACP_MAX_SESSIONS_PER_PROCESS?.trim();
  if (raw && /^[1-9]\d*$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return parsed;
    }
  }
  return DEFAULT_MAX_SESSIONS_PER_PROCESS;
}
const maxLeaseSessionUpdateQueueSize = 16_384;
const maxStderrChunkLength = 32_768;

// Per-thread variables that must never be inherited by sibling sessions sharing one ACP process.
// Per-session MCP credentials are still delivered cleanly via `session/new` / `session/resume`.
const PER_SESSION_ENV_VARS = new Set([
  "T3CODE_THREAD_ID",
  "T3CODE_AGENT_SCOPE_UNIT",
  "T3_ACP_MCP_ENDPOINT",
  "T3_ACP_MCP_AUTHORIZATION",
  "T3_ACP_MCP_NODE",
  "T3_ACP_MCP_ENTRYPOINT",
  "T3_ACP_MCP_CALL",
]);

function sanitizeSharedProcessEnv(
  env: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv | undefined {
  if (env === undefined) return undefined;
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || PER_SESSION_ENV_VARS.has(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

// Treat workspace-matching spawn.cwd === options.cwd as workspace-neutral so threads in different
// worktrees share one process without pinning worktrees; isolate distinct explicit spawn.cwd values.
function normalizeDirForComparison(dir: string): string {
  const trimmed = dir.replace(/[\\/]+$/, "");
  return trimmed.length > 0 ? trimmed : dir;
}

function resolveSharedSpawnCwd(
  spawnCwd: string | undefined,
  sessionCwd: string,
): string | undefined {
  if (
    spawnCwd === undefined ||
    normalizeDirForComparison(spawnCwd) === normalizeDirForComparison(sessionCwd)
  ) {
    return undefined;
  }
  return spawnCwd;
}

function computePoolKey(
  namespace: string,
  command: string,
  args: ReadonlyArray<string>,
  spawnCwd: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  extendEnv: boolean,
  options: AcpSessionRuntimeOptions,
): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(
    stableJson({
      namespace,
      command,
      args,
      spawnCwd: spawnCwd ?? null,
      extendEnv,
      env: env ?? null,
      clientInfo: options.clientInfo,
      clientCapabilities: options.clientCapabilities ?? null,
      authenticateEagerly: options.authenticateEagerly === true,
      authMethodId: typeof options.authMethodId === "string" ? options.authMethodId : null,
      cancelBehavior: options.cancelBehavior ?? null,
      interruptPromptOnCancel: options.interruptPromptOnCancel ?? null,
      acceptsUnadvertisedHttpMcp: options.acceptsUnadvertisedHttpMcp === true,
    }),
  );
  return `${namespace}:${hash.digest("hex")}`;
}

function collectAnnouncedChildSessionIds(
  notification: EffectAcpSchema.SessionNotification,
): string[] {
  const found: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.length > 0 && value !== notification.sessionId) {
      found.push(value);
    }
  };
  const inspectRecord = (obj: unknown) => {
    if (typeof obj !== "object" || obj === null) return;
    const rec = obj as Record<string, unknown>;
    push(rec.childSessionId);
    push(rec.child_session_id);
    push(rec.conversationId);
    push(rec.conversation_id);
    if (typeof rec._meta === "object" && rec._meta !== null) {
      const meta = rec._meta as Record<string, unknown>;
      push(meta.childSessionId);
      push(meta.child_session_id);
    }
  };
  const inspectContentItem = (item: unknown) => {
    inspectRecord(item);
    if (typeof item !== "object" || item === null) return;
    const itemRec = item as Record<string, unknown>;
    if (itemRec.type === "session_reference" || itemRec.type === "subagent_ref") {
      push(itemRec.sessionId);
    } else if (itemRec.type === "_t3_unknown") {
      inspectRecord(itemRec.raw);
      if (typeof itemRec.raw === "object" && itemRec.raw !== null) {
        const rawRec = itemRec.raw as Record<string, unknown>;
        const originalType =
          typeof itemRec.originalType === "string"
            ? itemRec.originalType
            : typeof rawRec.type === "string"
              ? rawRec.type
              : undefined;
        if (originalType === "session_reference" || originalType === "subagent_ref") {
          push(rawRec.sessionId);
        }
      }
    } else if (itemRec.type === "content" && itemRec.content !== undefined) {
      inspectContentItem(itemRec.content);
    }
  };
  inspectRecord(notification);
  inspectRecord(notification.update);
  const update = notification.update as Record<string, unknown>;
  if (update.sessionUpdate === "subagent_update") {
    push(update.sessionId);
  } else if (
    update.sessionUpdate === "session_message" &&
    update.senderSessionId === notification.sessionId
  ) {
    push(update.recipientSessionId);
  } else if (update.sessionUpdate === "_t3_unknown") {
    const raw = update.raw;
    inspectRecord(raw);
    if (typeof raw === "object" && raw !== null) {
      const rawRec = raw as Record<string, unknown>;
      const original =
        typeof update.originalSessionUpdate === "string"
          ? update.originalSessionUpdate
          : typeof rawRec.sessionUpdate === "string"
            ? rawRec.sessionUpdate
            : undefined;
      if (original === "subagent_update") {
        push(rawRec.sessionId);
      } else if (
        original === "session_message" &&
        rawRec.senderSessionId === notification.sessionId
      ) {
        push(rawRec.recipientSessionId);
      }
    }
  } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    inspectRecord(update.rawOutput);
    inspectRecord(update.rawInput);
    if (Array.isArray(update.content)) {
      for (const item of update.content) {
        inspectContentItem(item);
      }
    }
  }
  return found;
}

function extractParentSessionId(
  notification: EffectAcpSchema.SessionNotification,
): string | undefined {
  const topMeta = (notification as { readonly _meta?: Record<string, unknown> })._meta;
  const updMeta = (notification.update as { readonly _meta?: Record<string, unknown> })._meta;
  const candidate =
    topMeta?.parentSessionId ??
    topMeta?.parent_session_id ??
    updMeta?.parentSessionId ??
    updMeta?.parent_session_id;
  if (
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate !== notification.sessionId
  ) {
    return candidate;
  }
  const update = notification.update as Record<string, unknown>;
  if (
    update.sessionUpdate === "session_message" &&
    typeof update.senderSessionId === "string" &&
    update.senderSessionId.length > 0 &&
    update.senderSessionId !== notification.sessionId
  ) {
    return update.senderSessionId;
  }
  if (
    update.sessionUpdate === "_t3_unknown" &&
    typeof update.raw === "object" &&
    update.raw !== null
  ) {
    const rawRec = update.raw as Record<string, unknown>;
    const original =
      typeof update.originalSessionUpdate === "string"
        ? update.originalSessionUpdate
        : typeof rawRec.sessionUpdate === "string"
          ? rawRec.sessionUpdate
          : undefined;
    if (
      original === "session_message" &&
      typeof rawRec.senderSessionId === "string" &&
      rawRec.senderSessionId.length > 0 &&
      rawRec.senderSessionId !== notification.sessionId
    ) {
      return rawRec.senderSessionId;
    }
  }
  return undefined;
}

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

function acceptsHttpMcpServers(
  initializeResult: EffectAcpSchema.InitializeResponse,
  acceptsUnadvertisedHttpMcp?: boolean,
): boolean {
  return (
    initializeResult.agentCapabilities?.mcpCapabilities?.http === true ||
    acceptsUnadvertisedHttpMcp === true
  );
}

function selectAcpAgentAuthMethod(
  authMethods: ReadonlyArray<EffectAcpSchema.AuthMethod> | undefined,
  preferredMethodId?: string,
): EffectAcpSchema.AuthMethod | undefined {
  const preferred = preferredMethodId?.trim();
  if (preferred) {
    return authMethods?.find((method) => method.id === preferred);
  }
  return authMethods?.find((method) => method.type === undefined || method.type === "agent");
}

function isAcpAuthenticationRequired(error: EffectAcpErrors.AcpError): boolean {
  return error._tag === "AcpRequestError" && error.code === -32000;
}

function sessionConfigOptionsFromSetup(
  response:
    | {
        readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null;
      }
    | undefined,
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> {
  return response?.configOptions ?? [];
}

function configOptionCurrentValueMatches(
  configOption: EffectAcpSchema.SessionConfigOption,
  value: string | boolean,
): boolean {
  const currentValue = configOption.currentValue;
  if (configOption.type === "boolean") return currentValue === value;
  if (typeof currentValue !== "string") return false;
  return currentValue.trim() === String(value).trim();
}

function isStartupMetadataUpdate(notification: EffectAcpSchema.SessionNotification): boolean {
  switch (notification.update.sessionUpdate) {
    case "current_mode_update":
    case "config_option_update":
    case "available_commands_update":
      return true;
    default:
      return false;
  }
}

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) return modeState;
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? { ...modeState, currentModeId: normalized }
    : modeState;
}

const selectModeOption = Effect.fnUntraced(function* (
  configOptionsRef: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<EffectAcpSchema.SessionConfigOption>
  >,
  modeId: string,
) {
  const configOptions = yield* SubscriptionRef.get(configOptionsRef);
  const isStaleMode = (option: (typeof configOptions)[number]) =>
    option.category === "mode" &&
    option.type === "select" &&
    option.currentValue !== modeId &&
    (modeId !== "" || collectSessionConfigOptionValues(option).includes(""));
  if (configOptions.some(isStaleMode)) {
    yield* SubscriptionRef.set(
      configOptionsRef,
      configOptions.map((option) =>
        option.type === "select" && isStaleMode(option)
          ? { ...option, currentValue: modeId }
          : option,
      ),
    );
  }
});

const handleSessionUpdateMetadata = Effect.fnUntraced(function* ({
  queue,
  modeStateRef,
  configOptionsRef,
  update,
}: {
  readonly queue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly configOptionsRef: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<EffectAcpSchema.SessionConfigOption>
  >;
  readonly update: EffectAcpSchema.SessionUpdate;
}): Effect.fn.Return<void> {
  if (update.sessionUpdate === "available_commands_update") {
    yield* Queue.offer(queue, {
      _tag: "AvailableCommandsUpdated",
      availableCommands: update.availableCommands,
    });
  } else if (update.sessionUpdate === "config_option_update") {
    const { configOptions } = update;
    const modeState = parseSessionModeState({ configOptions });
    yield* SubscriptionRef.set(configOptionsRef, configOptions);
    if (modeState !== undefined) {
      yield* Ref.set(modeStateRef, modeState);
      yield* selectModeOption(configOptionsRef, modeState.currentModeId);
    }
    yield* Queue.offer(queue, { _tag: "ConfigOptionsUpdated", configOptions });
  } else if (update.sessionUpdate === "current_mode_update") {
    const modeId = update.currentModeId.trim();
    if (modeId === "" && update.currentModeId !== "") return;
    yield* Ref.update(modeStateRef, (current) =>
      current === undefined ? current : updateModeState(current, modeId),
    );
    yield* selectModeOption(configOptionsRef, modeId);
  }
});

interface AcpActivePrompt {
  readonly sessionId: string;
  readonly fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly completed: Deferred.Deferred<void>;
  readonly queued: Deferred.Deferred<void>;
}

const awaitPromptQueued = (prompt: AcpActivePrompt) =>
  Effect.raceFirst(Deferred.await(prompt.queued), Fiber.await(prompt.fiber).pipe(Effect.asVoid));

type SessionUpdateHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"]
>[0];
type RequestPermissionHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleRequestPermission"]
>[0];
type ElicitationHandler = Parameters<EffectAcpClient.AcpClient["Service"]["handleElicitation"]>[0];
type ElicitationCompleteHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"]
>[0];
type ReadTextFileHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleReadTextFile"]
>[0];
type WriteTextFileHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"]
>[0];
type CreateTerminalHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"]
>[0];
type TerminalOutputHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"]
>[0];
type TerminalWaitForExitHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"]
>[0];
type TerminalKillHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleTerminalKill"]
>[0];
type TerminalReleaseHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"]
>[0];
type McpConnectHandler = Parameters<EffectAcpClient.AcpClient["Service"]["handleMcpConnect"]>[0];
type McpMessageHandler = Parameters<EffectAcpClient.AcpClient["Service"]["handleMcpMessage"]>[0];
type McpDisconnectHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleMcpDisconnect"]
>[0];
type McpNotificationHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleMcpNotification"]
>[0];
type ExtRequestHandler = (
  payload: unknown,
  context: EffectAcpProtocol.AcpRequestContext,
) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
type ExtNotificationHandler = (payload: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>;
type UnknownExtRequestHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"]
>[0];
type UnknownExtNotificationHandler = Parameters<
  EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"]
>[0];

interface LeaseHandlers {
  readonly sessionUpdate: Array<SessionUpdateHandler>;
  readonly enqueueSessionUpdate: (notification: EffectAcpSchema.SessionNotification) => void;
  requestPermission?: RequestPermissionHandler;
  elicitation?: ElicitationHandler;
  elicitationComplete?: ElicitationCompleteHandler;
  readTextFile?: ReadTextFileHandler;
  writeTextFile?: WriteTextFileHandler;
  createTerminal?: CreateTerminalHandler;
  terminalOutput?: TerminalOutputHandler;
  terminalWaitForExit?: TerminalWaitForExitHandler;
  terminalKill?: TerminalKillHandler;
  terminalRelease?: TerminalReleaseHandler;
  mcpConnect?: McpConnectHandler;
  mcpMessage?: McpMessageHandler;
  mcpDisconnect?: McpDisconnectHandler;
  mcpNotification?: McpNotificationHandler;
  readonly extRequest: Map<string, ExtRequestHandler>;
  readonly extNotification: Map<string, ExtNotificationHandler>;
  unknownExtRequest?: UnknownExtRequestHandler;
  unknownExtNotification?: UnknownExtNotificationHandler;
  readonly onIncomingRequest?: AcpSessionRuntimeOptions["onIncomingRequest"];
  readonly onOutgoingResponse?: AcpSessionRuntimeOptions["onOutgoingResponse"];
  readonly onOutgoingResponseFailure?: AcpSessionRuntimeOptions["onOutgoingResponseFailure"];
  readonly onUndecodableNotification?: AcpSessionRuntimeOptions["onUndecodableNotification"];
  readonly onTermination: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly onStderr?: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly transformSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
}

interface SharedProcessSlot {
  readonly poolKey: string;
  readonly ready: Deferred.Deferred<
    | { readonly _tag: "Ready"; readonly process: SharedAcpProcess }
    | { readonly _tag: "Unshareable" }
    | { readonly _tag: "Retry" },
    EffectAcpErrors.AcpError
  >;
  process: SharedAcpProcess | undefined;
  reservedLeases: number;
  invalidated: boolean;
}

interface SharedAcpProcess {
  readonly poolKey: string;
  readonly shardId: string;
  readonly scope: Scope.Closeable;
  readonly acp: EffectAcpClient.AcpClient["Service"];
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly terminationErrorRef: Ref.Ref<Option.Option<EffectAcpErrors.AcpError>>;
  readonly stderrTailRef: Ref.Ref<string>;
  readonly stderrDrained: Deferred.Deferred<void>;
  readonly homeDirectory: string;
  readonly leases: Set<LeaseHandlers>;
  readonly leasesBySessionId: Map<string, LeaseHandlers>;
  readonly provisionalLeasesBySessionId: Map<string, LeaseHandlers>;
  readonly childLeasesBySessionId: Map<string, LeaseHandlers>;
  readonly closingSessionCounts: Map<string, number>;
  readonly leakedSessionIds: Set<string>;
  readonly mcpServersByWireId: Map<
    string,
    { readonly lease: LeaseHandlers; readonly originalServerId: string }
  >;
  readonly toolCallOwners: Map<string, LeaseHandlers>;
  readonly mcpConnections: Map<string, LeaseHandlers>;
  readonly requestOwners: Map<string, LeaseHandlers>;
  readonly outgoingRequestOwners: Map<string, LeaseHandlers>;
  readonly pendingMetadata: Array<EffectAcpSchema.SessionNotification>;
  readonly idleCloseMs: number;
  readonly retire: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly closeProcess: (options?: {
    readonly skipIdleInterrupt?: boolean;
  }) => Effect.Effect<void>;
  readonly enrichProcessExitWithStderr: (
    error: EffectAcpErrors.AcpError,
  ) => Effect.Effect<EffectAcpErrors.AcpError>;
  idleFiber: Fiber.Fiber<void, never> | undefined;
  pendingAcquires: number;
  nextLeaseTag: number;
  closed: boolean;
  authenticated: boolean;
  readonly authLock: Semaphore.Semaphore;
}

const activeSlots = new Map<string, Array<SharedProcessSlot>>();
const unshareableKeys = new Set<string>();

const clearIdleFiber = Effect.fnUntraced(function* (proc: SharedAcpProcess) {
  const fiber = proc.idleFiber;
  proc.idleFiber = undefined;
  if (fiber !== undefined) {
    yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
  }
});

function evictSlot(poolKey: string, slot: SharedProcessSlot): void {
  const bucket = activeSlots.get(poolKey);
  if (bucket === undefined) return;
  const index = bucket.indexOf(slot);
  if (index !== -1) {
    bucket.splice(index, 1);
  }
  if (bucket.length === 0) {
    activeSlots.delete(poolKey);
  }
}

/** Closes all pooled shared ACP processes whose pool key starts with `prefix` (or all if omitted). */
export const closeSharedAcpProcesses = Effect.fn("SharedAcpProcessPool.closeSharedAcpProcesses")(
  function* (prefix = "") {
    const targets: Array<SharedAcpProcess> = [];
    for (const [key, bucket] of Array.from(activeSlots.entries())) {
      if (prefix.length > 0 && !key.startsWith(prefix)) continue;
      activeSlots.delete(key);
      for (const slot of bucket) {
        // Invalidate spawning shards too so any late-arriving spawn immediately closes itself.
        slot.invalidated = true;
        Deferred.doneUnsafe(slot.ready, Exit.succeed({ _tag: "Retry" as const }));
        if (slot.process !== undefined) targets.push(slot.process);
      }
    }
    yield* Effect.forEach(targets, (proc) => proc.closeProcess(), {
      concurrency: "unbounded",
      discard: true,
    });
  },
);

const unsupportedRequest = (method: string) =>
  Effect.fail(
    new EffectAcpErrors.AcpRequestError({
      code: -32601,
      method,
      errorMessage: `No handler registered for shared ACP session request "${method}".`,
    }),
  );

const spawnSharedProcess = Effect.fn("SharedAcpProcessPool.spawnSharedProcess")(function* (
  poolKey: string,
  slot: SharedProcessSlot,
  options: AcpSessionRuntimeOptions,
): Effect.fn.Return<
  { readonly _tag: "Ready"; readonly process: SharedAcpProcess } | { readonly _tag: "Unshareable" },
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const shardId = NodeCrypto.randomUUID().slice(0, 8);
  if (options.onBeforeSharedSpawn !== undefined) {
    yield* options.onBeforeSharedSpawn(shardId).pipe(Effect.ignore);
  }
  const effectiveSpawn = options.resolveSharedSpawn
    ? options.resolveSharedSpawn(shardId)
    : options.spawn;
  const processScope = yield* Scope.make();
  let published = false;
  return yield* Effect.gen(function* () {
    const extendEnv = effectiveSpawn.extendEnv ?? effectiveSpawn.env === undefined;
    const sanitizedEnv = sanitizeSharedProcessEnv(effectiveSpawn.env);
    const spawnCommand =
      effectiveSpawn.shell === false
        ? { command: effectiveSpawn.command, args: effectiveSpawn.args, shell: false }
        : yield* resolveSpawnCommand(effectiveSpawn.command, effectiveSpawn.args, {
            ...(sanitizedEnv ? { env: sanitizedEnv } : {}),
            extendEnv,
          });
    const commandLookupEnv = extendEnv ? { ...process.env, ...sanitizedEnv } : (sanitizedEnv ?? {});
    const scopedLaunch = yield* agentScope.wrap({
      command: spawnCommand.command,
      args: spawnCommand.args,
      name: "acp",
      shared: true,
      env: commandLookupEnv,
    });
    const scopedSpawnCommand = spawnCommand.shell
      ? spawnCommand
      : { ...scopedLaunch, shell: false };
    const scopeUnit = scopedLaunch.unit;
    const stopper = createScopeStopper(agentScope, scopeUnit);
    yield* Scope.addFinalizer(processScope, stopper.stop());

    const sharedSpawnCwd = resolveSharedSpawnCwd(effectiveSpawn.cwd, options.cwd);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(scopedSpawnCommand.command, scopedSpawnCommand.args, {
          ...(sharedSpawnCwd !== undefined ? { cwd: sharedSpawnCwd } : {}),
          ...(sanitizedEnv || scopedLaunch.env
            ? { env: { ...sanitizedEnv, ...scopedLaunch.env } }
            : {}),
          extendEnv,
          shell: scopedSpawnCommand.shell,
          forceKillAfter: "5 seconds",
        }),
      )
      .pipe(
        Effect.provideService(Scope.Scope, processScope),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpSpawnError({
              command: effectiveSpawn.command,
              cause,
            }),
        ),
        Effect.onError(() => Scope.close(processScope, Exit.void)),
      );

    if (scopeUnit !== undefined) {
      yield* agentScope.hold(scopeUnit, child.pid);
      yield* child.exitCode.pipe(
        Effect.matchEffect({
          onFailure: (cause) => stopper.stop(exitSignalFromCause(cause) === "SIGKILL"),
          onSuccess: () => stopper.stop(false),
        }),
        Effect.forkIn(processScope),
      );
    }
    yield* Scope.addFinalizer(processScope, Effect.sync(stopper.beginTeardown));

    const terminationErrorRef = yield* Ref.make<Option.Option<EffectAcpErrors.AcpError>>(
      Option.none(),
    );
    const stderrTailRef = yield* Ref.make("");
    const stderrDrained = yield* Deferred.make<void>();
    const leases = new Set<LeaseHandlers>();
    const leasesBySessionId = new Map<string, LeaseHandlers>();
    const provisionalLeasesBySessionId = new Map<string, LeaseHandlers>();
    const childLeasesBySessionId = new Map<string, LeaseHandlers>();
    const closingSessionCounts = new Map<string, number>();
    const leakedSessionIds = new Set<string>();
    const mcpServersByWireId = new Map<
      string,
      { readonly lease: LeaseHandlers; readonly originalServerId: string }
    >();
    const toolCallOwners = new Map<string, LeaseHandlers>();
    const mcpConnections = new Map<string, LeaseHandlers>();
    const requestOwners = new Map<string, LeaseHandlers>();
    const outgoingRequestOwners = new Map<string, LeaseHandlers>();
    const pendingMetadata: Array<EffectAcpSchema.SessionNotification> = [];
    let shuttingDown = false;

    const enrichProcessExitWithStderr = (
      error: EffectAcpErrors.AcpError,
    ): Effect.Effect<EffectAcpErrors.AcpError> =>
      error._tag !== "AcpProcessExitedError" || (error.stderr?.trim().length ?? 0) > 0
        ? Effect.succeed(error)
        : Deferred.await(stderrDrained).pipe(
            Effect.timeout("250 millis"),
            Effect.ignore,
            Effect.andThen(Ref.get(stderrTailRef)),
            Effect.map((tail) => {
              const stderr = sanitizeAcpStderrExcerpt(tail, homeDirectory);
              return stderr.length === 0
                ? error
                : new EffectAcpErrors.AcpProcessExitedError({
                    ...(error.code !== undefined ? { code: error.code } : {}),
                    ...(error.signal !== undefined ? { signal: error.signal } : {}),
                    ...(error.pid !== undefined ? { pid: error.pid } : {}),
                    stderr,
                    ...(error.cause !== undefined ? { cause: error.cause } : {}),
                  });
            }),
          );

    const recordTermination = Effect.fn("SharedAcpProcessPool.recordTermination")(function* (
      error: EffectAcpErrors.AcpError,
    ) {
      if (shuttingDown) return;
      evictSlot(poolKey, slot);
      const enriched = yield* enrichProcessExitWithStderr(error);
      const first = yield* Ref.modify(terminationErrorRef, (current) =>
        Option.isSome(current)
          ? ([false, current] as const)
          : ([true, Option.some(enriched)] as const),
      );
      if (!first) return;
      yield* Effect.forEach(Array.from(leases), (lease) => lease.onTermination(enriched), {
        concurrency: "unbounded",
        discard: true,
      });
    });

    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Ref.update(stderrTailRef, (current) => appendAcpStderrTail(current, chunk)).pipe(
          Effect.andThen(
            Effect.forEach(
              Array.from(leases),
              (lease) =>
                lease.onStderr ? lease.onStderr(chunk.slice(-maxStderrChunkLength)) : Effect.void,
              { concurrency: "unbounded", discard: true },
            ).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  stopper.beginTeardown();
                  yield* recordTermination(error);
                  yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
                }),
              ),
            ),
          ),
        ),
      ),
      Effect.ensuring(Deferred.succeed(stderrDrained, undefined)),
      Effect.ignore,
      Effect.forkIn(processScope),
    );

    const acpContext = yield* Layer.build(
      EffectAcpClient.layerChildProcess(child, {
        ...(options.transformStdout ? { transformStdout: options.transformStdout } : {}),
        ...(options.protocolLogging?.logIncoming !== undefined
          ? { logIncoming: options.protocolLogging.logIncoming }
          : {}),
        ...(options.protocolLogging?.logOutgoing !== undefined
          ? { logOutgoing: options.protocolLogging.logOutgoing }
          : {}),
        ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
        onTermination: (error) =>
          recordTermination(error).pipe(
            Effect.ensuring(
              Scope.close(processScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid),
            ),
          ),
        onOutgoingResponseFailure: (requestId, error) => {
          const owner = requestOwners.get(requestId);
          requestOwners.delete(requestId);
          return owner?.onOutgoingResponseFailure
            ? owner.onOutgoingResponseFailure(requestId, error)
            : Effect.void;
        },
        onOutgoingResponse: (requestId) => {
          const owner = requestOwners.get(requestId);
          requestOwners.delete(requestId);
          return owner?.onOutgoingResponse ? owner.onOutgoingResponse(requestId) : Effect.void;
        },
        onUndecodableNotification: (method, payload) =>
          Effect.forEach(
            Array.from(leases),
            (lease) =>
              lease.onUndecodableNotification
                ? lease.onUndecodableNotification(method, payload)
                : Effect.void,
            { concurrency: "unbounded", discard: true },
          ),
      }),
    ).pipe(
      Effect.provideService(Scope.Scope, processScope),
      Effect.onError(() => Scope.close(processScope, Exit.void)),
    );

    const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

    const leaseForSession = (sessionId: string | undefined): LeaseHandlers | undefined =>
      sessionId === undefined
        ? undefined
        : (leasesBySessionId.get(sessionId) ??
          provisionalLeasesBySessionId.get(sessionId) ??
          childLeasesBySessionId.get(sessionId));

    const dispatchLeaseRequest = <A>(
      lease: LeaseHandlers | undefined,
      method: string,
      payload: unknown,
      context: EffectAcpProtocol.AcpRequestContext,
      invoke: (owner: LeaseHandlers) => Effect.Effect<A, EffectAcpErrors.AcpError> | undefined,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> => {
      if (lease === undefined) return unsupportedRequest(method);
      const effect = invoke(lease);
      if (effect === undefined) return unsupportedRequest(method);
      requestOwners.set(context.requestId, lease);
      return (
        lease.onIncomingRequest
          ? lease.onIncomingRequest(context.requestId, method, payload)
          : Effect.void
      ).pipe(Effect.andThen(effect));
    };

    // Demux all agent-to-client notifications strictly by sessionId (including native subagent
    // child sessions) without blocking the shared reader.
    yield* acp.handleSessionUpdate((notification) =>
      Effect.sync(() => {
        let lease = leaseForSession(notification.sessionId);
        if (lease === undefined) {
          const parentSessionId = extractParentSessionId(notification);
          if (parentSessionId !== undefined) {
            lease = leaseForSession(parentSessionId);
            if (lease !== undefined) {
              childLeasesBySessionId.set(notification.sessionId, lease);
            }
          }
        }
        if (lease === undefined) {
          if (isStartupMetadataUpdate(notification)) {
            pendingMetadata.push(notification);
            if (pendingMetadata.length > maxStartupMetadataUpdates) pendingMetadata.shift();
          }
          return;
        }
        for (const childId of collectAnnouncedChildSessionIds(notification)) {
          if (
            !leasesBySessionId.has(childId) &&
            !provisionalLeasesBySessionId.has(childId) &&
            !childLeasesBySessionId.has(childId) &&
            !closingSessionCounts.has(childId) &&
            !leakedSessionIds.has(childId)
          ) {
            childLeasesBySessionId.set(childId, lease);
          }
        }
        if (
          notification.update.sessionUpdate === "tool_call" ||
          notification.update.sessionUpdate === "tool_call_update"
        ) {
          const toolCallId = notification.update.toolCallId;
          const status = notification.update.status;
          if (typeof toolCallId === "string" && toolCallId.length > 0) {
            if (status === "completed" || status === "failed") {
              toolCallOwners.delete(toolCallId);
            } else {
              toolCallOwners.set(toolCallId, lease);
            }
          }
        }
        lease.enqueueSessionUpdate(notification);
      }),
    );

    yield* acp.handleRequestPermission((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "session/request_permission",
        request,
        context,
        (lease) => lease.requestPermission?.(request, context),
      ),
    );
    yield* acp.handleElicitation((request, context) => {
      const reqRecord = request as Record<string, unknown>;
      const meta =
        typeof reqRecord._meta === "object" && reqRecord._meta !== null
          ? (reqRecord._meta as Record<string, unknown>)
          : undefined;
      const sessionId =
        typeof reqRecord.sessionId === "string"
          ? reqRecord.sessionId
          : typeof meta?.sessionId === "string"
            ? meta.sessionId
            : undefined;
      const rawRequestId = reqRecord.requestId;
      const hasRequestId = typeof rawRequestId === "string" || typeof rawRequestId === "number";
      const requestIdentity = hasRequestId
        ? EffectAcpProtocol.acpRequestIdentity(rawRequestId)
        : undefined;
      const outgoingOwner = hasRequestId
        ? outgoingRequestOwners.get(String(rawRequestId))
        : undefined;
      const incomingOwner =
        requestIdentity !== undefined ? requestOwners.get(requestIdentity) : undefined;
      const toolCallId =
        typeof reqRecord.toolCallId === "string"
          ? reqRecord.toolCallId
          : typeof meta?.toolCallId === "string"
            ? meta.toolCallId
            : undefined;
      const resolvedLease =
        leaseForSession(sessionId) ??
        outgoingOwner ??
        incomingOwner ??
        (toolCallId !== undefined ? toolCallOwners.get(toolCallId) : undefined) ??
        (leases.size === 1 ? leases.values().next().value : undefined);
      return dispatchLeaseRequest(resolvedLease, "elicitation/create", request, context, (lease) =>
        lease.elicitation?.(request, context),
      );
    });
    yield* acp.handleElicitationComplete((notification) => {
      const lease = leaseForSession((notification as { readonly sessionId?: string }).sessionId);
      if (lease?.elicitationComplete) return lease.elicitationComplete(notification);
      return Effect.forEach(
        Array.from(leases),
        (candidate) =>
          candidate.elicitationComplete ? candidate.elicitationComplete(notification) : Effect.void,
        { concurrency: "unbounded", discard: true },
      );
    });
    yield* acp.handleReadTextFile((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "fs/read_text_file",
        request,
        context,
        (lease) => lease.readTextFile?.(request, context),
      ),
    );
    yield* acp.handleWriteTextFile((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "fs/write_text_file",
        request,
        context,
        (lease) => lease.writeTextFile?.(request, context),
      ),
    );
    yield* acp.handleCreateTerminal((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "terminal/create",
        request,
        context,
        (lease) => lease.createTerminal?.(request, context),
      ),
    );
    yield* acp.handleTerminalOutput((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "terminal/output",
        request,
        context,
        (lease) => lease.terminalOutput?.(request, context),
      ),
    );
    yield* acp.handleTerminalWaitForExit((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "terminal/wait_for_exit",
        request,
        context,
        (lease) => lease.terminalWaitForExit?.(request, context),
      ),
    );
    yield* acp.handleTerminalKill((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "terminal/kill",
        request,
        context,
        (lease) => lease.terminalKill?.(request, context),
      ),
    );
    yield* acp.handleTerminalRelease((request, context) =>
      dispatchLeaseRequest(
        leaseForSession(request.sessionId),
        "terminal/release",
        request,
        context,
        (lease) => lease.terminalRelease?.(request, context),
      ),
    );
    yield* acp.handleMcpConnect((request, context) => {
      const wireServerId = (request as { readonly serverId?: string }).serverId;
      const wireEntry =
        typeof wireServerId === "string" ? mcpServersByWireId.get(wireServerId) : undefined;
      const sessionId = (request as { readonly sessionId?: string }).sessionId;
      const targetLease = wireEntry?.lease ?? leaseForSession(sessionId);
      const forwardedRequest =
        wireEntry !== undefined
          ? ({ ...request, serverId: wireEntry.originalServerId } as typeof request)
          : request;
      return dispatchLeaseRequest(targetLease, "mcp/connect", forwardedRequest, context, (lease) =>
        lease.mcpConnect?.(forwardedRequest, context).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              const connectionId = (response as { readonly connectionId?: string }).connectionId;
              if (connectionId !== undefined) mcpConnections.set(connectionId, lease);
            }),
          ),
        ),
      );
    });
    yield* acp.handleMcpMessage((request, context) =>
      dispatchLeaseRequest(
        mcpConnections.get(request.connectionId),
        "mcp/message",
        request,
        context,
        (lease) => lease.mcpMessage?.(request, context),
      ),
    );
    yield* acp.handleMcpDisconnect((request, context) => {
      const lease = mcpConnections.get(request.connectionId);
      mcpConnections.delete(request.connectionId);
      return dispatchLeaseRequest(lease, "mcp/disconnect", request, context, (owner) =>
        owner.mcpDisconnect?.(request, context),
      );
    });
    yield* acp.handleMcpNotification((notification) => {
      const lease = mcpConnections.get(notification.connectionId);
      return lease?.mcpNotification ? lease.mcpNotification(notification) : Effect.void;
    });
    yield* acp.handleUnknownExtRequest((method, payload, context) => {
      const sessionId =
        typeof payload === "object" && payload !== null && "sessionId" in payload
          ? String((payload as { readonly sessionId: unknown }).sessionId)
          : undefined;
      return dispatchLeaseRequest(leaseForSession(sessionId), method, payload, context, (lease) => {
        const handler = lease.extRequest.get(method);
        if (handler) return handler(payload, context);
        return lease.unknownExtRequest?.(method, payload, context);
      });
    });
    yield* acp.handleUnknownExtNotification((method, payload) => {
      const sessionId =
        typeof payload === "object" && payload !== null && "sessionId" in payload
          ? String((payload as { readonly sessionId: unknown }).sessionId)
          : undefined;
      const lease = leaseForSession(sessionId);
      const handler = lease?.extNotification.get(method);
      if (handler) return handler(payload);
      if (lease?.unknownExtNotification) return lease.unknownExtNotification(method, payload);
      return Effect.void;
    });

    const initializeClientCapabilities = {
      fs: {
        readTextFile: false,
        writeTextFile: false,
        ...options.clientCapabilities?.fs,
      },
      terminal: options.clientCapabilities?.terminal ?? false,
      session: { ...options.clientCapabilities?.session, notices: {}, compaction: {} },
      ...(options.clientCapabilities?.plan ? { plan: options.clientCapabilities.plan } : {}),
      ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
      ...(options.clientCapabilities?.elicitation
        ? { elicitation: options.clientCapabilities.elicitation }
        : {}),
      ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
    } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

    const initializePayload = {
      protocolVersion: 2,
      clientCapabilities: initializeClientCapabilities,
      clientInfo: options.clientInfo,
    } satisfies EffectAcpSchema.InitializeRequest;

    const initializeResult = yield* acp.agent.initialize(initializePayload).pipe(
      Effect.timeoutOrElse({
        duration: startupRequestTimeout,
        orElse: () =>
          Effect.fail(
            new EffectAcpErrors.AcpTransportError({
              operation: "call-rpc",
              method: "initialize",
              detail: "initialize timed out waiting for RPC response",
              cause: undefined,
            }),
          ),
      }),
      Effect.catch((error) => enrichProcessExitWithStderr(error).pipe(Effect.flatMap(Effect.fail))),
      Effect.onError(() => Scope.close(processScope, Exit.void)),
    );

    // Only share ACP agents that explicitly advertise session/close so released sessions free memory.
    if (initializeResult.agentCapabilities?.sessionCapabilities?.close == null) {
      unshareableKeys.add(poolKey);
      evictSlot(poolKey, slot);
      yield* Scope.close(processScope, Exit.void);
      return { _tag: "Unshareable" } as const;
    }

    const authLock = yield* Semaphore.make(1);
    const closeProcess = (closeOptions?: { readonly skipIdleInterrupt?: boolean }) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (sharedProcess.closed) return;
          sharedProcess.closed = true;
          shuttingDown = true;
          const idle = sharedProcess.idleFiber;
          sharedProcess.idleFiber = undefined;
          evictSlot(poolKey, slot);
          if (!closeOptions?.skipIdleInterrupt && idle !== undefined) {
            yield* Fiber.interrupt(idle).pipe(Effect.ignore);
          }
          yield* Scope.close(processScope, Exit.void);
        }),
      );

    const retire = Effect.fn("SharedAcpProcessPool.retire")(function* (
      error: EffectAcpErrors.AcpError,
    ) {
      yield* clearIdleFiber(sharedProcess);
      stopper.beginTeardown();
      yield* recordTermination(error);
      yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
      yield* closeProcess();
    });

    const sharedProcess: SharedAcpProcess = {
      poolKey,
      shardId,
      scope: processScope,
      acp,
      initializeResult,
      terminationErrorRef,
      stderrTailRef,
      stderrDrained,
      homeDirectory,
      leases,
      leasesBySessionId,
      provisionalLeasesBySessionId,
      childLeasesBySessionId,
      closingSessionCounts,
      leakedSessionIds,
      mcpServersByWireId,
      toolCallOwners,
      mcpConnections,
      requestOwners,
      outgoingRequestOwners,
      pendingMetadata,
      idleCloseMs: options.sharedProcessIdleMs ?? DEFAULT_SHARED_IDLE_CLOSE_MS,
      retire,
      closeProcess,
      enrichProcessExitWithStderr,
      idleFiber: undefined,
      pendingAcquires: 0,
      nextLeaseTag: 1,
      closed: false,
      authenticated: false,
      authLock,
    };
    slot.process = sharedProcess;
    published = true;
    return { _tag: "Ready", process: sharedProcess } as const;
  }).pipe(Effect.onExit(() => (published ? Effect.void : Scope.close(processScope, Exit.void))));
});

/**
 * Acquires a virtual per-session `AcpSessionRuntime` lease backed by a shared ACP child process.
 * Returns `Option.none()` when the agent does not support `session/close` and must run dedicated.
 */
export const acquireSharedRuntime = Effect.fn("SharedAcpProcessPool.acquireSharedRuntime")(
  function* (
    options: AcpSessionRuntimeOptions & { readonly sharedProcessPoolKey: string },
  ): Effect.fn.Return<
    Option.Option<AcpSessionRuntime["Service"]>,
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > {
    const hasPerSessionMcpTransport =
      (options.httpMcpServers?.length ?? 0) > 0 ||
      (options.acpMcpServers?.length ?? 0) > 0 ||
      (options.mcpServers?.length ?? 0) > 0;
    // If a session relies solely on process-env terminal MCP fallback (no per-session MCP server
    // list delivered via session/new), keep it dedicated so stripping per-session env cannot drop
    // its only T3 MCP channel.
    if (options.spawn.env?.T3_ACP_MCP_NODE && !hasPerSessionMcpTransport) {
      return Option.none();
    }
    const extendEnv = options.spawn.extendEnv ?? options.spawn.env === undefined;
    const sanitizedEnv = sanitizeSharedProcessEnv(options.spawn.env);
    const poolKey = computePoolKey(
      options.sharedProcessPoolKey,
      options.spawn.command,
      options.spawn.args,
      resolveSharedSpawnCwd(options.spawn.cwd, options.cwd),
      sanitizedEnv,
      extendEnv,
      options,
    );
    if (unshareableKeys.has(poolKey)) {
      return Option.none();
    }
    const maxSessions = parseMaxSessionsPerProcess(
      options.sharedProcessMaxSessions,
      yield* HostProcess.Environment,
    );
    const parentScope = yield* Scope.Scope;

    let acquiredLease:
      | {
          readonly process: SharedAcpProcess;
          readonly slot: SharedProcessSlot;
          readonly leaseScope: Scope.Closeable;
          readonly releasePendingAcquire: () => void;
          readonly releaseSlotReservation: () => void;
        }
      | undefined;
    while (acquiredLease === undefined) {
      const acquired = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const bindLeaseScope = Effect.fn("SharedAcpProcessPool.bindLeaseScope")(function* (
            slot: SharedProcessSlot,
            process: SharedAcpProcess,
          ) {
            yield* clearIdleFiber(process);
            process.pendingAcquires++;
            let leaseRegistered = false;
            let slotReservationReleased = false;
            const scheduleIdleIfEmpty = Effect.gen(function* () {
              if (
                process.leases.size === 0 &&
                process.pendingAcquires === 0 &&
                slot.reservedLeases === 0 &&
                !process.closed
              ) {
                yield* clearIdleFiber(process);
                if (slot.invalidated) {
                  yield* process.closeProcess();
                  return;
                }
                process.idleFiber = yield* Effect.sleep(Duration.millis(process.idleCloseMs)).pipe(
                  Effect.andThen(
                    Effect.suspend(() => {
                      process.idleFiber = undefined;
                      return process.leases.size === 0 &&
                        process.pendingAcquires === 0 &&
                        slot.reservedLeases === 0 &&
                        !process.closed
                        ? process.closeProcess({ skipIdleInterrupt: true })
                        : Effect.void;
                    }),
                  ),
                  Effect.ignore,
                  Effect.forkDetach,
                );
              }
            });
            const releasePendingAcquire = () => {
              if (leaseRegistered) return;
              leaseRegistered = true;
              process.pendingAcquires = Math.max(0, process.pendingAcquires - 1);
            };
            const releaseSlotReservation = () => {
              if (slotReservationReleased) return;
              slotReservationReleased = true;
              slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
            };
            // Fork leaseScope and attach the guaranteed counter/idle finalizer INSIDE the
            // uninterruptible mask so interruption can never strand pendingAcquires or reservedLeases.
            const leaseScope = yield* Scope.fork(parentScope).pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  releasePendingAcquire();
                  releaseSlotReservation();
                }).pipe(Effect.andThen(scheduleIdleIfEmpty)),
              ),
            );
            yield* Scope.addFinalizer(
              leaseScope,
              Effect.sync(() => {
                releasePendingAcquire();
                releaseSlotReservation();
              }).pipe(Effect.andThen(scheduleIdleIfEmpty)),
            );
            return {
              _tag: "Ready" as const,
              process,
              slot,
              leaseScope,
              releasePendingAcquire,
              releaseSlotReservation,
            };
          });

          let bucket = activeSlots.get(poolKey);
          if (bucket === undefined) {
            bucket = [];
            activeSlots.set(poolKey, bucket);
          }
          // Prune closed, invalidated, or terminated slots before picking a shard with available capacity.
          for (let i = bucket.length - 1; i >= 0; i--) {
            const candidate = bucket[i]!;
            if (
              candidate.invalidated ||
              (candidate.process !== undefined &&
                (candidate.process.closed ||
                  Option.isSome(yield* Ref.get(candidate.process.terminationErrorRef))))
            ) {
              bucket.splice(i, 1);
            }
          }
          // Prefer a ready slot with the lowest load below maxSessions; otherwise join an in-flight
          // spawning slot with capacity so concurrent starts pack cleanly into ceil(N / maxSessions).
          let slot: SharedProcessSlot | undefined;
          for (const candidate of bucket) {
            if (candidate.reservedLeases >= maxSessions) continue;
            if (slot === undefined) {
              slot = candidate;
              continue;
            }
            const candidateReady = candidate.process !== undefined;
            const slotReady = slot.process !== undefined;
            if (
              (candidateReady && !slotReady) ||
              (candidateReady === slotReady && candidate.reservedLeases < slot.reservedLeases)
            ) {
              slot = candidate;
            }
          }
          let isCreator = false;
          if (slot === undefined) {
            slot = {
              poolKey,
              ready: Deferred.makeUnsafe(),
              process: undefined,
              reservedLeases: 1,
              invalidated: false,
            };
            bucket.push(slot);
            isCreator = true;
          } else {
            slot.reservedLeases++;
          }
          if (isCreator) {
            const outcome = yield* Effect.exit(restore(spawnSharedProcess(poolKey, slot, options)));
            if (Exit.isFailure(outcome)) {
              slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
              evictSlot(poolKey, slot);
              if (Cause.hasInterruptsOnly(outcome.cause)) {
                Deferred.doneUnsafe(slot.ready, Exit.succeed({ _tag: "Retry" as const }));
              } else {
                Deferred.doneUnsafe(slot.ready, outcome);
              }
              return yield* Effect.failCause(outcome.cause);
            }
            if (outcome.value._tag === "Unshareable") {
              slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
              evictSlot(poolKey, slot);
              Deferred.doneUnsafe(slot.ready, outcome);
              return { _tag: "Unshareable" as const };
            }
            if (slot.invalidated || outcome.value.process.closed) {
              slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
              evictSlot(poolKey, slot);
              yield* outcome.value.process.closeProcess();
              Deferred.doneUnsafe(slot.ready, Exit.succeed({ _tag: "Retry" as const }));
              return { _tag: "Retry" as const };
            }
            Deferred.doneUnsafe(slot.ready, outcome);
            return yield* bindLeaseScope(slot, outcome.value.process);
          }
          const awaitedExit = yield* Effect.exit(restore(Deferred.await(slot.ready)));
          if (Exit.isFailure(awaitedExit)) {
            slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
            return yield* Effect.failCause(awaitedExit.cause);
          }
          const awaited = awaitedExit.value;
          if (awaited._tag === "Retry") {
            slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
            return { _tag: "Retry" as const };
          }
          if (awaited._tag === "Unshareable") {
            slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
            return { _tag: "Unshareable" as const };
          }
          if (
            slot.invalidated ||
            awaited.process.closed ||
            Option.isSome(yield* Ref.get(awaited.process.terminationErrorRef))
          ) {
            slot.reservedLeases = Math.max(0, slot.reservedLeases - 1);
            evictSlot(poolKey, slot);
            return { _tag: "Retry" as const };
          }
          return yield* bindLeaseScope(slot, awaited.process);
        }),
      );
      if (acquired._tag === "Unshareable") {
        return Option.none();
      }
      if (acquired._tag === "Ready") {
        acquiredLease = acquired;
      }
    }

    const {
      process: shared,
      slot: ownedSlot,
      leaseScope,
      releasePendingAcquire,
      releaseSlotReservation,
    } = acquiredLease;
    options.onSharedProcessShard?.(shared.shardId);
    const leaseMcpPrefix = `l${shared.nextLeaseTag++}:`;
    const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
    const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
    const configOptionsRef = yield* SubscriptionRef.make(sessionConfigOptionsFromSetup(undefined));
    const startStateRef = yield* Ref.make<
      | { readonly _tag: "NotStarted" }
      | {
          readonly _tag: "Starting";
          readonly deferred: Deferred.Deferred<
            AcpSessionRuntimeStartResult,
            EffectAcpErrors.AcpError
          >;
        }
      | { readonly _tag: "Started"; readonly result: AcpSessionRuntimeStartResult }
    >({ _tag: "NotStarted" });
    const startupMetadataRef = yield* Ref.make<ReadonlyArray<EffectAcpSchema.SessionNotification>>(
      [],
    );
    const notificationSemaphore = yield* Semaphore.make(1);
    const leaseTerminationRef = yield* Ref.make<Option.Option<EffectAcpErrors.AcpError>>(
      Option.none(),
    );
    const stoppingRef = yield* Ref.make(false);
    const leaseClosed = yield* Deferred.make<void>();
    const promptSerializationSemaphore = yield* Semaphore.make(1);
    const sessionLoadSemaphore = yield* Semaphore.make(1);
    const promptDispatchSemaphore = yield* Semaphore.make(1);
    const inFlightPromptsRef = yield* Ref.make<ReadonlySet<AcpActivePrompt>>(new Set());
    const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());
    const configOptionUpdates = yield* Ref.make(0);
    let ownedSessionId: string | undefined;
    let provisionalSessionId: string | undefined;
    let activatedProvisionalSessionId: string | undefined;

    const removeInFlightPrompt = (prompt: AcpActivePrompt) =>
      Ref.update(inFlightPromptsRef, (current) => {
        if (!current.has(prompt)) return current;
        const next = new Set(current);
        next.delete(prompt);
        return next;
      });

    const processSessionUpdate = (notification: EffectAcpSchema.SessionNotification) =>
      (notification.update.sessionUpdate === "config_option_update"
        ? Ref.update(configOptionUpdates, (count) => count + 1)
        : Effect.void
      ).pipe(
        Effect.andThen(
          handleSessionUpdateMetadata({
            queue: eventQueue,
            modeStateRef,
            configOptionsRef,
            update: notification.update,
          }),
        ),
      );

    const recordLeaseTermination = Effect.fnUntraced(function* (error: EffectAcpErrors.AcpError) {
      if (yield* Ref.get(stoppingRef)) return;
      const first = yield* Ref.modify(leaseTerminationRef, (current) =>
        Option.isSome(current)
          ? ([false, current] as const)
          : ([true, Option.some(error)] as const),
      );
      if (!first) return;
      yield* Queue.offer(eventQueue, { _tag: "ConnectionTerminated", error });
      yield* options.onTermination?.(error) ?? Effect.void;
    });

    const leaseRunFork = Effect.runForkWith(yield* Effect.context<never>());
    const sessionUpdateQueue = yield* Queue.unbounded<
      | { readonly _tag: "Update"; readonly notification: EffectAcpSchema.SessionNotification }
      | {
          readonly _tag: "Barrier";
          readonly done: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
        }
    >();
    const pendingBarriers = new Set<Deferred.Deferred<void, EffectAcpErrors.AcpError>>();
    let queuedUpdates = 0;
    let workerFailure: EffectAcpErrors.AcpError | undefined;
    const currentWorkerFailure = () => workerFailure;

    const failLeaseWorker = Effect.fn("SharedAcpProcessPool.failLeaseWorker")(function* (
      error: EffectAcpErrors.AcpError,
    ) {
      if (workerFailure !== undefined) return;
      workerFailure = error;
      for (const barrier of pendingBarriers) {
        Deferred.doneUnsafe(barrier, Exit.fail(error));
      }
      pendingBarriers.clear();
      yield* recordLeaseTermination(error);
      yield* Scope.close(leaseScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid);
    });

    const leaseHandlers: LeaseHandlers = {
      sessionUpdate: [],
      enqueueSessionUpdate: (notification) => {
        if (workerFailure !== undefined) return;
        if (queuedUpdates >= maxLeaseSessionUpdateQueueSize) {
          const overflowError = new EffectAcpErrors.AcpTransportError({
            detail: `Shared ACP session update queue exceeded ${maxLeaseSessionUpdateQueueSize} pending updates.`,
            cause: undefined,
          });
          workerFailure = overflowError;
          for (const barrier of pendingBarriers) {
            Deferred.doneUnsafe(barrier, Exit.fail(overflowError));
          }
          pendingBarriers.clear();
          leaseRunFork(
            recordLeaseTermination(overflowError).pipe(
              Effect.andThen(Scope.close(leaseScope, Exit.fail(overflowError))),
              Effect.ignore,
            ),
          );
          return;
        }
        queuedUpdates++;
        Queue.offerUnsafe(sessionUpdateQueue, { _tag: "Update", notification });
      },
      extRequest: new Map(),
      extNotification: new Map(),
      ...(options.onIncomingRequest ? { onIncomingRequest: options.onIncomingRequest } : {}),
      ...(options.onOutgoingResponse ? { onOutgoingResponse: options.onOutgoingResponse } : {}),
      ...(options.onOutgoingResponseFailure
        ? { onOutgoingResponseFailure: options.onOutgoingResponseFailure }
        : {}),
      ...(options.onUndecodableNotification
        ? { onUndecodableNotification: options.onUndecodableNotification }
        : {}),
      onTermination: recordLeaseTermination,
      ...(options.onStderr ? { onStderr: options.onStderr } : {}),
      ...(options.transformSessionUpdate
        ? { transformSessionUpdate: options.transformSessionUpdate }
        : {}),
    };

    const internalSessionUpdateHandler: SessionUpdateHandler = (notification) =>
      notificationSemaphore.withPermit(
        Effect.gen(function* () {
          if (Option.isSome(yield* Ref.get(leaseTerminationRef))) return;
          const gate = yield* Ref.get(sessionLoadGateRef);
          const loadingThisSession =
            Option.isSome(gate) && notification.sessionId === gate.value.sessionId;
          if (loadingThisSession) {
            const lastActivityAtNanos = yield* Clock.monotonicTimeNanos;
            yield* Ref.update(sessionLoadGateRef, (current) =>
              Option.isSome(current) && current.value.sessionId === notification.sessionId
                ? Option.some({ ...current.value, lastActivityAtNanos })
                : current,
            );
          }
          if (sessionUpdateIsReplay(notification)) return;
          const startState = yield* Ref.get(startStateRef);
          if (startState._tag === "Starting") {
            if (isStartupMetadataUpdate(notification)) {
              yield* Ref.update(startupMetadataRef, (current) =>
                [
                  ...current.filter(
                    (previous) =>
                      previous.sessionId !== notification.sessionId ||
                      previous.update.sessionUpdate !== notification.update.sessionUpdate,
                  ),
                  notification,
                ].slice(-maxStartupMetadataUpdates),
              );
            }
            return;
          }
          if (loadingThisSession) {
            if (notification.update.sessionUpdate === "config_option_update") {
              const candidateConfigOptions = notification.update.configOptions;
              yield* Ref.update(sessionLoadGateRef, (current) =>
                Option.isSome(current)
                  ? Option.some({ ...current.value, candidateConfigOptions })
                  : current,
              );
            }
            return;
          }
          if (
            startState._tag !== "Started" ||
            notification.sessionId !== startState.result.sessionId
          ) {
            return;
          }
          yield* processSessionUpdate(notification);
        }),
      );
    leaseHandlers.sessionUpdate.push(internalSessionUpdateHandler);
    yield* Effect.gen(function* () {
      while (workerFailure === undefined) {
        const entry = yield* Queue.take(sessionUpdateQueue);
        if (entry._tag === "Barrier") {
          pendingBarriers.delete(entry.done);
          yield* Deferred.succeed(entry.done, undefined);
          continue;
        }
        queuedUpdates = Math.max(0, queuedUpdates - 1);
        const stepOutcome = yield* Effect.exit(
          Effect.gen(function* () {
            const transformed = leaseHandlers.transformSessionUpdate
              ? leaseHandlers.transformSessionUpdate(entry.notification)
              : entry.notification;
            for (const handler of leaseHandlers.sessionUpdate) {
              yield* handler(transformed);
            }
          }),
        );
        if (Exit.isFailure(stepOutcome)) {
          if (Cause.hasInterruptsOnly(stepOutcome.cause) && (yield* Ref.get(stoppingRef))) {
            return;
          }
          const handlerError = new EffectAcpErrors.AcpTransportError({
            detail: "Shared ACP session update handler failed.",
            cause: Cause.pretty(stepOutcome.cause),
          });
          yield* failLeaseWorker(handlerError);
          return;
        }
      }
    }).pipe(Effect.forkIn(leaseScope, { startImmediately: true }));
    shared.leases.add(leaseHandlers);
    releasePendingAcquire();

    const drainSessionUpdates: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.gen(
      function* () {
        const failedBefore = currentWorkerFailure();
        if (failedBefore !== undefined) return yield* failedBefore;
        if (yield* Ref.get(stoppingRef)) return;
        const done = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
        pendingBarriers.add(done);
        Queue.offerUnsafe(sessionUpdateQueue, { _tag: "Barrier", done });
        yield* Effect.raceFirst(Deferred.await(done), Deferred.await(leaseClosed));
        pendingBarriers.delete(done);
        const failedAfter = currentWorkerFailure();
        if (failedAfter !== undefined) return yield* failedAfter;
      },
    );

    const isOwnedByOtherLease = (sessionId: string): boolean => {
      const existingOwner =
        shared.leasesBySessionId.get(sessionId) ??
        shared.provisionalLeasesBySessionId.get(sessionId) ??
        shared.childLeasesBySessionId.get(sessionId);
      return existingOwner !== undefined && existingOwner !== leaseHandlers;
    };

    const isSessionClosingOrLeaked = (sessionId: string): boolean =>
      (shared.closingSessionCounts.get(sessionId) ?? 0) > 0 ||
      shared.leakedSessionIds.has(sessionId);

    const ensureSessionNotOwnedByOtherLease = (sessionId: string) => {
      if (isOwnedByOtherLease(sessionId) || isSessionClosingOrLeaked(sessionId)) {
        return Effect.fail(
          new EffectAcpErrors.AcpTransportError({
            detail: isSessionClosingOrLeaked(sessionId)
              ? `Shared ACP session "${sessionId}" is currently closing or unavailable.`
              : `Shared ACP session "${sessionId}" is already owned by another active lease.`,
            cause: undefined,
          }),
        );
      }
      return Effect.void;
    };

    const addProvisionalSession = (nextSessionId: string) => {
      if (
        provisionalSessionId !== undefined &&
        provisionalSessionId !== nextSessionId &&
        shared.provisionalLeasesBySessionId.get(provisionalSessionId) === leaseHandlers
      ) {
        shared.provisionalLeasesBySessionId.delete(provisionalSessionId);
      }
      provisionalSessionId = nextSessionId;
      // Never overwrite a committed, provisional, child, or closing/leaked session belonging to another lease.
      if (!isOwnedByOtherLease(nextSessionId) && !isSessionClosingOrLeaked(nextSessionId)) {
        shared.provisionalLeasesBySessionId.set(nextSessionId, leaseHandlers);
      }
    };

    const claimProvisionalSession = (
      nextSessionId: string,
    ): Effect.Effect<void, EffectAcpErrors.AcpError> =>
      Effect.suspend(() => {
        if (isOwnedByOtherLease(nextSessionId) || isSessionClosingOrLeaked(nextSessionId)) {
          return Effect.fail(
            new EffectAcpErrors.AcpTransportError({
              detail: isSessionClosingOrLeaked(nextSessionId)
                ? `Shared ACP session "${nextSessionId}" is currently closing or unavailable.`
                : `Shared ACP session "${nextSessionId}" is already owned by another active lease.`,
              cause: undefined,
            }),
          );
        }
        addProvisionalSession(nextSessionId);
        return Effect.void;
      });

    const clearProvisionalSession = (sessionId: string) => {
      if (provisionalSessionId === sessionId) {
        provisionalSessionId = undefined;
      }
      if (shared.provisionalLeasesBySessionId.get(sessionId) === leaseHandlers) {
        shared.provisionalLeasesBySessionId.delete(sessionId);
      }
    };

    const quarantineSharedSlot = Effect.fn("SharedAcpProcessPool.quarantineSharedSlot")(
      function* () {
        ownedSlot.invalidated = true;
        evictSlot(poolKey, ownedSlot);
        if (shared.leases.size === 0 && shared.pendingAcquires === 0) {
          yield* shared.closeProcess();
        }
      },
    );

    const closeSessionSafely = (
      sessionId: string,
      closeOptions?: { readonly alreadyCounted?: boolean },
    ): Effect.Effect<boolean> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (closeOptions?.alreadyCounted !== true) {
            shared.closingSessionCounts.set(
              sessionId,
              (shared.closingSessionCounts.get(sessionId) ?? 0) + 1,
            );
          }
          const closeExit = yield* shared.acp.agent
            .closeSession({ sessionId })
            .pipe(Effect.timeoutOption(closeSessionTimeout), Effect.exit);
          const remaining = (shared.closingSessionCounts.get(sessionId) ?? 1) - 1;
          if (remaining <= 0) {
            shared.closingSessionCounts.delete(sessionId);
          } else {
            shared.closingSessionCounts.set(sessionId, remaining);
          }
          if (Exit.isFailure(closeExit) || Option.isNone(closeExit.value)) {
            // Permanently mark leaked sessions on this quarantined shard so even a concurrent
            // successful close or lease finalizer cannot clear the block.
            shared.leakedSessionIds.add(sessionId);
            return false;
          }
          return !shared.leakedSessionIds.has(sessionId);
        }),
      );

    const closeUncommittedProvisionalSession = (sessionId: string) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (activatedProvisionalSessionId === sessionId) {
            if (
              !shared.closed &&
              Option.isNone(yield* Ref.get(shared.terminationErrorRef)) &&
              !isOwnedByOtherLease(sessionId) &&
              !isSessionClosingOrLeaked(sessionId) &&
              shared.leasesBySessionId.get(sessionId) === undefined
            ) {
              if (!(yield* closeSessionSafely(sessionId))) {
                // Quarantine the shard so no new leases join a process with a leaked session.
                yield* quarantineSharedSlot();
              }
            }
            if (activatedProvisionalSessionId === sessionId) {
              activatedProvisionalSessionId = undefined;
            }
          }
          clearProvisionalSession(sessionId);
        }),
      );

    const commitSessionId = (nextSessionId: string): string | undefined => {
      const previousSessionId = ownedSessionId;
      if (
        provisionalSessionId !== undefined &&
        shared.provisionalLeasesBySessionId.get(provisionalSessionId) === leaseHandlers
      ) {
        shared.provisionalLeasesBySessionId.delete(provisionalSessionId);
      }
      if (shared.provisionalLeasesBySessionId.get(nextSessionId) === leaseHandlers) {
        shared.provisionalLeasesBySessionId.delete(nextSessionId);
      }
      provisionalSessionId = undefined;
      if (activatedProvisionalSessionId === nextSessionId) {
        activatedProvisionalSessionId = undefined;
      }
      if (
        previousSessionId !== undefined &&
        previousSessionId !== nextSessionId &&
        shared.leasesBySessionId.get(previousSessionId) === leaseHandlers
      ) {
        shared.leasesBySessionId.delete(previousSessionId);
      }
      ownedSessionId = nextSessionId;
      shared.leasesBySessionId.set(nextSessionId, leaseHandlers);
      return previousSessionId;
    };

    yield* Scope.addFinalizer(
      leaseScope,
      Effect.gen(function* () {
        yield* Ref.set(stoppingRef, true);
        yield* Deferred.succeed(leaseClosed, undefined);
        for (const barrier of pendingBarriers) {
          Deferred.doneUnsafe(
            barrier,
            workerFailure !== undefined ? Exit.fail(workerFailure) : Exit.void,
          );
        }
        pendingBarriers.clear();
        const sessionToClose = ownedSessionId;
        const provisionalToClear = provisionalSessionId;
        const uncommittedToClose = activatedProvisionalSessionId;
        ownedSessionId = undefined;
        provisionalSessionId = undefined;
        activatedProvisionalSessionId = undefined;
        const stillOwnsSession =
          sessionToClose !== undefined &&
          shared.leasesBySessionId.get(sessionToClose) === leaseHandlers;
        let closeLeaked = false;
        if (
          stillOwnsSession &&
          !shared.closed &&
          Option.isNone(yield* Ref.get(shared.terminationErrorRef))
        ) {
          const activePrompts = Array.from(yield* Ref.get(inFlightPromptsRef));
          if (activePrompts.length > 0) {
            yield* shared.acp.agent
              .cancel({ sessionId: sessionToClose })
              .pipe(Effect.timeoutOption(Duration.seconds(1)), Effect.ignore);
            yield* Effect.forEach(activePrompts, (prompt) => Fiber.interrupt(prompt.fiber), {
              concurrency: "unbounded",
              discard: true,
            }).pipe(Effect.ignore);
          }
          if (!(yield* closeSessionSafely(sessionToClose))) {
            closeLeaked = true;
          }
        }
        if (
          uncommittedToClose !== undefined &&
          uncommittedToClose !== sessionToClose &&
          !shared.closed &&
          Option.isNone(yield* Ref.get(shared.terminationErrorRef)) &&
          !isOwnedByOtherLease(uncommittedToClose) &&
          !isSessionClosingOrLeaked(uncommittedToClose) &&
          shared.leasesBySessionId.get(uncommittedToClose) === undefined
        ) {
          if (!(yield* closeSessionSafely(uncommittedToClose))) {
            closeLeaked = true;
          }
        }
        for (const [sid, owner] of shared.leasesBySessionId) {
          if (owner === leaseHandlers) shared.leasesBySessionId.delete(sid);
        }
        if (
          provisionalToClear !== undefined &&
          shared.provisionalLeasesBySessionId.get(provisionalToClear) === leaseHandlers
        ) {
          shared.provisionalLeasesBySessionId.delete(provisionalToClear);
        }
        for (const [childId, owner] of shared.childLeasesBySessionId) {
          if (owner === leaseHandlers) shared.childLeasesBySessionId.delete(childId);
        }
        for (const [wireServerId, entry] of shared.mcpServersByWireId) {
          if (entry.lease === leaseHandlers) shared.mcpServersByWireId.delete(wireServerId);
        }
        for (const [toolCallId, owner] of shared.toolCallOwners) {
          if (owner === leaseHandlers) shared.toolCallOwners.delete(toolCallId);
        }
        for (const [connId, owner] of shared.mcpConnections) {
          if (owner === leaseHandlers) shared.mcpConnections.delete(connId);
        }
        for (const [reqId, owner] of shared.requestOwners) {
          if (owner === leaseHandlers) shared.requestOwners.delete(reqId);
        }
        for (const [reqId, owner] of shared.outgoingRequestOwners) {
          if (owner === leaseHandlers) shared.outgoingRequestOwners.delete(reqId);
        }
        shared.leases.delete(leaseHandlers);
        releaseSlotReservation();
        if (closeLeaked) {
          // Quarantine a shared process that failed to close a session so no new leases join it.
          yield* quarantineSharedSlot();
        }
      }),
    );

    const ensureConnected = Effect.gen(function* () {
      const sharedErr = yield* Ref.get(shared.terminationErrorRef);
      if (Option.isSome(sharedErr)) return yield* sharedErr.value;
      const leaseErr = yield* Ref.get(leaseTerminationRef);
      if (Option.isSome(leaseErr)) return yield* leaseErr.value;
      if (shared.closed || (yield* Ref.get(stoppingRef))) {
        return yield* new EffectAcpErrors.AcpTransportError({
          detail: "The ACP session runtime is closed.",
          cause: undefined,
        });
      }
    });

    const logRequest = (event: AcpSessionRequestLogEvent) =>
      options.requestLogger ? options.requestLogger(event) : Effect.void;

    const withStartupTimeout = <A>(
      method: string,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: startupRequestTimeout,
          orElse: () =>
            Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                operation: "call-rpc",
                method,
                detail: `${method} timed out waiting for RPC response`,
                cause: undefined,
              }),
            ),
        }),
      );

    const trackOutgoingRequest = <A>(
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      Effect.suspend(() => {
        const trackedKeys: Array<string> = [];
        return effect.pipe(
          Effect.provideService(EffectAcpProtocol.AcpOutgoingRequestId, (requestId) => {
            const key = String(requestId);
            trackedKeys.push(key);
            shared.outgoingRequestOwners.set(key, leaseHandlers);
          }),
          Effect.ensuring(
            Effect.sync(() => {
              for (const key of trackedKeys) {
                if (shared.outgoingRequestOwners.get(key) === leaseHandlers) {
                  shared.outgoingRequestOwners.delete(key);
                }
              }
            }),
          ),
        );
      });

    const runLoggedRequest = <A>(
      method: string,
      payload: unknown,
      effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
    ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
      logRequest({ method, payload, status: "started" }).pipe(
        Effect.flatMap(() =>
          trackOutgoingRequest(effect).pipe(
            Effect.catchCauseIf(Cause.hasInterruptsOnly, (cause) =>
              Ref.get(shared.terminationErrorRef).pipe(
                Effect.flatMap(
                  Option.match({ onNone: () => Effect.failCause(cause), onSome: Effect.fail }),
                ),
              ),
            ),
            Effect.catch((error) =>
              shared.enrichProcessExitWithStderr(error).pipe(Effect.flatMap(Effect.fail)),
            ),
            Effect.tap((result) => logRequest({ method, payload, status: "succeeded", result })),
            Effect.onError((cause) => logRequest({ method, payload, status: "failed", cause })),
          ),
        ),
      );

    const initialize = Effect.gen(function* () {
      yield* ensureConnected;
      yield* options.onInitialized?.(shared.initializeResult) ?? Effect.void;
      return shared.initializeResult;
    });

    const getStartedState = Effect.gen(function* () {
      yield* ensureConnected;
      const state = yield* Ref.get(startStateRef);
      if (state._tag === "Started") return state.result;
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP session runtime has not been started",
        cause: "ACP session runtime has not been started",
      });
    });

    const sessionMcpServers = (
      initializeResult: EffectAcpSchema.InitializeResponse,
      activationOptions?: AcpSessionActivationOptions,
    ): ReadonlyArray<EffectAcpSchema.McpServer> => {
      const mcpCapabilities = initializeResult.agentCapabilities?.mcpCapabilities;
      const acpServers = activationOptions?.acpMcpServers ?? options.acpMcpServers ?? [];
      const httpServers = activationOptions?.httpMcpServers ?? options.httpMcpServers ?? [];
      const selected =
        mcpCapabilities?.acp === true && acpServers.length > 0
          ? acpServers
          : mcpCapabilities?.http === true && httpServers.length > 0
            ? httpServers
            : (activationOptions?.mcpServers ?? options.mcpServers ?? []);
      const filtered = acceptsHttpMcpServers(initializeResult, options.acceptsUnadvertisedHttpMcp)
        ? selected
        : selected.filter((server) => !("type" in server) || server.type !== "http");
      // Namespace ACP-transport MCP serverIds per lease so mcp/connect routes strictly to the
      // originating lease even when every session advertises the same logical serverId ("t3-code").
      return filtered.map((server) => {
        if (
          "type" in server &&
          server.type === "acp" &&
          "serverId" in server &&
          typeof server.serverId === "string"
        ) {
          const wireServerId = `${leaseMcpPrefix}${server.serverId}`;
          shared.mcpServersByWireId.set(wireServerId, {
            lease: leaseHandlers,
            originalServerId: server.serverId,
          });
          return { ...server, serverId: wireServerId };
        }
        return server;
      });
    };

    const sessionSetupFields = (initializeResult: EffectAcpSchema.InitializeResponse) => {
      const meta = options.sessionMeta?.(initializeResult);
      const additionalDirectories = [
        ...(options.additionalDirectories ?? []),
        ...(initializeResult.agentCapabilities?.sessionCapabilities?.additionalDirectories == null
          ? []
          : (options.extraRoots ?? [])),
      ];
      return {
        ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
        ...(meta == null ? {} : { _meta: meta }),
      };
    };

    const runLoadSession = (
      loadPayload: EffectAcpSchema.LoadSessionRequest,
    ): Effect.Effect<EffectAcpSchema.LoadSessionResponse, EffectAcpErrors.AcpError> =>
      sessionLoadSemaphore.withPermits(1)(
        Effect.gen(function* () {
          yield* claimProvisionalSession(loadPayload.sessionId);
          yield* Ref.set(
            sessionLoadGateRef,
            Option.some({
              sessionId: loadPayload.sessionId,
              lastActivityAtNanos: yield* Clock.monotonicTimeNanos,
            }),
          );
          yield* logRequest({ method: "session/load", payload: loadPayload, status: "started" });
          const replayWentIdle = Effect.gen(function* () {
            while (true) {
              const gate = yield* Ref.get(sessionLoadGateRef);
              if (Option.isNone(gate)) return yield* Effect.never;
              const idleUntil =
                gate.value.lastActivityAtNanos + Duration.toNanosUnsafe(startupRequestTimeout);
              const now = yield* Clock.monotonicTimeNanos;
              if (now >= idleUntil) return;
              yield* Effect.sleep(Duration.nanos(idleUntil - now));
            }
          });
          const response = yield* Effect.raceFirst(
            trackOutgoingRequest(shared.acp.agent.loadSession(loadPayload)),
            replayWentIdle.pipe(
              Effect.andThen(
                Effect.fail(
                  new EffectAcpErrors.AcpTransportError({
                    operation: "call-rpc",
                    method: "session/load",
                    detail: "session/load timed out waiting for RPC response or replay idle gap",
                    cause: undefined,
                  }),
                ),
              ),
            ),
          ).pipe(
            Effect.tap((result) =>
              logRequest({
                method: "session/load",
                payload: loadPayload,
                status: "succeeded",
                result,
              }),
            ),
            Effect.onError((cause) =>
              logRequest({ method: "session/load", payload: loadPayload, status: "failed", cause }),
            ),
          );
          activatedProvisionalSessionId = loadPayload.sessionId;
          // Wait for every replayed session/update queued during session/load to run through
          // handlers before reading replay config options or releasing the replay gate.
          yield* drainSessionUpdates;
          const gate = yield* Ref.get(sessionLoadGateRef);
          const candidateConfigOptions = Option.isSome(gate)
            ? gate.value.candidateConfigOptions
            : undefined;
          return response.configOptions == null && candidateConfigOptions !== undefined
            ? { ...response, configOptions: candidateConfigOptions }
            : response;
        }).pipe(
          Effect.onError(() => closeUncommittedProvisionalSession(loadPayload.sessionId)),
          Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none())),
        ),
      );

    const startOnce = Effect.gen(function* () {
      const initializeResult = yield* initialize;
      const configuredAuthMethodId = (
        typeof options.authMethodId === "function"
          ? options.authMethodId(initializeResult)
          : options.authMethodId
      )?.trim();

      const authenticateAfterRequired = Effect.fn("SharedAcpProcessPool.authenticateAfterRequired")(
        function* (
          authRequiredError: EffectAcpErrors.AcpError,
        ): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
          const authMethod = selectAcpAgentAuthMethod(
            initializeResult.authMethods,
            configuredAuthMethodId,
          );
          if (
            configuredAuthMethodId &&
            initializeResult.authMethods !== undefined &&
            authMethod === undefined
          ) {
            return yield* new EffectAcpErrors.AcpTransportError({
              detail: `ACP agent did not advertise configured authentication method "${configuredAuthMethodId}"`,
              cause: { configuredAuthMethodId, authMethods: initializeResult.authMethods },
            });
          }
          if (
            authMethod !== undefined &&
            authMethod.type !== undefined &&
            authMethod.type !== "agent"
          ) {
            return yield* new EffectAcpErrors.AcpTransportError({
              detail: `ACP authentication method "${authMethod.id}" requires ${authMethod.type} authentication, which cannot run inside a headless provider session`,
              cause: authMethod,
            });
          }
          const authMethodId = authMethod?.id ?? configuredAuthMethodId;
          if (!authMethodId) return yield* authRequiredError;
          yield* shared.authLock.withPermit(
            Effect.gen(function* () {
              const authenticatePayload = {
                methodId: authMethodId,
              } satisfies EffectAcpSchema.AuthenticateRequest;
              yield* runLoggedRequest(
                "authenticate",
                authenticatePayload,
                shared.acp.agent.authenticate(authenticatePayload),
              );
              shared.authenticated = true;
            }),
          );
        },
      );

      if (options.authenticateEagerly === true && !shared.authenticated) {
        yield* shared.authLock.withPermit(
          Effect.gen(function* () {
            if (shared.authenticated) return;
            const authenticatePayload = {
              methodId: configuredAuthMethodId ?? "",
            } satisfies EffectAcpSchema.AuthenticateRequest;
            yield* runLoggedRequest(
              "authenticate",
              authenticatePayload,
              shared.acp.agent.authenticate(authenticatePayload),
            );
            shared.authenticated = true;
          }),
        );
      }

      const setupSession = Effect.gen(function* () {
        let sessionId: string;
        let sessionSetupResult:
          | EffectAcpSchema.LoadSessionResponse
          | EffectAcpSchema.NewSessionResponse
          | EffectAcpSchema.ResumeSessionResponse;
        const additionalDirectories = sessionSetupFields(initializeResult);
        if (options.resumeSessionId) {
          sessionId = options.resumeSessionId;
          yield* claimProvisionalSession(sessionId);
          sessionSetupResult = yield* Effect.gen(function* () {
            if (
              initializeResult.agentCapabilities?.loadSession === true &&
              options.resumeMethod !== "resume"
            ) {
              const loadPayload = {
                sessionId,
                cwd: options.cwd,
                ...additionalDirectories,
                mcpServers: sessionMcpServers(initializeResult),
              } satisfies EffectAcpSchema.LoadSessionRequest;
              return yield* runLoadSession(loadPayload);
            }
            if (initializeResult.agentCapabilities?.sessionCapabilities?.resume != null) {
              const resumePayload = {
                sessionId,
                cwd: options.cwd,
                ...additionalDirectories,
                mcpServers: sessionMcpServers(initializeResult),
              } satisfies EffectAcpSchema.ResumeSessionRequest;
              return yield* runLoggedRequest(
                "session/resume",
                resumePayload,
                withStartupTimeout("session/resume", shared.acp.agent.resumeSession(resumePayload)),
              ).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    activatedProvisionalSessionId = sessionId;
                  }),
                ),
                Effect.tap(() => drainSessionUpdates),
              );
            }
            return yield* new EffectAcpErrors.AcpRequestError({
              code: -32601,
              method: options.resumeMethod === "resume" ? "session/resume" : "session/load",
              errorMessage: "ACP agent does not advertise session/load or session/resume support",
            });
          }).pipe(Effect.onError(() => closeUncommittedProvisionalSession(sessionId)));
          yield* ensureSessionNotOwnedByOtherLease(sessionId);
          commitSessionId(sessionId);
        } else {
          const createPayload = {
            cwd: options.cwd,
            mcpServers: sessionMcpServers(initializeResult),
            ...additionalDirectories,
          } satisfies EffectAcpSchema.NewSessionRequest;
          const created = yield* runLoggedRequest(
            "session/new",
            createPayload,
            withStartupTimeout("session/new", shared.acp.agent.createSession(createPayload)),
          );
          sessionId = created.sessionId;
          yield* ensureSessionNotOwnedByOtherLease(sessionId);
          commitSessionId(sessionId);
          sessionSetupResult = created;
        }
        return { sessionId, sessionSetupResult };
      });

      const { sessionId, sessionSetupResult } = yield* setupSession.pipe(
        Effect.catchIf(
          (error) =>
            !(!isAcpAuthenticationRequired(error) || options.authenticateOnAuthRequired === false),
          (error) => authenticateAfterRequired(error).pipe(Effect.andThen(setupSession)),
        ),
      );

      yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
      yield* SubscriptionRef.set(
        configOptionsRef,
        sessionConfigOptionsFromSetup(sessionSetupResult),
      );

      return {
        sessionId,
        initializeResult,
        sessionSetupResult,
        modelConfigId: extractModelConfigId(sessionSetupResult),
        acceptsHttpMcpServers: acceptsHttpMcpServers(
          initializeResult,
          options.acceptsUnadvertisedHttpMcp,
        ),
      } satisfies AcpSessionRuntimeStartResult;
    });

    const start = Effect.gen(function* () {
      yield* ensureConnected;
      const deferred = yield* Deferred.make<
        AcpSessionRuntimeStartResult,
        EffectAcpErrors.AcpError
      >();
      const effect = yield* Ref.modify(startStateRef, (state) => {
        switch (state._tag) {
          case "Started":
            return [Effect.succeed(state.result), state] as const;
          case "Starting":
            return [Deferred.await(state.deferred), state] as const;
          case "NotStarted":
            return [
              startOnce.pipe(
                Effect.tap((result) =>
                  notificationSemaphore.withPermit(
                    Effect.gen(function* () {
                      const err = yield* Ref.get(shared.terminationErrorRef);
                      if (Option.isSome(err)) return yield* err.value;
                      yield* Ref.set(startStateRef, { _tag: "Started", result });
                      // Drain buffered startup metadata belonging to this sessionId.
                      const bufferedFromPool: Array<EffectAcpSchema.SessionNotification> = [];
                      for (let i = shared.pendingMetadata.length - 1; i >= 0; i--) {
                        if (shared.pendingMetadata[i]!.sessionId === result.sessionId) {
                          bufferedFromPool.unshift(...shared.pendingMetadata.splice(i, 1));
                        }
                      }
                      const localMeta = yield* Ref.getAndSet(startupMetadataRef, []);
                      for (const notification of [...bufferedFromPool, ...localMeta]) {
                        if (notification.sessionId === result.sessionId) {
                          yield* processSessionUpdate(notification);
                        }
                      }
                      yield* Deferred.succeed(deferred, result);
                    }),
                  ),
                ),
                Effect.onError((cause) =>
                  Deferred.failCause(deferred, cause).pipe(
                    Effect.andThen(Ref.set(startStateRef, { _tag: "NotStarted" })),
                    Effect.andThen(Ref.set(startupMetadataRef, [])),
                  ),
                ),
              ),
              { _tag: "Starting", deferred },
            ] as const;
        }
      });
      return yield* effect;
    });

    const adoptSession = Effect.fn("SharedAcpProcessPool.adoptSession")(function* (
      sessionId: string,
      sessionSetupResult:
        | EffectAcpSchema.ForkSessionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ): Effect.fn.Return<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError> {
      const current = yield* getStartedState;
      const nextState = {
        sessionId,
        initializeResult: current.initializeResult,
        sessionSetupResult,
        modelConfigId: extractModelConfigId(sessionSetupResult),
        acceptsHttpMcpServers: acceptsHttpMcpServers(
          current.initializeResult,
          options.acceptsUnadvertisedHttpMcp,
        ),
      } satisfies AcpSessionRuntimeStartResult;
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* ensureSessionNotOwnedByOtherLease(sessionId);
          const previousSessionId = ownedSessionId;
          if (previousSessionId !== undefined && previousSessionId !== sessionId) {
            // Ref-count closingSessionCounts BEFORE releasing leasesBySessionId so neither another
            // lease nor concurrent finalization can let a sibling reclaim previousSessionId.
            shared.closingSessionCounts.set(
              previousSessionId,
              (shared.closingSessionCounts.get(previousSessionId) ?? 0) + 1,
            );
          }
          commitSessionId(sessionId);
          yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
          yield* SubscriptionRef.set(
            configOptionsRef,
            sessionConfigOptionsFromSetup(sessionSetupResult),
          );
          yield* Ref.set(startStateRef, { _tag: "Started", result: nextState });
          if (previousSessionId !== undefined && previousSessionId !== sessionId) {
            if (!(yield* closeSessionSafely(previousSessionId, { alreadyCounted: true }))) {
              yield* quarantineSharedSlot();
            }
          }
        }),
      );
      return nextState;
    });

    const validateConfigOptionValue = Effect.fn("SharedAcpProcessPool.validateConfigOptionValue")(
      function* (
        configId: string,
        value: string | boolean,
        allowUnlistedValue: boolean,
      ): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
        const configOptions = yield* SubscriptionRef.get(configOptionsRef);
        const configOption = findSessionConfigOption(configOptions, configId);
        if (!configOption) return;
        if (configOption.type === "boolean") {
          if (typeof value === "boolean") return;
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
            data: { configId: configOption.id, expectedType: "boolean", receivedValue: value },
          });
        }
        if (typeof value !== "string") {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
            data: { configId: configOption.id, expectedType: "string", receivedValue: value },
          });
        }
        const allowedValues = collectSessionConfigOptionValues(configOption);
        if (allowUnlistedValue || allowedValues.includes(value)) return;
        if (
          configOption === findModelConfigOption(configOptions) &&
          options.customModels?.includes(value)
        ) {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
          data: { configId: configOption.id, allowedValues, receivedValue: value },
        });
      },
    );

    const updateConfigOptions = Effect.fn("SharedAcpProcessPool.updateConfigOptions")(function* (
      response:
        | EffectAcpSchema.SetSessionConfigOptionResponse
        | EffectAcpSchema.ForkSessionResponse
        | EffectAcpSchema.LoadSessionResponse
        | EffectAcpSchema.NewSessionResponse
        | EffectAcpSchema.ResumeSessionResponse,
    ) {
      const configOptions = sessionConfigOptionsFromSetup(response);
      yield* SubscriptionRef.set(configOptionsRef, configOptions);
      yield* Queue.offer(eventQueue, { _tag: "ConfigOptionsUpdated", configOptions });
    });

    const updateCurrentModeId = (modeId: string): Effect.Effect<void> =>
      Ref.update(modeStateRef, (current) =>
        current ? { ...current, currentModeId: modeId } : current,
      );

    const setConfigOption = (
      configId: string,
      value: string | boolean,
      setOptions?: {
        readonly allowUnlistedValue?: boolean;
        readonly resendCurrentValue?: boolean;
      },
    ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
      validateConfigOptionValue(configId, value, setOptions?.allowUnlistedValue === true).pipe(
        Effect.andThen(getStartedState),
        Effect.flatMap((started) =>
          SubscriptionRef.get(configOptionsRef).pipe(
            Effect.flatMap((configOptions) => {
              const existing = findSessionConfigOption(configOptions, configId);
              if (
                existing &&
                setOptions?.resendCurrentValue !== true &&
                configOptionCurrentValueMatches(existing, value)
              ) {
                return Effect.succeed({
                  configOptions,
                } satisfies EffectAcpSchema.SetSessionConfigOptionResponse);
              }
              const requestPayload =
                typeof value === "boolean"
                  ? ({
                      sessionId: started.sessionId,
                      configId,
                      type: "boolean",
                      value,
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest)
                  : ({
                      sessionId: started.sessionId,
                      configId,
                      value: String(value),
                    } satisfies EffectAcpSchema.SetSessionConfigOptionRequest);
              return Ref.get(configOptionUpdates).pipe(
                Effect.flatMap((updatesBefore) =>
                  runLoggedRequest(
                    "session/set_config_option",
                    requestPayload,
                    shared.acp.agent.setSessionConfigOption(requestPayload),
                  ).pipe(
                    Effect.tap((response) =>
                      Ref.get(configOptionUpdates).pipe(
                        Effect.flatMap((updatesNow) =>
                          updatesNow === updatesBefore
                            ? updateConfigOptions(response)
                            : Effect.void,
                        ),
                      ),
                    ),
                  ),
                ),
              );
            }),
          ),
        ),
      );

    const drainEvents = Effect.gen(function* () {
      if (yield* Ref.get(stoppingRef)) return;
      yield* drainSessionUpdates.pipe(Effect.ignore);
      const acknowledge = yield* Deferred.make<void>();
      yield* notificationSemaphore.withPermit(
        Queue.offer(eventQueue, { _tag: "EventStreamBarrier", acknowledge }),
      );
      yield* Effect.raceFirst(Deferred.await(acknowledge), Deferred.await(leaseClosed));
    });

    const joinPrompt = (
      fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
    ) =>
      Fiber.join(fiber).pipe(
        Effect.tap(() => drainSessionUpdates),
        Effect.catchCauseIf(
          (cause) => options.cancelBehavior !== "wait-for-prompt" && Cause.hasInterruptsOnly(cause),
          () => {
            const failed = currentWorkerFailure();
            return failed !== undefined
              ? Effect.fail(failed)
              : Effect.succeed({
                  stopReason: "cancelled",
                } satisfies EffectAcpSchema.PromptResponse);
          },
        ),
      );

    const cancel = Effect.gen(function* () {
      const started = yield* getStartedState;
      const activePrompts = Array.from(yield* Ref.get(inFlightPromptsRef)).filter(
        (prompt) => prompt.sessionId === started.sessionId,
      );
      const cancelPayload = {
        sessionId: started.sessionId,
      } satisfies EffectAcpSchema.CancelNotification;
      const sendCancel = (ignoreSendFailure: boolean) =>
        Effect.raceFirst(
          ignoreSendFailure
            ? shared.acp.agent.cancel(cancelPayload).pipe(Effect.ignore)
            : shared.acp.agent.cancel(cancelPayload),
          Deferred.await(leaseClosed).pipe(
            Effect.andThen(Ref.get(shared.terminationErrorRef)),
            Effect.flatMap((error) =>
              Effect.fail(
                Option.getOrElse(
                  error,
                  () =>
                    new EffectAcpErrors.AcpTransportError({
                      operation: "call-rpc",
                      method: "session/cancel",
                      detail: "The ACP runtime closed before session/cancel completed.",
                      cause: undefined,
                    }),
                ),
              ),
            ),
          ),
        );
      const promptQueued =
        activePrompts.length > 0
          ? Effect.forEach(activePrompts, awaitPromptQueued, {
              concurrency: "unbounded",
              discard: true,
            }).pipe(Effect.timeoutOption(cancelTimeout))
          : Effect.void;
      if (options.cancelBehavior !== "wait-for-prompt") {
        if (options.interruptPromptOnCancel === false) {
          yield* promptQueued;
          return yield* sendCancel(false);
        }
        if (activePrompts.length > 0) {
          yield* Effect.forEach(
            activePrompts,
            (prompt) =>
              Fiber.interrupt(prompt.fiber).pipe(
                Effect.ignore,
                Effect.andThen(removeInFlightPrompt(prompt)),
                Effect.andThen(Deferred.succeed(prompt.completed, undefined)),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }
        yield* sendCancel(true);
        return;
      }
      yield* promptQueued;
      yield* sendCancel(false);
      if (activePrompts.length === 0) return;
      const completed = yield* Effect.gen(function* () {
        const results: Array<Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>> =
          [];
        for (const prompt of activePrompts) {
          const result = yield* Fiber.await(prompt.fiber);
          yield* removeInFlightPrompt(prompt);
          yield* Effect.raceFirst(Deferred.await(prompt.completed), Deferred.await(leaseClosed));
          results.push(result);
        }
        if (Option.isNone(yield* Ref.get(shared.terminationErrorRef))) {
          yield* drainEvents;
        }
        return results;
      }).pipe(Effect.timeoutOption(cancelTimeout));
      if (Option.isNone(completed)) {
        const error = new EffectAcpErrors.AcpTransportError({
          operation: "call-rpc",
          method: "session/cancel",
          detail: "The ACP agent did not finish cancellation. Its session was closed.",
          cause: undefined,
        });
        if (!(yield* closeSessionSafely(started.sessionId))) {
          // Unconfirmed session/close leaves a runaway prompt running; retire the shared process.
          yield* shared.retire(error);
        }
        yield* recordLeaseTermination(error);
        yield* Scope.close(leaseScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid);
        return yield* error;
      }
      const failed = completed.value.find(Exit.isFailure);
      if (failed !== undefined) return yield* Effect.failCause(failed.cause);
    });

    const runtime: AcpSessionRuntime["Service"] = {
      handleRequestPermission: (handler) =>
        Effect.sync(() => {
          leaseHandlers.requestPermission = handler;
        }),
      handleElicitation: (handler) =>
        Effect.sync(() => {
          leaseHandlers.elicitation = handler;
        }),
      handleMcpConnect: (handler) =>
        Effect.sync(() => {
          leaseHandlers.mcpConnect = handler;
        }),
      handleMcpMessage: (handler) =>
        Effect.sync(() => {
          leaseHandlers.mcpMessage = handler;
        }),
      handleMcpDisconnect: (handler) =>
        Effect.sync(() => {
          leaseHandlers.mcpDisconnect = handler;
        }),
      handleMcpNotification: (handler) =>
        Effect.sync(() => {
          leaseHandlers.mcpNotification = handler;
        }),
      handleReadTextFile: (handler) =>
        Effect.sync(() => {
          leaseHandlers.readTextFile = handler;
        }),
      handleWriteTextFile: (handler) =>
        Effect.sync(() => {
          leaseHandlers.writeTextFile = handler;
        }),
      handleCreateTerminal: (handler) =>
        Effect.sync(() => {
          leaseHandlers.createTerminal = handler;
        }),
      handleTerminalOutput: (handler) =>
        Effect.sync(() => {
          leaseHandlers.terminalOutput = handler;
        }),
      handleTerminalWaitForExit: (handler) =>
        Effect.sync(() => {
          leaseHandlers.terminalWaitForExit = handler;
        }),
      handleTerminalKill: (handler) =>
        Effect.sync(() => {
          leaseHandlers.terminalKill = handler;
        }),
      handleTerminalRelease: (handler) =>
        Effect.sync(() => {
          leaseHandlers.terminalRelease = handler;
        }),
      handleSessionUpdate: (handler) =>
        Effect.sync(() => {
          leaseHandlers.sessionUpdate.push(handler);
        }),
      handleElicitationComplete: (handler) =>
        Effect.sync(() => {
          leaseHandlers.elicitationComplete = handler;
        }),
      handleUnknownExtRequest: (handler) =>
        Effect.sync(() => {
          leaseHandlers.unknownExtRequest = handler;
        }),
      handleUnknownExtNotification: (handler) =>
        Effect.sync(() => {
          leaseHandlers.unknownExtNotification = handler;
        }),
      handleExtRequest: (method, payloadSchema, handler) =>
        Effect.sync(() => {
          const decode = Schema.decodeUnknownEffect(payloadSchema);
          leaseHandlers.extRequest.set(method, (payload, context) =>
            decode(payload).pipe(
              Effect.mapError(
                (cause) =>
                  new EffectAcpErrors.AcpRequestError({
                    code: -32602,
                    method,
                    errorMessage: String(cause),
                  }),
              ),
              Effect.flatMap((decoded) => handler(decoded, context)),
            ),
          );
        }),
      handleExtNotification: (method, payloadSchema, handler) =>
        Effect.sync(() => {
          const decode = Schema.decodeUnknownEffect(payloadSchema);
          leaseHandlers.extNotification.set(method, (payload) =>
            decode(payload).pipe(
              Effect.mapError(
                (cause) =>
                  new EffectAcpErrors.AcpRequestError({
                    code: -32602,
                    method,
                    errorMessage: String(cause),
                  }),
              ),
              Effect.flatMap(handler),
            ),
          );
        }),
      initialize: () => initialize,
      authenticate: (methodId) =>
        initialize.pipe(
          Effect.andThen(
            runLoggedRequest(
              "authenticate",
              { methodId },
              shared.acp.agent.authenticate({ methodId }),
            ),
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              shared.authenticated = true;
            }),
          ),
          Effect.asVoid,
        ),
      start: () => start,
      getEvents: () => Stream.fromQueue(eventQueue),
      drainEvents,
      getModeState: Ref.get(modeStateRef),
      getConfigOptions: SubscriptionRef.get(configOptionsRef),
      configOptionChanges: SubscriptionRef.changes(configOptionsRef),
      newSession: (activationOptions) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              cwd: options.cwd,
              ...sessionSetupFields(started.initializeResult),
              mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
            } satisfies EffectAcpSchema.NewSessionRequest;
            return runLoggedRequest(
              "session/new",
              requestPayload,
              shared.acp.agent.createSession(requestPayload),
            ).pipe(
              Effect.flatMap((response) => {
                if (
                  !isOwnedByOtherLease(response.sessionId) &&
                  !isSessionClosingOrLeaked(response.sessionId)
                ) {
                  activatedProvisionalSessionId = response.sessionId;
                }
                return adoptSession(response.sessionId, response).pipe(
                  Effect.onError(() => closeUncommittedProvisionalSession(response.sessionId)),
                );
              }),
            );
          }),
        ),
      loadSession: (sessionId, activationOptions) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId,
              cwd: options.cwd,
              ...sessionSetupFields(started.initializeResult),
              mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
            } satisfies EffectAcpSchema.LoadSessionRequest;
            return runLoadSession(requestPayload).pipe(
              Effect.flatMap((response) =>
                adoptSession(sessionId, response).pipe(
                  Effect.onError(() => closeUncommittedProvisionalSession(sessionId)),
                ),
              ),
            );
          }),
        ),
      resumeSession: (sessionId, activationOptions) =>
        start.pipe(
          Effect.flatMap((started) =>
            claimProvisionalSession(sessionId).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  const requestPayload = {
                    sessionId,
                    cwd: options.cwd,
                    ...sessionSetupFields(started.initializeResult),
                    mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
                  } satisfies EffectAcpSchema.ResumeSessionRequest;
                  return runLoggedRequest(
                    "session/resume",
                    requestPayload,
                    shared.acp.agent.resumeSession(requestPayload),
                  ).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        activatedProvisionalSessionId = sessionId;
                      }),
                    ),
                    Effect.tap(() => drainSessionUpdates),
                    Effect.flatMap((response) => adoptSession(sessionId, response)),
                    Effect.onError(() => closeUncommittedProvisionalSession(sessionId)),
                  );
                }),
              ),
            ),
          ),
        ),
      forkSession: (sessionId, activationOptions, meta) =>
        start.pipe(
          Effect.flatMap((started) => {
            const requestPayload = {
              sessionId,
              cwd: options.cwd,
              ...sessionSetupFields(started.initializeResult),
              mcpServers: sessionMcpServers(started.initializeResult, activationOptions),
              ...(meta === undefined ? {} : { _meta: meta }),
            } satisfies EffectAcpSchema.ForkSessionRequest;
            return runLoggedRequest(
              "session/fork",
              requestPayload,
              shared.acp.agent.forkSession(requestPayload),
            ).pipe(
              Effect.flatMap((response) => {
                if (
                  !isOwnedByOtherLease(response.sessionId) &&
                  !isSessionClosingOrLeaked(response.sessionId)
                ) {
                  activatedProvisionalSessionId = response.sessionId;
                }
                return adoptSession(response.sessionId, response).pipe(
                  Effect.onError(() => closeUncommittedProvisionalSession(response.sessionId)),
                );
              }),
            );
          }),
        ),
      listSessions: (cursor) => {
        const requestPayload = {
          cwd: options.cwd,
          ...(cursor === undefined ? {} : { cursor }),
        } satisfies EffectAcpSchema.ListSessionsRequest;
        return initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.sessionCapabilities?.list != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "ACP agent does not advertise session/list support",
              }),
          ),
          Effect.andThen(
            runLoggedRequest(
              "session/list",
              requestPayload,
              shared.acp.agent.listSessions(requestPayload),
            ),
          ),
        );
      },
      closeSession: (sessionId) =>
        start.pipe(
          Effect.flatMap((started) => {
            const target = sessionId ?? started.sessionId;
            return ensureSessionNotOwnedByOtherLease(target).pipe(
              Effect.andThen(
                Effect.acquireUseRelease(
                  Effect.sync(() => {
                    shared.closingSessionCounts.set(
                      target,
                      (shared.closingSessionCounts.get(target) ?? 0) + 1,
                    );
                  }),
                  () => {
                    const requestPayload = {
                      sessionId: target,
                    } satisfies EffectAcpSchema.CloseSessionRequest;
                    return runLoggedRequest(
                      "session/close",
                      requestPayload,
                      shared.acp.agent.closeSession(requestPayload),
                    );
                  },
                  () =>
                    Effect.sync(() => {
                      const remaining = (shared.closingSessionCounts.get(target) ?? 1) - 1;
                      if (remaining <= 0) {
                        shared.closingSessionCounts.delete(target);
                      } else {
                        shared.closingSessionCounts.set(target, remaining);
                      }
                    }),
                ),
              ),
            );
          }),
        ),
      deleteSession: (sessionId) =>
        initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.sessionCapabilities?.delete != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "ACP agent does not advertise session/delete support",
              }),
          ),
          Effect.andThen(
            runLoggedRequest(
              "session/delete",
              { sessionId },
              shared.acp.agent.deleteSession({ sessionId }),
            ),
          ),
        ),
      listProviders: initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.providers != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise provider configuration support",
            }),
        ),
        Effect.andThen(runLoggedRequest("providers/list", {}, shared.acp.agent.listProviders({}))),
      ),
      setProvider: (provider) =>
        initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.providers != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "ACP agent does not advertise provider configuration support",
              }),
          ),
          Effect.andThen(
            runLoggedRequest(
              "providers/set",
              {
                ...provider,
                ...(provider.headers === undefined
                  ? {}
                  : {
                      headers: Object.fromEntries(
                        Object.keys(provider.headers).map((name) => [name, "[redacted]"]),
                      ),
                    }),
              },
              shared.acp.agent.setProvider(provider),
            ),
          ),
        ),
      disableProvider: (providerId) => {
        const request = { providerId } satisfies EffectAcpSchema.DisableProviderRequest;
        return initialize.pipe(
          Effect.filterOrFail(
            (initialized) => initialized.agentCapabilities?.providers != null,
            () =>
              new EffectAcpErrors.AcpRequestError({
                code: -32601,
                errorMessage: "ACP agent does not advertise provider configuration support",
              }),
          ),
          Effect.andThen(
            runLoggedRequest(
              "providers/disable",
              request,
              shared.acp.agent.disableProvider(request),
            ),
          ),
        );
      },
      logout: initialize.pipe(
        Effect.filterOrFail(
          (initialized) => initialized.agentCapabilities?.auth?.logout != null,
          () =>
            new EffectAcpErrors.AcpRequestError({
              code: -32601,
              errorMessage: "ACP agent does not advertise logout support",
            }),
        ),
        Effect.andThen(runLoggedRequest("logout", {}, shared.acp.agent.logout({}))),
      ),
      prompt: (payload, promptOptions?) =>
        promptSerializationSemaphore
          .withPermit(
            Effect.acquireUseRelease(
              promptDispatchSemaphore.withPermit(
                Effect.gen(function* () {
                  const started = yield* getStartedState;
                  const requestPayload = {
                    sessionId: started.sessionId,
                    ...payload,
                  } satisfies EffectAcpSchema.PromptRequest;
                  const completed = yield* Deferred.make<void>();
                  const queued = yield* Deferred.make<void>();
                  let active: AcpActivePrompt | undefined;
                  let exited = false;
                  const finishPrompt = Effect.suspend(() => {
                    exited = true;
                    return (active === undefined ? Effect.void : removeInFlightPrompt(active)).pipe(
                      Effect.andThen(Deferred.succeed(completed, undefined)),
                    );
                  });
                  const fiber = yield* runLoggedRequest(
                    "session/prompt",
                    requestPayload,
                    shared.acp.agent
                      .prompt(requestPayload)
                      .pipe(
                        Effect.provideService(EffectAcpProtocol.AcpOutgoingQueued, queued),
                        Effect.ensuring(Deferred.succeed(queued, undefined)),
                      ),
                  ).pipe(Effect.ensuring(finishPrompt), Effect.forkIn(leaseScope));
                  active = {
                    sessionId: started.sessionId,
                    fiber,
                    completed,
                    queued,
                  } satisfies AcpActivePrompt;
                  const registered = active;
                  if (!exited) {
                    yield* Ref.update(inFlightPromptsRef, (current) => {
                      const next = new Set(current);
                      next.add(registered);
                      return next;
                    });
                  }
                  if (promptOptions?.dispatched) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  return active;
                }).pipe(notificationSemaphore.withPermit),
              ),
              (activePrompt) => {
                const settled = joinPrompt(activePrompt.fiber).pipe(
                  Effect.map((response) => ({ _tag: "Settled" as const, response })),
                );
                return promptOptions?.released === undefined
                  ? settled
                  : Effect.raceFirst(
                      settled,
                      Deferred.await(promptOptions.released).pipe(
                        Effect.as({ _tag: "Released" as const, fiber: activePrompt.fiber }),
                      ),
                    );
              },
              (activePrompt, result) =>
                Effect.gen(function* () {
                  if (Exit.isSuccess(result) && result.value._tag === "Released") return;
                  if (
                    options.cancelBehavior === "wait-for-prompt" &&
                    Exit.isFailure(result) &&
                    Cause.hasInterrupts(result.cause)
                  ) {
                    if (!(yield* closeSessionSafely(activePrompt.sessionId))) {
                      yield* quarantineSharedSlot();
                    }
                  }
                  yield* Fiber.interrupt(activePrompt.fiber).pipe(Effect.ignore);
                  yield* removeInFlightPrompt(activePrompt);
                  yield* Deferred.succeed(activePrompt.completed, undefined);
                }),
            ),
          )
          .pipe(
            Effect.flatMap((outcome) =>
              outcome._tag === "Settled"
                ? Effect.succeed(outcome.response)
                : joinPrompt(outcome.fiber),
            ),
          ),
      cancel: promptDispatchSemaphore.withPermit(cancel),
      setMode: Effect.fn("SharedAcpProcessPool.setMode")(function* (modeId) {
        const modeState = yield* Ref.get(modeStateRef);
        if (modeState?.currentModeId === modeId) {
          return {} satisfies EffectAcpSchema.SetSessionModeResponse;
        }
        const modeConfigOption = (yield* SubscriptionRef.get(configOptionsRef))?.find(
          (option) => option.category === "mode" && option.type === "select",
        );
        if (modeConfigOption === undefined && modeState !== undefined) {
          const started = yield* getStartedState;
          const payload = { sessionId: started.sessionId, modeId };
          yield* runLoggedRequest(
            "session/set_mode",
            payload,
            shared.acp.agent.setSessionMode(payload),
          );
          yield* updateCurrentModeId(modeId);
          return {} satisfies EffectAcpSchema.SetSessionModeResponse;
        }
        const response = yield* setConfigOption(modeConfigOption?.id ?? "mode", modeId);
        const reported = parseSessionModeState({ configOptions: response.configOptions });
        yield* updateCurrentModeId(reported === undefined ? modeId : reported.currentModeId);
        return {} satisfies EffectAcpSchema.SetSessionModeResponse;
      }),
      setSessionModel: (modelId, meta) =>
        getStartedState.pipe(
          Effect.flatMap((started) => {
            const payload = {
              sessionId: started.sessionId,
              modelId,
              ...(meta === undefined ? {} : { _meta: meta }),
            };
            return runLoggedRequest(
              "session/set_model",
              payload,
              shared.acp.agent.setSessionModel(payload),
            );
          }),
        ),
      setConfigOption,
      setModel: (model) =>
        getStartedState.pipe(
          Effect.flatMap((started) => setConfigOption(started.modelConfigId ?? "model", model)),
          Effect.asVoid,
        ),
      request: (method, payload) =>
        ensureConnected.pipe(
          Effect.andThen(
            runLoggedRequest(method, payload, shared.acp.raw.request(method, payload)),
          ),
        ),
      notify: (method, payload) =>
        ensureConnected.pipe(Effect.andThen(shared.acp.raw.notify(method, payload))),
      registerChildSessionId: (childSessionId) => {
        if (
          !shared.leasesBySessionId.has(childSessionId) &&
          !shared.provisionalLeasesBySessionId.has(childSessionId) &&
          !shared.childLeasesBySessionId.has(childSessionId) &&
          !isSessionClosingOrLeaked(childSessionId)
        ) {
          shared.childLeasesBySessionId.set(childSessionId, leaseHandlers);
        }
      },
    };

    return Option.some(runtime);
  },
);
