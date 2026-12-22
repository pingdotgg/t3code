import type {
  CanUseTool,
  ElicitationRequest,
  ElicitationResult,
  Options as ClaudeQueryOptions,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  ClaudeSdkFrames,
  DEFAULT_MODEL,
  DEFAULT_SESSION_ID,
  defined,
  extractPromptText,
} from "./ClaudeSdkFrames.testkit.ts";

const isClaudeRunnerError = Schema.is(ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError);

type CanUseToolOptions = Parameters<CanUseTool>[2];
type ClaudeFlagSettings = Parameters<
  ClaudeAdapterV2.ClaudeAgentSdkQuerySession["applyFlagSettings"]
>[0];
type OnUserDialog = NonNullable<ClaudeQueryOptions["onUserDialog"]>;
type UserDialogRequest = Parameters<OnUserDialog>[0];
type UserDialogResult = Awaited<ReturnType<OnUserDialog>>;
type QueryHook<A = void, R = void> = (
  arg: A,
  controller: FakeClaudeQueryController,
  processIndex: number,
) => Effect.Effect<R, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;

export interface FakeClaudeQueryOptions {
  readonly sessionId?: string;
  readonly model?: string;
  readonly manual?: boolean;
  readonly closeEndsStream?: boolean | ((processIndex: number) => boolean);
  readonly allocateSessionId?: Effect.Effect<
    string,
    ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError
  >;
  readonly onOpen?: QueryHook<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput>;
  readonly onOffer?: QueryHook<SDKUserMessage>;
  readonly onSetModel?: QueryHook<string>;
  readonly onSetPermissionMode?: QueryHook<PermissionMode>;
  readonly onRenameSession?: QueryHook<string>;
  readonly onStopTask?: QueryHook<string>;
  readonly onBackgroundTasks?: QueryHook<string, boolean>;
  readonly onForkSession?: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape["forkSession"];
  readonly hasListeningServer?: ClaudeAdapterV2.ClaudeAgentSdkQuerySession["hasListeningServer"];
  readonly mcp?: Partial<
    Pick<
      ClaudeAdapterV2.ClaudeAgentSdkQuerySession,
      "mcpServerStatus" | "readMcpResource" | "callMcpTool" | "listPermissionRules"
    >
  >;
  readonly subagentLaunchToolUseId?: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape["subagentLaunchToolUseId"];
  readonly subagentModel?: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape["subagentModel"];
  readonly onInterrupt?: (
    controller: FakeClaudeQueryController,
    processIndex: number,
  ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
  readonly onClose?: (
    controller: FakeClaudeQueryController,
    processIndex: number,
  ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
}

export interface FakeClaudeQueryController {
  readonly sessionId: string;
  readonly processCount: () => number;
  readonly emit: (message: SDKMessage, processIndex?: number) => Effect.Effect<void>;
  readonly emitTo: (processIndex: number, message: SDKMessage) => Effect.Effect<void>;
  readonly emitAll: (
    messages: ReadonlyArray<SDKMessage>,
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly emitAndWait: (message: SDKMessage, processIndex?: number) => Effect.Effect<void>;
  readonly emitInit: (
    overrides?: Record<string, unknown>,
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly emitAssistantText: (
    text: string,
    messageId?: string,
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly emitResult: (
    overrides?: {
      readonly subtype?: string;
      readonly isError?: boolean;
      readonly result?: string;
      readonly errors?: ReadonlyArray<string>;
      readonly apiErrorStatus?: number;
      readonly terminalReason?: SDKResultMessage["terminal_reason"] | null;
      readonly totalCostUsd?: number;
    },
    processIndex?: number,
  ) => Effect.Effect<void>;
  readonly schedule: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
  readonly failProcess: (
    processIndex: number,
    error: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError,
  ) => Effect.Effect<void>;
  readonly failStream: (
    error: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError,
  ) => Effect.Effect<void>;
  readonly endProcess: (processIndex: number) => Effect.Effect<void>;
  readonly endStream: Effect.Effect<void>;
  readonly requestToolPermission: (input: {
    readonly toolName: string;
    readonly toolInput: Record<string, unknown>;
    readonly toolUseID?: string;
    readonly requestId?: string;
    readonly decisionReason?: string;
    readonly matchedAskRule?: CanUseToolOptions["matchedAskRule"];
    readonly suggestions?: CanUseToolOptions["suggestions"];
    readonly suppressAlwaysAllowRule?: boolean;
    readonly description?: string;
    readonly agentID?: string;
    readonly signal?: AbortSignal;
  }) => Effect.Effect<PermissionResult | null>;
  readonly requestUserDialog: (
    request: UserDialogRequest,
    options?: { readonly signal?: AbortSignal; readonly requestId?: string },
  ) => Effect.Effect<UserDialogResult>;
  readonly requestElicitation: (
    request: ElicitationRequest,
    options?: { readonly signal?: AbortSignal; readonly requestId?: string },
  ) => Effect.Effect<ElicitationResult | null>;
  readonly openedInputs: () => ReadonlyArray<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput>;
  readonly latestOptions: () => ClaudeAdapterV2.ClaudeAgentSdkQueryOptions | undefined;
  readonly offers: () => ReadonlyArray<SDKUserMessage>;
  readonly promptUuid: (index: number) => string;
  readonly interrupts: () => number;
  readonly modelWrites: () => ReadonlyArray<string>;
  readonly selectionWrites: () => ReadonlyArray<{ readonly model: string } | ClaudeFlagSettings>;
  readonly permissionModeWrites: () => ReadonlyArray<PermissionMode>;
  readonly renames: () => ReadonlyArray<string>;
  readonly stoppedTaskIds: () => ReadonlyArray<string>;
  readonly closeCount: () => number;
  readonly forkCalls: () => ReadonlyArray<ClaudeAdapterV2.ClaudeAgentSdkSessionForkInput>;
}

type StreamEntry =
  | { readonly _tag: "Message"; readonly message: SDKMessage }
  | { readonly _tag: "Fail"; readonly error: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError }
  | { readonly _tag: "End" };

interface ProcessSlot {
  readonly queue: Queue.Queue<StreamEntry>;
  readonly exited: Deferred.Deferred<void>;
}

export const makeFakeClaudeQueryRunner = Effect.fn("ClaudeQueryFake.make")(function* (
  options: FakeClaudeQueryOptions = {},
): Effect.fn.Return<
  {
    readonly runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape;
    readonly layer: Layer.Layer<ClaudeAdapterV2.ClaudeAgentSdkQueryRunner>;
    readonly controller: FakeClaudeQueryController;
  },
  never,
  Scope.Scope
> {
  const sessionId = options.sessionId ?? DEFAULT_SESSION_ID;
  const model = options.model ?? DEFAULT_MODEL;
  const fibers = yield* FiberSet.make();

  const processes: Array<ProcessSlot> = [];
  const processedMessages = new WeakMap<SDKMessage, Deferred.Deferred<void>>();
  const openedInputs: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
  const offers: Array<SDKUserMessage> = [];
  const modelWrites: Array<string> = [];
  const selectionWrites: Array<{ readonly model: string } | ClaudeFlagSettings> = [];
  const permissionModeWrites: Array<PermissionMode> = [];
  const renames: Array<string> = [];
  const stoppedTaskIds: Array<string> = [];
  const forkCalls: Array<ClaudeAdapterV2.ClaudeAgentSdkSessionForkInput> = [];
  let interruptCount = 0;
  let closes = 0;
  let callbackCounter = 0;

  const resolveProcess = (processIndex?: number): ProcessSlot => {
    const slot = processIndex === undefined ? processes.at(-1) : processes.at(processIndex);
    if (slot === undefined) {
      throw new Error(
        `FakeClaudeQuery: no opened process at index ${String(processIndex ?? -1)} (opened=${processes.length})`,
      );
    }
    return slot;
  };

  const offerEntry = (entry: StreamEntry, processIndex?: number): Effect.Effect<void> =>
    Effect.suspend(() =>
      Queue.offer(resolveProcess(processIndex).queue, entry).pipe(Effect.asVoid),
    );

  const endSlot = (processIndex?: number) =>
    Effect.suspend(() => {
      const slot = resolveProcess(processIndex);
      return Deferred.succeed(slot.exited, undefined).pipe(
        Effect.andThen(Queue.offer(slot.queue, { _tag: "End" })),
        Effect.asVoid,
      );
    });

  const controller: FakeClaudeQueryController = {
    sessionId,
    processCount: () => processes.length,
    emit: (message, processIndex) => offerEntry({ _tag: "Message", message }, processIndex),
    emitTo: (processIndex, message) => offerEntry({ _tag: "Message", message }, processIndex),
    emitAll: (messages, processIndex) =>
      Effect.forEach(
        messages,
        (message) => offerEntry({ _tag: "Message", message }, processIndex),
        { discard: true },
      ),
    emitAndWait: Effect.fn("ClaudeQueryFake.emitAndWait")(function* (
      message: SDKMessage,
      processIndex?: number,
    ) {
      const processed = yield* Deferred.make<void>();
      processedMessages.set(message, processed);
      yield* offerEntry({ _tag: "Message", message }, processIndex);
      yield* Deferred.await(processed);
    }),
    emitInit: (overrides = {}, processIndex) =>
      Effect.suspend(() =>
        offerEntry(
          {
            _tag: "Message",
            message: ClaudeSdkFrames.init({
              session_id: sessionId,
              model,
              cwd: openedInputs.at(-1)?.options.cwd ?? process.cwd(),
              ...overrides,
            }),
          },
          processIndex,
        ),
      ),
    emitAssistantText: (text, messageId, processIndex) =>
      offerEntry(
        {
          _tag: "Message",
          message: ClaudeSdkFrames.assistantText(text, {
            sessionId,
            model,
            ...(messageId === undefined ? {} : { messageId }),
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        },
        processIndex,
      ),
    emitResult: (overrides = {}, processIndex) =>
      offerEntry(
        {
          _tag: "Message",
          message: ClaudeSdkFrames.result({
            sessionId,
            result: overrides.result ?? "Done",
            usage: { input_tokens: 10, output_tokens: 5 },
            ...overrides,
          }),
        },
        processIndex,
      ),
    schedule: (effect) =>
      FiberSet.run(fibers)(
        Effect.yieldNow.pipe(
          Effect.andThen(effect),
          Effect.tapCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            const squashed = Cause.squash(cause);
            const error = isClaudeRunnerError(squashed)
              ? squashed
              : new ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError({
                  method: "schedule",
                  cause: squashed,
                });
            return offerEntry({ _tag: "Fail", error });
          }),
        ),
      ).pipe(Effect.asVoid),
    failProcess: (processIndex, error) => offerEntry({ _tag: "Fail", error }, processIndex),
    failStream: (error) => offerEntry({ _tag: "Fail", error }),
    endProcess: (processIndex) => endSlot(processIndex),
    endStream: endSlot(),
    requestToolPermission: (input) =>
      Effect.suspend(() => {
        const canUseTool = openedInputs.at(-1)?.options.canUseTool;
        if (canUseTool === undefined)
          return Effect.die("FakeClaudeQuery: adapter did not supply options.canUseTool");
        const id = input.toolUseID ?? `toolu_fake_${++callbackCounter}`;
        return Effect.promise((fiberSignal) =>
          canUseTool(input.toolName, input.toolInput, {
            signal: input.signal ?? fiberSignal,
            toolUseID: id,
            requestId: input.requestId ?? `req-${id}`,
            ...defined({
              decisionReason: input.decisionReason,
              matchedAskRule: input.matchedAskRule,
              suggestions: input.suggestions,
              suppressAlwaysAllowRule: input.suppressAlwaysAllowRule,
              description: input.description,
              agentID: input.agentID,
            }),
          } as CanUseToolOptions),
        );
      }),
    requestUserDialog: (request, dialogOptions = {}) =>
      Effect.suspend(() => {
        const onUserDialog = openedInputs.at(-1)?.options.onUserDialog;
        if (onUserDialog === undefined)
          return Effect.die("FakeClaudeQuery: adapter did not supply options.onUserDialog");
        return Effect.promise((fiberSignal) =>
          onUserDialog(request, {
            signal: dialogOptions.signal ?? fiberSignal,
            requestId: dialogOptions.requestId ?? `dialog-fake-${++callbackCounter}`,
          }),
        );
      }),
    requestElicitation: (request, elicitOptions = {}) =>
      Effect.suspend(() => {
        const onElicitation = openedInputs.at(-1)?.options.onElicitation;
        if (onElicitation === undefined)
          return Effect.die("FakeClaudeQuery: adapter did not supply options.onElicitation");
        return Effect.promise((fiberSignal) =>
          onElicitation(request, {
            signal: elicitOptions.signal ?? fiberSignal,
            requestId: elicitOptions.requestId ?? `elicit-fake-${++callbackCounter}`,
          }),
        );
      }),
    openedInputs: () => openedInputs.slice(),
    latestOptions: () => openedInputs.at(-1)?.options,
    offers: () => offers.slice(),
    promptUuid: (index) => {
      const uuid = offers[index]?.uuid;
      if (uuid === undefined) throw new Error(`Expected offered prompt #${index} to carry a uuid.`);
      return uuid;
    },
    interrupts: () => interruptCount,
    modelWrites: () => modelWrites.slice(),
    selectionWrites: () => selectionWrites.slice(),
    permissionModeWrites: () => permissionModeWrites.slice(),
    renames: () => renames.slice(),
    stoppedTaskIds: () => stoppedTaskIds.slice(),
    closeCount: () => closes,
    forkCalls: () => forkCalls.slice(),
  };

  const runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
    allocateSessionId: options.allocateSessionId ?? Effect.succeed(sessionId),
    open: Effect.fn("ClaudeQueryFake.open")(function* (input) {
      const processIndex = processes.length;
      const queue = yield* Queue.unbounded<StreamEntry>();
      const exited = yield* Deferred.make<void>();
      processes.push({ queue, exited });
      openedInputs.push(input);

      if (options.onOpen !== undefined) yield* options.onOpen(input, controller, processIndex);
      else if (options.manual !== true) yield* controller.emitInit({}, processIndex);

      const messages: Stream.Stream<SDKMessage, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError> =
        Stream.fromQueue(queue).pipe(
          Stream.takeUntil((entry) => entry._tag === "End" || entry._tag === "Fail"),
          Stream.flatMap((entry) => {
            if (entry._tag === "Fail") return Stream.fail(entry.error);
            if (entry._tag === "End") return Stream.empty;
            return Stream.make(entry.message).pipe(
              Stream.concat(
                Stream.fromEffect(
                  Effect.suspend(() => {
                    const processed = processedMessages.get(entry.message);
                    return processed === undefined
                      ? Effect.void
                      : Deferred.succeed(processed, undefined);
                  }),
                ).pipe(Stream.drain),
              ),
            );
          }),
        );

      const shouldEndOnClose =
        typeof options.closeEndsStream === "function"
          ? options.closeEndsStream(processIndex)
          : (options.closeEndsStream ?? true);

      const querySession: ClaudeAdapterV2.ClaudeAgentSdkQuerySession = {
        messages,
        offer: Effect.fn("ClaudeQueryFake.offer")(function* (message, onQueued) {
          offers.push(message);
          if (options.onOffer !== undefined) {
            yield* options.onOffer(message, controller, processIndex);
            onQueued?.();
            return;
          }
          onQueued?.();
          if (options.manual !== true) {
            const text = extractPromptText(message);
            yield* controller.emitAssistantText(`Reply to: ${text}`, undefined, processIndex);
            yield* controller.emitResult({ result: `Reply to: ${text}` }, processIndex);
          }
        }),
        setModel: (nextModel) =>
          Effect.sync(() => {
            modelWrites.push(nextModel);
            selectionWrites.push({ model: nextModel });
          }).pipe(
            Effect.andThen(
              options.onSetModel?.(nextModel, controller, processIndex) ?? Effect.void,
            ),
          ),
        applyFlagSettings: (settings) =>
          Effect.sync(() => {
            selectionWrites.push(settings);
          }),
        setPermissionMode: (mode) =>
          Effect.sync(() => {
            permissionModeWrites.push(mode);
          }).pipe(
            Effect.andThen(
              options.onSetPermissionMode?.(mode, controller, processIndex) ?? Effect.void,
            ),
          ),
        renameSession: (title) =>
          Effect.sync(() => {
            renames.push(title);
          }).pipe(
            Effect.andThen(
              options.onRenameSession?.(title, controller, processIndex) ?? Effect.void,
            ),
          ),
        backgroundTasks: (toolUseId) =>
          options.onBackgroundTasks?.(toolUseId, controller, processIndex) ?? Effect.succeed(false),
        stopTask: (taskId) =>
          Effect.sync(() => {
            stoppedTaskIds.push(taskId);
          }).pipe(
            Effect.andThen(options.onStopTask?.(taskId, controller, processIndex) ?? Effect.void),
          ),
        mcpServerStatus: options.mcp?.mcpServerStatus ?? Effect.succeed([]),
        readMcpResource:
          options.mcp?.readMcpResource ??
          (() => Effect.die("ClaudeQueryFake: unexpected readMcpResource")),
        mcpAuthenticate: () => Effect.succeed(null),
        mcpSubmitOAuthCallbackUrl: () => Effect.void,
        reconnectMcpServer: () => Effect.void,
        callMcpTool:
          options.mcp?.callMcpTool ?? (() => Effect.die("ClaudeQueryFake: unexpected callMcpTool")),
        listPermissionRules: options.mcp?.listPermissionRules ?? Effect.succeed([]),
        interrupt: Effect.suspend(() => {
          interruptCount += 1;
          return options.onInterrupt?.(controller, processIndex) ?? Effect.void;
        }),
        close: Effect.suspend(() => {
          closes += 1;
          const finish = shouldEndOnClose ? controller.endProcess(processIndex) : Effect.void;
          return options.onClose !== undefined
            ? options.onClose(controller, processIndex).pipe(Effect.andThen(finish))
            : finish;
        }),
        hasListeningServer: options.hasListeningServer ?? Effect.succeed(false),
      };
      return querySession;
    }),
    forkSession: (input) =>
      Effect.sync(() => {
        forkCalls.push(input);
      }).pipe(
        Effect.andThen(
          options.onForkSession?.(input) ?? Effect.die("ClaudeQueryFake: unexpected forkSession"),
        ),
      ),
    subagentLaunchToolUseId: options.subagentLaunchToolUseId ?? (() => Effect.succeed(null)),
    subagentModel: options.subagentModel ?? (() => Effect.succeed(null)),
    assertComplete: Effect.void,
  };

  return {
    runner,
    layer: Layer.succeed(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, runner),
    controller,
  };
});
