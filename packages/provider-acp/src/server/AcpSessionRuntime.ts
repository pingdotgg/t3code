import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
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
import {
  trackAgentProcess,
  AgentScope,
  AgentScopeThreadId,
  createScopeStopper,
  exitSignalFromCause,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";
import {
  collectSessionConfigOptionValues,
  extractModelConfigId,
  findModelConfigOption,
  findSessionConfigOption,
  parseSessionModeState,
  sessionUpdateIsReplay,
  type SessionLoadGate,
  type AcpSessionModeState,
} from "./runtimeModel.ts";

function formatConfigOptionValue(value: string | boolean): string {
  return JSON.stringify(value);
}

export interface AcpSessionEventStreamBarrier {
  readonly _tag: "EventStreamBarrier";
  readonly acknowledge: Deferred.Deferred<void>;
}

export type AcpSessionRuntimeEvent =
  | {
      readonly _tag: "AvailableCommandsUpdated";
      readonly availableCommands: ReadonlyArray<EffectAcpSchema.AvailableCommand>;
    }
  | {
      readonly _tag: "ConfigOptionsUpdated";
      readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
    }
  | AcpSessionEventStreamBarrier
  | {
      readonly _tag: "ConnectionTerminated";
      readonly error: EffectAcpErrors.AcpError;
    };

// A live child that never answers the handshake would otherwise hold the start open forever.
const startupRequestTimeout = Duration.seconds(90);
const cancelTimeout = Duration.seconds(15);
const maxStartupMetadataUpdates = 32;
// Antigravity can emit an accepted 16 KiB Google authorization URL on stderr.
const maxStderrChunkLength = 32_768;

export interface AcpSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
  readonly shell?: false;
}

// A provided env is the complete child environment, as in OpenCodeRuntime. Extending it would
// put back variables the AppImage scrub deleted, such as a mount-only LD_LIBRARY_PATH.
const spawnExtendsEnv = (spawn: AcpSpawnInput): boolean =>
  spawn.extendEnv ?? spawn.env === undefined;

export interface AcpSessionRuntimeOptions {
  readonly spawn: AcpSpawnInput;
  readonly cwd: string;
  readonly resumeSessionId?: string;
  readonly resumeMethod?: "load" | "resume";
  readonly interruptPromptOnCancel?: boolean;
  readonly cancelBehavior?: "interrupt" | "wait-for-prompt";
  readonly clientCapabilities?: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: {
    readonly name: string;
    readonly title?: string;
    readonly version: string;
  };
  /** A function picks the method from the negotiated agent's advertised `authMethods`. */
  readonly authMethodId?:
    | string
    | ((initializeResult: EffectAcpSchema.InitializeResponse) => string | undefined);
  /** Authenticate before opening: Antigravity selects its credential source from the method. */
  readonly authenticateEagerly?: boolean;
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  /**
   * Servers session setup never leaves out. When an agent rejects setup, it is sent once more with
   * only these, so one server that cannot start does not cost the session. Unset, none is kept.
   */
  readonly requiredMcpServerNames?: ReadonlyArray<string>;
  /** The caller starts over after a failed start, so servers are not left out to get this one open. */
  readonly setupWillRetry?: boolean;
  /**
   * What the caller's previous start reported through `onMcpSetupRejection`. A rejection that
   * repeats it is not a passing outage, so the servers are left out even while the caller retries.
   */
  readonly priorMcpSetupRejection?: string;
  /** A rejected setup whose cause will not pass by itself: a failed launch or a refused request. */
  readonly onMcpSetupRejection?: (rejection: string) => Effect.Effect<void>;
  /** Sent on every session/new, load, resume and fork; omitting them clears an agent's stored roots. */
  readonly additionalDirectories?: ReadonlyArray<string>;
  /** The thread's other folders, sent the same way when the agent advertises the capability. */
  readonly extraRoots?: ReadonlyArray<string>;
  /** Session `_meta`, chosen from the negotiated agent before each session setup or activation. */
  readonly sessionMeta?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
  ) => EffectAcpSchema.NewSessionRequest["_meta"] | undefined;
  readonly transformStdout?: EffectAcpClient.AcpClientOptions["transformStdout"];
  readonly transformSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
  /** Redact secrets before logging. Failure closes the runtime. */
  readonly onStderr?: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Disable only for non-interactive discovery that must surface auth-required immediately. */
  readonly authenticateOnAuthRequired?: boolean;
  readonly onInitialized?: (
    result: EffectAcpSchema.InitializeResponse,
  ) => Effect.Effect<void, never>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  /** Only for dedicated first-party flavors whose agent takes HTTP MCP servers without advertising them. */
  readonly acceptsUnadvertisedHttpMcp?: boolean;
  readonly requestLogger?: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly protocolLogging?: {
    readonly logIncoming?: boolean;
    readonly logOutgoing?: boolean;
    readonly logger?: (event: EffectAcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  };
  readonly onIncomingRequest?: EffectAcpClient.AcpClientOptions["onIncomingRequest"];
  readonly onTermination?: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly onOutgoingResponseFailure?: EffectAcpClient.AcpClientOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: EffectAcpClient.AcpClientOptions["onOutgoingResponse"];
  readonly onUndecodableNotification?: EffectAcpClient.AcpClientOptions["onUndecodableNotification"];
  /** Unadvertised model IDs accepted by the config option; the agent validates them. */
  readonly customModels?: ReadonlyArray<string>;
}

export interface AcpSessionRequestLogEvent {
  readonly method: string;
  readonly payload: unknown;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: unknown;
  readonly cause?: Cause.Cause<EffectAcpErrors.AcpError>;
}

