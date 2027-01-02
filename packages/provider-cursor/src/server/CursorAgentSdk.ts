import type {
  AgentMessage,
  AgentOptions,
  CursorAgentPlatform,
  InteractionUpdate,
  Run,
  RunRecord,
  RunResult,
  SDKConnectionState,
  SDKUserMessage,
  SendOptions,
  SteerAckOutcome,
  ToolApprovalDecision,
  ToolApprovalHandler,
  ToolApprovalRequest,
} from "@cursor/sdk";
import * as NodeAsyncHooks from "node:async_hooks";
import { NonNegativeInt, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderSession } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { CheckoutInvestigationRequest } from "./checkoutInvestigation.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { type CursorForkSource, prepareCursorFork } from "./cursorFork.ts";
import { makeMcpLeaseCache } from "./mcpLeaseCache.ts";
import { withCursorStartupRequests } from "./startupRequests.ts";
import {
  CURSOR_QUESTION_UNANSWERED,
  type CursorQuestionHandler,
  cursorQuestionTools,
} from "./questions.ts";
import {
  type CursorWebTaskUpdate,
  type CursorWebToolUpdate,
  forwardCursorWebTools,
} from "./webTools.ts";
import { bindCursorRequestContext, type CursorRequestContextEdits } from "./requestContext.ts";
import {
  clearStoredGoal,
  controlRunGoal,
  type CursorClearedGoal,
  type CursorGoalHandler,
  type CursorNativeGoal,
  readStoredGoal,
} from "./nativeGoal.ts";
import { steerWithImages } from "./steerImages.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { type CursorWorkerEnvironment, cursorStoreRoot } from "./workerEnvironment.ts";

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
  /** With "create", the new agent starts from a copy of this saved conversation. */
  readonly forkFrom?: CursorForkSource;
  // Credential callbacks cannot cross the worker boundary.
  readonly options: Omit<AgentOptions, "apiKey"> & { readonly apiKey?: string };
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  /** Laid over the host's environment in the worker. The in-process runner ignores it. */
  readonly env?: CursorWorkerEnvironment;
}

/** The SDK's updates for a run, with its connection state and web tool calls in the same order. */
export type CursorAgentSdkUpdate =
  | InteractionUpdate
  | CursorWebToolUpdate
  | CursorWebTaskUpdate
  | ({ readonly type: "connection-state" } & SDKConnectionState);

/**
 * Decides one operation a run asks approval for, once earlier updates are delivered.
 * Interrupted when the run withdraws the request or ends.
 */
export type CursorToolApprovalHandler = (
  request: ToolApprovalRequest,
) => Effect.Effect<ToolApprovalDecision>;

/** The answer to a request nobody can decide. */
export const CURSOR_TOOL_APPROVAL_UNAVAILABLE: ToolApprovalDecision = {
  kind: "rejected",
  reason: "This action needs the user's approval, and no answer is available.",
};

export interface CursorAgentSdkSendInput<Error> {
  readonly message: string | SDKUserMessage;
  readonly options?: Omit<SendOptions, "onDelta" | "signal">;
  readonly startSignal?: AbortSignal;
  readonly onDelta?: (update: CursorAgentSdkUpdate) => Effect.Effect<void, Error>;
  readonly onToolApproval?: CursorToolApprovalHandler;
  /** Offers the run T3's question tool. */
  readonly onQuestion?: CursorQuestionHandler;
  /** Runs `agent.summarize()` instead, which takes no message or options. */
  readonly summarize?: boolean;
  /** Continues the interrupted turn without sending a message. */
  readonly resume?: boolean;
  /** Applied to this run's request context when the session `editsRequestContext`. */
  readonly requestContext?: CursorRequestContextEdits;
  /**
   * Runs, in order, when a background shell this agent starts from now on starts and when it
   * ends, which is often long after the run.
   */
  readonly onBackgroundShell?: (event: CursorBackgroundShellEvent) => Effect.Effect<void>;
  /** Runs as the SDK enters each slow step of preparing the run, before the run starts. */
  readonly onStartupPhase?: (phase: string) => Effect.Effect<void>;
  /** Runs once the run is prepared. The prompt goes out only after this succeeds. */
  readonly onPromptReady?: ProviderAdapterTurnInput["onPromptOffer"];
  /** Follows and controls the conversation's goal, in order with `onDelta`. */
  readonly onGoal?: CursorGoalHandler;
}

