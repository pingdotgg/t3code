import type { ProviderDriverKind, ProviderReplayEntry } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { ACP_PROTOCOL, type AcpAdapterRuntimeInput } from "./server/adapter.ts";
import type {
  AcpForkSideSessionOptions,
  AcpProcessGroupTerminationError,
  AcpSessionActivationOptions,
  AcpSessionRuntime,
  AcpSessionRuntimeEvent,
  AcpSessionRuntimeStartResult,
  AcpSideSession,
} from "./server/AcpSessionRuntime.ts";
import { parseSessionModeState, type AcpSessionModeState } from "./server/runtimeModel.ts";

export interface RecordedAcpConfigWrite {
  readonly configId: string;
  readonly value: string | boolean;
}

export interface FakeAcpRuntimeOptions {
  readonly sessionId?: string;
  readonly initializeResult?: EffectAcpSchema.InitializeResponse;
  readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly modes?: AcpSessionModeState;
  readonly models?: EffectAcpSchema.SessionModelState;
  readonly modelConfigId?: string;
  readonly acceptsHttpMcpServers?: boolean;
  /** When true, custom `onPrompt` handlers must resolve `promptOptions.dispatched` themselves. */
  readonly manualDispatch?: boolean;
  readonly onInitialize?: () => Effect.Effect<
    EffectAcpSchema.InitializeResponse,
    EffectAcpErrors.AcpError
  >;
  readonly onStart?: (
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly onNewSession?: (
    options: AcpSessionActivationOptions | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly onLoadSession?: (
    sessionId: string,
    options: AcpSessionActivationOptions | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly onResumeSession?: (
    sessionId: string,
    options: AcpSessionActivationOptions | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly onForkSession?: (
    sessionId: string,
    options: AcpSessionActivationOptions | undefined,
    meta: NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]> | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly onForkSideSession?: (
    sessionId: string,
    options: AcpForkSideSessionOptions | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<AcpSideSession, EffectAcpErrors.AcpError, Scope.Scope>;
  readonly onPrompt?: (
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    promptOptions:
      | {
          readonly dispatched?: Deferred.Deferred<void>;
          readonly released?: Deferred.Deferred<void>;
        }
      | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly onCancel?: (
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onSetMode?: (
    modeId: string,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.SetSessionModeResponse, EffectAcpErrors.AcpError>;
  readonly onSetModel?: (
    model: string,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onSetSessionModel?: (
    modelId: string,
    meta: EffectAcpSchema.SetSessionModelRequest["_meta"] | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.SetSessionModelResponse, EffectAcpErrors.AcpError>;
  readonly onSetConfigOption?: (
    configId: string,
    value: string | boolean,
    controller: FakeAcpRuntimeController,
    setOptions?: {
      readonly allowUnlistedValue?: boolean;
      readonly resendCurrentValue?: boolean;
    },
  ) => Effect.Effect<EffectAcpSchema.SetSessionConfigOptionResponse, EffectAcpErrors.AcpError>;
  readonly onRequest?: (
    method: string,
    payload: unknown,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;
  readonly onNotify?: (
    method: string,
    payload: unknown,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onCloseSession?: (
    sessionId: string | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.CloseSessionResponse, EffectAcpErrors.AcpError>;
  readonly onListSessions?: (
    cursor: string | undefined,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.ListSessionsResponse, EffectAcpErrors.AcpError>;
  readonly onListProviders?: (
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.ListProvidersResponse, EffectAcpErrors.AcpError>;
  readonly onSetProvider?: (
    provider: EffectAcpSchema.SetProviderRequest,
    controller: FakeAcpRuntimeController,
  ) => Effect.Effect<EffectAcpSchema.SetProviderResponse, EffectAcpErrors.AcpError>;
  readonly terminateProcessGroup?: Effect.Effect<void, AcpProcessGroupTerminationError>;
}

export interface FakeAcpRuntimeController {
  readonly sessionId: string;
  readonly attachedInput: () => FakeAcpRuntimeAttachment;
  readonly emit: (event: AcpSessionRuntimeEvent) => Effect.Effect<void>;
  readonly emitSessionUpdate: (
    update: EffectAcpSchema.SessionUpdate,
    targetSessionId?: string,
    meta?: EffectAcpSchema.SessionNotification["_meta"],
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly emitAvailableCommands: (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    targetSessionId?: string,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly emitUndecodableNotification: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly emitText: (
    text: string,
    itemId?: string,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly emitConfigOptions: (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  ) => Effect.Effect<void>;
  readonly terminate: (error: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  /** Ends in-flight prompts when the runtime's scope closes without firing `onTermination`. */
  readonly close: () => Effect.Effect<void>;
  readonly requestPermission: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => Effect.Effect<EffectAcpSchema.RequestPermissionResponse, EffectAcpErrors.AcpError>;
  readonly requestElicitation: (
    request: EffectAcpSchema.CreateElicitationRequest,
  ) => Effect.Effect<EffectAcpSchema.CreateElicitationResponse, EffectAcpErrors.AcpError>;
  readonly readTextFile: (
    request: EffectAcpSchema.ReadTextFileRequest,
  ) => Effect.Effect<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError>;
  readonly createTerminal: (
    request: EffectAcpSchema.CreateTerminalRequest,
  ) => Effect.Effect<EffectAcpSchema.CreateTerminalResponse, EffectAcpErrors.AcpError>;
  readonly terminalOutput: (
    request: EffectAcpSchema.TerminalOutputRequest,
  ) => Effect.Effect<EffectAcpSchema.TerminalOutputResponse, EffectAcpErrors.AcpError>;
  readonly terminalWaitForExit: (
    request: EffectAcpSchema.WaitForTerminalExitRequest,
  ) => Effect.Effect<EffectAcpSchema.WaitForTerminalExitResponse, EffectAcpErrors.AcpError>;
  readonly mcpConnect: (
    request: EffectAcpSchema.ConnectMcpRequest,
  ) => Effect.Effect<EffectAcpSchema.ConnectMcpResponse, EffectAcpErrors.AcpError>;
  readonly mcpMessage: (
    request: EffectAcpSchema.MessageMcpRequest,
  ) => Effect.Effect<EffectAcpSchema.MessageMcpResponse, EffectAcpErrors.AcpError>;
  readonly emitExtNotification: (
    method: string,
    params: unknown,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly prompts: () => ReadonlyArray<Omit<EffectAcpSchema.PromptRequest, "sessionId">>;
  readonly cancels: () => number;
  readonly configWrites: () => ReadonlyArray<RecordedAcpConfigWrite>;
  readonly modeWrites: () => ReadonlyArray<string>;
  readonly modelWrites: () => ReadonlyArray<string>;
  readonly requests: () => ReadonlyArray<{ readonly method: string; readonly payload: unknown }>;
  readonly notifications: () => ReadonlyArray<{
    readonly method: string;
    readonly payload: unknown;
  }>;
}

export const defaultAcpInitializeResult = (
  overrides: Partial<EffectAcpSchema.InitializeResponse> = {},
): EffectAcpSchema.InitializeResponse => ({
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
  },
  agentInfo: { name: "fake-acp", title: "Fake ACP", version: "1.0.0" },
  authMethods: [],
  ...overrides,
});

function promptTextOf(payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">): string {
  return payload.prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export interface FakeAcpRuntimeAttachment extends Partial<AcpAdapterRuntimeInput> {
  readonly additionalDirectories?: ReadonlyArray<string> | undefined;
  readonly resumeMethod?: "load" | "resume" | undefined;
}

/**
 * Creates a fast, in-process, `TestClock`-friendly `AcpSessionRuntime` fake + controller
 * for testing any ACP-based adapter without spawning subprocesses.
 */
export const makeFakeAcpRuntime = Effect.fn("AcpTesting.makeFakeAcpRuntime")(function* (
  options: FakeAcpRuntimeOptions = {},
): Effect.fn.Return<{
  readonly runtime: AcpSessionRuntime["Service"];
  readonly controller: FakeAcpRuntimeController;
  readonly attach: (input: FakeAcpRuntimeAttachment) => AcpSessionRuntime["Service"];
}> {
  const sessionId = options.sessionId ?? "fake-acp-session-1";
  const initializeResult = options.initializeResult ?? defaultAcpInitializeResult();
  const eventsQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
  const terminated = yield* Deferred.make<never, EffectAcpErrors.AcpError>();
  let activePromptCancelled: Deferred.Deferred<EffectAcpSchema.PromptResponse> | undefined;
  const configOptionsRef = yield* SubscriptionRef.make<
    ReadonlyArray<EffectAcpSchema.SessionConfigOption>
  >(options.configOptions ?? []);
  const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(
    options.modes ??
      (options.configOptions === undefined
        ? undefined
        : parseSessionModeState({ configOptions: options.configOptions })),
  );

  const prompts: Array<Omit<EffectAcpSchema.PromptRequest, "sessionId">> = [];
  const configWrites: Array<RecordedAcpConfigWrite> = [];
  const modeWrites: Array<string> = [];
  const modelWrites: Array<string> = [];
  const requests: Array<{ readonly method: string; readonly payload: unknown }> = [];
  const notifications: Array<{ readonly method: string; readonly payload: unknown }> = [];
  let cancelCount = 0;
  let itemCounter = 0;

  let sessionUpdateHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleSessionUpdate"]>[0]
    | undefined;
  let permissionHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleRequestPermission"]>[0]
    | undefined;
  let elicitationHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleElicitation"]>[0]
    | undefined;
  let readTextFileHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleReadTextFile"]>[0]
    | undefined;
  let createTerminalHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleCreateTerminal"]>[0]
    | undefined;
  let terminalOutputHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleTerminalOutput"]>[0]
    | undefined;
  let terminalWaitForExitHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleTerminalWaitForExit"]>[0]
    | undefined;
  let mcpConnectHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleMcpConnect"]>[0]
    | undefined;
  let mcpMessageHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleMcpMessage"]>[0]
    | undefined;
  let attachment: FakeAcpRuntimeAttachment = {};
  const extNotificationHandlers = new Map<
    string,
    (params: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>
  >();
  let unknownExtNotificationHandler:
    | Parameters<EffectAcpClient.AcpClient["Service"]["handleUnknownExtNotification"]>[0]
    | undefined;
  let nextRpcRequestId = 0;

  let activeSessionId = sessionId;

  const makeStartResult = Effect.fn("AcpTesting.makeStartResult")(function* (
    id: string = sessionId,
  ): Effect.fn.Return<AcpSessionRuntimeStartResult> {
    const configOptions = yield* SubscriptionRef.get(configOptionsRef);
    const modes = yield* Ref.get(modeStateRef);
    return {
      sessionId: id,
      initializeResult,
      sessionSetupResult: {
        sessionId: id,
        ...(configOptions.length > 0 ? { configOptions } : {}),
        ...(modes === undefined ? {} : { modes }),
        ...(options.models === undefined ? {} : { models: options.models }),
      },
      modelConfigId:
        options.modelConfigId ?? configOptions.find((option) => option.category === "model")?.id,
      ...(options.acceptsHttpMcpServers === undefined
        ? {}
        : { acceptsHttpMcpServers: options.acceptsHttpMcpServers }),
    };
  });

  const trackActivatedSession = <E, R>(
    effect: Effect.Effect<AcpSessionRuntimeStartResult, E, R>,
  ): Effect.Effect<AcpSessionRuntimeStartResult, E, R> =>
    effect.pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          activeSessionId = result.sessionId;
        }),
      ),
    );

  const invokeClientHandler = <Req, Res>(
    name: string,
    method: string,
    handler:
      | ((
          request: Req,
          context: { readonly method: string; readonly requestId: string },
        ) => Effect.Effect<Res, EffectAcpErrors.AcpError>)
      | undefined,
    request: Req,
  ): Effect.Effect<Res, EffectAcpErrors.AcpError> =>
    Effect.suspend(() => {
      if (handler === undefined) {
        return Effect.die(`FakeAcpRuntime: adapter did not register ${name}`);
      }
      const requestId = `fake-req-${++nextRpcRequestId}`;
      return handler(request, { method, requestId }).pipe(
        Effect.tap(() => attachment.onOutgoingResponse?.(requestId) ?? Effect.void),
      );
    });

  const controller: FakeAcpRuntimeController = {
    get sessionId() {
      return activeSessionId;
    },
    attachedInput: () => attachment,
    emit: (event) =>
      (event._tag === "SessionSetupAdopted" && event.result.sessionSetupResult.configOptions != null
        ? SubscriptionRef.set(configOptionsRef, event.result.sessionSetupResult.configOptions)
        : Effect.void
      ).pipe(Effect.andThen(Queue.offer(eventsQueue, event)), Effect.asVoid),
    emitSessionUpdate: Effect.fn("AcpTesting.emitSessionUpdate")(function* (
      update: EffectAcpSchema.SessionUpdate,
      targetSessionId?: string,
      meta?: EffectAcpSchema.SessionNotification["_meta"],
    ) {
      if (update.sessionUpdate === "config_option_update") {
        yield* SubscriptionRef.set(configOptionsRef, update.configOptions);
        yield* Ref.update(
          modeStateRef,
          (current) => parseSessionModeState({ configOptions: update.configOptions }) ?? current,
        );
        yield* Queue.offer(eventsQueue, {
          _tag: "ConfigOptionsUpdated",
          configOptions: update.configOptions,
          rawPayload: update,
        });
      } else if (update.sessionUpdate === "current_mode_update") {
        yield* Ref.update(modeStateRef, (current) =>
          current === undefined ? undefined : { ...current, currentModeId: update.currentModeId },
        );
        const currentConfig = yield* SubscriptionRef.get(configOptionsRef);
        const nextConfig = currentConfig.map((option) =>
          option.category === "mode" &&
          option.type === "select" &&
          option.currentValue !== update.currentModeId
            ? { ...option, currentValue: update.currentModeId }
            : option,
        );
        if (nextConfig.some((opt, idx) => opt !== currentConfig[idx])) {
          yield* SubscriptionRef.set(configOptionsRef, nextConfig);
        }
        yield* Queue.offer(eventsQueue, {
          _tag: "ModeChanged",
          modeId: update.currentModeId,
        });
      } else if (update.sessionUpdate === "available_commands_update") {
        yield* Queue.offer(eventsQueue, {
          _tag: "AvailableCommandsUpdated",
          availableCommands: update.availableCommands,
          rawPayload: update,
        });
      }
      if (sessionUpdateHandler !== undefined) {
        yield* sessionUpdateHandler({
          sessionId: targetSessionId ?? activeSessionId,
          update,
          ...(meta === undefined ? {} : { _meta: meta }),
        });
      }
    }),
    emitAvailableCommands: (commands, targetSessionId) =>
      controller.emitSessionUpdate(
        { sessionUpdate: "available_commands_update", availableCommands: [...commands] },
        targetSessionId,
      ),
    emitUndecodableNotification: (method, payload) =>
      attachment.onUndecodableNotification
        ? attachment.onUndecodableNotification(method, payload)
        : Effect.void,
    emitText: Effect.fn("AcpTesting.emitText")(function* (text: string, itemId?: string) {
      const resolvedId = itemId ?? `fake-acp-item-${++itemCounter}`;
      yield* controller.emitSessionUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      yield* Queue.offer(eventsQueue, { _tag: "AssistantItemStarted", itemId: resolvedId });
      yield* Queue.offer(eventsQueue, {
        _tag: "ContentDelta",
        itemId: resolvedId,
        text,
        rawPayload: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      yield* Queue.offer(eventsQueue, { _tag: "AssistantItemCompleted", itemId: resolvedId });
    }),
    emitConfigOptions: (next) =>
      SubscriptionRef.set(configOptionsRef, next).pipe(
        Effect.andThen(
          Queue.offer(eventsQueue, {
            _tag: "ConfigOptionsUpdated",
            configOptions: next,
            rawPayload: { sessionUpdate: "config_option_update", configOptions: next },
          }),
        ),
        Effect.asVoid,
      ),
    terminate: (error) =>
      Queue.offer(eventsQueue, { _tag: "ConnectionTerminated", error }).pipe(
        Effect.andThen(attachment.onTermination ? attachment.onTermination(error) : Effect.void),
        Effect.andThen(Deferred.fail(terminated, error)),
        Effect.asVoid,
      ),
    close: () =>
      Deferred.fail(terminated, acpTransportError("Fake ACP runtime closed")).pipe(Effect.asVoid),
    requestPermission: (request) =>
      invokeClientHandler(
        "handleRequestPermission",
        "session/request_permission",
        permissionHandler,
        request,
      ),
    requestElicitation: (request) =>
      invokeClientHandler("handleElicitation", "elicitation/create", elicitationHandler, request),
    readTextFile: (request) =>
      invokeClientHandler("handleReadTextFile", "fs/read_text_file", readTextFileHandler, request),
    createTerminal: (request) =>
      invokeClientHandler(
        "handleCreateTerminal",
        "terminal/create",
        createTerminalHandler,
        request,
      ),
    terminalOutput: (request) =>
      invokeClientHandler(
        "handleTerminalOutput",
        "terminal/output",
        terminalOutputHandler,
        request,
      ),
    terminalWaitForExit: (request) =>
      invokeClientHandler(
        "handleTerminalWaitForExit",
        "terminal/wait_for_exit",
        terminalWaitForExitHandler,
        request,
      ),
    mcpConnect: (request) =>
      invokeClientHandler("handleMcpConnect", "mcp/connect", mcpConnectHandler, request),
    mcpMessage: (request) =>
      invokeClientHandler("handleMcpMessage", "mcp/message", mcpMessageHandler, request),
    emitExtNotification: (method, params) => {
      const exact = extNotificationHandlers.get(method);
      if (exact !== undefined) return exact(params);
      if (unknownExtNotificationHandler !== undefined) {
        return unknownExtNotificationHandler(method, params);
      }
      return Effect.void;
    },
    prompts: () => prompts.slice(),
    cancels: () => cancelCount,
    configWrites: () => configWrites.slice(),
    modeWrites: () => modeWrites.slice(),
    modelWrites: () => modelWrites.slice(),
    requests: () => requests.slice(),
    notifications: () => notifications.slice(),
  };

  const runtime: AcpSessionRuntime["Service"] = {
    handleRequestPermission: (handler) =>
      Effect.sync(() => {
        permissionHandler = handler;
      }),
    handleElicitation: (handler) =>
      Effect.sync(() => {
        elicitationHandler = handler;
      }),
    handleMcpConnect: (handler) =>
      Effect.sync(() => {
        mcpConnectHandler = handler;
      }),
    handleMcpMessage: (handler) =>
      Effect.sync(() => {
        mcpMessageHandler = handler;
      }),
    handleMcpDisconnect: () => Effect.void,
    handleMcpNotification: () => Effect.void,
    handleReadTextFile: (handler) => Effect.sync(() => void (readTextFileHandler = handler)),
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: (handler) => Effect.sync(() => void (createTerminalHandler = handler)),
    handleTerminalOutput: (handler) => Effect.sync(() => void (terminalOutputHandler = handler)),
    handleTerminalWaitForExit: (handler) =>
      Effect.sync(() => void (terminalWaitForExitHandler = handler)),
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleSessionUpdate: (handler) => Effect.sync(() => void (sessionUpdateHandler = handler)),
    handleElicitationComplete: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
    handleUnknownExtNotification: (handler) =>
      Effect.sync(() => void (unknownExtNotificationHandler = handler)),
    handleExtRequest: () => Effect.void,
    handleExtNotification: (method, _schema, handler) =>
      Effect.sync(
        () => void extNotificationHandlers.set(method, (params) => handler(params as never)),
      ),
    initialize: () =>
      options.onInitialize ? options.onInitialize() : Effect.succeed(initializeResult),
    start: () =>
      trackActivatedSession(options.onStart ? options.onStart(controller) : makeStartResult()),
    getEvents: () => Stream.fromQueue(eventsQueue),
    drainEvents: Deferred.make<void>().pipe(
      Effect.flatMap((acknowledge) =>
        Queue.offer(eventsQueue, { _tag: "EventStreamBarrier", acknowledge }).pipe(
          Effect.andThen(Deferred.await(acknowledge)),
        ),
      ),
    ),
    getModeState: Ref.get(modeStateRef),
    getConfigOptions: SubscriptionRef.get(configOptionsRef),
    configOptionChanges: SubscriptionRef.changes(configOptionsRef),
    newSession: (activation) =>
      trackActivatedSession(
        options.onNewSession ? options.onNewSession(activation, controller) : makeStartResult(),
      ),
    loadSession: (targetSessionId, activation) =>
      trackActivatedSession(
        options.onLoadSession
          ? options.onLoadSession(targetSessionId, activation, controller)
          : makeStartResult(targetSessionId),
      ),
    resumeSession: (targetSessionId, activation) =>
      trackActivatedSession(
        options.onResumeSession
          ? options.onResumeSession(targetSessionId, activation, controller)
          : makeStartResult(targetSessionId),
      ),
    forkSession: (targetSessionId, activation, meta) =>
      trackActivatedSession(
        options.onForkSession
          ? options.onForkSession(targetSessionId, activation, meta, controller)
          : makeStartResult(`${targetSessionId}-fork`),
      ),
    ...(options.onForkSideSession === undefined
      ? {}
      : {
          forkSideSession: (targetSessionId, forkOptions) =>
            options.onForkSideSession!(targetSessionId, forkOptions, controller),
        }),
    listSessions: (cursor) =>
      options.onListSessions
        ? options.onListSessions(cursor, controller)
        : Effect.succeed({ sessions: [] }),
    closeSession: (targetSessionId) =>
      options.onCloseSession
        ? options.onCloseSession(targetSessionId, controller)
        : Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: options.onListProviders
      ? Effect.suspend(() => options.onListProviders!(controller))
      : Effect.succeed({ providers: [] }),
    setProvider: (provider) =>
      options.onSetProvider ? options.onSetProvider(provider, controller) : Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    ...(options.terminateProcessGroup === undefined
      ? {}
      : { terminateProcessGroup: options.terminateProcessGroup }),
    prompt: Effect.fn("AcpTesting.prompt")(function* (
      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
      promptOptions?: {
        readonly dispatched?: Deferred.Deferred<void>;
        readonly released?: Deferred.Deferred<void>;
      },
    ) {
      prompts.push(payload);
      if (options.manualDispatch !== true && promptOptions?.dispatched !== undefined) {
        yield* Deferred.succeed(promptOptions.dispatched, undefined);
      }
      const promptCancelled = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      activePromptCancelled = promptCancelled;
      const runPrompt =
        options.onPrompt !== undefined
          ? options.onPrompt(payload, promptOptions, controller)
          : controller
              .emitText(`Reply to: ${promptTextOf(payload)}`)
              .pipe(Effect.as({ stopReason: "end_turn" as const }));
      return yield* Effect.raceFirst(
        Effect.raceFirst(runPrompt, Deferred.await(promptCancelled)),
        Deferred.await(terminated),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activePromptCancelled === promptCancelled) activePromptCancelled = undefined;
          }),
        ),
      );
    }),
    cancel: Effect.suspend(() => {
      cancelCount += 1;
      if (options.onCancel) return options.onCancel(controller);
      return activePromptCancelled === undefined
        ? Effect.void
        : Deferred.succeed(activePromptCancelled, { stopReason: "cancelled" as const }).pipe(
            Effect.asVoid,
          );
    }),
    setMode: Effect.fn("AcpTesting.setMode")(function* (modeId: string) {
      if (options.onSetMode) {
        modeWrites.push(modeId);
        const result = yield* options.onSetMode(modeId, controller);
        yield* Ref.update(modeStateRef, (current) =>
          current === undefined ? undefined : { ...current, currentModeId: modeId },
        );
        return result;
      }
      const modeState = yield* Ref.get(modeStateRef);
      if (modeState?.currentModeId === modeId) return {};
      const modeConfigOption = (yield* SubscriptionRef.get(configOptionsRef)).find(
        (option) => option.category === "mode" && option.type === "select",
      );
      if (modeConfigOption !== undefined) {
        const response = yield* runtime.setConfigOption(modeConfigOption.id, modeId);
        const reported = parseSessionModeState({ configOptions: response.configOptions });
        yield* Ref.update(modeStateRef, (current) =>
          current === undefined
            ? undefined
            : { ...current, currentModeId: reported?.currentModeId ?? modeId },
        );
        return {};
      }
      modeWrites.push(modeId);
      yield* Ref.update(modeStateRef, (current) =>
        current === undefined ? undefined : { ...current, currentModeId: modeId },
      );
      return {};
    }),
    setSessionModel: (modelId, meta) =>
      Effect.suspend(() => {
        modelWrites.push(modelId);
        return options.onSetSessionModel
          ? options.onSetSessionModel(modelId, meta, controller)
          : Effect.succeed({});
      }),
    setConfigOption: Effect.fn("AcpTesting.setConfigOption")(function* (
      configId: string,
      value: string | boolean,
      setOptions?: {
        readonly resendCurrentValue?: boolean;
        readonly allowUnlistedValue?: boolean;
      },
    ) {
      const current = yield* SubscriptionRef.get(configOptionsRef);
      const existing = current.find((option) => option.id === configId);
      if (
        options.onSetConfigOption === undefined &&
        existing !== undefined &&
        setOptions?.resendCurrentValue !== true &&
        existing.currentValue === value
      ) {
        return { configOptions: current };
      }
      configWrites.push({ configId, value });
      if (options.onSetConfigOption !== undefined) {
        const response = yield* options.onSetConfigOption(configId, value, controller, setOptions);
        if (response.configOptions !== undefined) {
          yield* SubscriptionRef.set(configOptionsRef, response.configOptions);
        }
        return response;
      }
      if (
        existing !== undefined &&
        existing.type === "select" &&
        typeof value === "string" &&
        setOptions?.allowUnlistedValue !== true
      ) {
        const allowedValues = existing.options.flatMap((entry) =>
          "options" in entry ? entry.options.map((nested) => nested.value) : [entry.value],
        );
        if (!allowedValues.includes(value)) {
          return yield* new EffectAcpErrors.AcpRequestError({
            code: -32602,
            errorMessage: `Invalid value "${value}" for session config option "${existing.id}": expected one of ${allowedValues.join(", ")}`,
            data: {
              configId: existing.id,
              allowedValues,
              receivedValue: value,
            },
          });
        }
      }
      const updated = yield* SubscriptionRef.updateAndGet(configOptionsRef, (optionsList) =>
        optionsList.map((option) =>
          option.id === configId && option.type === "select" && typeof value === "string"
            ? { ...option, currentValue: value }
            : option.id === configId && option.type === "boolean" && typeof value === "boolean"
              ? { ...option, currentValue: value }
              : option,
        ),
      );
      return { configOptions: updated };
    }),
    setModel: (model) =>
      Effect.suspend(() => {
        modelWrites.push(model);
        return options.onSetModel ? options.onSetModel(model, controller) : Effect.void;
      }),
    request: (method, payload) =>
      Effect.suspend(() => {
        requests.push({ method, payload });
        return options.onRequest
          ? options.onRequest(method, payload, controller)
          : Effect.succeed({});
      }),
    notify: (method, payload) =>
      Effect.suspend(() => {
        notifications.push({ method, payload });
        return options.onNotify ? options.onNotify(method, payload, controller) : Effect.void;
      }),
  };

  const attach = (input: FakeAcpRuntimeAttachment): AcpSessionRuntime["Service"] => {
    attachment = input;
    return runtime;
  };

  return { runtime, controller, attach };
});

/**
 * Shared declarative wire-frame builder for ACP replay/subprocess tests.
 * Replaces per-file `outbound`/`answer`/`update`/`select`/`setConfig` copy-paste.
 */
export const AcpScript = {
  outbound: (method: string, params: unknown = "<any>", label = method): ProviderReplayEntry => ({
    type: "expect_outbound",
    label,
    frame: { kind: "request", method, params },
  }),

  answer: (method: string, result: unknown, label = `${method}.result`): ProviderReplayEntry => ({
    type: "emit_inbound",
    label,
    frame: { kind: "response", method, result },
  }),

  errorAnswer: (
    method: string,
    error: { readonly code: number; readonly message: string; readonly data?: unknown },
    label = `${method}.error`,
  ): ProviderReplayEntry => ({
    type: "emit_inbound",
    label,
    frame: { kind: "response", method, error },
  }),

  update: (sessionId: string, sessionUpdate: Record<string, unknown>): ProviderReplayEntry => ({
    type: "emit_inbound",
    label: `update.${String(sessionUpdate.sessionUpdate)}`,
    frame: {
      kind: "notification",
      method: "session/update",
      params: { sessionId, update: sessionUpdate },
    },
  }),

  notification: (method: string, params: unknown): ProviderReplayEntry => ({
    type: "emit_inbound",
    label: method,
    frame: { kind: "notification", method, params },
  }),

  selectOption: (
    id: string,
    category: string,
    currentValue: string,
    values: ReadonlyArray<string>,
  ) => ({
    id,
    name: id,
    category,
    type: "select" as const,
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  }),

  setConfig: (
    sessionId: string,
    configId: string,
    value: string | boolean,
    configAfter: ReadonlyArray<unknown>,
  ): ReadonlyArray<ProviderReplayEntry> => [
    AcpScript.outbound("session/set_config_option", { sessionId, configId, value }),
    AcpScript.answer("session/set_config_option", { configOptions: configAfter }),
  ],

  transcript: (input: {
    readonly provider: ProviderDriverKind;
    readonly scenario: string;
    readonly entries: ReadonlyArray<ProviderReplayEntry>;
    readonly version?: string;
  }) => ({
    provider: input.provider,
    protocol: ACP_PROTOCOL,
    version: input.version ?? "1",
    scenario: input.scenario,
    entries: input.entries,
  }),
};

/** Helper to build a standard `AcpRequestError` for adapter fault tests. */
export const acpRequestError = (input: {
  readonly code: number;
  readonly message: string;
  readonly method?: string;
  readonly data?: unknown;
}) =>
  new EffectAcpErrors.AcpRequestError({
    method: input.method ?? "session/prompt",
    code: input.code,
    errorMessage: input.message,
    ...(input.data === undefined ? {} : { data: input.data }),
  });

export const acpTransportError = (detail: string) =>
  new EffectAcpErrors.AcpTransportError({
    operation: "call-rpc",
    detail,
    cause: new Error(detail),
  });

export interface AcpContractDriverConfig<E = never, R = never> {
  readonly driver: ProviderDriverKind;
  readonly defaultModel: string;
  readonly runtimeDefaults?: FakeAcpRuntimeOptions;
  readonly makeAdapter: (input: {
    readonly runtime: AcpSessionRuntime["Service"];
    readonly attach: (input: FakeAcpRuntimeAttachment) => AcpSessionRuntime["Service"];
    readonly controller: FakeAcpRuntimeController;
    readonly cwd: string;
    readonly model: string;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapter["Service"], E, R>;
}

/**
 * Builds a complete `AdapterContract.suite(...)` driver for any ACP-based `ProviderAdapter`
 * (generic ACP, Antigravity, Fx, Kiro, ACP registry, etc.) in ~10 lines.
 */
export function makeAcpContractDriver<E = never, R = never>(config: AcpContractDriverConfig<E, R>) {
  const build = Effect.fn("AcpContractDriver.build")(function* (
    context: { readonly cwd: string; readonly model: string },
    overrides: FakeAcpRuntimeOptions = {},
  ) {
    const fake = yield* makeFakeAcpRuntime({
      ...config.runtimeDefaults,
      ...overrides,
    });
    const adapter = yield* config.makeAdapter({
      runtime: fake.runtime,
      attach: fake.attach,
      controller: fake.controller,
      cwd: context.cwd,
      model: context.model,
    });
    return { adapter, controller: fake.controller };
  });

  return {
    driver: config.driver,
    defaultModel: config.defaultModel,
    idle: (ctx: { readonly cwd: string; readonly model: string }) => build(ctx),
    basicTurn: (ctx: { readonly cwd: string; readonly model: string }) => build(ctx),
    multiTurn: (ctx: { readonly cwd: string; readonly model: string }) => build(ctx),
    interruptTurn: Effect.fn("AcpContractDriver.interruptTurn")(function* (ctx: {
      readonly cwd: string;
      readonly model: string;
    }) {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const { adapter } = yield* build(ctx, {
        onPrompt: Effect.fn("AcpContractDriver.interruptTurn.onPrompt")(
          function* (_payload, _promptOptions, controller) {
            yield* controller.emitText("Working...");
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(cancelled);
            return { stopReason: "cancelled" as const };
          },
        ),
        onCancel: () => Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
    runtimeRequest: Effect.fn("AcpContractDriver.runtimeRequest")(function* (ctx: {
      readonly cwd: string;
      readonly model: string;
    }) {
      let recordedDecision: string | undefined;
      const { adapter } = yield* build(ctx, {
        onPrompt: Effect.fn("AcpContractDriver.runtimeRequest.onPrompt")(
          function* (_payload, _promptOptions, controller) {
            const reply = yield* controller.requestPermission({
              sessionId: controller.sessionId,
              toolCall: { toolCallId: "acp-contract-call-1", title: "Run shell command" },
              options: [
                { optionId: "allow-once", name: "Allow", kind: "allow_once" },
                { optionId: "reject-once", name: "Deny", kind: "reject_once" },
              ],
            });
            recordedDecision =
              reply.outcome.outcome === "selected"
                ? String(reply.outcome.optionId)
                : reply.outcome.outcome;
            yield* controller.emitText("Approved and completed");
            return { stopReason: "end_turn" as const };
          },
        ),
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            if (recordedDecision !== "allow-once") {
              throw new Error(
                `expected ACP permission optionId "allow-once", got ${String(recordedDecision)}`,
              );
            }
          }),
      };
    }),
    turnFailure: (ctx: { readonly cwd: string; readonly model: string }) =>
      build(ctx, {
        onPrompt: () =>
          Effect.fail(acpRequestError({ code: -32603, message: "Internal agent error" })),
      }),
    usageLimitFailure: {
      unsupported:
        "AcpAdapter classifies ACP JSON-RPC prompt errors as provider_error rather than usage_limit",
    } as const,
    transportCrashMidTurn: Effect.fn("AcpContractDriver.transportCrashMidTurn")(function* (ctx: {
      readonly cwd: string;
      readonly model: string;
    }) {
      const started = yield* Deferred.make<void>();
      const { adapter, controller } = yield* build(ctx, {
        onPrompt: Effect.fn("AcpContractDriver.transportCrashMidTurn.onPrompt")(function* () {
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: controller.terminate(
          acpTransportError("ACP child process exited unexpectedly"),
        ),
      };
    }),
    hungOpen: {
      unsupported: "ACP startup timeout is enforced inside AcpSessionRuntime, below makeRuntime",
    } as const,
  };
}
