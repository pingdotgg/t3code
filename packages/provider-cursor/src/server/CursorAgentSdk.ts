import type {
  AgentMessage,
  AgentOptions,
  InteractionUpdate,
  Run,
  RunRecord,
  RunResult,
  SDKUserMessage,
  SendOptions,
  SteerAckOutcome,
} from "@cursor/sdk";
import * as NodeAsyncHooks from "node:async_hooks";
import { NonNegativeInt, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderSession } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as CursorSdk from "./CursorSdk.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";

export const CURSOR_AGENT_SDK_PROTOCOL = "cursor-agent-sdk.local" as const;
export const CURSOR_PROVIDER = ProviderDriverKind.make("cursor");

export class CursorAgentSdkRunnerError extends Schema.TaggedError<CursorAgentSdkRunnerError>()(
  "CursorAgentSdkRunnerError",
  {
    method: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Cursor Agent SDK ${this.method} failed.`;
  }
}

export function cursorSdkFailureMessage(error: CursorAgentSdkRunnerError): string {
  const reason = sdkErrorReason(error.cause);
  return reason === undefined
    ? error.message
    : `Cursor Agent SDK ${error.method} failed: ${reason}`;
}

// The SDK maps backend details to codes like PRO_USER_USAGE_LIMIT or RATE_LIMITED, without a status.
const CURSOR_USAGE_LIMIT_CODE =
  /^(?:resource_exhausted|rate_limited(?:_changeable)?|\w*_usage_limit|\w*_rate_limit(?:_exceeded)?)$/i;

export function isCursorUsageLimitError(cause: unknown): boolean {
  const error = isCursorAgentSdkRunnerError(cause) ? cause.cause : cause;
  if (typeof error !== "object" || error === null) return false;
  const code = Reflect.get(error, "code");
  return (
    Reflect.get(error, "name") === "RateLimitError" ||
    Reflect.get(error, "status") === 429 ||
    (typeof code === "string" && CURSOR_USAGE_LIMIT_CODE.test(code))
  );
}

// Sandboxing fails without cursorsandbox or after a process-wide unsupported result.
export function cursorSandboxUnsupported(cause: unknown): boolean {
  const seen = new Set<object>();
  let current = cause;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error && current.message.includes("sandboxing is not supported")) {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}

/**
 * Names of the inline MCP servers a Cursor team policy rejected. The SDK refuses the whole run
 * with an InlineMcpServersBlockedError, which it wraps in an UnknownAgentError.
 */
export function blockedInlineMcpServers(cause: unknown): ReadonlyArray<string> {
  const seen = new Set<unknown>();
  let current = isCursorAgentSdkRunnerError(cause) ? cause.cause : cause;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const servers = Reflect.get(current, "servers");
    if (Reflect.get(current, "name") === "InlineMcpServersBlockedError" && Array.isArray(servers)) {
      return servers.flatMap((server: unknown) => {
        const name =
          typeof server === "object" && server !== null ? Reflect.get(server, "name") : undefined;
        return typeof name === "string" ? [name] : [];
      });
    }
    current = Reflect.get(current, "cause");
  }
  return [];
}

const GENERIC_SDK_ERROR_CODES = new Set(["", "error", "unknown"]);

function sdkErrorReason(cause: unknown): string | undefined {
  if (!(cause instanceof Error)) return undefined;
  const message = cause.message.trim();
  if (message.length === 0) return undefined;
  const code = Reflect.get(cause, "code");
  const status = Reflect.get(cause, "status");
  const details = [
    ...(typeof code === "string" && !GENERIC_SDK_ERROR_CODES.has(code) && !message.includes(code)
      ? [code]
      : []),
    ...(typeof status === "number" ? [`HTTP ${status}`] : []),
  ];
  return details.length === 0 ? message : `${message} (${details.join(", ")})`;
}

export const isCursorAgentSdkRunnerError = Schema.is(CursorAgentSdkRunnerError);

export interface CursorAgentSdkOpenInput {
  readonly operation: "create" | "resume";
  readonly agentId?: string;
  readonly storeCwd?: string;
  // Credential callbacks cannot cross the worker boundary.
  readonly options: Omit<AgentOptions, "apiKey"> & { readonly apiKey?: string };
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export interface CursorAgentSdkSendInput<Error> {
  readonly message: string | SDKUserMessage;
  readonly options?: Omit<SendOptions, "onDelta" | "signal">;
  readonly startSignal?: AbortSignal;
  readonly onDelta?: (update: InteractionUpdate) => Effect.Effect<void, Error>;
  /** Runs `agent.summarize()` instead, which takes no message or options. */
  readonly summarize?: boolean;
  /** Continues the interrupted turn without sending a message. */
  readonly resume?: boolean;
  /**
   * Runs, in order, when a background shell this agent starts from now on starts and when it
   * ends, which is often long after the run.
   */
  readonly onBackgroundShell?: (event: CursorBackgroundShellEvent) => Effect.Effect<void>;
  /** Runs as the SDK enters each slow step of preparing the run, before the run starts. */
  readonly onStartupPhase?: (phase: string) => Effect.Effect<void>;
  /** Runs once the run is prepared. The prompt goes out only after this succeeds. */
  readonly onPromptReady?: ProviderAdapterTurnInput["onPromptOffer"];
}

interface CursorBackgroundShellRef {
  /** The shell id Cursor gave the agent. */
  readonly id: string;
  readonly pid: number | undefined;
  readonly command: string;
}

export type CursorBackgroundShellEvent =
  | (CursorBackgroundShellRef & { readonly type: "started"; readonly stop: () => void })
  | (CursorBackgroundShellRef & {
      readonly type: "ended";
      /** Killed by the agent or by `stop`, rather than exiting by itself. */
      readonly stopped: boolean;
      readonly exitCode: number | undefined;
      /** The file Cursor logs the shell's output to. */
      readonly outputPath: string | undefined;
    });

export interface CursorAgentSdkRun {
  readonly runId: string;
  readonly agentId: string;
  readonly wait: Effect.Effect<RunResult, CursorAgentSdkRunnerError>;
  readonly cancel: Effect.Effect<void, CursorAgentSdkRunnerError>;
  /** Absent on test doubles that never steer. The live runner always sets it. */
  readonly steer?: (text: string) => Effect.Effect<SteerAckOutcome, CursorAgentSdkRunnerError>;
}

export interface CursorContextUsage {
  readonly usedTokens: number;
  readonly maxTokens: number;
}

// The SDK types a checkpoint as `unknown`; Cursor keeps the conversation's context fill on it.
const CursorCheckpoint = Schema.Struct({
  tokenDetails: Schema.Struct({ usedTokens: NonNegativeInt, maxTokens: NonNegativeInt }),
});
const decodeCursorCheckpoint = Schema.decodeUnknownOption(CursorCheckpoint);

export interface CursorAgentSdkSession {
  readonly agentId: string;
  readonly send: <Error>(
    input: CursorAgentSdkSendInput<Error>,
  ) => Effect.Effect<CursorAgentSdkRun, CursorAgentSdkRunnerError>;
  readonly listMessages: Effect.Effect<ReadonlyArray<AgentMessage>, CursorAgentSdkRunnerError>;
  /** Context fill at the latest checkpoint, if Cursor saved one. Absent on test doubles. */
  readonly readContextUsage?: Effect.Effect<
    CursorContextUsage | undefined,
    CursorAgentSdkRunnerError
  >;
  /**
   * Whether a run (the latest when omitted) saved a checkpoint of its own. Cursor keeps a stopped
   * run only from its first checkpoint on; before that the conversation lacks the run's request.
   */
  readonly runCheckpointed?: (runId?: string) => Effect.Effect<boolean, CursorAgentSdkRunnerError>;
  /**
   * Rewinds the conversation to just before the run after `runId`, as `cursor-agent` /rewind does.
   * The open agent keeps its old conversation in memory, so reopen it before the next send.
   */
  readonly rewindAfterRun?: (runId: string) => Effect.Effect<void, CursorAgentSdkRunnerError>;
  /** False once an out-of-process worker has terminated or started closing; absent on in-process sessions. */
  readonly isAlive?: () => boolean;
  /** Completes once `isAlive` turns false; absent on in-process sessions. */
  readonly ended?: Effect.Effect<void>;
  readonly close: Effect.Effect<void, CursorAgentSdkRunnerError>;
}

export interface CursorAgentSdkTextGenerateInput {
  readonly prompt: string;
  readonly apiKey: string;
  readonly model: NonNullable<AgentOptions["model"]>;
  readonly cwd: string;
  readonly stateRoot: string;
}

export class CursorAgentSdkRunner extends Context.Service<
  CursorAgentSdkRunner,
  {
    readonly open: (
      input: CursorAgentSdkOpenInput,
    ) => Effect.Effect<CursorAgentSdkSession, CursorAgentSdkRunnerError>;
    readonly assertComplete: Effect.Effect<void, CursorAgentSdkRunnerError>;
    /** Absent on in-process test doubles; the out-of-process runner provides it. */
    readonly textGenerate?: (
      input: CursorAgentSdkTextGenerateInput,
    ) => Effect.Effect<RunResult, CursorAgentSdkRunnerError>;
  }
>()("@t3tools/provider-cursor/server/CursorAgentSdk/CursorAgentSdkRunner") {}

export interface CursorAgentSdkLoggedAgentOptions {
  readonly model?: AgentOptions["model"];
  readonly hasName?: boolean;
  readonly mode?: AgentOptions["mode"];
  readonly local?: {
    readonly hasCwd?: boolean;
    readonly autoReview?: boolean;
    readonly settingSources?: AgentOptions["local"] extends infer Local
      ? Local extends { readonly settingSources?: infer Sources }
        ? Sources
        : never
      : never;
    readonly sandboxEnabled?: boolean;
    readonly enableAgentRetries?: boolean;
    readonly hasCustomTools?: boolean;
  };
  readonly agents?: ReadonlyArray<string>;
}

export interface CursorAgentSdkLoggedSendOptions {
  readonly model?: SendOptions["model"];
  readonly mode?: SendOptions["mode"];
  readonly hasMcpServers?: boolean;
  readonly mcpServerNames?: ReadonlyArray<string>;
  readonly local?: {
    readonly force?: boolean;
    readonly hasCustomTools?: boolean;
  };
  readonly idempotencyKey?: string;
}

export type CursorAgentSdkProtocolLogEvent =
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "agent.open";
        readonly operation: CursorAgentSdkOpenInput["operation"];
        readonly agentId?: string;
        readonly options: CursorAgentSdkLoggedAgentOptions;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "agent.opened";
        readonly agentId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "run.start";
        readonly message: string | SDKUserMessage;
        readonly options: CursorAgentSdkLoggedSendOptions;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "run.resume";
        readonly options: CursorAgentSdkLoggedSendOptions;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "run.started";
        readonly runId: string;
        readonly agentId: string;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "interaction.update";
        readonly runId: string;
        readonly update: InteractionUpdate;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "run.completed";
        readonly result: RunResult;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "run.steer";
        readonly runId: string;
        readonly text: string;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "run.steered";
        readonly runId: string;
        readonly outcome: SteerAckOutcome;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "run.cancel";
        readonly runId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "agent.messages.list";
        readonly agentId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "agent.rewind";
        readonly agentId: string;
        readonly afterRunId: string;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "agent.messages";
        readonly agentId: string;
        readonly messages: ReadonlyArray<AgentMessage>;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "agent.close";
        readonly agentId: string;
      };
    };

export type CursorAgentSdkProtocolLogger = (
  event: CursorAgentSdkProtocolLogEvent,
) => Effect.Effect<void>;

function runnerError(cause: unknown, method: string): CursorAgentSdkRunnerError {
  return isCursorAgentSdkRunnerError(cause)
    ? cause
    : new CursorAgentSdkRunnerError({ method, cause });
}

function isActiveRunConflict(cause: unknown): boolean {
  return cause instanceof Error && /already has active run/i.test(cause.message);
}

export function isCursorCancellationError(cause: unknown): boolean {
  let current = cause;
  const seen = new Set<object>();

  while (typeof current === "object" && current !== null && !seen.has(current)) {
    if (Reflect.get(current, "name") === "AbortError") {
      return true;
    }
    seen.add(current);
    current = Reflect.get(current, "cause");
  }

  return false;
}

export function loggedCursorAgentOptions(options: AgentOptions): CursorAgentSdkLoggedAgentOptions {
  return {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.name === undefined ? {} : { hasName: true }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.local === undefined
      ? {}
      : {
          local: {
            ...(options.local.cwd === undefined ? {} : { hasCwd: true }),
            ...(options.local.autoReview === undefined
              ? {}
              : { autoReview: options.local.autoReview }),
            ...(options.local.settingSources === undefined
              ? {}
              : { settingSources: options.local.settingSources }),
            ...(options.local.sandboxOptions === undefined
              ? {}
              : { sandboxEnabled: options.local.sandboxOptions.enabled }),
            ...(options.local.enableAgentRetries === undefined
              ? {}
              : { enableAgentRetries: options.local.enableAgentRetries }),
            ...(options.local.customTools === undefined ? {} : { hasCustomTools: true }),
          },
        }),
    ...(options.agents === undefined ? {} : { agents: Object.keys(options.agents).toSorted() }),
  };
}

export function loggedCursorSendOptions(
  options: Omit<SendOptions, "onDelta"> | undefined,
): CursorAgentSdkLoggedSendOptions {
  if (options === undefined) {
    return {};
  }
  const mcpServerNames =
    options.mcpServers === undefined ? undefined : Object.keys(options.mcpServers).toSorted();
  return {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(mcpServerNames === undefined ? {} : { hasMcpServers: true, mcpServerNames }),
    ...(options.local === undefined
      ? {}
      : {
          local: {
            ...(options.local.force === undefined ? {} : { force: options.local.force }),
            ...(options.local.customTools === undefined ? {} : { hasCustomTools: true }),
          },
        }),
    ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
  };
}

export function makeCursorAgentSdkProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): CursorAgentSdkProtocolLogger | undefined {
  if (input.nativeEventLogger === undefined) {
    return undefined;
  }
  const nativeEventLogger = input.nativeEventLogger;
  return (event) =>
    nativeEventLogger
      .write(
        {
          provider: CURSOR_PROVIDER,
          protocol: CURSOR_AGENT_SDK_PROTOCOL,
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event,
        },
        input.threadId,
      )
      .pipe(Effect.ignore);
}

type CursorLocalStore = NonNullable<NonNullable<AgentOptions["local"]>["store"]>;

interface DisposableCursorLocalStore extends CursorLocalStore {
  readonly dispose: () => Promise<void>;
}

function isDisposableCursorLocalStore(value: unknown): value is DisposableCursorLocalStore {
  return (
    typeof value === "object" &&
    value !== null &&
    "agents" in value &&
    "runs" in value &&
    "checkpoints" in value &&
    "runEvents" in value &&
    "dispose" in value &&
    typeof value.dispose === "function"
  );
}

interface CursorBackgroundShell {
  readonly conversationId?: unknown;
  readonly command?: unknown;
  readonly shell: {
    readonly id?: unknown;
    readonly pid?: unknown;
    readonly abort: () => void;
    readonly onComplete: (
      listener: (completion: {
        readonly code?: unknown;
        readonly aborted?: unknown;
        readonly outputPath?: unknown;
      }) => void,
    ) => void;
  };
}

// The SDK names no step while it prepares a run, which can take minutes, so the @cursor/sdk patch
// calls this hook as it enters each one. The hook is global: async context finds the send.
const STARTUP_PHASE_HOOK = Symbol.for("@cursor/sdk.startupPhase");
const startupPhaseListener = new NodeAsyncHooks.AsyncLocalStorage<(phase: string) => void>();

function listeningForStartupPhases<A>(listener: (phase: string) => void, start: () => A): A {
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[STARTUP_PHASE_HOOK] ??= (phase: unknown) => {
    if (typeof phase === "string") startupPhaseListener.getStore()?.(phase);
  };
  return startupPhaseListener.run(listener, start);
}

// The @cursor/sdk patch awaits this hook between preparing a run and sending its prompt.
const PROMPT_READY_HOOK = Symbol.for("@cursor/sdk.promptReady");
const promptReadyListener = new NodeAsyncHooks.AsyncLocalStorage<() => Promise<void>>();

function listeningForPromptReady<A>(listener: () => Promise<void>, start: () => A): A {
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[PROMPT_READY_HOOK] ??= () => promptReadyListener.getStore()?.();
  return promptReadyListener.run(listener, start);
}

// The SDK keeps shells alive between turns but only the patch exposes their handles to T3.
const BACKGROUND_SHELL_HOOK = Symbol.for("@cursor/sdk.backgroundShell");
const backgroundShellListeners = new Map<string, (event: CursorBackgroundShellEvent) => void>();

function listenForBackgroundShells(
  agentId: string,
  listener: (event: CursorBackgroundShellEvent) => void,
) {
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[BACKGROUND_SHELL_HOOK] ??= ({ conversationId, command, shell }: CursorBackgroundShell) => {
    const notify =
      typeof conversationId === "string" ? backgroundShellListeners.get(conversationId) : undefined;
    if (notify === undefined) return;
    const ref = {
      id: String(shell.id),
      pid: typeof shell.pid === "number" ? shell.pid : undefined,
      command: typeof command === "string" ? command : "",
    };
    notify({ ...ref, type: "started", stop: () => shell.abort() });
    shell.onComplete((completion) =>
      notify({
        ...ref,
        type: "ended",
        stopped: completion.aborted === true,
        exitCode: typeof completion.code === "number" ? completion.code : undefined,
        outputPath: typeof completion.outputPath === "string" ? completion.outputPath : undefined,
      }),
    );
  };
  backgroundShellListeners.set(agentId, listener);
}

const textEncoder = new TextEncoder();

/** Cursor's project slug, matching `@cursor/sdk`'s default store layout. */
function cursorProjectSlug(workspaceRef: string): string {
  return workspaceRef
    .replace(/[^a-zA-Z0-9]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Mirrors `@cursor/sdk`'s `getDefaultSdkStateRoot` under `CURSOR_DATA_DIR`, because
 * `SqliteLocalAgentStore.open({ workspaceRef })` hardcodes `homedir()/.cursor`.
 */
const cursorDataDirStateRoot = Effect.fnUntraced(function* (
  path: Path.Path,
  digest: Digest.Digest["Service"],
  cursorDataDir: string | undefined,
  workspaceRef: string,
) {
  const trimmed = cursorDataDir?.trim();
  if (!trimmed) return undefined;
  const hash = yield* digest.digestHex(Digest.sha256, textEncoder.encode(workspaceRef));
  return path.join(trimmed, "projects", cursorProjectSlug(workspaceRef), "sdk-agent-store", hash);
});

export const makeCursorAgentSdkRunner = Effect.fn("makeCursorAgentSdkRunner")(function* (
  protocolLoggerFor: (input: CursorAgentSdkOpenInput) => CursorAgentSdkProtocolLogger | undefined,
) {
  const sdk = yield* CursorSdk.CursorSdk;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providedDigest = yield* Effect.serviceOption(Digest.Digest);
  const digest = Option.isSome(providedDigest)
    ? providedDigest.value
    : yield* Digest.Digest.use(Effect.succeed).pipe(Effect.provide(Digest.layerWebCrypto));
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  // Prime with cursorsandbox before any Full access run; the SDK caches sandbox support per process.
  const sandboxSupportPrimeStarted = yield* Ref.make(false);
  const sandboxSupportPrimed = yield* Deferred.make<void>();
  const primeCursorSandboxSupport = Effect.fn("CursorAgentSdkRunner.primeSandboxSupport")(
    function* (
      options: AgentOptions,
      platformStore: {
        readonly workspaceRef: string | undefined;
        readonly store: CursorLocalStore | undefined;
        readonly stateRoot: string | undefined;
      },
    ) {
      if (yield* Ref.getAndSet(sandboxSupportPrimeStarted, true)) {
        return yield* Deferred.await(sandboxSupportPrimed);
      }
      yield* Effect.tryPromise({
        try: async () => {
          const cwd =
            typeof options.local?.cwd === "string" ? options.local.cwd : options.local?.cwd?.[0];
          const platformWorkspace = platformStore.workspaceRef ?? cwd;
          const platform = await sdk.load().createAgentPlatform({
            ...(platformWorkspace === undefined ? {} : { workspaceRef: platformWorkspace }),
            ...(platformStore.store === undefined
              ? platformStore.stateRoot === undefined
                ? {}
                : { stateRoot: platformStore.stateRoot }
              : { localStore: platformStore.store }),
          });
          const release = await platform.prewarmLocalWorkspace({
            ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
            local: {
              ...(cwd === undefined ? {} : { cwd }),
              settingSources: [],
              sandboxOptions: { enabled: true },
            },
          });
          await release();
        },
        catch: (cause) => runnerError(cause, "prewarmLocalWorkspace"),
      }).pipe(Effect.ignore, Effect.ensuring(Deferred.succeed(sandboxSupportPrimed, undefined)));
    },
  );

  // Ref-count one SqliteLocalAgentStore per workspace so concurrent sessions share a single
  // index.db handle while still disposing handles, page caches, and FDs once the last one closes.
  interface WorkspaceStoreLease {
    readonly key: string;
    readonly store: DisposableCursorLocalStore;
    users: number;
  }
  const workspaceStores = new Map<string, WorkspaceStoreLease>();
  const workspaceStoreLock = yield* Semaphore.make(1);
  const acquireWorkspaceStore = (
    workspaceRef: string,
    stateRoot: string | undefined,
    method: string,
  ) => {
    const key = `${workspaceRef}\0${stateRoot ?? ""}`;
    return workspaceStoreLock.withPermits(1)(
      Effect.suspend(() => {
        const existing = workspaceStores.get(key);
        if (existing !== undefined) {
          existing.users += 1;
          return Effect.succeed(existing);
        }
        return Effect.tryPromise({
          try: async () => {
            const candidate = await sdk.loadSqlite().SqliteLocalAgentStore.open({
              workspaceRef,
              ...(stateRoot === undefined ? {} : { stateRoot }),
            });
            return isDisposableCursorLocalStore(candidate) ? candidate : undefined;
          },
          catch: (cause) => runnerError(cause, method),
        }).pipe(
          Effect.map((opened) => {
            if (opened === undefined) return undefined;
            const lease: WorkspaceStoreLease = {
              key,
              // T3 persists its own event log and does not tail SDK run events.
              store: Object.assign(opened, { persistRunEvents: false }),
              users: 1,
            };
            workspaceStores.set(key, lease);
            return lease;
          }),
        );
      }),
    );
  };
  const releaseWorkspaceStore = (lease: WorkspaceStoreLease) =>
    workspaceStoreLock.withPermits(1)(
      Effect.suspend(() => {
        lease.users -= 1;
        if (lease.users > 0) return Effect.void;
        if (workspaceStores.get(lease.key) === lease) {
          workspaceStores.delete(lease.key);
        }
        return Effect.tryPromise({
          try: () => lease.store.dispose(),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }),
    );

  // Resume falls back to an existing default-store DB (~/.cursor) when CURSOR_DATA_DIR is set,
  // so threads created before CURSOR_DATA_DIR took effect stay resumable without touching a
  // missing or read-only home directory.
  const acquireResumeStore = Effect.fnUntraced(function* (
    workspaceRef: string,
    agentId: string,
    redirectedStateRoot: string,
    defaultStateRoot: string | undefined,
  ) {
    const canCheckLegacy =
      defaultStateRoot !== undefined &&
      path.resolve(defaultStateRoot) !== path.resolve(redirectedStateRoot);
    const tryLegacyLease = Effect.fnUntraced(function* () {
      if (!canCheckLegacy || defaultStateRoot === undefined) return undefined;
      const legacyExists = yield* fileSystem
        .exists(path.join(defaultStateRoot, "index.db"))
        .pipe(Effect.orElseSucceed(() => false));
      if (!legacyExists) return undefined;
      const legacyLease = yield* acquireWorkspaceStore(
        workspaceRef,
        undefined,
        "agent.resume",
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (legacyLease === undefined) return undefined;
      const found = yield* Effect.tryPromise({
        try: () => legacyLease.store.agents.get({ agentId }),
        catch: () => null,
      }).pipe(
        Effect.orElseSucceed(() => null),
        Effect.onInterrupt(() => releaseWorkspaceStore(legacyLease)),
      );
      if (found != null) return legacyLease;
      yield* Effect.uninterruptible(releaseWorkspaceStore(legacyLease));
      return undefined;
    });

    const redirectedExists = yield* fileSystem
      .exists(path.join(redirectedStateRoot, "index.db"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!redirectedExists) {
      const legacyLease = yield* tryLegacyLease();
      if (legacyLease !== undefined) {
        return { lease: legacyLease, stateRoot: undefined as string | undefined };
      }
    }

    const redirectedLease = yield* acquireWorkspaceStore(
      workspaceRef,
      redirectedStateRoot,
      "agent.resume",
    );
    if (redirectedLease === undefined) {
      return { lease: undefined, stateRoot: redirectedStateRoot as string | undefined };
    }
    if (redirectedExists && canCheckLegacy) {
      const fallbackLease = yield* Effect.gen(function* () {
        const foundInRedirected = yield* Effect.tryPromise({
          try: () => redirectedLease.store.agents.get({ agentId }),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (foundInRedirected != null) return undefined;
        return yield* tryLegacyLease();
      }).pipe(Effect.onInterrupt(() => releaseWorkspaceStore(redirectedLease)));
      if (fallbackLease !== undefined) {
        yield* Effect.uninterruptible(releaseWorkspaceStore(redirectedLease)).pipe(
          Effect.onInterrupt(() => releaseWorkspaceStore(fallbackLease)),
        );
        return { lease: fallbackLease, stateRoot: undefined as string | undefined };
      }
    }
    return { lease: redirectedLease, stateRoot: redirectedStateRoot as string | undefined };
  });

  return CursorAgentSdkRunner.of({
    open: Effect.fn("CursorAgentSdkRunner.open")(function* (input) {
      const loadedSdk = yield* Effect.try({
        try: sdk.load,
        catch: (cause) => runnerError(cause, `agent.${input.operation}`),
      });
      const { Agent, createAgentPlatform } = loadedSdk;
      const protocolLogger = protocolLoggerFor(input);
      const log = (event: CursorAgentSdkProtocolLogEvent) =>
        protocolLogger === undefined ? Effect.void : protocolLogger(event);

      yield* log({
        direction: "outgoing",
        stage: "decoded",
        payload: {
          type: "agent.open",
          operation: input.operation,
          ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
          options: loggedCursorAgentOptions(input.options),
        },
      });

      // Cursor uses cwd for both execution and store lookup; a moved thread keeps its original store.
      const cwd =
        typeof input.options.local?.cwd === "string"
          ? input.options.local.cwd
          : input.options.local?.cwd?.[0];
      const storeCwd = input.storeCwd;
      const storeWorkspace =
        input.operation === "resume" && storeCwd !== undefined ? storeCwd : cwd;
      const redirectedStateRoot =
        storeWorkspace === undefined
          ? undefined
          : yield* cursorDataDirStateRoot(
              path,
              digest,
              hostEnvironment.CURSOR_DATA_DIR,
              storeWorkspace,
            );
      let storeStateRoot = redirectedStateRoot;
      let ownedStoreLease: WorkspaceStoreLease | undefined;
      if (input.options.local?.store === undefined && storeWorkspace !== undefined) {
        if (
          input.operation === "resume" &&
          input.agentId !== undefined &&
          redirectedStateRoot !== undefined
        ) {
          const defaultStateRoot =
            typeof loadedSdk.getDefaultSdkStateRoot === "function"
              ? yield* Effect.try({
                  try: () => loadedSdk.getDefaultSdkStateRoot(storeWorkspace),
                  catch: () => undefined,
                }).pipe(Effect.orElseSucceed(() => undefined))
              : yield* cursorDataDirStateRoot(
                  path,
                  digest,
                  path.join(homeDirectory, ".cursor"),
                  storeWorkspace,
                );
          const resolved = yield* acquireResumeStore(
            storeWorkspace,
            input.agentId,
            redirectedStateRoot,
            defaultStateRoot,
          );
          ownedStoreLease = resolved.lease;
          storeStateRoot = resolved.stateRoot;
        } else {
          ownedStoreLease = yield* acquireWorkspaceStore(
            storeWorkspace,
            redirectedStateRoot,
            `agent.${input.operation}`,
          );
        }
      }
      let storeReleased = false;
      const disposeOwnedStore =
        ownedStoreLease === undefined
          ? Effect.void
          : Effect.suspend(() => {
              if (storeReleased) return Effect.void;
              storeReleased = true;
              return releaseWorkspaceStore(ownedStoreLease);
            });
      const effectiveStore =
        ownedStoreLease === undefined ? input.options.local?.store : ownedStoreLease.store;
      const fallbackStateRoot =
        effectiveStore !== undefined
          ? undefined
          : storeWorkspace !== undefined
            ? storeStateRoot
            : yield* cursorDataDirStateRoot(
                path,
                digest,
                hostEnvironment.CURSOR_DATA_DIR,
                workingDirectory,
              );
      const effectiveOptions: AgentOptions =
        effectiveStore === undefined || effectiveStore === input.options.local?.store
          ? input.options
          : {
              ...input.options,
              local: {
                ...input.options.local,
                store: effectiveStore,
              },
            };

      const { storePlatform, agent } = yield* Effect.gen(function* () {
        if (input.options.local?.sandboxOptions?.enabled === false) {
          yield* primeCursorSandboxSupport(effectiveOptions, {
            workspaceRef: storeWorkspace,
            store: effectiveStore,
            stateRoot: fallbackStateRoot,
          });
        }
        const resolvedStorePlatform =
          input.operation === "resume" &&
          storeCwd !== undefined &&
          storeCwd !== input.options.local?.cwd
            ? yield* Effect.tryPromise({
                try: () =>
                  createAgentPlatform({
                    workspaceRef: storeCwd,
                    ...(effectiveStore === undefined
                      ? storeStateRoot === undefined
                        ? {}
                        : { stateRoot: storeStateRoot }
                      : { localStore: effectiveStore }),
                  }),
                catch: (cause) => runnerError(cause, "agent.resume"),
              })
            : undefined;
        const openedAgent = yield* Effect.tryPromise({
          try: () =>
            input.operation === "create"
              ? Agent.create(effectiveOptions)
              : resolvedStorePlatform === undefined
                ? Agent.resume(input.agentId!, effectiveOptions)
                : resolvedStorePlatform.resumeAgent(input.agentId!, effectiveOptions),
          catch: (cause) => runnerError(cause, `agent.${input.operation}`),
        });
        yield* log({
          direction: "incoming",
          stage: "decoded",
          payload: {
            type: "agent.opened",
            agentId: openedAgent.agentId,
          },
        });
        return { storePlatform: resolvedStorePlatform, agent: openedAgent };
      }).pipe(Effect.onError(() => disposeOwnedStore));
      let shellListener: ((event: CursorBackgroundShellEvent) => void) | undefined;

      const runOptions = {
        runtime: "local" as const,
        ...(cwd === undefined ? {} : { cwd }),
        ...(effectiveStore === undefined ? {} : { store: effectiveStore }),
      };
      let abandonedRunRecoveryAvailable = input.operation === "resume";
      const storeView = async () =>
        storePlatform ??
        (await createAgentPlatform({
          ...(cwd === undefined ? {} : { workspaceRef: cwd }),
          ...(effectiveStore === undefined
            ? fallbackStateRoot === undefined
              ? {}
              : { stateRoot: fallbackStateRoot }
            : { localStore: effectiveStore }),
        }));

      return {
        agentId: agent.agentId,
        send: Effect.fn("CursorAgentSdkSession.send")(function* (sendInput) {
          const context = yield* Effect.context();
          const options = loggedCursorSendOptions(sendInput.options);
          yield* sendInput.resume === true
            ? log({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "run.resume", options },
              })
            : log({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "run.start", message: sendInput.message, options },
              });

          const onBackgroundShell = sendInput.onBackgroundShell;
          if (onBackgroundShell !== undefined) {
            let delivered = Promise.resolve();
            shellListener = (event) => {
              delivered = delivered
                .then(() => Effect.runPromiseWith(context)(onBackgroundShell(event)))
                .catch(() => undefined);
            };
            listenForBackgroundShells(agent.agentId, shellListener);
          }

          let callbacksReady = false;
          const pendingUpdates: Array<InteractionUpdate> = [];
          let callbackFailure: { readonly cause: unknown } | undefined;
          let callbackChain = Promise.resolve();
          let runId = "";
          const dispatchUpdate = (update: InteractionUpdate): Promise<void> => {
            callbackChain = callbackChain
              .then(() => {
                if (callbackFailure !== undefined) {
                  return;
                }
                return Effect.runPromiseWith(context)(
                  log({
                    direction: "incoming",
                    stage: "decoded",
                    payload: {
                      type: "interaction.update",
                      runId,
                      update,
                    },
                  }).pipe(Effect.andThen(sendInput.onDelta?.(update) ?? Effect.void)),
                );
              })
              .catch((cause) => {
                callbackFailure ??= { cause };
              });
            return callbackChain;
          };

          const startSignalFor = (signal: AbortSignal) =>
            sendInput.startSignal ? AbortSignal.any([signal, sendInput.startSignal]) : signal;
          const startSdkRun = (signal: AbortSignal) => {
            if (sendInput.summarize === true) return agent.summarize();
            const options: SendOptions = {
              ...sendInput.options,
              signal: startSignalFor(signal),
              onDelta: async ({ update }) => {
                if (!callbacksReady) {
                  pendingUpdates.push(update);
                  return;
                }
                await dispatchUpdate(update);
              },
            };
            if (sendInput.resume !== true) return agent.send(sendInput.message, options);
            if (agent.resumeTurn === undefined) {
              throw new Error("This Cursor SDK agent cannot resume.");
            }
            return agent.resumeTurn(options);
          };
          const { onStartupPhase, onPromptReady } = sendInput;
          const startWhenReady = (signal: AbortSignal) =>
            onPromptReady === undefined
              ? startSdkRun(signal)
              : listeningForPromptReady(
                  () =>
                    Effect.runPromiseWith(context)(onPromptReady, {
                      signal: startSignalFor(signal),
                    }),
                  () => startSdkRun(signal),
                );
          const startRun = () =>
            Effect.tryPromise({
              try: (signal) =>
                onStartupPhase === undefined
                  ? startWhenReady(signal)
                  : listeningForStartupPhases(
                      (phase) => {
                        void Effect.runPromiseWith(context)(onStartupPhase(phase));
                      },
                      () => startWhenReady(signal),
                    ),
              catch: (cause) =>
                runnerError(cause, sendInput.resume === true ? "run.resume" : "run.start"),
            });
          const run = yield* startRun().pipe(
            Effect.catchIf(
              (error) =>
                sendInput.resume !== true &&
                abandonedRunRecoveryAvailable &&
                isActiveRunConflict(error.cause),
              (error) =>
                Effect.gen(function* () {
                  abandonedRunRecoveryAvailable = false;
                  // Local stores list runs oldest first, so the active run is on the
                  // last page and every page has to be read to reach it.
                  let activeRun: Run | undefined;
                  let cursor: string | undefined;
                  do {
                    const page = yield* Effect.tryPromise({
                      try: () =>
                        storePlatform === undefined
                          ? Agent.listRuns(agent.agentId, {
                              ...runOptions,
                              ...(cursor === undefined ? {} : { cursor }),
                            })
                          : storePlatform.listRuns(
                              agent.agentId,
                              cursor === undefined ? {} : { cursor },
                            ),
                      catch: (cause) => runnerError(cause, "agent.listRuns"),
                    });
                    activeRun =
                      page.items.findLast((candidate) => candidate.status === "running") ??
                      activeRun;
                    cursor = page.nextCursor;
                  } while (cursor !== undefined);
                  if (activeRun === undefined) {
                    return yield* error;
                  }
                  yield* log({
                    direction: "outgoing",
                    stage: "decoded",
                    payload: { type: "run.cancel", runId: activeRun.id },
                  });
                  yield* Effect.tryPromise({
                    try: () =>
                      storePlatform === undefined
                        ? Agent.cancelRun(activeRun.id, runOptions)
                        : storePlatform.cancelRun(activeRun.id),
                    catch: (cause) => runnerError(cause, "agent.cancelRun"),
                  });
                  return yield* startRun();
                }),
            ),
          );
          abandonedRunRecoveryAvailable = false;
          runId = run.id;
          yield* log({
            direction: "incoming",
            stage: "decoded",
            payload: {
              type: "run.started",
              runId: run.id,
              agentId: run.agentId,
            },
          });
          callbacksReady = true;
          for (const update of pendingUpdates) {
            yield* Effect.tryPromise({
              try: () => dispatchUpdate(update),
              catch: (cause) => runnerError(cause, "run.onDelta"),
            });
          }

          return {
            runId: run.id,
            agentId: run.agentId,
            wait: Effect.tryPromise({
              try: async () => {
                const result = await run.wait();
                await callbackChain;
                if (callbackFailure !== undefined) {
                  throw callbackFailure.cause;
                }
                return result;
              },
              catch: (cause) => runnerError(cause, "run.wait"),
            }).pipe(
              Effect.tap((result) =>
                log({
                  direction: "incoming",
                  stage: "decoded",
                  payload: {
                    type: "run.completed",
                    result,
                  },
                }),
              ),
            ),
            steer: Effect.fn("CursorAgentSdkRun.steer")((text: string) =>
              log({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "run.steer",
                  runId: run.id,
                  text,
                },
              }).pipe(
                Effect.andThen(
                  Effect.tryPromise({
                    try: () => run.steer?.(text) ?? Promise.resolve("revert_to_followup" as const),
                    catch: (cause) => runnerError(cause, "run.steer"),
                  }),
                ),
                Effect.tap((outcome) =>
                  log({
                    direction: "incoming",
                    stage: "decoded",
                    payload: {
                      type: "run.steered",
                      runId: run.id,
                      outcome,
                    },
                  }),
                ),
              ),
            ),
            cancel: log({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "run.cancel",
                runId: run.id,
              },
            }).pipe(
              Effect.andThen(
                Effect.tryPromise({
                  try: async () => {
                    try {
                      await run.cancel();
                    } catch (cause) {
                      if (!isCursorCancellationError(cause)) {
                        throw cause;
                      }
                    }
                  },
                  catch: (cause) => runnerError(cause, "run.cancel"),
                }),
              ),
            ),
          } satisfies CursorAgentSdkRun;
        }),
        listMessages: log({
          direction: "outgoing",
          stage: "decoded",
          payload: {
            type: "agent.messages.list",
            agentId: agent.agentId,
          },
        }).pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () =>
                storePlatform === undefined
                  ? Agent.messages.list(agent.agentId, {
                      runtime: "local",
                      ...(cwd === undefined ? {} : { cwd }),
                      ...(effectiveStore === undefined ? {} : { store: effectiveStore }),
                    })
                  : storePlatform.getAgentMessages(agent.agentId),
              catch: (cause) => runnerError(cause, "agent.messages.list"),
            }),
          ),
          Effect.tap((messages) =>
            log({
              direction: "incoming",
              stage: "decoded",
              payload: {
                type: "agent.messages",
                agentId: agent.agentId,
                messages,
              },
            }),
          ),
        ),
        readContextUsage: Effect.tryPromise({
          try: async () => (await storeView()).checkpointStore.loadLatest(agent.agentId),
          catch: (cause) => runnerError(cause, "agent.checkpoint.load"),
        }).pipe(
          Effect.map((checkpoint) => {
            const usage = Option.getOrUndefined(decodeCursorCheckpoint(checkpoint))?.tokenDetails;
            // An unset protobuf message reads as zeros.
            return usage === undefined || usage.maxTokens === 0 ? undefined : usage;
          }),
        ),
        runCheckpointed: (runId) =>
          Effect.tryPromise({
            try: async () => {
              const { store } = await storeView();
              let run: RunRecord | null | undefined;
              if (runId !== undefined) {
                run = await store.getRun(agent.agentId, runId);
              } else {
                let cursor: string | undefined;
                do {
                  const page = await store.listRuns(
                    agent.agentId,
                    cursor === undefined ? {} : { cursor },
                  );
                  for (const candidate of page.items) {
                    if (!run || candidate.turnNumber >= run.turnNumber) run = candidate;
                  }
                  cursor = page.nextCursor;
                } while (cursor !== undefined);
              }
              const checkpoint = run?.latestCheckpointRef?.blobId;
              return checkpoint !== undefined && checkpoint !== run?.startCheckpointRef?.blobId;
            },
            catch: (cause) => runnerError(cause, "agent.run.get"),
          }),
        rewindAfterRun: (runId) =>
          log({
            direction: "outgoing",
            stage: "decoded",
            payload: { type: "agent.rewind", agentId: agent.agentId, afterRunId: runId },
          }).pipe(
            Effect.andThen(
              Effect.tryPromise({
                try: async () => {
                  const { store, checkpointStore } = await storeView();
                  const runs: Array<RunRecord> = [];
                  let cursor: string | undefined;
                  do {
                    const page = await store.listRuns(
                      agent.agentId,
                      cursor === undefined ? {} : { cursor },
                    );
                    runs.push(...page.items);
                    cursor = page.nextCursor;
                  } while (cursor !== undefined);
                  const kept = runs.find((candidate) => candidate.runId === runId);
                  if (kept === undefined) {
                    throw new Error(`Cursor agent ${agent.agentId} has no run ${runId}.`);
                  }
                  const unwound = runs
                    .filter((candidate) => candidate.turnNumber > kept.turnNumber)
                    .toSorted((a, b) => a.turnNumber - b.turnNumber)[0];
                  if (unwound === undefined) return;
                  const anchor = unwound.startCheckpointRef?.blobId;
                  if (anchor === undefined) {
                    throw new Error(`Cursor run ${unwound.runId} has no starting checkpoint.`);
                  }
                  const blobStore = await checkpointStore.getBlobStore(agent.agentId);
                  const getBlob =
                    typeof blobStore === "object" && blobStore !== null
                      ? Reflect.get(blobStore, "getBlob")
                      : undefined;
                  if (typeof getBlob !== "function") {
                    throw new Error("Cursor's checkpoint store cannot read blobs.");
                  }
                  const bytes: unknown = await getBlob.call(
                    blobStore,
                    undefined,
                    Buffer.from(anchor, "hex"),
                  );
                  if (!(bytes instanceof Uint8Array)) {
                    throw new Error(`Cursor checkpoint ${anchor} is missing.`);
                  }
                  // Checkpoints are content-addressed, so re-saving the anchor's bytes moves the
                  // agent's head back to that exact root, like cursor-agent's latestRootBlobId reset.
                  await checkpointStore.saveCheckpoint(agent.agentId, { toBinary: () => bytes });
                },
                catch: (cause) => runnerError(cause, "agent.rewind"),
              }),
            ),
          ),
        close: log({
          direction: "outgoing",
          stage: "decoded",
          payload: {
            type: "agent.close",
            agentId: agent.agentId,
          },
        }).pipe(
          Effect.andThen(
            Effect.try({
              try: () => {
                // A resumed session may already listen for this agent.
                if (backgroundShellListeners.get(agent.agentId) === shellListener) {
                  backgroundShellListeners.delete(agent.agentId);
                }
                agent.close();
              },
              catch: (cause) => runnerError(cause, "agent.close"),
            }),
          ),
          Effect.ensuring(disposeOwnedStore),
        ),
      } satisfies CursorAgentSdkSession;
    }),
    assertComplete: Effect.void,
  });
});

export const layer = Layer.effect(
  CursorAgentSdkRunner,
  Effect.gen(function* () {
    const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
    return yield* makeCursorAgentSdkRunner((input) =>
      makeCursorAgentSdkProtocolLogger({
        nativeEventLogger,
        threadId: input.threadId,
        providerSessionId: input.providerSessionId,
      }),
    );
  }),
);