interface CursorBackgroundShellRef {
  /** The shell id Cursor gave the agent. */
  readonly id: string;
  readonly pid: number | undefined;
  readonly command: string;
}

export type CursorBackgroundShellEvent =
  | (CursorBackgroundShellRef & {
      readonly type: "started";
      /** The call that launched it, which ran first if the command moved to the background. */
      readonly toolCallId?: string | undefined;
      readonly stop: () => void;
    })
  | (CursorBackgroundShellRef & {
      readonly type: "ended";
      /** Killed by the agent or by `stop`, rather than exiting by itself. */
      readonly stopped: boolean;
      readonly exitCode: number | undefined;
      /** The file Cursor logs the shell's output to. */
      readonly outputPath: string | undefined;
    })
  | {
      /**
       * The worker crashed and took these shells with it. One event holds them all, because the
       * server decides once per run whether to wake the thread.
       */
      readonly type: "lost";
      readonly ids: ReadonlyArray<string>;
    };

type SteerImages = SDKUserMessage["images"];

export interface CursorAgentSdkRun {
  readonly runId: string;
  readonly agentId: string;
  readonly wait: Effect.Effect<RunResult, CursorAgentSdkRunnerError>;
  readonly cancel: Effect.Effect<void, CursorAgentSdkRunnerError>;
  /** Absent on test doubles that never steer. The live runner always sets it. */
  readonly steer?: (
    text: string,
    images?: SteerImages,
  ) => Effect.Effect<SteerAckOutcome, CursorAgentSdkRunnerError>;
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
   * `null` rewinds a forked agent to the conversation it was copied with, and resolves false
   * without a change when the agent was created empty.
   */
  readonly rewindAfterRun?: (
    runId: string | null,
  ) => Effect.Effect<boolean, CursorAgentSdkRunnerError>;
  /** Whether `send` applies `requestContext`. Absent on test doubles and unpatched SDKs. */
  readonly editsRequestContext?: boolean;
  /** The goal on the latest checkpoint. */
  readonly readGoal?: Effect.Effect<CursorNativeGoal | null, CursorAgentSdkRunnerError>;
  /** Removes the goal in a run of its own, which `rewindAfterRun` can undo or keep. */
  readonly clearGoal?: Effect.Effect<CursorClearedGoal | null, CursorAgentSdkRunnerError>;
  /** False once an out-of-process worker has terminated or started closing; absent on in-process sessions. */
  readonly isAlive?: () => boolean;
  /** Completes once `isAlive` turns false; absent on in-process sessions. */
  readonly ended?: Effect.Effect<void>;
  readonly close: Effect.Effect<void, CursorAgentSdkRunnerError>;
  /** Closes a session opened from `forkFrom` and deletes its copy, which nobody took. */
  readonly discard?: Effect.Effect<void>;
}

