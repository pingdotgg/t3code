import type {
  ElicitationResult,
  Model,
  PermissionRequestResult,
  SessionEvent,
  SessionOptionsBase,
} from "@microsoft/copilot-sdk";

import type { AcpSessionRuntimeOptions } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import {
  ACP_MODES,
  ACP_MODE_BY_SDK_MODE,
  copilotProtocolMismatchMessage,
  DEFAULT_ACP_MODE_ID,
  sdkModeForAcpMode,
  type CopilotSdkClient,
  type CopilotSdkCommand,
  type CopilotSdkModelCatalog,
  type CopilotSdkSession,
  type CopilotSdkTodo,
  type CopilotSdkSessionConfig,
} from "./copilotSdkClient.ts";
import {
  COPILOT_META_KEY,
  COPILOT_STEER_TURN_ID,
  COPILOT_SESSION_EVENT,
  FORK_EVENT_META_KEY,
  FORWARDED_SESSION_EVENTS,
  PERMISSION_OPTIONS,
  PLAN_DECLINED_FEEDBACK,
  copilotApprovalPresentation,
  copilotCommandResultText,
  copilotPermissionDecision,
  copilotPermissionToolCall,
  copilotSdkConfigOptions,
  copilotSdkForkBoundary,
  copilotSdkHistoryMessage,
  copilotSdkInjectedSteerId,
  copilotSdkMcpServers,
  copilotSdkPrompt,
  copilotDiscardedTodos,
  copilotSdkTodoPlan,
  copilotSessionApproval,
  copilotSlashCommand,
  withoutT3Instructions,
  mcpSignInNotice,
  copilotContextTiers,
  currentAutoTier,
  makeCopilotAutopilotSummary,
  makeCopilotSdkEventTranslator,
  makeInitializeResult,
  stringField,
  t3OwnedCopilotCommand,
  visibleCopilotAutoTiers,
} from "./copilotSdkEvents.ts";

const CONNECTION_WATCHDOG_INTERVAL = Duration.seconds(10);
const CONNECTION_PING_TIMEOUT = Duration.seconds(30);
const STOP_TIMEOUT = Duration.seconds(10);
/** Output waits for the read, so a CLI that does not answer must not hold it for long. */
const TODOS_TIMEOUT = Duration.seconds(5);

const ignoreHandler = () => Effect.void;

const UNUSED_ACP_CLIENT_HANDLERS = {
  handleMcpConnect: ignoreHandler,
  handleMcpMessage: ignoreHandler,
  handleMcpDisconnect: ignoreHandler,
  handleMcpNotification: ignoreHandler,
  handleReadTextFile: ignoreHandler,
  handleWriteTextFile: ignoreHandler,
  handleCreateTerminal: ignoreHandler,
  handleTerminalOutput: ignoreHandler,
  handleTerminalWaitForExit: ignoreHandler,
  handleTerminalKill: ignoreHandler,
  handleTerminalRelease: ignoreHandler,
  handleElicitationComplete: ignoreHandler,
  handleUnknownExtRequest: ignoreHandler,
  handleUnknownExtNotification: ignoreHandler,
  handleExtRequest: ignoreHandler,
} as const;

const requestError = (method: string, cause: unknown) =>
  new AcpErrors.AcpRequestError({
    code: -32603,
    errorMessage: cause instanceof Error ? cause.message : String(cause),
    method,
    data: undefined,
  });

const NOTHING_TO_COMPACT = "Nothing to compact.";
const NOTHING_TO_COMPACT_MESSAGE = {
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text: NOTHING_TO_COMPACT },
} satisfies AcpSchema.SessionUpdate;
/** Copilot answers a `/compact` it has no use for with an error. */
const isNothingToCompact = (error: AcpErrors.AcpRequestError) =>
  error.errorMessage.endsWith(`failed with message: ${NOTHING_TO_COMPACT}`);

const unsupported = (method: string) =>
  Effect.fail(
    new AcpErrors.AcpRequestError({
      code: -32601,
      errorMessage: `Copilot's SDK transport does not support ${method}.`,
      method,
      data: undefined,
    }),
  );

export interface CopilotSdkControls {
  readonly steer: (input: {
    readonly text: string;
    readonly images?: ReadonlyArray<{ readonly data: string; readonly mimeType: string }>;
  }) => Effect.Effect<string, AcpErrors.AcpError>;
  readonly disconnected: () => boolean;
  readonly compact: Effect.Effect<"nothing-to-compact" | void, AcpErrors.AcpError>;
  readonly rollback: (turnEventId: string) => Effect.Effect<void, AcpErrors.AcpError>;
  readonly stopTask: (taskId: string) => Effect.Effect<void, AcpErrors.AcpError>;
  readonly mcpApps: {
    readonly listTools: (
      server: string,
    ) => Effect.Effect<ReadonlyArray<ProviderAdapter.ProviderAdapterV2McpTool>, AcpErrors.AcpError>;
    readonly callTool: (input: {
      readonly server: string;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
    }) => Effect.Effect<ProviderAdapter.ProviderAdapterV2McpCallToolResult, AcpErrors.AcpError>;
    readonly readResource: (input: {
      readonly server: string;
      readonly uri: string;
    }) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, AcpErrors.AcpError>;
  };
  readonly mcpServers: {
    readonly sessionId: () => string | undefined;
    readonly status: (server: string) => Effect.Effect<string | undefined, AcpErrors.AcpError>;
    readonly signIn: (server: string) => Effect.Effect<string | undefined, AcpErrors.AcpError>;
  };
}

export type CopilotSdkSessionRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"] & {
  readonly copilotSdk: CopilotSdkControls;
};

const controlsByRuntime = new WeakMap<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  CopilotSdkControls
>();

const requireControls = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  method: string,
): Effect.Effect<CopilotSdkControls, AcpErrors.AcpError> => {
  const controls = controlsByRuntime.get(runtime);
  return controls === undefined ? unsupported(method) : Effect.succeed(controls);
};

export const isCopilotSdkDisconnected = (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) =>
  controlsByRuntime.get(runtime)?.disconnected() === true;

export const copilotSdkSteering = {
  send: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    _sessionId: string,
    text: string,
    images: ReadonlyArray<AcpSchema.ContentBlock>,
  ) =>
    requireControls(runtime, "copilot/steer").pipe(
      Effect.flatMap((controls) =>
        controls.steer({
          text,
          images: images.flatMap((block) =>
            block.type === "image" ? [{ data: block.data, mimeType: block.mimeType }] : [],
          ),
        }),
      ),
    ),
  injectedSteerId: copilotSdkInjectedSteerId,
};

export const compactCopilotSdkSession = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  _sessionId: string,
) =>
  requireControls(runtime, "copilot/compact").pipe(Effect.flatMap((controls) => controls.compact));

export const rollbackCopilotSdkSession = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  _sessionId: string,
  turnEventId: string,
) =>
  requireControls(runtime, "copilot/rollback").pipe(
    Effect.flatMap((controls) => controls.rollback(turnEventId)),
  );

export const stopCopilotSdkTask = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  taskId: string,
) =>
  requireControls(runtime, "copilot/stop-task").pipe(
    Effect.flatMap((controls) => controls.stopTask(taskId)),
  );

export const copilotSdkMcpAppControls = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): Effect.Effect<CopilotSdkControls["mcpApps"], AcpErrors.AcpError> =>
  requireControls(runtime, "copilot/mcp-app").pipe(Effect.map((controls) => controls.mcpApps));

export const copilotSdkMcpServerControls = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): Effect.Effect<CopilotSdkControls["mcpServers"], AcpErrors.AcpError> =>
  requireControls(runtime, "copilot/mcp-server").pipe(
    Effect.map((controls) => controls.mcpServers),
  );

type ElicitationContent = NonNullable<ElicitationResult["content"]>;

