import type {
  Model,
  PermissionRequestResult,
  SessionEvent,
  SessionOptionsBase,
} from "@microsoft/copilot-sdk";

import type { AcpSessionRuntimeOptions } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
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
  type CopilotSdkSessionConfig,
} from "./copilotSdkClient.ts";
import {
  COPILOT_SESSION_EVENT,
  FORK_EVENT_META_KEY,
  FORWARDED_SESSION_EVENTS,
  PERMISSION_OPTIONS,
  PLAN_DECLINED_FEEDBACK,
  copilotCommandResultText,
  copilotPermissionDecision,
  copilotPermissionToolCall,
  copilotSdkConfigOptions,
  copilotSdkForkBoundary,
  copilotSdkHistoryMessage,
  copilotSdkInjectedSteerId,
  copilotSdkMcpServers,
  copilotSdkPrompt,
  copilotSkillMentionCommand,
  copilotSkillMentionTokens,
  copilotSkillSessionRoots,
  copilotSlashCommand,
  copilotContextTiers,
  currentAutoTier,
  makeCopilotSdkEventTranslator,
  makeInitializeResult,
  splitT3PromptEnvelope,
  stringField,
  visibleCopilotAutoTiers,
} from "./copilotSdkEvents.ts";

const CONNECTION_WATCHDOG_INTERVAL = Duration.seconds(10);
const CONNECTION_PING_TIMEOUT = Duration.seconds(30);
const STOP_TIMEOUT = Duration.seconds(10);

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
  readonly compact: Effect.Effect<void, AcpErrors.AcpError>;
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

interface ActivePrompt {
  readonly done: Deferred.Deferred<AcpSchema.PromptResponse, AcpErrors.AcpError>;
  steered: boolean;
  userCancelled: boolean;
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
  readonly systemInstructions?: string;
  readonly onTermination?: (error: AcpErrors.AcpError) => Effect.Effect<void>;
};