export interface CursorAgentSdkTextGenerateInput {
  readonly prompt: string;
  readonly images?: SDKUserMessage["images"];
  readonly apiKey: string;
  readonly model: NonNullable<AgentOptions["model"]>;
  readonly cwd: string;
  readonly stateRoot: string;
  readonly env?: CursorWorkerEnvironment;
  /** Lets the run read a checkout. `cwd` remains the empty folder the SDK works in. */
  readonly investigation?: CheckoutInvestigationRequest;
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
  readonly hasRequestContext?: boolean;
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
        readonly update: CursorAgentSdkUpdate;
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
        /** Images sent with the steer stay out of the log. */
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
        readonly afterRunId: string | null;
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
  requestContext?: CursorRequestContextEdits,
): CursorAgentSdkLoggedSendOptions {
  const context = requestContext === undefined ? {} : { hasRequestContext: true };
  if (options === undefined) {
    return context;
  }
  const mcpServerNames =
    options.mcpServers === undefined ? undefined : Object.keys(options.mcpServers).toSorted();
  return {
    ...context,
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
  readonly toolCallId?: unknown;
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
  hooks[BACKGROUND_SHELL_HOOK] ??= ({
    conversationId,
    toolCallId,
    command,
    shell,
  }: CursorBackgroundShell) => {
    const notify =
      typeof conversationId === "string" ? backgroundShellListeners.get(conversationId) : undefined;
    if (notify === undefined) return;
    const ref = {
      id: String(shell.id),
      pid: typeof shell.pid === "number" ? shell.pid : undefined,
      command: typeof command === "string" ? command : "",
    };
    notify({
      ...ref,
      type: "started",
      ...(typeof toolCallId === "string" ? { toolCallId } : {}),
      stop: () => shell.abort(),
    });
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

// The SDK keeps context summaries out of onDelta and reports them only on the run's stream,
// which ends with the run. Reading it also keeps the SDK from buffering messages nobody reads.
async function forwardSummaries(run: Run, forward: (update: InteractionUpdate) => void) {
  for await (const message of run.stream()) {
    if (message.type !== "summary") continue;
    forward(
      message.status === "running"
        ? { type: "summary-started" }
        : {
            type: "summary-completed",
            ...(message.status === "error" ? { failed: true } : {}),
            ...(message.fallback === true ? { fallback: true } : {}),
          },
    );
  }
}

export const makeCursorAgentSdkRunner = Effect.fn("makeCursorAgentSdkRunner")(function* (
  protocolLoggerFor: (input: CursorAgentSdkOpenInput) => CursorAgentSdkProtocolLogger | undefined,
  /** Keeps agents' history under this home when the process runs with another one. */
  storeHome?: string,
) {
  const sdk = yield* CursorSdk.CursorSdk;
  forwardCursorWebTools();
  const platform = yield* HostProcess.Platform;
  const storeLocation = (workspaceRef: string) =>
    storeHome === undefined
      ? { workspaceRef }
      : {
          workspaceRef,
          stateRoot: cursorStoreRoot(
            sdk.load().getDefaultSdkStateRoot,
            storeHome,
            workspaceRef,
            platform,
          ),
        };

  // Prime with cursorsandbox before any Full access run; the SDK caches sandbox support per process.
  const sandboxSupportPrimeStarted = yield* Ref.make(false);
  const sandboxSupportPrimed = yield* Deferred.make<void>();
  const primeCursorSandboxSupport = Effect.fn("CursorAgentSdkRunner.primeSandboxSupport")(
    function* (options: AgentOptions) {
      if (yield* Ref.getAndSet(sandboxSupportPrimeStarted, true)) {
        return yield* Deferred.await(sandboxSupportPrimed);
      }
      yield* Effect.tryPromise({
        try: async () => {
          const cwd = typeof options.local?.cwd === "string" ? options.local.cwd : undefined;
          const platform = await sdk
            .load()
            .createAgentPlatform(cwd === undefined ? {} : storeLocation(cwd));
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
    readonly store: DisposableCursorLocalStore;
    platform: Promise<CursorAgentPlatform> | undefined;
    users: number;
  }
  const workspaceStores = new Map<string, WorkspaceStoreLease>();
  const workspaceStoreLock = yield* Semaphore.make(1);
  const acquireWorkspaceStore = (workspaceRef: string, method: string) =>
    workspaceStoreLock.withPermits(1)(
      Effect.suspend(() => {
        const existing = workspaceStores.get(workspaceRef);
        if (existing !== undefined) {
          existing.users += 1;
          return Effect.succeed(existing);
        }
        return Effect.tryPromise({
          try: async () => {
            const candidate = await sdk
              .loadSqlite()
              .SqliteLocalAgentStore.open(storeLocation(workspaceRef));
            return isDisposableCursorLocalStore(candidate) ? candidate : undefined;
          },
          catch: (cause) => runnerError(cause, method),
        }).pipe(
          Effect.map((opened) => {
            if (opened === undefined) return undefined;
            const lease: WorkspaceStoreLease = {
              // T3 persists its own event log and does not tail SDK run events.
              store: Object.assign(opened, { persistRunEvents: false }),
              platform: undefined,
              users: 1,
            };
            workspaceStores.set(workspaceRef, lease);
            return lease;
          }),
        );
      }),
    );
  const releaseWorkspaceStore = (workspaceRef: string, lease: WorkspaceStoreLease) =>
    workspaceStoreLock.withPermits(1)(
      Effect.suspend(() => {
        lease.users -= 1;
        if (lease.users > 0) return Effect.void;
        if (workspaceStores.get(workspaceRef) === lease) {
          workspaceStores.delete(workspaceRef);
        }
        return Effect.tryPromise({
          try: () => lease.store.dispose(),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }),
    );

  // The SDK caches its model catalog on the platform, and `Agent.create` with a custom store
  // builds a new platform every time.
  const workspacePlatform = (workspaceRef: string, lease: WorkspaceStoreLease) =>
    (lease.platform ??= sdk
      .load()
      .createAgentPlatform({ workspaceRef, localStore: lease.store })
      .catch((cause) => {
        lease.platform = undefined;
        throw cause;
      }));

  return CursorAgentSdkRunner.of({
    open: Effect.fn("CursorAgentSdkRunner.open")(function* (input) {
      const { Agent, createAgentPlatform } = yield* Effect.try({
        try: sdk.load,
        catch: (cause) => runnerError(cause, `agent.${input.operation}`),
      });
      if (input.options.local?.sandboxOptions?.enabled === false) {
        // Runs once per process, so a cancelled fork must not cut it short.
        yield* Effect.uninterruptible(primeCursorSandboxSupport(input.options));
      }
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
      const ownedStoreLease =
        input.options.local?.store === undefined && storeWorkspace !== undefined
          ? yield* acquireWorkspaceStore(storeWorkspace, `agent.${input.operation}`)
          : undefined;
      let storeReleased = false;
      const disposeOwnedStore =
        ownedStoreLease === undefined || storeWorkspace === undefined
          ? Effect.void
          : Effect.suspend(() => {
              if (storeReleased) return Effect.void;
              storeReleased = true;
              return releaseWorkspaceStore(storeWorkspace, ownedStoreLease);
            });
      const effectiveStore =
        ownedStoreLease === undefined ? input.options.local?.store : ownedStoreLease.store;
      // Set on the agent because `agent.summarize()` takes no options. An agent runs one turn at a time.
      let connectionListener: ((state: SDKConnectionState) => void) | undefined;
      const effectiveOptions: AgentOptions = {
        ...input.options,
        local: {
          ...input.options.local,
          ...(effectiveStore === undefined ? {} : { store: effectiveStore }),
          onConnectionStateChange: (state) => connectionListener?.(state),
        },
      };

      let discardFork: Effect.Effect<void> | undefined;
      const { storePlatform, agent } = yield* Effect.gen(function* () {
        const forkFrom = input.operation === "create" ? input.forkFrom : undefined;
        const forkedAgentId =
          forkFrom === undefined
            ? undefined
            : yield* Effect.scoped(
                Effect.gen(function* () {
                  const lease =
                    ownedStoreLease === undefined
                      ? undefined
                      : yield* Effect.acquireRelease(
                          acquireWorkspaceStore(forkFrom.storeCwd, "agent.fork"),
                          (lease) =>
                            lease === undefined
                              ? Effect.void
                              : releaseWorkspaceStore(forkFrom.storeCwd, lease),
                        );
                  const fork = yield* prepareCursorFork({
                    source: forkFrom,
                    sourceStore: lease?.store ?? input.options.local?.store,
                    targetStore: effectiveStore,
                    targetCwd: storeWorkspace,
                    name: input.options.name,
                    createAgentPlatform,
                    toError: (cause) => runnerError(cause, "agent.fork"),
                  });
                  discardFork = fork.discard;
                  yield* fork.copy;
                  return fork.agentId;
                }),
              );
        const resolvedStorePlatform =
          input.operation === "resume" &&
          storeCwd !== undefined &&
          storeCwd !== input.options.local?.cwd
            ? yield* Effect.tryPromise({
                try: () =>
                  createAgentPlatform({
                    workspaceRef: storeCwd,
                    ...(effectiveStore === undefined ? {} : { localStore: effectiveStore }),
                  }),
                catch: (cause) => runnerError(cause, "agent.resume"),
              })
            : undefined;
        const openedAgent = yield* Effect.tryPromise({
          try: () =>
            forkedAgentId !== undefined
              ? Agent.resume(forkedAgentId, effectiveOptions)
              : input.operation === "create"
                ? ownedStoreLease === undefined || storeWorkspace === undefined
                  ? Agent.create(effectiveOptions)
                  : workspacePlatform(storeWorkspace, ownedStoreLease).then((shared) =>
                      shared.createAgent(effectiveOptions),
                    )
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
      }).pipe(
        Effect.onError(() => (discardFork ?? Effect.void).pipe(Effect.andThen(disposeOwnedStore))),
      );
      let shellListener: ((event: CursorBackgroundShellEvent) => void) | undefined;
      const mcpLeases = makeMcpLeaseCache();
      const requestContext = bindCursorRequestContext(agent.agentId);
      const sessionClosed = Deferred.makeUnsafe<void>();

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
          ...(effectiveStore === undefined ? {} : { localStore: effectiveStore }),
        }));

      const session = {
        agentId: agent.agentId,
        editsRequestContext: requestContext !== undefined,
        send: Effect.fn("CursorAgentSdkSession.send")(function* (sendInput) {
          const context = yield* Effect.context();
          requestContext?.bind(sendInput.requestContext);
          const options = loggedCursorSendOptions(sendInput.options, sendInput.requestContext);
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
          const pendingUpdates: Array<CursorAgentSdkUpdate> = [];
          let callbackFailure: { readonly cause: unknown } | undefined;
          let callbackChain = Promise.resolve();
          let runId = "";
          const dispatchUpdate = (update: CursorAgentSdkUpdate): Promise<void> => {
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

          const receiveUpdate = async (update: CursorAgentSdkUpdate) => {
            if (!callbacksReady) {
              pendingUpdates.push(update);
              return;
            }
            await dispatchUpdate(update);
          };

          connectionListener = (state) => {
            void receiveUpdate({ type: "connection-state", ...state });
          };

          const { onToolApproval, onQuestion } = sendInput;
          const updatesDelivered = Deferred.makeUnsafe<void>();
          const runEnded = Deferred.makeUnsafe<void>();
          const askUser = async <Answer>(
            ask: Effect.Effect<Answer>,
            unanswered: Answer,
            signal: AbortSignal | undefined,
          ) => {
            const exit = await Effect.runPromiseExitWith(context)(
              Deferred.await(updatesDelivered).pipe(
                Effect.andThen(Effect.promise(() => callbackChain)),
                Effect.andThen(
                  Effect.suspend(() =>
                    callbackFailure === undefined ? ask : Effect.succeed(unanswered),
                  ),
                ),
                Effect.raceFirst(
                  Effect.raceFirst(Deferred.await(runEnded), Deferred.await(sessionClosed)).pipe(
                    Effect.as(unanswered),
                  ),
                ),
              ),
              signal === undefined ? undefined : { signal },
            );
            return Exit.isSuccess(exit) ? exit.value : unanswered;
          };
          const toolApproval: ToolApprovalHandler | undefined =
            onToolApproval === undefined
              ? undefined
              : (request, { signal }) =>
                  askUser(
                    Effect.suspend(() => onToolApproval(request)),
                    CURSOR_TOOL_APPROVAL_UNAVAILABLE,
                    signal,
                  );
          const customTools =
            onQuestion === undefined
              ? undefined
              : cursorQuestionTools((request, signal) =>
                  askUser(
                    Effect.suspend(() => onQuestion(request)),
                    CURSOR_QUESTION_UNANSWERED,
                    signal,
                  ),
                );

          const { onGoal } = sendInput;
          const releaseGoal =
            onGoal === undefined || sendInput.summarize === true
              ? undefined
              : controlRunGoal(agent.agentId, (goal, continuing) => {
                  const answer = callbackChain
                    .then(() =>
                      callbackFailure === undefined
                        ? Effect.runPromiseWith(context)(onGoal(goal, continuing))
                        : false,
                    )
                    .catch(() => false);
                  callbackChain = answer.then(() => undefined);
                  return answer;
                });

          const startSignalFor = (signal: AbortSignal) =>
            sendInput.startSignal ? AbortSignal.any([signal, sendInput.startSignal]) : signal;
          const startSdkRun = (signal: AbortSignal) => {
            if (sendInput.summarize === true) return agent.summarize();
            const options: SendOptions = {
              ...sendInput.options,
              ...(toolApproval === undefined && customTools === undefined
                ? {}
                : {
                    local: {
                      ...sendInput.options?.local,
                      ...(toolApproval === undefined ? {} : { onToolApproval: toolApproval }),
                      ...(customTools === undefined ? {} : { customTools }),
                    },
                  }),
              signal: startSignalFor(signal),
              onDelta: ({ update }) => receiveUpdate(update),
            };
            if (sendInput.resume !== true) return agent.send(sendInput.message, options);
            if (agent.resumeTurn === undefined) {
              throw new Error("This Cursor SDK agent cannot resume.");
            }
            return agent.resumeTurn(options);
          };
          const { onStartupPhase, onPromptReady } = sendInput;
          // `summarize` takes no servers and leaves the kept connections for the next turn.
          const startLeasedRun = (signal: AbortSignal) =>
            sendInput.summarize === true
              ? startSdkRun(signal)
              : mcpLeases.run(sendInput.options?.mcpServers, () => startSdkRun(signal));
          const startWhenReady = (signal: AbortSignal) =>
            withCursorStartupRequests((closeStartupRequests) =>
              listeningForPromptReady(
                async () => {
                  closeStartupRequests();
                  if (onPromptReady === undefined) return;
                  await Effect.runPromiseWith(context)(onPromptReady, {
                    signal: startSignalFor(signal),
                  });
                },
                () => startLeasedRun(signal),
              ),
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
            // The SDK takes the goal controls while it starts the run.
            Effect.ensuring(Effect.sync(() => releaseGoal?.())),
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
          const summariesForwarded = forwardSummaries(run, dispatchUpdate).catch(() => undefined);
          yield* Deferred.succeed(updatesDelivered, undefined);

          return {
            runId: run.id,
            agentId: run.agentId,
            wait: Effect.tryPromise({
              try: async () => {
                const result = await run.wait();
                await summariesForwarded;
                await callbackChain;
                if (callbackFailure !== undefined) {
                  throw callbackFailure.cause;
                }
                return result;
              },
              catch: (cause) => runnerError(cause, "run.wait"),
            }).pipe(
              Effect.ensuring(Deferred.succeed(runEnded, undefined)),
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
            steer: Effect.fn("CursorAgentSdkRun.steer")((text: string, images?: SteerImages) =>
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
                    try: () => steerWithImages(run, text, images),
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
        readGoal: Effect.tryPromise({
          try: async () => readStoredGoal((await storeView()).checkpointStore, agent.agentId),
          catch: (cause) => runnerError(cause, "agent.goal"),
        }),
        clearGoal: Effect.tryPromise({
          try: async () => clearStoredGoal(await storeView(), agent.agentId),
          catch: (cause) => runnerError(cause, "agent.goal"),
        }),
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
                  if (kept === undefined && runId !== null) {
                    throw new Error(`Cursor agent ${agent.agentId} has no run ${runId}.`);
                  }
                  const unwound = runs
                    .filter((candidate) => candidate.turnNumber > (kept?.turnNumber ?? 0))
                    .toSorted((a, b) => a.turnNumber - b.turnNumber)[0];
                  if (unwound === undefined) return true;
                  const anchor = unwound.startCheckpointRef?.blobId;
                  if (anchor === undefined && kept === undefined) return false;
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
                  return true;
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
                Deferred.doneUnsafe(sessionClosed, Exit.void);
                // A resumed session may already listen for this agent.
                if (backgroundShellListeners.get(agent.agentId) === shellListener) {
                  backgroundShellListeners.delete(agent.agentId);
                }
                mcpLeases.close();
                requestContext?.release();
                agent.close();
              },
              catch: (cause) => runnerError(cause, "agent.close"),
            }),
          ),
          Effect.ensuring(disposeOwnedStore),
        ),
      } satisfies CursorAgentSdkSession;
      if (discardFork === undefined) return session;
      // The store must still be open when the copy goes.
      const discard = discardFork.pipe(
        Effect.ensuring(Effect.ignore(session.close)),
        Effect.uninterruptible,
      );
      return { ...session, discard } satisfies CursorAgentSdkSession;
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