/** The shared question card shows forms only, so a link becomes a question with one answer. */
function openLinkForm(request: { readonly url?: string }) {
  if (!/^https?:\/\//i.test(request.url ?? "")) return undefined;
  return {
    type: "object" as const,
    properties: {
      link: {
        type: "string" as const,
        description: request.url,
        enum: ["I opened the link"],
      },
    },
    required: ["link"],
  };
}

type CopilotSdkSavedSandbox = Awaited<ReturnType<CopilotSdkClient["savedSandbox"]>>;

interface ActivePrompt {
  readonly done: Deferred.Deferred<AcpSchema.PromptResponse, AcpErrors.AcpError>;
  readonly messageId: Deferred.Deferred<string | undefined>;
  /** Steers run as their own Copilot requests but belong to this turn. */
  readonly steerIds: Set<string>;
  steerSent?: Deferred.Deferred<void>;
  started: boolean;
  steered: boolean;
  userCancelled: boolean;
  aborting?: Promise<void> | undefined;
}

/** An approval or question the user has not answered yet. */
interface OpenRequest {
  readonly copilotRequestId: string | undefined;
  readonly prompt: ActivePrompt | undefined;
  readonly isQuestion: boolean;
  /** Done once Copilot no longer waits for the answer. */
  readonly withdrawn: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
}

const wasWithdrawn = (response: AcpSchema.RequestPermissionResponse) =>
  unknownRecord(response._meta)?.withdrawn === true;

interface QueuedEvent {
  readonly source: CopilotSdkSession;
  readonly prompt: ActivePrompt | undefined;
  readonly event: SessionEvent;
  readonly steered: boolean;
}

export type CopilotSdkRuntimeOptions = Pick<
  AcpSessionRuntimeOptions,
  | "cwd"
  | "httpMcpServers"
  | "mcpServers"
  | "onIncomingRequest"
  | "onOutgoingResponse"
  | "resumeSessionId"
  | "transformSessionUpdate"
> & {
  readonly client: CopilotSdkClient;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  /** Model IDs the user added in Settings, which Copilot may accept without listing them. */
  readonly customModels?: ReadonlyArray<string>;
  readonly systemInstructions?: string;
  /** Copilot's tool search for the user's own MCP servers; T3's servers always stay loaded. */
  readonly deferMcpTools?: boolean;
  /** Servers of the user's own Copilot configuration they turned off in T3 Code. */
  readonly disabledMcpServers?: Effect.Effect<ReadonlyArray<string>>;
  readonly mcpSignInDismissed?: (server: string) => Effect.Effect<boolean>;
  readonly onCommands?: (sessionId: string, commands: ReadonlyArray<CopilotSdkCommand>) => void;
  readonly onTermination?: (error: AcpErrors.AcpError) => Effect.Effect<void>;
};

const CANCELLED_IDLE_GRACE = "250 millis";

/**
 * The last `/sandbox … session` choice, by session and by thread. Copilot forgets it when a session
 * is reopened, and a thread can get a new session: `/clear`, a rewind, or one that failed to load.
 */
const sandboxChoices = new Map<string, "enable" | "disable">();

export const makeCopilotSdkRuntime = Effect.fn("makeCopilotSdkRuntime")(function* (
  options: CopilotSdkRuntimeOptions,
): Effect.fn.Return<CopilotSdkSessionRuntime, never, Scope.Scope> {
  const scope = yield* Scope.Scope;
  const threadId = yield* AgentScopeThreadId;
  const rememberSandbox = (sessionId: string, choice: "enable" | "disable" | undefined) => {
    for (const key of threadId === undefined ? [sessionId] : [sessionId, threadId]) {
      if (choice === undefined) sandboxChoices.delete(key);
      else sandboxChoices.set(key, choice);
    }
  };
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const client = options.client;
  const initializeResult = makeInitializeResult(options.systemInstructions !== undefined);
  const updates = yield* Queue.unbounded<QueuedEvent>();
  /** Commands an abort ended. Copilot can still ask about one when the next turn has begun. */
  const droppedTools = new Set<string>();
  const configOptions = yield* SubscriptionRef.make<ReadonlyArray<AcpSchema.SessionConfigOption>>(
    [],
  );
  const started = yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | undefined>(
    undefined,
  );

  let startPromise: Promise<void> | undefined;
  let session: CopilotSdkSession | undefined;
  let models: ReadonlyArray<Model> = [];
  let auto: CopilotSdkModelCatalog["auto"];
  let modeId: string = DEFAULT_ACP_MODE_ID;
  let modelId = "";
  let reasoningEffort: string | undefined;
  let autoTier: string | undefined;
  let contextTier: string | undefined;
  let permissionMode: "assisted" | "manual" =
    options.runtimePolicy?.runtimeMode === "auto" ? "assisted" : "manual";
  // The mode the CLI last accepted; it is Manual when Assisted was refused.
  let cliPermissionMode: "assisted" | "manual" | "allow-all" = permissionMode;
  let activePrompt: ActivePrompt | undefined;
  let cancelCount = 0;
  // A native command can switch the CLI to allow-all; nothing is sent until it is switched back.
  const permissionLock = yield* Semaphore.make(1);
  // True while the main agent works. Interrupting after it finished loses the queued message.
  let mainAgentBusy = false;
  let unsubscribe: (() => void) | undefined;
  let commands: ReadonlyArray<CopilotSdkCommand> = [];
  let promptUsage:
    | { inputTokens: number; outputTokens: number; cachedReadTokens: number }
    | undefined;

  const openRequests = new Set<OpenRequest>();

  let sessionUpdateHandler:
    | ((notification: AcpSchema.SessionNotification) => Effect.Effect<void, AcpErrors.AcpError>)
    | undefined;
  let permissionHandler:
    | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleRequestPermission"]>[0]
    | undefined;
  let elicitationHandler:
    | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleElicitation"]>[0]
    | undefined;
  const extNotificationHandlers = new Map<
    string,
    (params: unknown) => Effect.Effect<void, AcpErrors.AcpError>
  >();

  let translate = makeCopilotSdkEventTranslator();
  let autopilotSummary = makeCopilotAutopilotSummary();
  const requestSequence = { next: 0 };
  const nextRequestContext = (method: string) => ({
    requestId: `copilot-sdk:${requestSequence.next++}`,
    method,
  });

  const sdk = <A>(method: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => requestError(method, cause) });

  // Only for setup and acknowledgements. Model generation and human decisions have no deadline.
  const boundedRpc = <A>(method: string, run: () => Promise<A>) =>
    sdk(method, run).pipe(
      Effect.timeoutOrElse({
        duration: "60 seconds",
        orElse: () =>
          Effect.fail(
            requestError(method, `Copilot did not respond to ${method} within 60 seconds.`),
          ),
      }),
    );

  const updateModel = (
    current: Awaited<ReturnType<CopilotSdkSession["currentModel"]>>,
    fallback = modelId,
  ) => {
    modelId = current.modelId ?? fallback;
    reasoningEffort =
      current.reasoningEffort ??
      models.find((model) => model.id === modelId)?.defaultReasoningEffort;
    autoTier = currentAutoTier(current, auto);
    contextTier = current.contextTier;
  };

  const publishConfig = Effect.suspend(() =>
    SubscriptionRef.set(
      configOptions,
      copilotSdkConfigOptions({
        models,
        auto,
        modeId,
        modelId,
        reasoningEffort,
        autoTier,
        contextTier,
        permissionMode,
      }),
    ),
  );

  const emit = (sessionId: string, update: AcpSchema.SessionUpdate) => {
    const notification: AcpSchema.SessionNotification = { sessionId, update };
    const handler = sessionUpdateHandler;
    return handler === undefined
      ? Effect.void
      : handler(options.transformSessionUpdate?.(notification) ?? notification);
  };

  const signInNotices = new Set<string>();
  // Servers can report outside a turn, where the thread would drop the notice.
  let unannouncedSignIns: ReadonlyArray<string> = [];
  let inTurn = false;
  const announceSignIns = Effect.suspend(() => {
    const active = session;
    if (!inTurn || active === undefined) return Effect.void;
    const names = unannouncedSignIns;
    unannouncedSignIns = [];
    return Effect.forEach(
      names,
      Effect.fnUntraced(function* (name) {
        if (yield* options.mcpSignInDismissed?.(name) ?? Effect.succeed(false)) return;
        signInNotices.add(name);
        yield* emit(active.sessionId, mcpSignInNotice(name));
      }),
      { discard: true },
    );
  });

  /** One read covers every change that came in before it. */
  let todosChanged = false;
  let discardedTodos: ReadonlyArray<CopilotSdkTodo> = [];
  /** Unknown after a resume or rewind: the thread can show an older list, so even none is news. */
  let shownTodos: AcpSchema.SessionUpdate | undefined;
  const readTodos = (source: CopilotSdkSession) =>
    sdk("plan/readSqlTodos", () => source.todos()).pipe(
      Effect.timeout(TODOS_TIMEOUT),
      Effect.option,
    );
  const publishTodos = Effect.fnUntraced(function* (source: CopilotSdkSession) {
    todosChanged = false;
    const todos = yield* readTodos(source);
    if (session !== source || todos._tag === "None") return;
    // Once the model changes a discarded todo, it is working on it again.
    const plan = copilotSdkTodoPlan(
      todos.value.filter((todo) => !discardedTodos.some((old) => Equal.equals(old, todo))),
    );
    if (Equal.equals(plan, shownTodos)) return;
    shownTodos = plan;
    yield* emit(source.sessionId, plan);
  });
  const discardTodosOutside = Effect.fnUntraced(function* (
    source: CopilotSdkSession,
    history: ReadonlyArray<SessionEvent>,
  ) {
    const todos = yield* readTodos(source);
    if (session !== source) return;
    discardedTodos = todos._tag === "None" ? [] : copilotDiscardedTodos(todos.value, history);
    shownTodos = undefined;
  });

  const settlePrompt = (result: Effect.Effect<AcpSchema.PromptResponse, AcpErrors.AcpError>) => {
    const prompt = activePrompt;
    if (prompt === undefined) return Effect.void;
    activePrompt = undefined;
    return Deferred.completeWith(prompt.done, result).pipe(Effect.asVoid);
  };

  const refreshCommands = Effect.gen(function* () {
    const active = session;
    if (active === undefined) return;
    const listed = yield* boundedRpc("session/commands", () => active.commands());
    if (session !== active) return;
    commands = listed;
    options.onCommands?.(active.sessionId, commands);
    yield* emit(active.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: commands
        .filter((command) => t3OwnedCopilotCommand(command.name) === undefined)
        .map((command) => ({
          name: command.name,
          description: command.description,
          ...(command.input === undefined
            ? {}
            : { input: { type: "text" as const, hint: command.input.hint } }),
        })),
    });
  });

  const dispatch = Effect.fnUntraced(function* ({ source, prompt, event, steered }: QueuedEvent) {
    if (session !== source) return;
    const { sessionId } = source;
    if (FORWARDED_SESSION_EVENTS.has(event.type)) {
      yield* (
        extNotificationHandlers.get(COPILOT_SESSION_EVENT)?.({
          sessionId,
          type: event.type,
          ...(event.agentId === undefined ? {} : { agentId: event.agentId }),
          data: event.data,
        }) ?? Effect.void
      );
    }
    if (session !== source) return;
    autopilotSummary.observe(event);
    for (const update of translate(event)) {
      if (
        (event.type === "abort" || event.type === "assistant.idle") &&
        update.sessionUpdate === "tool_call_update"
      ) {
        droppedTools.add(update.toolCallId);
      }
      yield* emit(sessionId, update);
    }
    if (session !== source) return;
    if (
      event.type === "assistant.usage" &&
      prompt === activePrompt &&
      event.agentId === undefined &&
      stringField(unknownRecord(event.data), "parentToolCallId") === undefined
    ) {
      promptUsage = {
        inputTokens: (promptUsage?.inputTokens ?? 0) + (event.data.inputTokens ?? 0),
        outputTokens: (promptUsage?.outputTokens ?? 0) + (event.data.outputTokens ?? 0),
        cachedReadTokens: (promptUsage?.cachedReadTokens ?? 0) + (event.data.cacheReadTokens ?? 0),
      };
    }
    if (event.type === "commands.changed") yield* refreshCommands.pipe(Effect.ignore);
    // Copilot reports here once all MCP servers have settled.
    if (event.type === "session.mcp_servers_loaded" && event.agentId === undefined) {
      unannouncedSignIns = event.data.servers.flatMap(({ name, status }) =>
        status === "needs-auth" && !signInNotices.has(name) ? [name] : [],
      );
      yield* announceSignIns;
    }
    if (event.type === "session.mcp_server_status_changed" && event.data.status === "connected") {
      const { serverName } = event.data;
      unannouncedSignIns = unannouncedSignIns.filter((name) => name !== serverName);
      signInNotices.delete(serverName);
    }
    // Between turns the thread would drop the list.
    if (
      event.type === "session.todos_changed" &&
      todosChanged &&
      prompt !== undefined &&
      prompt === activePrompt
    ) {
      yield* publishTodos(source);
    }
    if (event.type === "session.model_change" || event.type === "session.auto_tier_switch_failed") {
      const current = yield* sdk("session/model", () => source.currentModel()).pipe(Effect.option);
      if (session === source && current._tag === "Some") {
        updateModel(current.value);
        yield* publishConfig;
      }
    }
    if (event.agentId !== undefined || !prompt || prompt !== activePrompt) return;
    if (event.type === "assistant.idle" && event.data.aborted === true && prompt.userCancelled) {
      // Copilot sends no session.idle when only background agents were left to stop. Where it does,
      // that follows at once and settles the turn first.
      yield* Effect.sleep(CANCELLED_IDLE_GRACE).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            prompt === activePrompt
              ? settlePrompt(Effect.succeed({ stopReason: "cancelled" }))
              : Effect.void,
          ),
        ),
        Effect.forkIn(scope),
      );
      return;
    }
    if (
      event.type !== "user.message" &&
      event.type !== "assistant.message" &&
      event.type !== "session.warning" &&
      event.type !== "session.error" &&
      event.type !== "session.idle" &&
      event.type !== "session.autopilot_stopped"
    )
      return;
    // The SDK can emit user.message before send resolves. Idle has no request ID.
    const messageId = yield* Deferred.await(prompt.messageId);
    if (prompt.steerSent !== undefined) yield* Deferred.await(prompt.steerSent);
    if (!messageId || session !== source || prompt !== activePrompt) return;
    if (
      (event.type === "user.message" && event.data.messageId === messageId) ||
      (event.type === "assistant.message" && event.data.originatingMessageId === messageId) ||
      (event.type === "session.warning" &&
        event.data.warningType === "policy_blocked" &&
        event.data.originatingMessageId === messageId)
    ) {
      prompt.started = true;
    }
    if (
      event.type === "session.idle" &&
      ((!prompt.started && !prompt.userCancelled) || event.data.mode === "autopilot")
    )
      return;
    const ours = (id: string | undefined) =>
      id !== undefined && (id === messageId || prompt.steerIds.has(id));
    if (event.type === "session.autopilot_stopped" && !ours(event.data.requestId)) return;
    // A steer's interrupt aborts the request it lands on, and the steer's own request follows.
    if (
      event.type === "session.autopilot_stopped" &&
      event.data.reason === "aborted" &&
      steered &&
      !prompt.userCancelled
    )
      return;
    if (
      event.type === "session.error" &&
      event.data.originatingMessageId &&
      !ours(event.data.originatingMessageId)
    )
      return;
    // A prompt a hook or policy blocked never runs: Copilot only warns and goes idle.
    if (
      event.type === "session.warning" &&
      event.data.warningType === "policy_blocked" &&
      event.data.originatingMessageId === messageId
    ) {
      yield* settlePrompt(
        prompt.userCancelled
          ? Effect.succeed({ stopReason: "cancelled" })
          : Effect.fail(requestError("session/prompt", event.data.message)),
      );
      return;
    }
    if (event.type === "session.autopilot_stopped" && event.data.reason === "error") {
      yield* settlePrompt(
        Effect.fail(
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Autopilot request failed",
            method: "session/prompt",
          }),
        ),
      );
    } else if (event.type === "session.idle" || event.type === "session.autopilot_stopped") {
      // Settling here keeps a turn from ending ahead of its own queued output.
      const abortedEvent =
        event.type === "session.idle"
          ? event.data.aborted === true
          : event.data.reason === "aborted";
      const cancelled = activePrompt?.userCancelled === true || (!steered && abortedEvent);
      const capped =
        event.type === "session.autopilot_stopped" && event.data.reason === "cap_reached";
      const usage = promptUsage;
      promptUsage = undefined;
      const summary = autopilotSummary.take();
      if (
        event.type === "session.autopilot_stopped" &&
        event.data.reason === "task_complete" &&
        !cancelled
      ) {
        for (const update of summary) yield* emit(sessionId, update);
      }
      yield* settlePrompt(
        Effect.succeed({
          stopReason: cancelled ? "cancelled" : capped ? "max_turn_requests" : "end_turn",
          ...(usage === undefined
            ? {}
            : { usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens } }),
        }),
      );
    }
    if (event.type === "session.error" && event.data.errorType === "hook") {
      // Copilot carries on after a hook it could not run, so the turn is not over.
      yield* emit(sessionId, {
        sessionUpdate: "notice",
        severity: "warning",
        title: "A Copilot hook failed",
        description: event.data.message,
      });
    } else if (event.type === "session.error") {
      const hint = staticContextHint(event.data);
      yield* settlePrompt(
        Effect.fail(
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: hint === undefined ? event.data.message : `${event.data.message} ${hint}`,
            method: "session/prompt",
            data: { errorType: event.data.errorType, statusCode: event.data.statusCode },
          }),
        ),
      );
    }
  });

  yield* Queue.take(updates).pipe(
    Effect.flatMap((entry) => dispatch(entry).pipe(Effect.ignore)),
    Effect.forever,
    Effect.forkIn(scope),
  );

  // Runs on the SDK's delivery callback so a steer always sees the current turn state.
  const observe = (source: CopilotSdkSession, event: SessionEvent) => {
    if (source !== session) return;
    if (event.type === "session.sandbox_state_changed") {
      const { sessionOverride } = event.data;
      rememberSandbox(
        source.sessionId,
        sessionOverride === null ? undefined : sessionOverride ? "enable" : "disable",
      );
    }
    // Copilot settles some requests itself, as when "Always allow" on one covers another.
    if (
      event.type === "permission.completed" ||
      event.type === "elicitation.completed" ||
      event.type === "user_input.completed"
    ) {
      const { requestId } = event.data;
      for (const request of openRequests) {
        if (requestId !== undefined && request.copilotRequestId === requestId) {
          Deferred.doneUnsafe(request.withdrawn, Exit.void);
        }
      }
    }
    // Capture steered at arrival so a subsequent turn_start in the same tick cannot clobber it.
    const steered = activePrompt?.steered === true;
    if (event.type === "session.todos_changed" && event.agentId === undefined) {
      todosChanged = true;
    }
    // Subagent events carry agentId; only the root agent drives interrupt/steer state.
    if (event.agentId === undefined) {
      if (event.type === "assistant.turn_start") {
        mainAgentBusy = true;
        if (activePrompt !== undefined) activePrompt.steered = false;
      }
      if (event.type === "assistant.idle") {
        mainAgentBusy = false;
      }
    }
    Queue.offerUnsafe(updates, { source, prompt: activePrompt, event, steered });
  };

  // The adapter holds an answer as unconfirmed until its transport reports the response sent.
  const answered = <A, E>(
    method: string,
    copilotRequestId: string | undefined,
    answer: (
      context: ReturnType<typeof nextRequestContext> & { readonly withdrawn: Effect.Effect<void> },
    ) => Effect.Effect<A, E>,
  ) => {
    const context = nextRequestContext(method);
    const request: OpenRequest = {
      copilotRequestId,
      prompt: activePrompt,
      isQuestion: method === "session/elicitation",
      withdrawn: Deferred.makeUnsafe(),
      closed: Deferred.makeUnsafe(),
    };
    openRequests.add(request);
    return (options.onIncomingRequest?.(context.requestId, method, undefined) ?? Effect.void).pipe(
      Effect.andThen(answer({ ...context, withdrawn: Deferred.await(request.withdrawn) })),
      Effect.tap(() => options.onOutgoingResponse?.(context.requestId) ?? Effect.void),
      Effect.ensuring(
        Effect.suspend(() => {
          openRequests.delete(request);
          return Deferred.succeed(request.closed, undefined);
        }),
      ),
    );
  };

  // Copilot drops a question whose MCP tool timed out without saying so, and nobody can answer it
  // once the turn is over.
  const withdrawQuestions = (prompt: ActivePrompt) =>
    Effect.suspend(() =>
      Effect.forEach(
        [...openRequests].filter((request) => request.isQuestion && request.prompt === prompt),
        (request) =>
          Deferred.succeed(request.withdrawn, undefined).pipe(
            Effect.andThen(Deferred.await(request.closed)),
          ),
        { concurrency: "unbounded", discard: true },
      ),
    ).pipe(Effect.timeoutOption("1 second"), Effect.asVoid);

  const onPermissionRequest: NonNullable<
    NonNullable<SessionOptionsBase["permissions"]>["onRequest"]
  > = (request, invocation) => {
    if (
      activePrompt?.userCancelled === true ||
      (request.toolCallId !== undefined && droppedTools.has(request.toolCallId))
    ) {
      return { kind: "reject" };
    }
    const assessment = invocation.assistedApprovalAssessment;
    const assistedApproval =
      permissionMode === "assisted" &&
      assessment?.status === "completed" &&
      assessment.recommendation === "approve";
    const requiresApproval =
      ("managedApprovalRequired" in request && request.managedApprovalRequired === true) ||
      ("requestSandboxBypass" in request && request.requestSandboxBypass === true);
    // Copilot ran these unasked until CLI 1.0.119; now it asks so the host can keep doing so.
    // Policy-managed, sandbox-escaping or file-writing commands still need a person.
    if (
      request.kind === "shell" &&
      permissionMode === "manual" &&
      request.readOnly === true &&
      !requiresApproval &&
      request.hasWriteFileRedirection !== true
    ) {
      return { kind: "approve-once" };
    }
    const handler = permissionHandler;
    if (handler === undefined) return { kind: "reject" };
    const asking = activePrompt;
    const sessionApproval = requiresApproval
      ? undefined
      : copilotSessionApproval(request, invocation.promptRequest);
    // Under Assisted review Copilot drops these answers when the turn ends.
    const approvalLifetime = permissionMode === "assisted" ? "this turn" : "this session";
    const presentation = copilotApprovalPresentation(request, invocation.promptRequest);
    return runPromise(
      answered("session/request_permission", invocation.requestId, (context) =>
        handler(
          {
            sessionId: invocation.sessionId,
            _meta: { [COPILOT_META_KEY]: { assistedApproval, requiresApproval, presentation } },
            toolCall: copilotPermissionToolCall(request),
            options: PERMISSION_OPTIONS.flatMap((option) =>
              option.kind !== "allow_always"
                ? [option]
                : sessionApproval === undefined
                  ? []
                  : [{ ...option, name: `${sessionApproval.label} ${approvalLifetime}` }],
            ),
          },
          context,
        ),
      ).pipe(
        // Copilot carries on after some refusals, such as one to leave the sandbox.
        Effect.tap((response) =>
          response.outcome.outcome === "cancelled" &&
          !wasWithdrawn(response) &&
          asking !== undefined &&
          asking === activePrompt &&
          !asking.userCancelled
            ? cancel.pipe(Effect.ignore)
            : Effect.void,
        ),
        Effect.map((response): PermissionRequestResult =>
          wasWithdrawn(response)
            ? { kind: "no-result" }
            : copilotPermissionDecision(response, sessionApproval?.decision),
        ),
        Effect.orElseSucceed((): PermissionRequestResult => ({ kind: "reject" })),
      ),
    );
  };

  const onUserInputRequest: NonNullable<
    NonNullable<SessionOptionsBase["interaction"]>["onUserInputRequest"]
  > = (request) => {
    const handler = elicitationHandler;
    if (handler === undefined) {
      return Promise.reject(new Error("T3 Code cannot answer Copilot's question."));
    }
    if (activePrompt?.userCancelled === true) {
      return Promise.reject(new Error("The question was declined."));
    }
    const choices = request.choices ?? [];
    return runPromise(
      answered("session/elicitation", request.requestId, (context) =>
        handler(
          {
            mode: "form",
            sessionId: session?.sessionId ?? "",
            message: request.question,
            ...(choices.length > 0 && request.allowFreeform !== false
              ? { _meta: { "cognition.ai/allowOther": true } }
              : {}),
            requestedSchema: {
              type: "object",
              properties: {
                answer: {
                  type: "string",
                  title: request.question,
                  ...(choices.length === 0 ? {} : { enum: [...choices] }),
                },
              },
              required: ["answer"],
            },
          } as AcpSchema.CreateElicitationRequest,
          context,
        ),
      ),
    ).then((response) => {
      const answer =
        response.action === "accept"
          ? stringField(unknownRecord(response.content), "answer")
          : undefined;
      if (answer === undefined) throw new Error("The question was declined.");
      return { answer, wasFreeform: !choices.includes(answer) };
    });
  };

  /** A form an MCP server asks the user to fill in. Copilot's own questions come in above. */
  const onElicitationRequest: NonNullable<
    NonNullable<SessionOptionsBase["interaction"]>["onElicitationRequest"]
  > = (request) => {
    const handler = elicitationHandler;
    const isLink = request.mode === "url";
    const requestedSchema = isLink ? openLinkForm(request) : request.requestedSchema;
    // Outside a turn nobody sees the question, and the server would wait on it for good.
    if (
      handler === undefined ||
      requestedSchema === undefined ||
      request.sessionId !== session?.sessionId ||
      activePrompt === undefined ||
      activePrompt.userCancelled
    ) {
      return { action: "decline" };
    }
    const source = request.elicitationSource;
    const named = (text: string) => (source === undefined ? text : `${source}: ${text}`);
    // A field's description is shown in place of the message, so the first one carries both.
    const properties = Object.fromEntries(
      Object.entries(requestedSchema.properties).map(([id, field], index) => [
        id,
        field.description === undefined
          ? field
          : {
              ...field,
              description: named(
                index === 0 && request.message !== ""
                  ? `${request.message}\n${field.description}`
                  : field.description,
              ),
            },
      ]),
    );
    return runPromise(
      answered("session/elicitation", request.requestId, (context) =>
        handler(
          {
            mode: "form",
            sessionId: request.sessionId,
            message: named(request.message),
            requestedSchema: { ...requestedSchema, properties },
          } as AcpSchema.CreateElicitationRequest,
          context,
        ),
      ),
    ).then((response) =>
      response.action === "accept"
        ? isLink
          ? { action: "accept" }
          : { action: "accept", content: (response.content ?? {}) as ElicitationContent }
        : { action: response.action === "cancel" ? "cancel" : "decline" },
    );
  };

  // Copilot refuses a turn whose instructions and tool definitions alone exceed the window.
  const staticContextHint = (error: { readonly message: string }) => {
    if (!error.message.includes("static system messages")) return undefined;
    const longContext = copilotContextTiers(models.find((model) => model.id === modelId)).some(
      (tier) => tier.id === "long_context",
    );
    const remedies = [
      ...(options.deferMcpTools === true
        ? []
        : ['turn on "Load MCP tools on demand" in Settings > Providers > GitHub Copilot']),
      ...(longContext && contextTier !== "long_context"
        ? ["choose the Long context for this model"]
        : []),
      "remove MCP servers you do not use from Copilot's configuration",
    ];
    return `To fix this, ${remedies.join(", or ")}.`;
  };

  const sessionConfig = (
    activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined,
    sandbox: CopilotSdkSavedSandbox,
    disabledServers: ReadonlyArray<string>,
  ) => {
    const httpServers = activation?.httpMcpServers ?? options.httpMcpServers ?? [];
    const selectedServers =
      httpServers.length > 0 ? httpServers : (activation?.mcpServers ?? options.mcpServers ?? []);
    return {
      clientName: "t3-code",
      workingDirectory: options.cwd,
      // Without this the runtime skips the user's own skills and the hooks in their Copilot home.
      enableConfigDiscovery: true,
      // Discovery would also start every Copilot extension, which T3 Code cannot show or approve.
      extensionSources: { user: false, project: false, plugins: false, session: false },
      ...(options.systemInstructions === undefined
        ? {}
        : { systemMessage: { mode: "append" as const, content: options.systemInstructions } }),
      events: {
        streaming: true,
        includeSubAgentStreamingEvents: true,
      },
      mcp: {
        enableApps: true,
        servers: copilotSdkMcpServers(selectedServers),
        ...(disabledServers.length === 0 ? {} : { disabledServers }),
      },
      // Preloading every tool of the user's own MCP servers can outgrow the default context
      // window. T3's servers above are never deferred: deferring those halved how often models
      // found the right tool.
      tools: { search: { enabled: options.deferMcpTools === true } },
      permissions: {
        mode: permissionMode,
        onRequest: onPermissionRequest,
        ...(sandbox?.enabled === true ? { sandbox } : {}),
      },
      interaction: {
        onUserInputRequest,
        onElicitationRequest,
        // T3 owns plan approval: the plan is shown as a proposal and a later turn implements it.
        onExitPlanModeRequest: () => ({ approved: false, feedback: PLAN_DECLINED_FEEDBACK }),
      },
    } satisfies CopilotSdkSessionConfig;
  };

  // Copilot leaves its saved sandbox setting to the host, and runs commands unconfined without it.
  const openSession = Effect.fnUntraced(function* (
    method: string,
    activation: AcpSessionRuntime.AcpSessionActivationOptions | undefined,
    open: (config: CopilotSdkSessionConfig) => Promise<CopilotSdkSession>,
    inheritFrom?: string,
  ) {
    const sandbox = yield* boundedRpc(method, () => client.savedSandbox());
    const disabledServers = yield* options.disabledMcpServers ?? Effect.succeed([]);
    const opened = yield* boundedRpc(method, () =>
      open(sessionConfig(activation, sandbox, disabledServers)),
    );
    const { sessionChoice } = yield* boundedRpc(method, () => opened.sandboxState());
    // Opening with a disabled policy fails where an organization requires the sandbox. Applied
    // afterwards it yields to that policy, and its rules still serve `/sandbox enable session`.
    if (sandbox?.enabled === false && !sessionChoice) {
      yield* boundedRpc(method, () => opened.applySandbox(sandbox));
    }
    const choice =
      sandboxChoices.get(inheritFrom ?? opened.sessionId) ??
      (threadId === undefined ? undefined : sandboxChoices.get(threadId));
    if (choice !== undefined && !sessionChoice) {
      yield* boundedRpc(method, () => opened.invokeCommand("sandbox", `${choice} session`));
      const { enabled } = yield* boundedRpc(method, () => opened.sandboxState());
      if (choice === "enable" && !enabled) {
        return yield* requestError(method, "Copilot could not turn this thread's sandbox back on.");
      }
      rememberSandbox(opened.sessionId, choice);
    }
    return opened;
  });

  const applyPermissionMode = Effect.fnUntraced(function* (
    active: CopilotSdkSession,
    mode: "manual" | "assisted",
  ) {
    const setMode = (next: "manual" | "assisted") =>
      boundedRpc("permissions/setMode", () => active.setPermissionMode(next));
    let result = yield* setMode(mode);
    // Managed policy can refuse Assisted, which leaves the CLI where a command put it. Manual
    // still routes the request to the user, and the thread's own mode is kept so it does not
    // gain Manual's read-only shortcut.
    if (mode === "assisted" && result.mode === "allow-all") result = yield* setMode("manual");
    if (result.mode !== "manual" && (!result.success || result.mode !== mode)) {
      return yield* requestError(
        "permissions/setMode",
        "Copilot could not restore the thread's permission mode.",
      );
    }
    permissionMode = mode;
    cliPermissionMode = result.mode;
  });

  const ensurePermissionMode = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    if ((yield* boundedRpc("permissions/getMode", active.permissionMode)) !== cliPermissionMode) {
      yield* applyPermissionMode(active, permissionMode);
    }
  });

  const adopt = Effect.fnUntraced(function* (next: CopilotSdkSession) {
    const previousSessionId = session?.sessionId;
    unsubscribe?.();
    session = next;
    commands = [];
    if (previousSessionId !== next.sessionId) {
      mainAgentBusy = false;
      promptUsage = undefined;
      translate = makeCopilotSdkEventTranslator();
      autopilotSummary = makeCopilotAutopilotSummary();
      signInNotices.clear();
      unannouncedSignIns = [];
      shownTodos = undefined;
      discardedTodos = [];
    }
    const off = next.on((event) => observe(next, event));
    unsubscribe = () => {
      off();
      options.onCommands?.(next.sessionId, []);
    };
    let currentMode =
      next.currentMode === undefined
        ? undefined
        : yield* boundedRpc("session/mode", () => next.currentMode!());
    // Copilot restores Plan with the session. T3 Code applies Plan itself while the thread is in it,
    // so a restored one would outlast the user leaving Plan mode.
    if (currentMode === "plan") {
      yield* boundedRpc("session/mode", () => next.setMode("interactive"));
      currentMode = yield* boundedRpc("session/mode", () => next.currentMode!());
      if (currentMode === "plan") {
        return yield* requestError("session/mode", "Copilot could not leave its saved Plan mode.");
      }
    }
    yield* ensurePermissionMode(next);
    modeId = currentMode !== undefined ? ACP_MODE_BY_SDK_MODE[currentMode] : DEFAULT_ACP_MODE_ID;
    updateModel(yield* boundedRpc("session/model", () => next.currentModel()), models[0]?.id ?? "");
    yield* publishConfig;
    yield* refreshCommands.pipe(Effect.ignore);
    const result = {
      sessionId: next.sessionId,
      initializeResult,
      sessionSetupResult: {
        sessionId: next.sessionId,
        modes: { currentModeId: modeId, availableModes: [...ACP_MODES] },
        configOptions: [...(yield* SubscriptionRef.get(configOptions))],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult;
    yield* Ref.set(started, result);
    return result;
  });

  const startClient = () => {
    if (startPromise !== undefined) return startPromise;
    const pending = (async () => {
      try {
        await client.start();
      } catch (cause) {
        const mismatch = copilotProtocolMismatchMessage(cause);
        throw mismatch === undefined ? cause : new Error(mismatch);
      }
    })();
    startPromise = pending;
    return pending.catch((error) => {
      if (startPromise === pending) startPromise = undefined;
      throw error;
    });
  };

  const connect = boundedRpc("initialize", async () => {
    await startClient();
    const catalog = await client.listModels();
    models = catalog.models;
    auto = catalog.auto;
  });

  const resetApprovals = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    const method = "permissions/resetSessionApprovals";
    const { success } = yield* boundedRpc(method, () => active.resetSessionApprovals());
    if (!success) {
      return yield* requestError(method, "Copilot could not clear its session approvals.");
    }
  });

  const resume = Effect.fnUntraced(function* (
    sessionId: string,
    activation?: AcpSessionRuntime.AcpSessionActivationOptions,
    forkedFrom?: string,
  ) {
    const next = yield* openSession(
      "session/load",
      activation,
      (config) => client.resumeSession(sessionId, config),
      forkedFrom,
    );
    // Changing Permissions resumes the session. Copilot documents "Always allow" answers as lasting
    // through a resume, and those given under Auto must not go on approving in Supervised.
    if (permissionMode === "manual") yield* resetApprovals(next);
    const result = yield* adopt(next);
    const replay = makeCopilotSdkEventTranslator({ replay: true });
    const replayedSummary = makeCopilotAutopilotSummary();
    const history = yield* boundedRpc("session/load", () => next.history());
    yield* discardTodosOutside(next, history);
    for (const event of history) {
      // History leaves out Autopilot's stop, so its turn ends where the next message begins.
      if (
        event.type === "user.message" &&
        event.agentId === undefined &&
        event.data.source !== "autopilot"
      ) {
        for (const update of replayedSummary.take()) yield* emit(sessionId, update);
      }
      replayedSummary.observe(event);
      const message = copilotSdkHistoryMessage(event);
      if (message !== undefined) yield* emit(sessionId, message);
      for (const update of replay(event)) yield* emit(sessionId, update);
    }
    for (const update of replayedSummary.take()) yield* emit(sessionId, update);
    return result;
  });

  const start = Effect.fnUntraced(function* () {
    const current = yield* Ref.get(started);
    if (current !== undefined) return current;
    yield* connect;
    if (options.resumeSessionId !== undefined) return yield* resume(options.resumeSessionId);
    return yield* adopt(
      yield* openSession("session/new", undefined, (config) => client.createSession(config)),
    );
  });

  const requireSession = Effect.suspend(() =>
    session === undefined
      ? Effect.fail(
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Copilot's session has not started.",
            method: "session/prompt",
            data: undefined,
          }),
        )
      : Effect.succeed(session),
  );

  // Stop also answers the open cards, each of which cancels. A second abort could reach Copilot
  // late and end the next turn.
  const abortOnce = (active: CopilotSdkSession) => {
    const prompt = activePrompt;
    if (prompt === undefined) return active.abort();
    prompt.aborting ??= active.abort().finally(() => {
      prompt.aborting = undefined;
    });
    return prompt.aborting;
  };

  const cancel = requireSession.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        cancelCount += 1;
        if (activePrompt !== undefined) {
          activePrompt.userCancelled = true;
          activePrompt.steered = false;
        }
      }),
    ),
    Effect.flatMap((active) =>
      Effect.all(
        [
          sdk("session/cancel", () => abortOnce(active)).pipe(Effect.exit),
          sdk("session/cancel", () => active.abortCompaction()).pipe(Effect.ignore),
        ],
        { concurrency: "unbounded" },
      ),
    ),
    Effect.flatMap(([aborted]) => aborted),
  );

  const switchModel = Effect.fnUntraced(function* (
    active: CopilotSdkSession,
    input: Parameters<CopilotSdkSession["switchModel"]>[0],
  ) {
    const method = "session/set_config_option";
    const result = yield* sdk(method, () => active.switchModel(input));
    if (result.deferred || result.status === "confirmation_required") {
      return yield* requestError(
        method,
        result.message ??
          (result.deferred
            ? "Copilot queued the model change. Retry after the current turn finishes."
            : "Copilot needs confirmation to compact this conversation. Use /compact before retrying or keep the current model."),
      );
    }
    const current = result.modelState ?? (yield* sdk(method, () => active.currentModel()));
    updateModel(current);
    if (
      result.persistenceError ||
      current.modelId !== input.modelId ||
      (input.contextTier !== undefined && (contextTier ?? "default") !== input.contextTier)
    ) {
      yield* publishConfig;
      return yield* requestError(
        method,
        result.persistenceError ??
          result.message ??
          "Copilot did not apply the requested model or context window.",
      );
    }
  });

  const setConfigOption = Effect.fn("CopilotSdkRuntime.setConfigOption")(function* (
    configId: string,
    value: string | boolean,
    configOptionsInput?: { readonly allowUnlistedValue?: boolean },
  ) {
    const active = yield* requireSession;
    const method = "session/set_config_option";
    const text = String(value);
    switch (configId) {
      case "mode": {
        const mode = sdkModeForAcpMode(text);
        if (mode === undefined) return yield* unsupported(`mode ${text}`);
        yield* sdk(method, () => active.setMode(mode));
        yield* ensurePermissionMode(active);
        modeId = text;
        break;
      }
      case "model":
        if (
          configOptionsInput?.allowUnlistedValue !== true &&
          !models.some((model) => model.id === text) &&
          options.customModels?.includes(text) !== true
        ) {
          return yield* unsupported(`model ${text}`);
        }
        yield* switchModel(active, { modelId: text });
        break;
      case "reasoning_effort":
        yield* sdk(method, () => active.setReasoningEffort(text));
        reasoningEffort = text;
        break;
      case "auto_tier": {
        const tiers = visibleCopilotAutoTiers(auto);
        if (
          configOptionsInput?.allowUnlistedValue !== true &&
          !tiers.some((tier) => tier.id === text)
        ) {
          return yield* unsupported(`auto_tier ${text}`);
        }
        yield* sdk(method, () => active.setAutoTier(text));
        autoTier = text;
        break;
      }
      case "context_tier": {
        const tier = copilotContextTiers(models.find((model) => model.id === modelId)).find(
          (candidate) => candidate.id === text,
        );
        if (tier === undefined) return yield* unsupported(`context_tier ${text}`);
        // Selecting the tier already in use would switch the model for nothing.
        if ((contextTier ?? "default") !== tier.id) {
          yield* switchModel(active, {
            modelId,
            contextTier: tier.id,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          });
        }
        break;
      }
      case "permission_mode":
        if (text !== "assisted" && text !== "manual") return yield* unsupported(method);
        yield* applyPermissionMode(active, text);
        break;
      default:
        return yield* unsupported(`config option ${configId}`);
    }
    yield* publishConfig;
    return { configOptions: [...(yield* SubscriptionRef.get(configOptions))] };
  });

  const forkSession = Effect.fn("CopilotSdkRuntime.forkSession")(function* (
    sessionId: string,
    activation?: AcpSessionRuntime.AcpSessionActivationOptions,
    meta?: unknown,
  ) {
    const turnEventId = stringField(unknownRecord(meta), FORK_EVENT_META_KEY);
    // A runtime that replaced a dead one has no session yet; forking needs only the client.
    const active = session;
    if (active === undefined) yield* connect;
    let boundary: string | undefined;
    if (turnEventId !== undefined) {
      // After an earlier fork the active session is that fork, not the one being forked.
      const history = yield* sdk("session/fork", () =>
        active?.sessionId === sessionId ? active.history() : client.sessionHistory(sessionId),
      );
      if (!history.some((event) => event.id === turnEventId)) {
        return yield* new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: `Copilot session ${sessionId} has no turn ${turnEventId}.`,
          method: "session/fork",
        });
      }
      boundary = copilotSdkForkBoundary(history, turnEventId);
    }
    const forked = yield* sdk("session/fork", () => client.fork(sessionId, boundary));
    return yield* resume(forked, activation, sessionId);
  });

  const controls: CopilotSdkControls = {
    steer: Effect.fnUntraced(function* (input) {
      const active = yield* requireSession;
      const attachments = (input.images ?? []).map((image) => ({
        type: "blob" as const,
        data: image.data,
        mimeType: image.mimeType,
      }));
      const target = activePrompt;
      const cancelsAtStart = cancelCount;
      const messageId = yield* permissionLock.withPermits(1)(
        Effect.gen(function* () {
          yield* ensurePermissionMode(active);
          // Stop, or the turn ending, can overtake a steer that waited on the check above.
          if (cancelCount !== cancelsAtStart || activePrompt !== target || session !== active) {
            return yield* requestError(
              "copilot/steer",
              "The turn ended before the steer was sent.",
            );
          }
          // Terminal events for the steer can arrive before its id is known.
          const sent = yield* Deferred.make<void>();
          if (target !== undefined) target.steerSent = sent;
          return yield* sdk("copilot/steer", () =>
            active.send({
              prompt: input.text,
              clientTurnId: COPILOT_STEER_TURN_ID,
              ...(attachments.length === 0 ? {} : { attachments }),
            }),
          ).pipe(
            Effect.tap((id) => Effect.sync(() => target?.steerIds.add(id))),
            Effect.ensuring(Deferred.succeed(sent, undefined)),
          );
        }),
      );
      // Only an interrupt that lands on a working main agent flushes the queue.
      if (mainAgentBusy) {
        const previousSteered = target?.steered === true;
        // The interrupt's abort belongs to the steer, not to a user cancelling the prompt.
        if (target !== undefined && !target.userCancelled) target.steered = true;
        yield* sdk("copilot/steer", () => active.interruptMainTurn(true)).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (target !== undefined) target.steered = previousSteered;
            }),
          ),
        );
      }
      return messageId;
    }),
    disconnected: () => !client.connected(),
    compact: Effect.gen(function* () {
      const active = yield* requireSession;
      const result = yield* sdk("copilot/compact", () => active.compact()).pipe(
        Effect.catchIf(isNothingToCompact, () => Effect.succeed("nothing-to-compact" as const)),
      );
      if (result === "nothing-to-compact") {
        yield* emit(active.sessionId, NOTHING_TO_COMPACT_MESSAGE);
        return result;
      }
      if (!result.success) {
        return yield* requestError(
          "copilot/compact",
          "Copilot could not compact the conversation.",
        );
      }
    }),
    rollback: Effect.fnUntraced(function* (turnEventId) {
      const active = yield* requireSession;
      const history = yield* sdk("copilot/rollback", () => active.history());
      if (!history.some((event) => event.id === turnEventId)) {
        return yield* new AcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: `Copilot session ${active.sessionId} has no turn ${turnEventId}.`,
          method: "copilot/rollback",
        });
      }
      const boundary = copilotSdkForkBoundary(history, turnEventId);
      // No later user message means the session already ends at this turn.
      if (boundary !== undefined) {
        yield* sdk("copilot/rollback", () => active.truncate(boundary));
        const cut = history.findIndex((event) => event.id === boundary);
        yield* discardTodosOutside(active, history.slice(0, cut));
      }
    }),
    stopTask: Effect.fnUntraced(function* (taskId) {
      const active = yield* requireSession;
      const cancelled = yield* sdk("copilot/stop-task", () => active.cancelTask(taskId));
      if (!cancelled) {
        return yield* requestError(
          "copilot/stop-task",
          `Copilot has no running task for ${taskId}.`,
        );
      }
    }),
    mcpApps: {
      listTools: (server) =>
        requireSession.pipe(
          Effect.flatMap((active) => sdk("copilot/mcp-app", () => active.mcpAppTools(server))),
        ),
      callTool: (input) =>
        requireSession.pipe(
          Effect.flatMap((active) => sdk("copilot/mcp-app", () => active.callMcpAppTool(input))),
        ),
      readResource: ({ server, uri }) =>
        requireSession.pipe(
          Effect.flatMap((active) =>
            sdk("copilot/mcp-app", () => active.readMcpAppResource(server, uri)),
          ),
        ),
    },
    mcpServers: {
      sessionId: () => session?.sessionId,
      status: (server) =>
        requireSession.pipe(
          Effect.flatMap((active) =>
            boundedRpc("copilot/mcp-server", () => active.mcpServerStatus(server)),
          ),
        ),
      signIn: (server) =>
        requireSession.pipe(
          Effect.flatMap((active) =>
            boundedRpc("copilot/mcp-server", () => active.signInToMcpServer(server)),
          ),
        ),
    },
  };

  const watchConnection = (prompt: ActivePrompt) =>
    Effect.sleep(CONNECTION_WATCHDOG_INTERVAL).pipe(
      Effect.andThen(
        sdk("session/prompt", () => client.ping()).pipe(
          Effect.timeoutOrElse({
            duration: CONNECTION_PING_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new AcpErrors.AcpRequestError({
                  code: -32603,
                  errorMessage: "Copilot stopped responding.",
                  method: "session/prompt",
                }),
              ),
          }),
        ),
      ),
      Effect.forever,
      Effect.catch((error) =>
        // Settling ends the prompt, and with it this fiber: termination has to finish first.
        Effect.uninterruptible(
          (options.onTermination?.(error) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                activePrompt === prompt ? settlePrompt(Effect.fail(error)) : Effect.void,
              ),
            ),
          ),
        ),
      ),
    );

  const reloadSkills = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    const { errors, warnings } = yield* boundedRpc("skills/reload", () => active.reloadSkills());
    yield* refreshCommands;
    const diagnostics = [
      ...errors.map((error) => `Error: ${error}`),
      ...warnings.map((warning) => `Warning: ${warning}`),
    ];
    return { kind: "text" as const, text: diagnostics.join("\n") || "Reloaded skills." };
  });

  /**
   * Copilot saves `/sandbox enable` without changing the open session, yet reports it as on. Says
   * what the sandbox really is, as managed policy or another thread's change can decide otherwise.
   */
  const applySavedSandbox = Effect.fnUntraced(
    function* (active: CopilotSdkSession) {
      const saved = yield* boundedRpc("sandbox", () => client.savedSandbox());
      const { enabled } = yield* boundedRpc("sandbox", () =>
        active.applySandbox(saved ?? { enabled: false }),
      );
      return `Copilot's sandbox is ${enabled ? "on" : "off"} in this thread.`;
    },
    Effect.mapError((error) =>
      requestError(
        "sandbox",
        `Copilot saved the sandbox setting but could not apply it to this thread. ${error.message}`,
      ),
    ),
  );

  const permissionsLabel = () => {
    if (permissionMode === "assisted") return "Auto";
    return options.runtimePolicy?.runtimeMode === "full-access" ? "Full access" : "Supervised";
  };

  const answerSchedule = Effect.fnUntraced(function* (active: CopilotSdkSession, input: string) {
    const stop = /^(?:stop|cancel)\s+#?(\d+)$/i.exec(input);
    if (stop !== null) {
      const stopped = yield* boundedRpc("schedule/stop", () =>
        active.stopSchedule(Number(stop[1])),
      );
      return stopped ? `Stopped schedule ${stop[1]}.` : `There is no schedule ${stop[1]}.`;
    }
    if (input !== "" && !/^(?:list|stop|cancel)\b/i.test(input)) {
      return "T3 Code cannot follow work Copilot starts on a schedule, so it did not schedule this. Use a scheduled task in T3 Code instead. `/every list` and `/every stop <id>` manage schedules this session already has.";
    }
    const schedules = yield* boundedRpc("schedule/list", () => active.schedules());
    return schedules.length === 0
      ? "This session has no schedules."
      : schedules
          .map(({ id, prompt, nextRunAt }) => `- ${id}: ${prompt} (next run ${nextRunAt})`)
          .join("\n");
  });

  const answerOwnedCommand = Effect.fnUntraced(function* (
    active: CopilotSdkSession,
    owned: NonNullable<ReturnType<typeof t3OwnedCopilotCommand>>,
    input = "",
  ) {
    switch (owned) {
      case "permissions":
        return `T3 Code decides what Copilot may do, and this thread is set to ${permissionsLabel()}. Nothing was changed. Use the thread's Permissions menu to change it.`;
      case "reset-approvals":
        yield* resetApprovals(active);
        return "Cleared this session's Always allow answers.";
      case "plan":
        return "T3 Code did not run this. Use Plan mode in the composer and send your request without `/plan`.";
      case "fleet":
        return "T3 Code cannot follow the agents /fleet starts, so it did not run this. Ask Copilot to use background agents instead.";
      case "schedule":
        return yield* answerSchedule(active, input);
    }
  });

  const prompt = Effect.fn("CopilotSdkRuntime.prompt")(function* (
    payload: Omit<AcpSchema.PromptRequest, "sessionId">,
    promptOptions?: { readonly dispatched?: Deferred.Deferred<void> },
  ) {
    const active = yield* requireSession;
    const cancelsAtStart = cancelCount;
    // Stop can arrive while a check below is pending, before there is a prompt to mark.
    const stopped = Effect.gen(function* () {
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return { stopReason: "cancelled" } satisfies AcpSchema.PromptResponse;
    });
    const answer = Effect.fnUntraced(function* (text: string | undefined) {
      if (text !== undefined) {
        yield* emit(active.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        }).pipe(Effect.ignore);
      }
      // Copilot keeps no record of this turn, so rewinding to it means the prompt before it, or the
      // session's start. A new session in its place would lose what the command set.
      const history = yield* boundedRpc("session/prompt", () => active.history()).pipe(
        Effect.orElseSucceed(() => []),
      );
      const previous =
        history.findLast(({ type, agentId }) => type === "user.message" && agentId === undefined) ??
        history[0];
      if (previous !== undefined) {
        yield* emit(active.sessionId, {
          sessionUpdate: "session_info_update",
          _meta: { [COPILOT_META_KEY]: { eventId: previous.id } },
        }).pipe(Effect.ignore);
      }
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return { stopReason: "end_turn" } satisfies AcpSchema.PromptResponse;
    });
    const message = copilotSdkPrompt(payload.prompt);
    const slash = copilotSlashCommand(message.prompt);
    const owned = slash && t3OwnedCopilotCommand(slash.name);
    if (owned !== undefined) {
      const text = yield* answerOwnedCommand(active, owned, slash?.input);
      return yield* cancelCount === cancelsAtStart ? answer(text) : stopped;
    }
    // A previous command may have changed permissions even if it or the restore failed.
    yield* ensurePermissionMode(active);
    let outgoing: Parameters<CopilotSdkSession["send"]>[0] = message;
    // `send` drops a slash command silently, so a known command goes through `invoke`.
    const command = slash && commands.find((entry) => entry.name === slash.name);
    const reload =
      command?.kind !== "skill" &&
      ((slash?.name === "skills" && slash.input?.toLowerCase() === "reload") ||
        (slash?.name === "reload-skills" && slash.input === undefined));
    if (slash !== undefined && (reload || command !== undefined)) {
      // A native command can switch the CLI to allow-all independently of the thread.
      const result = yield* permissionLock.withPermits(1)(
        Effect.gen(function* () {
          if (cancelCount !== cancelsAtStart) return undefined;
          const result = yield* reload
            ? reloadSkills(active)
            : sdk("session/prompt", () => active.invokeCommand(slash.name, slash.input)).pipe(
                Effect.catchIf(isNothingToCompact, () =>
                  Effect.succeed({ kind: "text" as const, text: NOTHING_TO_COMPACT }),
                ),
                // Stopping a compaction makes the command fail.
                Effect.catchIf(
                  () => cancelCount !== cancelsAtStart,
                  () => Effect.undefined,
                ),
              );
          yield* ensurePermissionMode(active);
          return result;
        }),
      );
      if (result === undefined) return yield* stopped;
      if (result.kind !== "agent-prompt") {
        if (result.kind === "set-model") yield* setConfigOption("model", result.model);
        const sandboxNotice =
          slash.name === "sandbox" &&
          "runtimeSettingsChanged" in result &&
          result.runtimeSettingsChanged === true
            ? yield* applySavedSandbox(active)
            : undefined;
        return yield* answer(
          [copilotCommandResultText(result), sandboxNotice].filter(Boolean).join("\n\n") ||
            undefined,
        );
      }
      // Copilot's own `displayPrompt` puts the arguments on the command's line.
      const displayPrompt = withoutT3Instructions(message.prompt).trim();
      outgoing = { ...message, prompt: result.prompt, displayPrompt };
    }
    const done = yield* Deferred.make<AcpSchema.PromptResponse, AcpErrors.AcpError>();
    const messageId = yield* Deferred.make<string | undefined>();
    if (cancelCount !== cancelsAtStart) return yield* stopped;
    const current: ActivePrompt = {
      done,
      messageId,
      steerIds: new Set(),
      started: false,
      steered: false,
      userCancelled: false,
    };
    activePrompt = current;
    mainAgentBusy = true;
    promptUsage = undefined;
    const watchdog = yield* watchConnection(current).pipe(Effect.forkChild);
    return yield* Effect.gen(function* () {
      const id = yield* boundedRpc("session/prompt", () => active.send(outgoing));
      yield* Deferred.succeed(messageId, id);
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return yield* Deferred.await(done);
    }).pipe(
      Effect.ensuring(
        Deferred.succeed(messageId, undefined).pipe(
          Effect.andThen(Fiber.interrupt(watchdog)),
          Effect.andThen(
            Effect.sync(() => {
              if (activePrompt === current) {
                activePrompt = undefined;
                mainAgentBusy = false;
                promptUsage = undefined;
              }
            }),
          ),
          Effect.andThen(withdrawQuestions(current)),
        ),
      ),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      unsubscribe?.();
      yield* sdk("session/close", () => client.stop()).pipe(
        Effect.timeout(STOP_TIMEOUT),
        Effect.catch(() => sdk("session/close", () => client.forceStop()).pipe(Effect.ignore)),
      );
    }),
  );

  const runtime: CopilotSdkSessionRuntime = {
    ...UNUSED_ACP_CLIENT_HANDLERS,
    copilotSdk: controls,
    handleRequestPermission: (handler) =>
      Effect.sync(() => {
        permissionHandler = handler;
      }),
    handleElicitation: (handler) =>
      Effect.sync(() => {
        elicitationHandler = handler;
      }),
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        sessionUpdateHandler = handler;
      }),
    handleExtNotification: (method, payload, handler) =>
      Effect.sync(() => {
        const decode = Schema.decodeUnknownEffect(payload);
        extNotificationHandlers.set(method, (params) =>
          decode(params).pipe(
            Effect.option,
            Effect.flatMap((decoded) =>
              decoded._tag === "Some" ? handler(decoded.value) : Effect.void,
            ),
          ),
        );
      }),
    initialize: () => Effect.succeed(initializeResult),
    start,
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.sync(() => ({
      currentModeId: modeId,
      availableModes: ACP_MODES.map((mode) => ({ ...mode })),
    })),
    getConfigOptions: SubscriptionRef.get(configOptions),
    configOptionChanges: SubscriptionRef.changes(configOptions),
    newSession: (activation) =>
      connect.pipe(
        Effect.andThen(
          openSession("session/new", activation, (config) => client.createSession(config)),
        ),
        Effect.flatMap(adopt),
      ),
    loadSession: (sessionId, activation) =>
      connect.pipe(Effect.andThen(resume(sessionId, activation))),
    resumeSession: (sessionId, activation) =>
      connect.pipe(Effect.andThen(resume(sessionId, activation))),
    forkSession,
    listSessions: () => unsupported("session/list"),
    closeSession: () =>
      requireSession.pipe(
        Effect.flatMap((active) => sdk("session/close", () => active.disconnect())),
        Effect.tap(() =>
          Effect.sync(() => {
            unsubscribe?.();
            unsubscribe = undefined;
            session = undefined;
            mainAgentBusy = false;
            promptUsage = undefined;
          }).pipe(Effect.andThen(Ref.set(started, undefined))),
        ),
        Effect.as({}),
      ),
    deleteSession: () => unsupported("session/delete"),
    listProviders: unsupported("providers/list"),
    setProvider: () => unsupported("providers/set"),
    disableProvider: () => unsupported("providers/disable"),
    logout: unsupported("logout"),
    prompt: (payload, promptOptions) =>
      Effect.suspend(() => {
        inTurn = true;
        return announceSignIns.pipe(Effect.andThen(prompt(payload, promptOptions)));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inTurn = false;
          }),
        ),
      ),
    cancel,
    setMode: (nextModeId) => setConfigOption("mode", nextModeId).pipe(Effect.as({})),
    setSessionModel: (nextModelId) => setConfigOption("model", nextModelId).pipe(Effect.as({})),
    setConfigOption,
    setModel: (nextModelId) => setConfigOption("model", nextModelId).pipe(Effect.asVoid),
    request: (method) => unsupported(method),
    notify: (method) => unsupported(method),
  };
  controlsByRuntime.set(runtime, controls);
  return runtime;
});