export const makeCopilotSdkRuntime = Effect.fn("makeCopilotSdkRuntime")(function* (
  options: CopilotSdkRuntimeOptions,
): Effect.fn.Return<CopilotSdkSessionRuntime, never, Scope.Scope> {
  const scope = yield* Scope.Scope;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const client = options.client;
  const initializeResult = makeInitializeResult(options.systemInstructions !== undefined);
  const updates = yield* Queue.unbounded<{
    readonly event: SessionEvent;
    readonly steered: boolean;
  }>();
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
  let allowAll = false;
  let activePrompt: ActivePrompt | undefined;
  // True while the main agent works. Interrupting after it finished loses the queued message.
  let mainAgentBusy = false;
  let unsubscribe: (() => void) | undefined;
  let commands: ReadonlyArray<CopilotSdkCommand> = [];
  const missedSkillTokens = new Set<string>();
  let promptUsage:
    | { inputTokens: number; outputTokens: number; cachedReadTokens: number }
    | undefined;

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
  const requestSequence = { next: 0 };
  const nextRequestContext = (method: string) => ({
    requestId: `copilot-sdk:${requestSequence.next++}`,
    method,
  });

  const sdk = <A>(method: string, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => requestError(method, cause) });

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
        allowAll,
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

  const settlePrompt = (result: Effect.Effect<AcpSchema.PromptResponse, AcpErrors.AcpError>) => {
    const prompt = activePrompt;
    if (prompt === undefined) return Effect.void;
    activePrompt = undefined;
    return Deferred.completeWith(prompt.done, result).pipe(Effect.asVoid);
  };

  const refreshCommands = Effect.gen(function* () {
    const active = session;
    if (active === undefined) return;
    commands = yield* sdk("session/commands", () => active.commands());
    missedSkillTokens.clear();
    yield* emit(active.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: commands
        .filter((command) => command.kind !== "skill")
        .map((command) => ({
          name: command.name,
          description: command.description,
          ...(command.input === undefined
            ? {}
            : { input: { type: "text" as const, hint: command.input.hint } }),
        })),
    });
  });

  const dispatch = Effect.fnUntraced(function* ({
    event,
    steered,
  }: {
    readonly event: SessionEvent;
    readonly steered: boolean;
  }) {
    const sessionId = session?.sessionId;
    if (sessionId === undefined) return;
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
    for (const update of translate(event)) {
      yield* emit(sessionId, update);
    }
    if (
      event.type === "assistant.usage" &&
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
    if (event.type === "session.model_change" || event.type === "session.auto_tier_switch_failed") {
      const active = session;
      if (active !== undefined) {
        const current = yield* sdk("session/model", () => active.currentModel()).pipe(
          Effect.option,
        );
        if (current._tag === "Some") {
          modelId = current.value.modelId ?? modelId;
          reasoningEffort =
            current.value.reasoningEffort ??
            models.find((candidate) => candidate.id === modelId)?.defaultReasoningEffort;
          autoTier = currentAutoTier(current.value, auto);
          contextTier = current.value.contextTier;
          yield* publishConfig;
        }
      }
    }
    // Autopilot can finish while background work is still running; that ends the request
    // with session.autopilot_stopped, not session.idle.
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
      const usage = promptUsage;
      promptUsage = undefined;
      yield* settlePrompt(
        Effect.succeed({
          stopReason: cancelled ? "cancelled" : "end_turn",
          ...(usage === undefined
            ? {}
            : { usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens } }),
        }),
      );
    }
    if (event.type === "session.error" && event.agentId === undefined) {
      yield* settlePrompt(
        Effect.fail(
          new AcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: event.data.message,
            method: "session/prompt",
            data: { errorType: event.data.errorType },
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
  const observe = (event: SessionEvent) => {
    // Capture steered at arrival so a subsequent turn_start in the same tick cannot clobber it.
    const steered = activePrompt?.steered === true;
    // Subagent events carry agentId; only the root agent drives interrupt/steer state.
    if (event.agentId === undefined) {
      if (event.type === "assistant.turn_start") {
        mainAgentBusy = true;
        if (activePrompt !== undefined) activePrompt.steered = false;
      }
      if (
        event.type === "assistant.idle" ||
        event.type === "session.idle" ||
        event.type === "session.autopilot_stopped"
      ) {
        mainAgentBusy = false;
      }
    }
    Queue.offerUnsafe(updates, { event, steered });
  };

  // The adapter holds an answer as unconfirmed until its transport reports the response sent.
  const answered = <A, E>(
    method: string,
    answer: (context: ReturnType<typeof nextRequestContext>) => Effect.Effect<A, E>,
  ) => {
    const context = nextRequestContext(method);
    return (options.onIncomingRequest?.(context.requestId, method, undefined) ?? Effect.void).pipe(
      Effect.andThen(answer(context)),
      Effect.tap(() => options.onOutgoingResponse?.(context.requestId) ?? Effect.void),
    );
  };

  const onPermissionRequest: NonNullable<
    NonNullable<SessionOptionsBase["permissions"]>["onRequest"]
  > = (request) => {
    // Copilot ran these unasked until CLI 1.0.119; now it asks so the host can keep doing so.
    // Policy-managed, sandbox-escaping or file-writing commands still need a person.
    if (
      request.kind === "shell" &&
      request.readOnly === true &&
      request.managedApprovalRequired !== true &&
      request.requestSandboxBypass !== true &&
      request.hasWriteFileRedirection !== true
    ) {
      return { kind: "approve-once" };
    }
    const handler = permissionHandler;
    if (handler === undefined) return { kind: "reject" };
    return runPromise(
      answered("session/request_permission", (context) =>
        handler(
          {
            sessionId: session?.sessionId ?? "",
            toolCall: copilotPermissionToolCall(request),
            options: PERMISSION_OPTIONS,
          },
          context,
        ),
      ).pipe(
        Effect.map(copilotPermissionDecision),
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
    const choices = request.choices ?? [];
    return runPromise(
      answered("session/elicitation", (context) =>
        handler(
          {
            mode: "form",
            sessionId: session?.sessionId ?? "",
            message: request.question,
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

  const buildSessionConfig = Effect.fnUntraced(function* (
    activation?: AcpSessionRuntime.AcpSessionActivationOptions,
  ) {
    const httpServers = activation?.httpMcpServers ?? options.httpMcpServers ?? [];
    const selectedServers =
      httpServers.length > 0 ? httpServers : (activation?.mcpServers ?? options.mcpServers ?? []);
    const discoveredSkills = yield* sdk("skills/discover", () =>
      client.discoverSkills([options.cwd]),
    ).pipe(Effect.orElseSucceed(() => []));
    const { skillDirectories, pluginDirectories } = copilotSkillSessionRoots(discoveredSkills);
    return {
      clientName: "t3-code",
      workingDirectory: options.cwd,
      // Explicit roots load user/project/plugin skills without enabling hooks or extra MCP servers.
      skills: {
        enabled: true,
        ...(skillDirectories.length === 0 ? {} : { directories: skillDirectories }),
      },
      ...(pluginDirectories.length === 0 ? {} : { plugins: { directories: pluginDirectories } }),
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
      },
      // Deferred tools halved how often models found the right one, and saved no tokens per task.
      tools: { search: { enabled: false } },
      permissions: { onRequest: onPermissionRequest },
      interaction: {
        onUserInputRequest,
        // T3 owns plan approval: the plan is shown as a proposal and a later turn implements it.
        onExitPlanModeRequest: () => ({ approved: false, feedback: PLAN_DECLINED_FEEDBACK }),
      },
    } satisfies CopilotSdkSessionConfig;
  });

  const adopt = Effect.fnUntraced(function* (next: CopilotSdkSession) {
    const previousSessionId = session?.sessionId;
    unsubscribe?.();
    session = next;
    if (previousSessionId !== next.sessionId) {
      allowAll = false;
      mainAgentBusy = false;
      promptUsage = undefined;
      translate = makeCopilotSdkEventTranslator();
    }
    unsubscribe = next.on(observe);
    const currentMode =
      next.currentMode === undefined
        ? undefined
        : yield* sdk("session/mode", () => next.currentMode!()).pipe(
            Effect.orElseSucceed(() => undefined),
          );
    modeId = currentMode !== undefined ? ACP_MODE_BY_SDK_MODE[currentMode] : DEFAULT_ACP_MODE_ID;
    const current = yield* sdk("session/new", () => next.currentModel());
    modelId = current.modelId ?? models[0]?.id ?? "";
    const model = models.find((candidate) => candidate.id === modelId);
    reasoningEffort = current.reasoningEffort ?? model?.defaultReasoningEffort;
    autoTier = currentAutoTier(current, auto);
    contextTier = current.contextTier;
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

  const connect = sdk("initialize", async () => {
    await startClient();
    const catalog = await client.listModels();
    models = catalog.models;
    auto = catalog.auto;
  });

  const resume = Effect.fnUntraced(function* (
    sessionId: string,
    activation?: AcpSessionRuntime.AcpSessionActivationOptions,
  ) {
    const config = yield* buildSessionConfig(activation);
    const next = yield* sdk("session/load", () => client.resumeSession(sessionId, config));
    const result = yield* adopt(next);
    const replay = makeCopilotSdkEventTranslator();
    for (const event of yield* sdk("session/load", () => next.history())) {
      const message = copilotSdkHistoryMessage(event);
      if (message !== undefined) yield* emit(sessionId, message);
      for (const update of replay(event)) yield* emit(sessionId, update);
    }
    return result;
  });

  const start = Effect.fnUntraced(function* () {
    const current = yield* Ref.get(started);
    if (current !== undefined) return current;
    yield* connect;
    if (options.resumeSessionId !== undefined) return yield* resume(options.resumeSessionId);
    const config = yield* buildSessionConfig();
    return yield* adopt(yield* sdk("session/new", () => client.createSession(config)));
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
        modeId = text;
        break;
      }
      case "model":
        if (
          configOptionsInput?.allowUnlistedValue !== true &&
          !models.some((model) => model.id === text)
        ) {
          return yield* unsupported(`model ${text}`);
        }
        yield* sdk(method, () => active.switchModel(text));
        modelId = text;
        reasoningEffort = models.find((model) => model.id === text)?.defaultReasoningEffort;
        contextTier = undefined;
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
          yield* sdk(method, () =>
            active.setContextTier({
              modelId,
              contextTier: tier.id,
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            }),
          );
          contextTier = tier.id;
        }
        break;
      }
      case "allow_all":
        yield* sdk(method, () => active.setApproveAll(text === "on"));
        allowAll = text === "on";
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
    const active = yield* requireSession;
    let boundary: string | undefined;
    if (turnEventId !== undefined) {
      // After an earlier fork the active session is that fork, not the one being forked.
      const history = yield* sdk("session/fork", () =>
        active.sessionId === sessionId ? active.history() : client.sessionHistory(sessionId),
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
    return yield* resume(forked, activation);
  });

  const reloadSessionSkills = Effect.fnUntraced(function* (active: CopilotSdkSession) {
    missedSkillTokens.clear();
    const diagnostics =
      active.reloadSkills === undefined
        ? undefined
        : yield* sdk("skills/reload", () => active.reloadSkills!());
    yield* refreshCommands;
    return diagnostics;
  });

  const expandSkillMentions = Effect.fnUntraced(function* (
    active: CopilotSdkSession,
    promptText: string,
  ) {
    const tokens = copilotSkillMentionTokens(promptText);
    const knownSkillNames = () =>
      new Set(
        commands
          .filter((command) => command.kind === "skill")
          .map((command) => command.name.toLowerCase()),
      );
    let known = knownSkillNames();
    const uncachedMisses = tokens.filter(
      (token) => !known.has(token.toLowerCase()) && !missedSkillTokens.has(token.toLowerCase()),
    );
    if (uncachedMisses.length > 0) {
      const reloaded = yield* reloadSessionSkills(active).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (reloaded) {
        known = knownSkillNames();
        for (const token of uncachedMisses) {
          if (!known.has(token.toLowerCase())) missedSkillTokens.add(token.toLowerCase());
        }
      }
    }
    const mention = copilotSkillMentionCommand(
      promptText,
      commands.filter((command) => command.kind === "skill"),
    );
    if (mention === undefined) return promptText;
    const { before, userText, after } = splitT3PromptEnvelope(promptText);
    if (mention.kind === "leading") {
      const result = yield* sdk("session/prompt", () =>
        active.invokeCommand(mention.name, mention.input),
      ).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Failed to invoke Copilot skill", { skill: mention.name, error }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      if (result?.kind === "agent-prompt") {
        return `${before}${result.prompt}${after}`;
      }
      return promptText;
    }
    const expanded = yield* Effect.forEach(mention.names, (name) =>
      sdk("session/prompt", () => active.invokeCommand(name, undefined)).pipe(
        Effect.map((result) => (result.kind === "agent-prompt" ? result.prompt : undefined)),
        Effect.tapError((error) =>
          Effect.logWarning("Failed to invoke Copilot skill", { skill: name, error }),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
    );
    const blocks = expanded.filter((block): block is string => block !== undefined);
    if (blocks.length === 0) return promptText;
    return `${before}${userText}\n\n${blocks.join("\n\n")}${after}`;
  });

  const controls: CopilotSdkControls = {
    steer: Effect.fnUntraced(function* (input) {
      const active = yield* requireSession;
      const promptText = yield* expandSkillMentions(active, input.text);
      const attachments = (input.images ?? []).map((image) => ({
        type: "blob" as const,
        data: image.data,
        mimeType: image.mimeType,
      }));
      const messageId = yield* sdk("copilot/steer", () =>
        active.send({
          prompt: promptText,
          ...(attachments.length === 0 ? {} : { attachments }),
        }),
      );
      // Only an interrupt that lands on a working main agent flushes the queue.
      if (mainAgentBusy) {
        const target = activePrompt;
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
    compact: Effect.gen(function* () {
      const active = yield* requireSession;
      const result = yield* sdk("copilot/compact", () => active.compact());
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

  const prompt = Effect.fn("CopilotSdkRuntime.prompt")(function* (
    payload: Omit<AcpSchema.PromptRequest, "sessionId">,
    promptOptions?: { readonly dispatched?: Deferred.Deferred<void> },
  ) {
    const active = yield* requireSession;
    const message = copilotSdkPrompt(payload.prompt);
    const { before, after } = splitT3PromptEnvelope(message.prompt);
    const slash = copilotSlashCommand(message.prompt);
    let outgoing = message;
    if (
      slash !== undefined &&
      (slash.name === "reload-skills" ||
        (slash.name === "skills" && slash.input?.trim().toLowerCase() === "reload"))
    ) {
      const reloadResult = yield* reloadSessionSkills(active).pipe(
        Effect.map((diagnostics) => {
          const errors = diagnostics?.errors ?? [];
          const warnings = diagnostics?.warnings ?? [];
          if (errors.length === 0 && warnings.length === 0) return "Reloaded skills.";
          const sections: Array<string> = [];
          if (errors.length > 0) {
            sections.push(`Errors:\n${errors.map((e) => `- ${e}`).join("\n")}`);
          }
          if (warnings.length > 0) {
            sections.push(`Warnings:\n${warnings.map((w) => `- ${w}`).join("\n")}`);
          }
          return `Reloaded skills with diagnostics:\n${sections.join("\n")}`;
        }),
        Effect.catch((error) =>
          Effect.logWarning("Failed to reload Copilot skills", { error }).pipe(
            Effect.as(`Failed to reload skills: ${error.message}`),
          ),
        ),
      );
      yield* emit(active.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reloadResult },
      }).pipe(Effect.ignore);
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return { stopReason: "end_turn" } satisfies AcpSchema.PromptResponse;
    }
    // `send` drops a slash command silently, so a known command goes through `invoke`.
    if (slash !== undefined && commands.some((command) => command.name === slash.name)) {
      const result = yield* sdk("session/prompt", () =>
        active.invokeCommand(slash.name, slash.input),
      );
      if (result.kind !== "agent-prompt") {
        if (result.kind === "set-model") yield* setConfigOption("model", result.model);
        const text = copilotCommandResultText(result);
        if (text !== undefined) {
          yield* emit(active.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          }).pipe(Effect.ignore);
        }
        if (promptOptions?.dispatched !== undefined) {
          yield* Deferred.succeed(promptOptions.dispatched, undefined);
        }
        return { stopReason: "end_turn" } satisfies AcpSchema.PromptResponse;
      }
      outgoing = { ...message, prompt: `${before}${result.prompt}${after}` };
    } else {
      const expanded = yield* expandSkillMentions(active, message.prompt);
      if (expanded !== message.prompt) {
        outgoing = { ...message, prompt: expanded };
      }
    }
    const done = yield* Deferred.make<AcpSchema.PromptResponse, AcpErrors.AcpError>();
    const current: ActivePrompt = { done, steered: false, userCancelled: false };
    activePrompt = current;
    mainAgentBusy = true;
    promptUsage = undefined;
    const watchdog = yield* watchConnection(current).pipe(Effect.forkChild);
    return yield* Effect.gen(function* () {
      yield* sdk("session/prompt", () => active.send(outgoing));
      if (promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      return yield* Deferred.await(done);
    }).pipe(
      Effect.ensuring(
        Fiber.interrupt(watchdog).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (activePrompt === current) {
                activePrompt = undefined;
                mainAgentBusy = false;
                promptUsage = undefined;
              }
            }),
          ),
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
        Effect.andThen(buildSessionConfig(activation)),
        Effect.flatMap((config) => sdk("session/new", () => client.createSession(config))),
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
    prompt,
    cancel: requireSession.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (activePrompt !== undefined) {
            activePrompt.userCancelled = true;
            activePrompt.steered = false;
          }
        }),
      ),
      Effect.flatMap((active) => sdk("session/cancel", () => active.abort())),
    ),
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