export function selectAcpAgentAuthMethod(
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

export const acceptsHttpMcpServers = (
  initializeResult: EffectAcpSchema.InitializeResponse,
  acceptsUnadvertisedHttpMcp?: boolean,
): boolean =>
  initializeResult.agentCapabilities?.mcpCapabilities?.http === true ||
  acceptsUnadvertisedHttpMcp === true;

export interface AcpSessionRuntimeStartResult {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly sessionSetupResult:
    | EffectAcpSchema.ForkSessionResponse
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse;
  readonly modelConfigId: string | undefined;
  readonly acceptsHttpMcpServers?: boolean;
  /** Set when the agent rejected setup with the full MCP server list and accepted it without these. */
  readonly droppedMcpServers?: AcpDroppedMcpServers;
}

/** Never the agent's own error text, which can quote commands, URLs and headers. */
interface AcpDroppedMcpServers {
  readonly names: ReadonlyArray<string>;
  /** The one left-out server the agent's error mentions, when it mentions exactly one. */
  readonly named?: string;
  /** What the agent's error says went wrong, when it says so in a form every agent uses. */
  readonly cause?: AcpMcpFailureCause;
  readonly code: number;
}

type AcpMcpFailureCause =
  | { readonly kind: "launch" }
  | { readonly kind: "http"; readonly status: number };

const HTTP_STATUS = /\bHTTP[ /:]{1,3}(?:\d\.\d )?([1-5]\d\d)\b/u;
const LAUNCH_FAILURE =
  /\b(?:ENOENT|EACCES)\b|could not (?:launch|spawn|start)|failed to (?:launch|spawn|start)|command not found|no such file/iu;

function mcpFailureCause(text: string): AcpMcpFailureCause | undefined {
  const status = HTTP_STATUS.exec(text)?.[1];
  if (status !== undefined) return { kind: "http", status: Number(status) };
  return LAUNCH_FAILURE.test(text) ? { kind: "launch" } : undefined;
}

// "Failed to start" is also what a server that is still coming up looks like; these are not.
const COMMAND_CANNOT_RUN = /\b(?:ENOENT|EACCES)\b|command not found|no such file or directory/iu;

/**
 * Whether retrying cannot help: a command that is missing or not executable, or a refused request.
 * A timeout, a refused connection, a 429 or a 5xx may pass, so those keep the caller's retries.
 */
const isLastingMcpFailure = (cause: AcpMcpFailureCause | undefined, text: string) =>
  cause !== undefined &&
  (cause.kind === "launch"
    ? COMMAND_CANNOT_RUN.test(text)
    : cause.status >= 400 && cause.status < 500 && cause.status !== 408 && cause.status !== 429);

const MCP_ERROR_TEXT_LIMIT = 4_096;
const isNameCharacter = (character: string | undefined) =>
  character !== undefined && /[\w-]/u.test(character);

/** Whole-name occurrences only, so a server called `a` is not found in every sentence. */
function mentionsName(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    if (!isNameCharacter(text[at - 1]) && !isNameCharacter(text[at + name.length])) return true;
  }
  return false;
}

function mcpErrorText(error: EffectAcpErrors.AcpRequestError): string {
  const data: unknown = error.data;
  return [
    error.errorMessage,
    ...(typeof data === "string" ? [data] : []),
    ...(typeof data === "object" && data !== null
      ? Object.values(data).filter((value) => typeof value === "string")
      : []),
  ]
    .slice(0, 8)
    .map((part) => part.slice(0, MCP_ERROR_TEXT_LIMIT))
    .join("\n");
}

function namedMcpServer(text: string, names: ReadonlyArray<string>): string | undefined {
  const named = names.filter((name) => name.length > 0 && mentionsName(text, name));
  return named.length === 1 ? named[0] : undefined;
}

export interface AcpSessionActivationOptions {
  readonly mcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
}

