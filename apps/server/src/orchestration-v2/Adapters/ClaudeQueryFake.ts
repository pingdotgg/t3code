import type {
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

const isClaudeRunnerError = Schema.is(ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError);

export interface FakeClaudeQueryOptions {
  readonly sessionId?: string;
  readonly model?: string;
  readonly onOpen?: (
    input: ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput,
    controller: FakeClaudeQueryController,
  ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
  readonly onOffer?: (
    message: SDKUserMessage,
    controller: FakeClaudeQueryController,
  ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
  readonly onInterrupt?: (
    controller: FakeClaudeQueryController,
  ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
  readonly onClose?: (
    controller: FakeClaudeQueryController,
  ) => Effect.Effect<void, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError>;
}

export interface FakeClaudeQueryController {
  readonly sessionId: string;
  readonly emit: (message: SDKMessage) => Effect.Effect<void>;
  readonly emitInit: (overrides?: Record<string, unknown>) => Effect.Effect<void>;
  readonly emitAssistantText: (text: string, messageId?: string) => Effect.Effect<void>;
  readonly emitResult: (overrides?: {
    readonly subtype?: string;
    readonly isError?: boolean;
    readonly result?: string;
    readonly errors?: ReadonlyArray<string>;
    readonly apiErrorStatus?: number;
    readonly terminalReason?: string;
    readonly totalCostUsd?: number;
  }) => Effect.Effect<void>;
  /** Schedules async work in the fake's own scope after yielding to let the current call settle. */
  readonly schedule: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
  readonly failStream: (
    error: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError,
  ) => Effect.Effect<void>;
  readonly endStream: Effect.Effect<void>;
  /** Invokes the adapter's `canUseTool` callback from the most recently opened query. */
  readonly requestToolPermission: (input: {
    readonly toolName: string;
    readonly toolInput: Record<string, unknown>;
    readonly toolUseID?: string;
    readonly decisionReason?: string;
  }) => Effect.Effect<PermissionResult | null>;
  readonly openedInputs: () => ReadonlyArray<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput>;
  readonly offers: () => ReadonlyArray<SDKUserMessage>;
  readonly interrupts: () => number;
  readonly modelWrites: () => ReadonlyArray<string>;
  readonly permissionModeWrites: () => ReadonlyArray<PermissionMode>;
  readonly renames: () => ReadonlyArray<string>;
}

type StreamEntry =
  | { readonly _tag: "Message"; readonly message: SDKMessage }
  | { readonly _tag: "Fail"; readonly error: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError }
  | { readonly _tag: "End" };

function extractPromptText(message: SDKUserMessage): string {
  const content = message.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

/**
 * In-process fake `ClaudeAgentSdkQueryRunner` + controller for testing `ClaudeAdapterV2`
 * without copy-pasting 18-method `querySession` stubs or spawning the Claude CLI.
 */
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
  const sessionId = options.sessionId ?? "11111111-1111-4111-8111-111111111111";
  const model = options.model ?? "claude-sonnet-4-6";
  const queue = yield* Queue.unbounded<StreamEntry>();
  const exited = yield* Deferred.make<void>();
  const fibers = yield* FiberSet.make();

  const openedInputs: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput> = [];
  const offers: Array<SDKUserMessage> = [];
  const modelWrites: Array<string> = [];
  const permissionModeWrites: Array<PermissionMode> = [];
  const renames: Array<string> = [];
  let interruptCount = 0;
  let messageCounter = 0;

  const controller: FakeClaudeQueryController = {
    sessionId,
    emit: (message) => Queue.offer(queue, { _tag: "Message", message }).pipe(Effect.asVoid),
    emitInit: (overrides = {}) =>
      Queue.offer(queue, {
        _tag: "Message",
        message: {
          type: "system",
          subtype: "init",
          session_id: sessionId,
          model,
          cwd: openedInputs.at(-1)?.options.cwd ?? process.cwd(),
          tools: [],
          mcp_servers: [],
          permissionMode: "default",
          slash_commands: [],
          apiKeySource: "user",
          uuid: `00000000-0000-4000-8000-${String(++messageCounter).padStart(12, "0")}`,
          ...overrides,
        } as unknown as SDKMessage,
      }).pipe(Effect.asVoid),
    emitAssistantText: (text, messageId) => {
      const id = messageId ?? `msg_fake_${++messageCounter}`;
      return Queue.offer(queue, {
        _tag: "Message",
        message: {
          type: "assistant",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: `00000000-0000-4000-8000-${String(++messageCounter).padStart(12, "0")}`,
          message: {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [{ type: "text", text }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        } as unknown as SDKMessage,
      }).pipe(Effect.asVoid);
    },
    emitResult: (overrides = {}) =>
      Queue.offer(queue, {
        _tag: "Message",
        message: {
          type: "result",
          subtype: overrides.subtype ?? (overrides.isError ? "error_during_execution" : "success"),
          session_id: sessionId,
          is_error: overrides.isError ?? false,
          duration_ms: 10,
          duration_api_ms: 5,
          num_turns: 1,
          result: overrides.result ?? "Done",
          ...(overrides.errors === undefined ? {} : { errors: overrides.errors }),
          ...(overrides.apiErrorStatus === undefined
            ? {}
            : { api_error_status: overrides.apiErrorStatus }),
          ...(overrides.terminalReason === undefined
            ? {}
            : { terminal_reason: overrides.terminalReason }),
          total_cost_usd: overrides.totalCostUsd ?? 0,
          usage: { input_tokens: 10, output_tokens: 5 },
          uuid: `00000000-0000-4000-8000-${String(++messageCounter).padStart(12, "0")}`,
        } as unknown as SDKMessage,
      }).pipe(Effect.asVoid),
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
            return Queue.offer(queue, { _tag: "Fail", error }).pipe(Effect.asVoid);
          }),
        ),
      ).pipe(Effect.asVoid),
    failStream: (error) => Queue.offer(queue, { _tag: "Fail", error }).pipe(Effect.asVoid),
    endStream: Queue.offer(queue, { _tag: "End" }).pipe(Effect.asVoid),
    requestToolPermission: (input) =>
      Effect.suspend(() => {
        const openInput = openedInputs.at(-1);
        const canUseTool = openInput?.options.canUseTool;
        if (canUseTool === undefined) {
          return Effect.die("FakeClaudeQuery: adapter did not supply options.canUseTool");
        }
        const abortController = new AbortController();
        const id = input.toolUseID ?? `toolu_fake_${++messageCounter}`;
        return Effect.promise(() =>
          canUseTool(input.toolName, input.toolInput, {
            signal: abortController.signal,
            toolUseID: id,
            requestId: `req-${id}`,
            ...(input.decisionReason === undefined ? {} : { decisionReason: input.decisionReason }),
          }),
        );
      }),
    openedInputs: () => openedInputs.slice(),
    offers: () => offers.slice(),
    interrupts: () => interruptCount,
    modelWrites: () => modelWrites.slice(),
    permissionModeWrites: () => permissionModeWrites.slice(),
    renames: () => renames.slice(),
  };

  const messages: Stream.Stream<SDKMessage, ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError> =
    Stream.fromQueue(queue).pipe(
      Stream.takeUntil((entry) => entry._tag === "End" || entry._tag === "Fail"),
      Stream.mapEffect((entry) => {
        if (entry._tag === "Fail") return Effect.fail(entry.error);
        return Effect.succeed(entry);
      }),
      Stream.filterMap((entry) =>
        entry._tag === "Message" ? Result.succeed(entry.message) : Result.failVoid,
      ),
    );

  const runner: ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape = {
    allocateSessionId: Effect.succeed(sessionId),
    open: Effect.fn("ClaudeQueryFake.open")(function* (input) {
      openedInputs.push(input);
      if (options.onOpen !== undefined) {
        yield* options.onOpen(input, controller);
      } else {
        yield* controller.emitInit();
      }
      const querySession: ClaudeAdapterV2.ClaudeAgentSdkQuerySession = {
        messages,
        offer: Effect.fn("ClaudeQueryFake.offer")(function* (message, onQueued) {
          offers.push(message);
          onQueued?.();
          if (options.onOffer !== undefined) {
            return yield* options.onOffer(message, controller);
          }
          const text = extractPromptText(message);
          yield* controller.emitAssistantText(`Reply to: ${text}`);
          yield* controller.emitResult({ result: `Reply to: ${text}` });
        }),
        setModel: (nextModel) =>
          Effect.sync(() => {
            modelWrites.push(nextModel);
          }),
        applyFlagSettings: () => Effect.void,
        setPermissionMode: (mode) =>
          Effect.sync(() => {
            permissionModeWrites.push(mode);
          }),
        renameSession: (title) =>
          Effect.sync(() => {
            renames.push(title);
          }),
        stopTask: () => Effect.void,
        backgroundTasks: () => Effect.succeed(false),
        mcpServerStatus: Effect.succeed([]),
        readMcpResource: () => Effect.die("ClaudeQueryFake: unexpected readMcpResource"),
        mcpAuthenticate: () => Effect.succeed(null),
        mcpSubmitOAuthCallbackUrl: () => Effect.void,
        reconnectMcpServer: () => Effect.void,
        callMcpTool: () => Effect.die("ClaudeQueryFake: unexpected callMcpTool"),
        listPermissionRules: Effect.succeed([]),
        interrupt: Effect.suspend(() => {
          interruptCount += 1;
          return options.onInterrupt ? options.onInterrupt(controller) : Effect.void;
        }),
        close: Effect.suspend(() => {
          const finish = Deferred.succeed(exited, undefined).pipe(
            Effect.andThen(controller.endStream),
          );
          return options.onClose
            ? options.onClose(controller).pipe(Effect.andThen(finish))
            : finish;
        }),
        exited: Deferred.await(exited),
      };
      return querySession;
    }),
    forkSession: () => Effect.die("ClaudeQueryFake: unexpected forkSession"),
    subagentLaunchToolUseId: () => Effect.succeed(null),
    subagentModel: () => Effect.succeed(null),
    assertComplete: Effect.void,
  };

  return {
    runner,
    layer: Layer.succeed(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, runner),
    controller,
  };
});

export const claudeRunnerError = (method: string, message: string) =>
  new ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError({
    method,
    cause: new Error(message),
  });
