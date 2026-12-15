import * as CodexClient from "effect-codex-app-server/client";
import * as CodexError from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(CodexClient.V2TurnStartParams);
const isCodexAppServerError = Schema.is(CodexError.CodexAppServerError);

interface RecordedCodexRequest {
  readonly method: string;
  readonly params: unknown;
}

interface CodexTurnStartContext {
  readonly threadId: string;
  readonly turnId: string;
  readonly controller: FakeCodexClientController;
}

export interface FakeCodexClientOptions {
  /**
   * High-level turn script: automatically answers `turn/start` with `inProgress`,
   * emits `turn/started` in the fake's own scope (after `turn/start` returns), and
   * runs this callback.
   */
  readonly onTurnStart?: (
    ctx: CodexTurnStartContext,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly onTurnInterrupt?: (ctx: {
    readonly threadId: string;
    readonly turnId: string;
    readonly controller: FakeCodexClientController;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly onRequest?: (
    method: string,
    params: unknown,
    controller: FakeCodexClientController,
    defaultHandle: () => Effect.Effect<unknown, CodexError.CodexAppServerError>,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
}

interface FakeCodexClientController {
  readonly emitNotification: (
    method: string,
    params: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  /** Schedules async notifications/requests in the fake's own scope after yielding once. */
  readonly schedule: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
  readonly emitAgentText: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitTurnStarted: (input: {
    readonly threadId: string;
    readonly turnId: string;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitItem: (input: {
    readonly phase: "started" | "completed";
    readonly threadId: string;
    readonly turnId: string;
    readonly item: Record<string, unknown>;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitCommand: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly id: string;
    readonly command: string;
    readonly processId?: string | null;
    readonly status?: "inProgress" | "completed";
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitError: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly message: string;
    readonly willRetry: boolean;
    readonly codexErrorInfo?: unknown;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitGoalUpdated: (input: {
    readonly threadId: string;
    readonly status: string;
    readonly turnId?: string | null;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitSubagentStarted: (input: {
    readonly parentThreadId: string;
    readonly parentTurnId: string;
    readonly childThreadId: string;
    readonly agentPath?: string;
    readonly childTurnId?: string;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly completeTurn: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly status?: "completed" | "interrupted" | "failed";
    readonly error?: {
      readonly message: string;
      readonly codexErrorInfo?: unknown;
      readonly additionalDetails?: string | null;
    } | null;
    readonly items?: ReadonlyArray<Record<string, unknown>>;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly requests: () => ReadonlyArray<RecordedCodexRequest>;
}

function stringField(params: unknown, key: string, fallback: string): string {
  if (typeof params === "object" && params !== null && key in params) {
    const value = (params as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return fallback;
}

/** In-process fake `CodexAppServerClient`, for protocol faults and races without a replay transcript. */
export const makeFakeCodexClient = Effect.fn("CodexFakeClient.make")(function* (
  options: FakeCodexClientOptions = {},
): Effect.fn.Return<
  {
    readonly client: CodexClient.CodexAppServerClient["Service"];
    readonly controller: FakeCodexClientController;
  },
  never,
  Scope.Scope
> {
  const termination = yield* Deferred.make<never, CodexError.CodexAppServerError>();
  const fibers = yield* FiberSet.make();
  const recordedRequests: Array<RecordedCodexRequest> = [];
  const notificationHandlers = new Map<
    string,
    (params: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>
  >();
  let threadCounter = 0;
  let turnCounter = 0;
  let itemCounter = 0;
  let lastTurn: { readonly threadId: string; readonly turnId: string } | undefined;

  const controller: FakeCodexClientController = {
    emitNotification: (method, params) =>
      Effect.suspend(() => notificationHandlers.get(method)?.(params) ?? Effect.void),
    schedule: (effect) =>
      FiberSet.run(fibers)(
        Effect.yieldNow.pipe(
          Effect.andThen(effect),
          Effect.tapCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            const squashed = Cause.squash(cause);
            const error = isCodexAppServerError(squashed)
              ? squashed
              : codexTransportError(`CodexFakeClient scheduled failure: ${Cause.pretty(cause)}`);
            return Deferred.fail(termination, error).pipe(Effect.asVoid);
          }),
        ),
      ).pipe(Effect.asVoid),
    emitAgentText: Effect.fn("CodexFakeClient.emitAgentText")(function* (input) {
      const { threadId, turnId, text } = input;
      const id = `item-msg-${++itemCounter}`;
      yield* controller.emitItem({
        phase: "started",
        threadId,
        turnId,
        item: { type: "agentMessage", id, text: "" },
      });
      yield* controller.emitNotification("item/agentMessage/delta", {
        threadId,
        turnId,
        itemId: id,
        delta: text,
      });
      yield* controller.emitItem({
        phase: "completed",
        threadId,
        turnId,
        item: { type: "agentMessage", id, text },
      });
    }),
    emitTurnStarted: Effect.fn("CodexFakeClient.emitTurnStarted")(function* (input) {
      yield* controller.emitNotification("turn/started", {
        threadId: input.threadId,
        turn: {
          id: input.turnId,
          items: [],
          itemsView: "notLoaded",
          status: "inProgress",
          error: null,
          startedAt: 1_782_622_440,
          completedAt: null,
          durationMs: null,
        },
      });
    }),
    emitItem: Effect.fn("CodexFakeClient.emitItem")(function* (input) {
      yield* controller.emitNotification(
        input.phase === "started" ? "item/started" : "item/completed",
        {
          threadId: input.threadId,
          turnId: input.turnId,
          ...(input.phase === "started"
            ? { startedAtMs: 1_782_622_440_000 }
            : { completedAtMs: 1_782_622_441_000 }),
          item: input.item,
        },
      );
    }),
    emitCommand: Effect.fn("CodexFakeClient.emitCommand")(function* (input) {
      const status = input.status ?? "inProgress";
      yield* controller.emitItem({
        phase: status === "inProgress" ? "started" : "completed",
        threadId: input.threadId,
        turnId: input.turnId,
        item: {
          type: "commandExecution",
          id: input.id,
          command: input.command,
          cwd: "/workspace",
          processId: input.processId ?? null,
          source: "agent",
          status,
          commandActions: [],
          aggregatedOutput: null,
          exitCode: status === "completed" ? 0 : null,
          durationMs: null,
        },
      });
    }),
    emitError: Effect.fn("CodexFakeClient.emitError")(function* (input) {
      yield* controller.emitNotification("error", {
        threadId: input.threadId,
        turnId: input.turnId,
        willRetry: input.willRetry,
        error: {
          message: input.message,
          codexErrorInfo: input.codexErrorInfo ?? null,
          additionalDetails: null,
        },
      });
    }),
    emitGoalUpdated: Effect.fn("CodexFakeClient.emitGoalUpdated")(function* (input) {
      yield* controller.emitNotification("thread/goal/updated", {
        threadId: input.threadId,
        turnId: input.turnId ?? null,
        goal: {
          threadId: input.threadId,
          objective: "Ship the feature",
          status: input.status,
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 3,
          createdAt: 1_782_622_440,
          updatedAt: 1_782_622_450,
        },
      });
    }),
    emitSubagentStarted: Effect.fn("CodexFakeClient.emitSubagentStarted")(function* (input) {
      yield* controller.emitItem({
        phase: "completed",
        threadId: input.parentThreadId,
        turnId: input.parentTurnId,
        item: {
          type: "subAgentActivity",
          id: `subagent-${input.childThreadId}`,
          kind: "started",
          agentThreadId: input.childThreadId,
          agentPath: input.agentPath ?? "/root/worker",
        },
      });
      if (input.childTurnId !== undefined) {
        yield* controller.emitTurnStarted({
          threadId: input.childThreadId,
          turnId: input.childTurnId,
        });
      }
    }),
    completeTurn: Effect.fn("CodexFakeClient.completeTurn")(function* (input) {
      yield* controller.emitNotification("turn/completed", {
        threadId: input.threadId,
        turn: {
          id: input.turnId,
          items: input.items ?? [],
          itemsView: input.items === undefined ? "notLoaded" : "loaded",
          status: input.status ?? "completed",
          error: input.error ?? null,
          startedAt: 1_782_622_440,
          completedAt: 1_782_622_442,
          durationMs: 2_000,
        },
      });
    }),
    requests: () => recordedRequests.slice(),
  };

  const defaultHandleRequest = (
    method: string,
    params: unknown,
  ): Effect.Effect<unknown, CodexError.CodexAppServerError> => {
    switch (method) {
      case "initialize":
        return Effect.succeed({
          userAgent: "T3 Code/0.200.0 (Linux 6.8.0; x86_64) test (T3 Code; 0.1.0)",
          codexHome: "/tmp/fake-codex-home",
          platformFamily: "unix",
          platformOs: "linux",
        });
      case "config/read":
        return Effect.succeed({ config: {}, origins: {} });
      case "thread/start": {
        const id = `fake-codex-thread-${++threadCounter}`;
        const cwd = stringField(params, "cwd", process.cwd());
        return Effect.succeed({
          thread: { id, preview: "", cwd, createdAt: 1, updatedAt: 1, turns: [] },
          model: "gpt-5.4",
          modelProvider: "openai",
          cwd,
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite" },
        });
      }
      case "thread/resume": {
        const cwd = process.cwd();
        const id = stringField(params, "threadId", "fake-codex-thread-1");
        return Effect.succeed({
          thread: { id, preview: "", cwd, createdAt: 1, updatedAt: 1, turns: [] },
          model: "gpt-5.4",
          modelProvider: "openai",
          cwd,
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite" },
        });
      }
      case "thread/goal/get":
      case "thread/goal/set":
        return Effect.succeed({ goal: null });
      case "turn/start": {
        return Effect.gen(function* () {
          const decoded = yield* decodeCodexTurnStartParams(params).pipe(
            Effect.mapError((cause) =>
              codexTransportError(`Invalid turn/start params: ${String(cause)}`),
            ),
          );
          const turnId = `fake-codex-turn-${++turnCounter}`;
          const threadId = decoded.threadId;
          lastTurn = { threadId, turnId };
          const runTurn = Effect.gen(function* () {
            yield* controller.emitTurnStarted({ threadId, turnId });
            yield* (
              options.onTurnStart?.({ threadId, turnId, controller }) ??
              controller.completeTurn({ threadId, turnId })
            );
          });
          yield* controller.schedule(runTurn);
          return {
            turn: {
              id: turnId,
              items: [],
              itemsView: "notLoaded",
              status: "inProgress",
              error: null,
              startedAt: 1_782_622_440,
              completedAt: null,
              durationMs: null,
            },
          };
        });
      }
      case "turn/interrupt": {
        const threadId = stringField(
          params,
          "threadId",
          lastTurn?.threadId ?? "fake-codex-thread-1",
        );
        const turnId = stringField(params, "turnId", lastTurn?.turnId ?? "fake-codex-turn-1");
        if (options.onTurnInterrupt !== undefined) {
          return controller
            .schedule(options.onTurnInterrupt({ threadId, turnId, controller }))
            .pipe(Effect.as({}));
        }
        return Effect.succeed({});
      }
      case "thread/unsubscribe":
        return Effect.succeed({ status: "notLoaded" });
      case "thread/backgroundTerminals/list":
        return Effect.succeed({ data: [], nextCursor: null });
      case "thread/backgroundTerminals/terminate":
        return Effect.succeed({ terminated: true });
      default:
        return Effect.succeed({});
    }
  };

  const dispatchRequest = (
    method: string,
    params: unknown,
  ): Effect.Effect<unknown, CodexError.CodexAppServerError> =>
    Effect.suspend(() => {
      recordedRequests.push({ method, params });
      const defaultHandle = () => defaultHandleRequest(method, params);
      return options.onRequest?.(method, params, controller, defaultHandle) ?? defaultHandle();
    });

  const client: CodexClient.CodexAppServerClient["Service"] = {
    raw: {
      notifications: Stream.never,
      requests: Stream.never,
      request: (method, params) => dispatchRequest(method, params),
      notify: () => Effect.void,
      respond: () => Effect.void,
      respondError: () => Effect.void,
    },
    awaitTermination: Deferred.await(termination),
    request: ((method, payload) =>
      dispatchRequest(method, payload)) as CodexClient.CodexAppServerClient["Service"]["request"],
    notify: () => Effect.void,
    handleServerRequest: () => Effect.void,
    handleServerNotification: (method, handler) =>
      Effect.sync(() => {
        notificationHandlers.set(
          method,
          handler as (params: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>,
        );
      }),
    handleUnknownServerRequest: () => Effect.void,
    handleUnknownServerNotification: () => Effect.void,
  };

  return { client, controller };
});

export const codexRpcError = (method: string, code: number, message: string) =>
  new CodexError.CodexAppServerRequestError({ code, errorMessage: message, method });

const codexTransportError = (detail: string) =>
  new CodexError.CodexAppServerProcessExitedError({
    code: 1,
    stderr: detail,
  });