export class AcpSessionRuntime extends Context.Service<
  AcpSessionRuntime,
  {
    readonly handleRequestPermission: EffectAcpClient.AcpClient["Service"]["handleRequestPermission"];
    readonly handleElicitation: EffectAcpClient.AcpClient["Service"]["handleElicitation"];
    readonly handleMcpConnect: EffectAcpClient.AcpClient["Service"]["handleMcpConnect"];
    readonly handleMcpMessage: EffectAcpClient.AcpClient["Service"]["handleMcpMessage"];
    readonly handleMcpDisconnect: EffectAcpClient.AcpClient["Service"]["handleMcpDisconnect"];
    readonly handleMcpNotification: EffectAcpClient.AcpClient["Service"]["handleMcpNotification"];
    readonly handleReadTextFile: EffectAcpClient.AcpClient["Service"]["handleReadTextFile"];
    readonly handleWriteTextFile: EffectAcpClient.AcpClient["Service"]["handleWriteTextFile"];
    readonly handleCreateTerminal: EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"];
    readonly handleTerminalOutput: EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"];
    readonly handleTerminalWaitForExit: EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"];
    readonly handleTerminalKill: EffectAcpClient.AcpClient["Service"]["handleTerminalKill"];
    readonly handleTerminalRelease: EffectAcpClient.AcpClient["Service"]["handleTerminalRelease"];
    readonly handleSessionUpdate: EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"];
    readonly handleElicitationComplete: EffectAcpClient.AcpClient["Service"]["handleElicitationComplete"];
    readonly handleUnknownExtRequest: EffectAcpClient.AcpClient["Service"]["handleUnknownExtRequest"];
    readonly handleUnknownExtNotification: EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"];
    readonly handleExtRequest: EffectAcpClient.AcpClient["Service"]["handleExtRequest"];
    readonly handleExtNotification: EffectAcpClient.AcpClient["Service"]["handleExtNotification"];
    /** Reads capabilities without authentication, session creation, or MCP startup. */
    readonly initialize: () => Effect.Effect<
      EffectAcpSchema.InitializeResponse,
      EffectAcpErrors.AcpError
    >;
    readonly authenticate?: (methodId: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    readonly start: () => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly getEvents: () => Stream.Stream<AcpSessionRuntimeEvent, never>;
    readonly drainEvents: Effect.Effect<void>;
    readonly getModeState: Effect.Effect<AcpSessionModeState | undefined>;
    readonly getConfigOptions: Effect.Effect<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
    /** The current configuration options, then each later change. */
    readonly configOptionChanges: Stream.Stream<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
    /** Opens another session on the running connection; the agent process stays up. */
    readonly newSession: (
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly loadSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly resumeSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly forkSession: (
      sessionId: string,
      options?: AcpSessionActivationOptions,
      meta?: NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]>,
    ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    readonly listSessions: (
      cursor?: string,
    ) => Effect.Effect<EffectAcpSchema.ListSessionsResponse, EffectAcpErrors.AcpError>;
    readonly closeSession: (
      sessionId?: string,
    ) => Effect.Effect<EffectAcpSchema.CloseSessionResponse, EffectAcpErrors.AcpError>;
    readonly deleteSession: (
      sessionId: string,
    ) => Effect.Effect<EffectAcpSchema.DeleteSessionResponse, EffectAcpErrors.AcpError>;
    readonly listProviders: Effect.Effect<
      EffectAcpSchema.ListProvidersResponse,
      EffectAcpErrors.AcpError
    >;
    readonly setProvider: (
      provider: EffectAcpSchema.SetProviderRequest,
    ) => Effect.Effect<EffectAcpSchema.SetProviderResponse, EffectAcpErrors.AcpError>;
    readonly disableProvider: (
      providerId: string,
    ) => Effect.Effect<EffectAcpSchema.DisableProviderResponse, EffectAcpErrors.AcpError>;
    readonly logout: Effect.Effect<EffectAcpSchema.LogoutResponse, EffectAcpErrors.AcpError>;
    /**
     * options.dispatched settles when cancel can target this prompt. options.released lets the
     * next prompt go out while this one's response is still held; it still resolves this call.
     */
    readonly prompt: (
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
      options?: {
        readonly dispatched?: Deferred.Deferred<void>;
        readonly released?: Deferred.Deferred<void>;
      },
    ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    readonly cancel: Effect.Effect<void, EffectAcpErrors.AcpError>;
    readonly setMode: (
      modeId: string,
    ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
    readonly setSessionModel: (
      modelId: string,
      meta?: EffectAcpSchema.SetSessionModelRequest["_meta"],
    ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
    /**
     * Writes a session configuration option. A select value the option does
     * not list is refused unless `allowUnlistedValue` is set, for agents that
     * take any value and judge it themselves (a custom model id the agent
     * does not list).
     */
    readonly setConfigOption: (
      configId: string,
      value: string | boolean,
      options?: {
        readonly allowUnlistedValue?: boolean;
        /** Sends the write even when the cached value already matches it. */
        readonly resendCurrentValue?: boolean;
      },
    ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
    readonly setModel: (model: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    readonly request: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
    readonly notify: (
      method: string,
      payload: unknown,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  }
>()("@t3tools/provider-acp/server/AcpSessionRuntime") {}

interface AcpStartedState extends AcpSessionRuntimeStartResult {}

type AcpStartState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
    }
  | { readonly _tag: "Started"; readonly result: AcpStartedState };

type AcpInitializeState =
  | { readonly _tag: "NotStarted" }
  | {
      readonly _tag: "Starting";
      readonly deferred: Deferred.Deferred<
        EffectAcpSchema.InitializeResponse,
        EffectAcpErrors.AcpError
      >;
    }
  | { readonly _tag: "Started"; readonly result: EffectAcpSchema.InitializeResponse };

interface AcpActivePrompt {
  readonly sessionId: string;
  readonly fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly completed: Deferred.Deferred<void>;
  /** Settles once the prompt is queued to the agent, or its call has ended without that. */
  readonly queued: Deferred.Deferred<void>;
}

// A fiber stopped before its call began never settles queued, so its end counts too.
const awaitPromptQueued = (prompt: AcpActivePrompt) =>
  Effect.raceFirst(Deferred.await(prompt.queued), Fiber.await(prompt.fiber).pipe(Effect.asVoid));

export const make = Effect.fn("AcpSessionRuntime.make")(function* (
  options: AcpSessionRuntimeOptions,
): Effect.fn.Return<
  AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runtimeScope = yield* Scope.fork(yield* Scope.Scope);
  const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
  const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
  const configOptionsRef = yield* SubscriptionRef.make(sessionConfigOptionsFromSetup(undefined));
  const initializeStateRef = yield* Ref.make<AcpInitializeState>({ _tag: "NotStarted" });
  const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
  const startupMetadataRef = yield* Ref.make<ReadonlyArray<EffectAcpSchema.SessionNotification>>(
    [],
  );
  const notificationSemaphore = yield* Semaphore.make(1);
  const terminationErrorRef = yield* Ref.make<Option.Option<EffectAcpErrors.AcpError>>(
    Option.none(),
  );
  const stoppingRef = yield* Ref.make(false);
  const terminationRecorded = yield* Deferred.make<void>();
  const stderrFailure = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
  const stderrTailRef = yield* Ref.make("");
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const stderrDrained = yield* Deferred.make<void>();
  const runtimeClosed = yield* Deferred.make<void>();
  const promptSerializationSemaphore = yield* Semaphore.make(1);
  const sessionLoadSemaphore = yield* Semaphore.make(1);
  const promptDispatchSemaphore = yield* Semaphore.make(1);
  const inFlightPromptsRef = yield* Ref.make<ReadonlySet<AcpActivePrompt>>(new Set());
  const removeInFlightPrompt = (prompt: AcpActivePrompt) =>
    Ref.update(inFlightPromptsRef, (current) => {
      if (!current.has(prompt)) return current;
      const next = new Set(current);
      next.delete(prompt);
      return next;
    });
  const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());

  const ensureConnected = Effect.gen(function* () {
    const error = yield* Ref.get(terminationErrorRef);
    if (Option.isSome(error)) {
      return yield* error.value;
    }
    if (yield* Ref.get(stoppingRef)) {
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "The ACP session runtime is closed.",
        cause: undefined,
      });
    }
  });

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

  const recordTermination = Effect.fn("AcpSessionRuntime.recordTermination")(function* (
    error: EffectAcpErrors.AcpError,
  ) {
    if (yield* Ref.get(stoppingRef)) {
      return;
    }
    const enriched = yield* enrichProcessExitWithStderr(error);
    const firstTermination = yield* Ref.modify(terminationErrorRef, (current) =>
      Option.isSome(current)
        ? ([false, current] as const)
        : ([true, Option.some(enriched)] as const),
    );
    if (!firstTermination) {
      return yield* Deferred.await(terminationRecorded);
    }
    yield* Effect.gen(function* () {
      yield* Queue.offer(eventQueue, { _tag: "ConnectionTerminated", error: enriched });
      yield* options.onTermination?.(enriched) ?? Effect.void;
    }).pipe(Effect.ensuring(Deferred.succeed(terminationRecorded, undefined)));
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

  const runLoggedRequest = <A>(
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    logRequest({ method, payload, status: "started" }).pipe(
      Effect.flatMap(() =>
        (options.onStderr ? Effect.raceFirst(effect, Deferred.await(stderrFailure)) : effect).pipe(
          // Termination closes the runtime scope, and the RPC client interrupts pending requests
          // when that close beats its delivery of the termination error.
          Effect.catchCauseIf(Cause.hasInterruptsOnly, (cause) =>
            Ref.get(terminationErrorRef).pipe(
              Effect.flatMap(
                Option.match({ onNone: () => Effect.failCause(cause), onSome: Effect.fail }),
              ),
            ),
          ),
          Effect.catch((error) =>
            enrichProcessExitWithStderr(error).pipe(Effect.flatMap(Effect.fail)),
          ),
          Effect.tap((result) =>
            logRequest({
              method,
              payload,
              status: "succeeded",
              result,
            }),
          ),
          Effect.onError((cause) =>
            logRequest({
              method,
              payload,
              status: "failed",
              cause,
            }),
          ),
        ),
      ),
    );

  const spawnCommand =
    options.spawn.shell === false
      ? { command: options.spawn.command, args: options.spawn.args, shell: false }
      : yield* resolveSpawnCommand(options.spawn.command, options.spawn.args, {
          ...(options.spawn.env ? { env: options.spawn.env } : {}),
          extendEnv: spawnExtendsEnv(options.spawn),
        });
  const commandLookupEnv = spawnExtendsEnv(options.spawn)
    ? { ...process.env, ...options.spawn.env }
    : (options.spawn.env ?? {});
  const agentScope = yield* AgentScope;
  const scopedLaunch = yield* agentScope.wrap({
    command: spawnCommand.command,
    args: spawnCommand.args,
    name: "acp",
    threadId: yield* AgentScopeThreadId,
    env: commandLookupEnv,
  });
  // A shell launch (a Windows .cmd) keeps its command line; its scope can only hold it once it runs.
  const scopedSpawnCommand = spawnCommand.shell ? spawnCommand : { ...scopedLaunch, shell: false };
  // Finalizers run in reverse order: reap detached work after terminating the agent.
  const scopeUnit = scopedLaunch.unit;
  const stopper = createScopeStopper(agentScope, scopeUnit);
  yield* Scope.addFinalizer(runtimeScope, stopper.stop());
  const child = yield* spawner
    .spawn(
      ChildProcess.make(scopedSpawnCommand.command, scopedSpawnCommand.args, {
        ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
        ...(options.spawn.env ? { env: options.spawn.env } : {}),
        extendEnv: spawnExtendsEnv(options.spawn),
        shell: scopedSpawnCommand.shell,
        // Without it, closing the runtime waits forever on an agent that ignores SIGTERM.
        forceKillAfter: "5 seconds",
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, runtimeScope),
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpSpawnError({
            command: options.spawn.command,
            cause,
          }),
      ),
    );

  yield* trackAgentProcess(agentScope, runtimeScope, child.pid, "acp", yield* AgentScopeThreadId);
  // Detached children can keep stdout open, delaying protocol termination.
  if (scopeUnit !== undefined) {
    yield* agentScope.hold(scopeUnit, child.pid);
    yield* child.exitCode.pipe(
      Effect.matchEffect({
        onFailure: (cause) => stopper.stop(exitSignalFromCause(cause) === "SIGKILL"),
        onSuccess: () => stopper.stop(false),
      }),
      Effect.forkIn(runtimeScope),
    );
  }

  // Registered last of the finalizers that kill the agent, so it runs before them.
  yield* Scope.addFinalizer(runtimeScope, Effect.sync(stopper.beginTeardown));
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Ref.update(stderrTailRef, (current) => appendAcpStderrTail(current, chunk)).pipe(
        Effect.andThen(
          options.onStderr ? options.onStderr(chunk.slice(-maxStderrChunkLength)) : Effect.void,
        ),
        Effect.catch((error) =>
          Effect.gen(function* () {
            stopper.beginTeardown();
            yield* recordTermination(error);
            yield* Deferred.fail(stderrFailure, error);
            yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
          }),
        ),
      ),
    ),
    Effect.ensuring(Deferred.succeed(stderrDrained, undefined)),
    Effect.ignore,
    Effect.forkIn(runtimeScope),
  );

  const acpContext = yield* Layer.build(
    EffectAcpClient.layerChildProcess(child, {
      ...(options.transformStdout ? { transformStdout: options.transformStdout } : {}),
      ...(options.transformSessionUpdate
        ? { transformSessionUpdate: options.transformSessionUpdate }
        : {}),
      ...(options.protocolLogging?.logIncoming !== undefined
        ? { logIncoming: options.protocolLogging.logIncoming }
        : {}),
      ...(options.protocolLogging?.logOutgoing !== undefined
        ? { logOutgoing: options.protocolLogging.logOutgoing }
        : {}),
      ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
      ...(options.onIncomingRequest ? { onIncomingRequest: options.onIncomingRequest } : {}),
      onTermination: (error) =>
        recordTermination(error).pipe(
          Effect.ensuring(
            Scope.close(runtimeScope, Exit.fail(error)).pipe(Effect.forkDetach, Effect.asVoid),
          ),
        ),
      ...(options.onOutgoingResponseFailure
        ? { onOutgoingResponseFailure: options.onOutgoingResponseFailure }
        : {}),
      ...(options.onOutgoingResponse ? { onOutgoingResponse: options.onOutgoingResponse } : {}),
      ...(options.onUndecodableNotification
        ? { onUndecodableNotification: options.onUndecodableNotification }
        : {}),
    }),
  ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

  const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

  // Counts applied `config_option_update`s; see setConfigOption.
  const configOptionUpdates = yield* Ref.make(0);
  const processSessionUpdate = (notification: EffectAcpSchema.SessionNotification) =>
    (notification.update.sessionUpdate === "config_option_update"
      ? Ref.update(configOptionUpdates, (count) => count + 1)
      : Effect.void
    ).pipe(
      Effect.andThen(
        handleSessionUpdate({
          queue: eventQueue,
          modeStateRef,
          configOptionsRef,
          update: notification.update,
        }),
      ),
    );

  yield* acp.handleSessionUpdate((notification) =>
    notificationSemaphore.withPermit(
      Effect.gen(function* () {
        if (Option.isSome(yield* Ref.get(terminationErrorRef))) {
          return;
        }
        const gate = yield* Ref.get(sessionLoadGateRef);
        // A different session can still have an in-flight prompt while this
        // load replays history, so quarantine only the loading session.
        const loadingThisSession =
          Option.isSome(gate) && notification.sessionId === gate.value.sessionId;
        if (sessionUpdateIsReplay(notification)) {
          return;
        }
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
        // One runtime projects one root ACP session. Child-session updates need
        // explicit lineage routing and must never be flattened into this stream.
        if (
          startState._tag !== "Started" ||
          notification.sessionId !== startState.result.sessionId
        ) {
          return;
        }
        yield* processSessionUpdate(notification);
      }),
    ),
  );
  yield* Scope.addFinalizer(
    runtimeScope,
    Ref.set(stoppingRef, true).pipe(Effect.andThen(Deferred.succeed(runtimeClosed, undefined))),
  );
  const initializeClientCapabilities = {
    fs: {
      readTextFile: false,
      writeTextFile: false,
      ...options.clientCapabilities?.fs,
    },
    terminal: options.clientCapabilities?.terminal ?? false,
    // ACP v1 agents send session notices and compaction updates only to clients that advertise
    // them; v2 needs no capability.
    session: { ...options.clientCapabilities?.session, notices: {}, compaction: {} },
    ...(options.clientCapabilities?.plan ? { plan: options.clientCapabilities.plan } : {}),
    ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
    ...(options.clientCapabilities?.elicitation
      ? { elicitation: options.clientCapabilities.elicitation }
      : {}),
    ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
  } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

  const getStartedState = Effect.gen(function* () {
    yield* ensureConnected;
    const state = yield* Ref.get(startStateRef);
    if (state._tag === "Started") {
      return state.result;
    }
    return yield* new EffectAcpErrors.AcpTransportError({
      detail: "ACP session runtime has not been started",
      cause: "ACP session runtime has not been started",
    });
  });

  const validateConfigOptionValue = Effect.fn("AcpSessionRuntime.validateConfigOptionValue")(
    function* (
      configId: string,
      value: string | boolean,
      allowUnlistedValue: boolean,
    ): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
      const configOptions = yield* SubscriptionRef.get(configOptionsRef);
      const configOption = findSessionConfigOption(configOptions, configId);
      if (!configOption) {
        return;
      }
      if (configOption.type === "boolean") {
        if (typeof value === "boolean") {
          return;
        }
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected boolean`,
          data: {
            configId: configOption.id,
            expectedType: "boolean",
            receivedValue: value,
          },
        });
      }
      if (typeof value !== "string") {
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected string`,
          data: {
            configId: configOption.id,
            expectedType: "string",
            receivedValue: value,
          },
        });
      }
      const allowedValues = collectSessionConfigOptionValues(configOption);
      if (allowUnlistedValue || allowedValues.includes(value)) {
        return;
      }
      if (
        configOption === findModelConfigOption(configOptions) &&
        options.customModels?.includes(value)
      ) {
        return;
      }
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: `Invalid value ${formatConfigOptionValue(value)} for session config option "${configOption.id}": expected one of ${allowedValues.join(", ")}`,
        data: {
          configId: configOption.id,
          allowedValues,
          receivedValue: value,
        },
      });
    },
  );

  const updateConfigOptions = Effect.fn("AcpSessionRuntime.updateConfigOptions")(function* (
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

  const adoptSession = Effect.fn("AcpSessionRuntime.adoptSession")(function* (
    sessionId: string,
    sessionSetupResult:
      | EffectAcpSchema.ForkSessionResponse
      | EffectAcpSchema.LoadSessionResponse
      | EffectAcpSchema.NewSessionResponse
      | EffectAcpSchema.ResumeSessionResponse,
    droppedMcpServers?: AcpDroppedMcpServers,
  ): Effect.fn.Return<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError> {
    const current = yield* getStartedState;
    yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
    yield* SubscriptionRef.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));
    const nextState = {
      sessionId,
      initializeResult: current.initializeResult,
      sessionSetupResult,
      modelConfigId: extractModelConfigId(sessionSetupResult),
      acceptsHttpMcpServers: acceptsHttpMcpServers(
        current.initializeResult,
        options.acceptsUnadvertisedHttpMcp,
      ),
      ...(droppedMcpServers === undefined ? {} : { droppedMcpServers }),
    } satisfies AcpStartedState;
    yield* Ref.set(startStateRef, { _tag: "Started", result: nextState });
    return nextState;
  });

  const runLoadSession = (
    loadPayload: EffectAcpSchema.LoadSessionRequest,
  ): Effect.Effect<EffectAcpSchema.LoadSessionResponse, EffectAcpErrors.AcpError> =>
    sessionLoadSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(sessionLoadGateRef, Option.some({ sessionId: loadPayload.sessionId }));
        yield* logRequest({ method: "session/load", payload: loadPayload, status: "started" });
        const response = yield* acp.agent.loadSession(loadPayload).pipe(
          Effect.timeoutOrElse({
            duration: startupRequestTimeout,
            orElse: () =>
              Effect.fail(
                new EffectAcpErrors.AcpTransportError({
                  operation: "call-rpc",
                  method: "session/load",
                  detail: "session/load timed out waiting for RPC response or replay idle gap",
                  cause: undefined,
                }),
              ),
          }),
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
        const gate = yield* Ref.get(sessionLoadGateRef);
        const candidateConfigOptions = Option.isSome(gate)
          ? gate.value.candidateConfigOptions
          : undefined;
        return response.configOptions == null && candidateConfigOptions !== undefined
          ? { ...response, configOptions: candidateConfigOptions }
          : response;
      }).pipe(Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none()))),
    );

  const setConfigOption = (
    configId: string,
    value: string | boolean,
    options?: {
      readonly allowUnlistedValue?: boolean;
      readonly resendCurrentValue?: boolean;
    },
  ): Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError> =>
    validateConfigOptionValue(configId, value, options?.allowUnlistedValue === true).pipe(
      Effect.andThen(getStartedState),
      Effect.flatMap((started) =>
        SubscriptionRef.get(configOptionsRef).pipe(
          Effect.flatMap((configOptions) => {
            const existing = findSessionConfigOption(configOptions, configId);
            if (
              existing &&
              options?.resendCurrentValue !== true &&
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
            // An update the agent pushed while the write was in flight is
            // newer than its result: Kiro 2.32 answers a `model` write
            // without `model`, then advertises it, and that update can be
            // handled before this fiber resumes. The result then stays out.
            return Ref.get(configOptionUpdates).pipe(
              Effect.flatMap((updatesBefore) =>
                runLoggedRequest(
                  "session/set_config_option",
                  requestPayload,
                  acp.agent.setSessionConfigOption(requestPayload),
                ).pipe(
                  Effect.tap((response) =>
                    Ref.get(configOptionUpdates).pipe(
                      Effect.flatMap((updatesNow) =>
                        updatesNow === updatesBefore ? updateConfigOptions(response) : Effect.void,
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

  const initializeOnce = Effect.gen(function* () {
    const initializePayload = {
      protocolVersion: 2,
      clientCapabilities: initializeClientCapabilities,
      clientInfo: options.clientInfo,
    } satisfies EffectAcpSchema.InitializeRequest;

    const initializeResult = yield* runLoggedRequest(
      "initialize",
      initializePayload,
      withStartupTimeout("initialize", acp.agent.initialize(initializePayload)),
    );
    yield* options.onInitialized?.(initializeResult) ?? Effect.void;
    return initializeResult;
  });

  const initialize = Effect.gen(function* () {
    yield* ensureConnected;
    const deferred = yield* Deferred.make<
      EffectAcpSchema.InitializeResponse,
      EffectAcpErrors.AcpError
    >();
    const effect = yield* Ref.modify(initializeStateRef, (state) => {
      switch (state._tag) {
        case "Started":
          return [Effect.succeed(state.result), state] as const;
        case "Starting":
          return [Deferred.await(state.deferred), state] as const;
        case "NotStarted":
          return [
            initializeOnce.pipe(
              Effect.tap((result) =>
                Ref.set(initializeStateRef, { _tag: "Started", result }).pipe(
                  Effect.andThen(Deferred.succeed(deferred, result)),
                ),
              ),
              Effect.onError((cause) =>
                Deferred.failCause(deferred, cause).pipe(
                  Effect.andThen(Ref.set(initializeStateRef, { _tag: "NotStarted" })),
                ),
              ),
            ),
            { _tag: "Starting", deferred } satisfies AcpInitializeState,
          ] as const;
      }
    });
    return yield* effect;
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
    // Stdio is the only transport every agent must accept; an agent that
    // does not advertise http rejects the whole session over one entry.
    return acceptsHttpMcpServers(initializeResult, options.acceptsUnadvertisedHttpMcp)
      ? selected
      : selected.filter((server) => !("type" in server) || server.type !== "http");
  };

  /**
   * ACP has no way to report which MCP server failed, and some agents reject the whole session
   * over one. Only a rejected request pays for the second one.
   */
  const setUpSession = <A>(
    method: string,
    mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>,
    mayLeaveOut: boolean,
    send: (
      mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>,
    ) => Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<
    { readonly response: A; readonly droppedMcpServers?: AcpDroppedMcpServers },
    EffectAcpErrors.AcpError
  > =>
    send(mcpServers).pipe(
      Effect.map((response) => ({ response })),
      Effect.catchIf(
        // Sign-in and an unsupported method have their own handling.
        (error): error is EffectAcpErrors.AcpRequestError =>
          error._tag === "AcpRequestError" && error.code !== -32000 && error.code !== -32601,
        (error) => {
          const required = options.requiredMcpServerNames ?? [];
          const isRequired = (server: EffectAcpSchema.McpServer) =>
            typeof server.name === "string" && required.includes(server.name);
          const kept = mcpServers.filter(isRequired);
          if (kept.length === mcpServers.length) return Effect.fail(error);
          const names = mcpServers.flatMap((server) =>
            isRequired(server) || typeof server.name !== "string" ? [] : [server.name],
          );
          const text = mcpErrorText(error);
          const named = namedMcpServer(text, names);
          const cause = mcpFailureCause(text);
          const droppedMcpServers = {
            names,
            code: error.code,
            ...(named === undefined ? {} : { named }),
            ...(cause === undefined ? {} : { cause }),
          } satisfies AcpDroppedMcpServers;
          const log = (event: string) =>
            Effect.logWarning(event, {
              method,
              code: error.code,
              ...(named === undefined ? {} : { named }),
              ...(cause === undefined ? {} : { cause }),
              servers: mcpServers.map((server) => ({
                name: typeof server.name === "string" ? server.name : "",
                transport:
                  "type" in server && typeof server.type === "string" ? server.type : "stdio",
                required: isRequired(server),
              })),
            });
          const rejection = isLastingMcpFailure(cause, text)
            ? JSON.stringify([error.code, named ?? null, cause])
            : undefined;
          if (
            !mayLeaveOut &&
            (rejection === undefined || rejection !== options.priorMcpSetupRejection)
          ) {
            return log("acp-session.setup-rejected-with-mcp-servers").pipe(
              Effect.andThen(
                rejection === undefined || options.onMcpSetupRejection === undefined
                  ? Effect.void
                  : options.onMcpSetupRejection(rejection),
              ),
              Effect.andThen(Effect.fail(error)),
            );
          }
          return send(kept).pipe(
            // Failing without them too, the servers were not the reason.
            Effect.mapError(() => error),
            Effect.tap(() => log("acp-session.mcp-servers-dropped")),
            Effect.map((response) => ({ response, droppedMcpServers })),
          );
        },
      ),
    );

  /**
   * A later session on a started process. Nothing says whether its caller retries, so servers are
   * left out only where this process already had to: there a rejection is not a passing outage.
   */
  const setUpActivation = <A>(
    method: string,
    started: AcpSessionRuntimeStartResult,
    activationOptions: AcpSessionActivationOptions | undefined,
    send: (
      mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>,
    ) => Effect.Effect<A, EffectAcpErrors.AcpError>,
  ) =>
    setUpSession(
      method,
      sessionMcpServers(started.initializeResult, activationOptions),
      started.droppedMcpServers !== undefined,
      send,
    );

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

  const startOnce = Effect.gen(function* () {
    const initializeResult = yield* initialize;
    const configuredAuthMethodId = (
      typeof options.authMethodId === "function"
        ? options.authMethodId(initializeResult)
        : options.authMethodId
    )?.trim();

    const authenticateAfterRequired = Effect.fn("AcpSessionRuntime.authenticateAfterRequired")(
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
        if (!authMethodId) {
          return yield* authRequiredError;
        }

        const authenticatePayload = {
          methodId: authMethodId,
        } satisfies EffectAcpSchema.AuthenticateRequest;
        yield* runLoggedRequest(
          "authenticate",
          authenticatePayload,
          acp.agent.authenticate(authenticatePayload),
        );
      },
    );

    const setupSession = Effect.gen(function* () {
      let sessionId: string;
      let setup: {
        readonly response:
          | EffectAcpSchema.LoadSessionResponse
          | EffectAcpSchema.NewSessionResponse
          | EffectAcpSchema.ResumeSessionResponse;
        readonly droppedMcpServers?: AcpDroppedMcpServers;
      };
      const additionalDirectories = sessionSetupFields(initializeResult);
      const mcpServers = sessionMcpServers(initializeResult);
      const mayLeaveOut = options.setupWillRetry !== true;
      if (options.resumeSessionId) {
        sessionId = options.resumeSessionId;
        if (
          initializeResult.agentCapabilities?.loadSession === true &&
          options.resumeMethod !== "resume"
        ) {
          const loadPayload = {
            sessionId,
            cwd: options.cwd,
            ...additionalDirectories,
          } satisfies Omit<EffectAcpSchema.LoadSessionRequest, "mcpServers">;
          setup = yield* setUpSession("session/load", mcpServers, mayLeaveOut, (mcpServers) =>
            runLoadSession({ ...loadPayload, mcpServers }),
          );
        } else if (initializeResult.agentCapabilities?.sessionCapabilities?.resume != null) {
          const resumePayload = {
            sessionId,
            cwd: options.cwd,
            ...additionalDirectories,
          } satisfies Omit<EffectAcpSchema.ResumeSessionRequest, "mcpServers">;
          setup = yield* setUpSession("session/resume", mcpServers, mayLeaveOut, (mcpServers) => {
            const payload = { ...resumePayload, mcpServers };
            return runLoggedRequest(
              "session/resume",
              payload,
              withStartupTimeout("session/resume", acp.agent.resumeSession(payload)),
            );
          });
        } else {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32601,
            method: options.resumeMethod === "resume" ? "session/resume" : "session/load",
            errorMessage: "ACP agent does not advertise session/load or session/resume support",
          });
        }
      } else {
        const created = yield* setUpSession(
          "session/new",
          mcpServers,
          mayLeaveOut,
          (mcpServers) => {
            const payload = {
              cwd: options.cwd,
              mcpServers,
              ...additionalDirectories,
            } satisfies EffectAcpSchema.NewSessionRequest;
            return runLoggedRequest(
              "session/new",
              payload,
              withStartupTimeout("session/new", acp.agent.createSession(payload)),
            );
          },
        );
        sessionId = created.response.sessionId;
        setup = created;
      }

      return {
        sessionId,
        sessionSetupResult: setup.response,
        droppedMcpServers: setup.droppedMcpServers,
      };
    });

    if (options.authenticateEagerly === true) {
      // The configured method is authoritative here: Antigravity accepts
      // methods (API key, Vertex) it does not list in `initialize`.
      const authenticatePayload = {
        methodId: configuredAuthMethodId ?? "",
      } satisfies EffectAcpSchema.AuthenticateRequest;
      yield* runLoggedRequest(
        "authenticate",
        authenticatePayload,
        acp.agent.authenticate(authenticatePayload),
      );
    }
    const { sessionId, sessionSetupResult, droppedMcpServers } = yield* setupSession.pipe(
      Effect.catchIf(
        (error) =>
          !(!isAcpAuthenticationRequired(error) || options.authenticateOnAuthRequired === false),
        (error) => authenticateAfterRequired(error).pipe(Effect.andThen(setupSession)),
      ),
    );

    yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
    yield* SubscriptionRef.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

    const nextState = {
      sessionId,
      initializeResult,
      sessionSetupResult,
      modelConfigId: extractModelConfigId(sessionSetupResult),
      acceptsHttpMcpServers: acceptsHttpMcpServers(
        initializeResult,
        options.acceptsUnadvertisedHttpMcp,
      ),
      ...(droppedMcpServers === undefined ? {} : { droppedMcpServers }),
    } satisfies AcpStartedState;
    return nextState;
  });

  const start = Effect.gen(function* () {
    yield* ensureConnected;
    const deferred = yield* Deferred.make<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>();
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
                    const error = yield* Ref.get(terminationErrorRef);
                    if (Option.isSome(error)) {
                      return yield* error.value;
                    }
                    yield* Ref.set(startStateRef, { _tag: "Started", result });
                    const metadata = yield* Ref.getAndSet(startupMetadataRef, []);
                    for (const notification of metadata) {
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
            { _tag: "Starting", deferred } satisfies AcpStartState,
          ] as const;
      }
    });
    return yield* effect;
  });

  const drainEvents = Effect.gen(function* () {
    if (yield* Ref.get(stoppingRef)) {
      return;
    }
    const acknowledge = yield* Deferred.make<void>();
    yield* notificationSemaphore.withPermit(
      Queue.offer(eventQueue, { _tag: "EventStreamBarrier", acknowledge }),
    );
    yield* Effect.raceFirst(Deferred.await(acknowledge), Deferred.await(runtimeClosed));
  });

  const retireRuntime = Effect.fn("AcpSessionRuntime.retireRuntime")(function* (
    error: EffectAcpErrors.AcpError,
  ) {
    stopper.beginTeardown();
    yield* recordTermination(error);
    yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
  });

  const joinPrompt = (
    fiber: Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
  ) =>
    Fiber.join(fiber).pipe(
      Effect.catchCauseIf(
        (cause) => options.cancelBehavior !== "wait-for-prompt" && Cause.hasInterruptsOnly(cause),
        (_cause) =>
          Effect.succeed({ stopReason: "cancelled" } satisfies EffectAcpSchema.PromptResponse),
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
          ? acp.agent.cancel(cancelPayload).pipe(Effect.ignore)
          : acp.agent.cancel(cancelPayload),
        Deferred.await(runtimeClosed).pipe(
          Effect.andThen(Ref.get(terminationErrorRef)),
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
    // An agent drops a cancel that reaches it before the prompt it targets, so the cancel waits
    // until every in-flight prompt for this session is queued, for at most the cancel timeout.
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
      // Write cancel before a replacement prompt can reach the agent.
      yield* sendCancel(true);
      return;
    }

    yield* promptQueued;
    yield* sendCancel(false);
    if (activePrompts.length === 0) {
      return;
    }
    const completed = yield* Effect.gen(function* () {
      const results: Array<Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>> =
        [];
      for (const prompt of activePrompts) {
        const result = yield* Fiber.await(prompt.fiber);
        yield* removeInFlightPrompt(prompt);
        yield* Effect.raceFirst(Deferred.await(prompt.completed), Deferred.await(runtimeClosed));
        results.push(result);
      }
      if (Option.isNone(yield* Ref.get(terminationErrorRef))) {
        yield* drainEvents;
      }
      return results;
    }).pipe(Effect.timeoutOption(cancelTimeout));
    if (Option.isNone(completed)) {
      const error = new EffectAcpErrors.AcpTransportError({
        operation: "call-rpc",
        method: "session/cancel",
        detail: "The ACP agent did not finish cancellation. Its process was stopped.",
        cause: undefined,
      });
      yield* retireRuntime(error);
      return yield* error;
    }
    const failed = completed.value.find(Exit.isFailure);
    if (failed !== undefined) {
      return yield* Effect.failCause(failed.cause);
    }
  });

  return {
    handleRequestPermission: acp.handleRequestPermission,
    handleElicitation: acp.handleElicitation,
    handleMcpConnect: acp.handleMcpConnect,
    handleMcpMessage: acp.handleMcpMessage,
    handleMcpDisconnect: acp.handleMcpDisconnect,
    handleMcpNotification: acp.handleMcpNotification,
    handleReadTextFile: acp.handleReadTextFile,
    handleWriteTextFile: acp.handleWriteTextFile,
    handleCreateTerminal: acp.handleCreateTerminal,
    handleTerminalOutput: acp.handleTerminalOutput,
    handleTerminalWaitForExit: acp.handleTerminalWaitForExit,
    handleTerminalKill: acp.handleTerminalKill,
    handleTerminalRelease: acp.handleTerminalRelease,
    handleSessionUpdate: acp.handleSessionUpdate,
    handleElicitationComplete: acp.handleElicitationComplete,
    handleUnknownExtRequest: acp.handleUnknownExtRequest,
    handleUnknownExtNotification: acp.handleUnknownExtNotification,
    handleExtRequest: acp.handleExtRequest,
    handleExtNotification: acp.handleExtNotification,
    initialize: () => initialize,
    authenticate: (methodId) =>
      initialize.pipe(
        Effect.andThen(
          runLoggedRequest("authenticate", { methodId }, acp.agent.authenticate({ methodId })),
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
        Effect.flatMap((started) =>
          setUpActivation("session/new", started, activationOptions, (mcpServers) => {
            const requestPayload = {
              cwd: options.cwd,
              ...sessionSetupFields(started.initializeResult),
              mcpServers,
            } satisfies EffectAcpSchema.NewSessionRequest;
            return runLoggedRequest(
              "session/new",
              requestPayload,
              acp.agent.createSession(requestPayload),
            );
          }),
        ),
        Effect.flatMap(({ response, droppedMcpServers }) =>
          adoptSession(response.sessionId, response, droppedMcpServers),
        ),
      ),
    loadSession: (sessionId, activationOptions) =>
      start.pipe(
        Effect.flatMap((started) =>
          setUpActivation("session/load", started, activationOptions, (mcpServers) =>
            runLoadSession({
              sessionId,
              cwd: options.cwd,
              ...sessionSetupFields(started.initializeResult),
              mcpServers,
            }),
          ),
        ),
        Effect.flatMap(({ response, droppedMcpServers }) =>
          adoptSession(sessionId, response, droppedMcpServers),
        ),
      ),
    resumeSession: (sessionId, activationOptions) =>
      start.pipe(
        Effect.flatMap((started) =>
          setUpActivation("session/resume", started, activationOptions, (mcpServers) => {
            const requestPayload = {
              sessionId,
              cwd: options.cwd,
              ...sessionSetupFields(started.initializeResult),
              mcpServers,
            } satisfies EffectAcpSchema.ResumeSessionRequest;
            return runLoggedRequest(
              "session/resume",
              requestPayload,
              acp.agent.resumeSession(requestPayload),
            );
          }),
        ),
        Effect.flatMap(({ response, droppedMcpServers }) =>
          adoptSession(sessionId, response, droppedMcpServers),
        ),
      ),
    forkSession: (sessionId, activationOptions, meta) =>
      start.pipe(
        Effect.flatMap((started) =>
          setUpActivation("session/fork", started, activationOptions, (mcpServers) => {
            const requestPayload = {
              sessionId,
              cwd: options.cwd,
              ...sessionSetupFields(started.initializeResult),
              mcpServers,
              ...(meta === undefined ? {} : { _meta: meta }),
            } satisfies EffectAcpSchema.ForkSessionRequest;
            return runLoggedRequest(
              "session/fork",
              requestPayload,
              acp.agent.forkSession(requestPayload),
            );
          }),
        ),
        Effect.flatMap(({ response, droppedMcpServers }) =>
          adoptSession(response.sessionId, response, droppedMcpServers),
        ),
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
          runLoggedRequest("session/list", requestPayload, acp.agent.listSessions(requestPayload)),
        ),
      );
    },
    closeSession: (sessionId) =>
      start.pipe(
        Effect.flatMap((started) => {
          const requestPayload = {
            sessionId: sessionId ?? started.sessionId,
          } satisfies EffectAcpSchema.CloseSessionRequest;
          return runLoggedRequest(
            "session/close",
            requestPayload,
            acp.agent.closeSession(requestPayload),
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
          runLoggedRequest("session/delete", { sessionId }, acp.agent.deleteSession({ sessionId })),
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
      Effect.andThen(runLoggedRequest("providers/list", {}, acp.agent.listProviders({}))),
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
            acp.agent.setProvider(provider),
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
          runLoggedRequest("providers/disable", request, acp.agent.disableProvider(request)),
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
      Effect.andThen(runLoggedRequest("logout", {}, acp.agent.logout({}))),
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
                  acp.agent
                    .prompt(requestPayload)
                    .pipe(
                      Effect.provideService(EffectAcpProtocol.AcpOutgoingQueued, queued),
                      Effect.ensuring(Deferred.succeed(queued, undefined)),
                    ),
                ).pipe(Effect.ensuring(finishPrompt), Effect.forkIn(runtimeScope));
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
                if (Exit.isSuccess(result) && result.value._tag === "Released") {
                  return;
                }
                if (
                  options.cancelBehavior === "wait-for-prompt" &&
                  Exit.isFailure(result) &&
                  Cause.hasInterrupts(result.cause)
                ) {
                  yield* retireRuntime(
                    new EffectAcpErrors.AcpTransportError({
                      method: "session/prompt",
                      detail: "The ACP prompt stopped before the agent confirmed completion.",
                      cause: undefined,
                    }),
                  );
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
    // Cancel holds the dispatch permit so a replacement prompt cannot reach the agent ahead of
    // it and take the cancel meant for the prompt before.
    cancel: promptDispatchSemaphore.withPermit(cancel),
    // A session's mode is its `category: "mode"` config option. ACP v1 agents
    // that only advertise `modes` (gemini-cli) take `session/set_mode`
    // instead, which ACP v2 removed.
    setMode: Effect.fn("AcpSessionRuntime.setMode")(function* (modeId) {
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
        yield* runLoggedRequest("session/set_mode", payload, acp.agent.setSessionMode(payload));
        yield* updateCurrentModeId(modeId);
        return {} satisfies EffectAcpSchema.SetSessionModeResponse;
      }
      const response = yield* setConfigOption(modeConfigOption?.id ?? "mode", modeId);
      const reported = parseSessionModeState({ configOptions: response.configOptions });
      if (reported === undefined) {
        yield* updateCurrentModeId(modeId);
      } else {
        yield* updateCurrentModeId(reported.currentModeId);
      }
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
          return runLoggedRequest("session/set_model", payload, acp.agent.setSessionModel(payload));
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
        Effect.andThen(runLoggedRequest(method, payload, acp.raw.request(method, payload))),
      ),
    notify: (method, payload) =>
      ensureConnected.pipe(Effect.andThen(acp.raw.notify(method, payload))),
  } satisfies AcpSessionRuntime["Service"];
});

export const layer = (
  options: AcpSessionRuntimeOptions,
): Layer.Layer<
  AcpSessionRuntime,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner
> => Layer.effect(AcpSessionRuntime, make(options));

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
  if (configOption.type === "boolean") {
    return currentValue === value;
  }
  if (typeof currentValue !== "string") {
    return false;
  }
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

// Every other update reaches the adapter raw, through its own session-update handler.
const handleSessionUpdate =
  /* Provider events include streaming deltas; avoid a span for each update. */
  Effect.fnUntraced(function* ({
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
      const { availableCommands } = update;
      yield* Queue.offer(queue, { _tag: "AvailableCommandsUpdated", availableCommands });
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
      // An empty ID is a mode an agent can advertise; a whitespace-only ID is not.
      if (modeId === "" && update.currentModeId !== "") return;
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? current : updateModeState(current, modeId),
      );
      yield* selectModeOption(configOptionsRef, modeId);
    }
  });

// A mode-only update would otherwise leave the mode option showing the old mode.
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

function updateModeState(modeState: AcpSessionModeState, nextModeId: string): AcpSessionModeState {
  const normalized = nextModeId.trim();
  if (!normalized) {
    return modeState;
  }
  return modeState.availableModes.some((mode) => mode.id === normalized)
    ? {
        ...modeState,
        currentModeId: normalized,
      }
    : modeState;
}
