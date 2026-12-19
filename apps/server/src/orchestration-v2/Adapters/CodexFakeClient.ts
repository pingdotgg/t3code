import * as CodexClient from "effect-codex-app-server/client";
import * as CodexError from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CodexAdapterSupport from "./CodexAdapterSupport.ts";

const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(CodexClient.V2TurnStartParams);
const isCodexAppServerError = Schema.is(CodexError.CodexAppServerError);

export interface RecordedCodexRequest {
  readonly method: string;
  readonly params: unknown;
}

export interface CodexTurnStartContext {
  readonly threadId: string;
  readonly turnId: string;
  readonly prompt: string;
  readonly params: unknown;
  readonly controller: FakeCodexClientController;
}

export interface FakeCodexClientOptions {
  readonly userAgent?: string;
  readonly codexHome?: string;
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
  readonly onNotify?: (
    method: string,
    params: unknown,
    controller: FakeCodexClientController,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
}

export interface FakeCodexClientController {
  readonly emitNotification: (
    method: string,
    params: unknown,
  ) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly sendServerRequest: (
    method: string,
    params: unknown,
  ) => Effect.Effect<unknown, CodexError.CodexAppServerError>;
  /** Schedules async notifications/requests in the fake's own scope after yielding once. */
  readonly schedule: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
  readonly emitAgentText: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
    readonly itemId?: string;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitTurnStarted: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly startedAt?: number;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitItem: (input: {
    readonly phase: "started" | "completed";
    readonly threadId: string;
    readonly turnId: string;
    readonly item: Record<string, unknown>;
    readonly atMs?: number;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitCommand: (input: {
    readonly phase?: "started" | "completed";
    readonly threadId: string;
    readonly turnId: string;
    readonly id: string;
    readonly command: string;
    readonly status: "inProgress" | "completed" | "failed" | "declined";
    readonly cwd?: string;
    readonly processId?: string | null;
    readonly aggregatedOutput?: string | null;
    readonly exitCode?: number | null;
    readonly durationMs?: number | null;
    readonly commandActions?: ReadonlyArray<Record<string, unknown>>;
    readonly atMs?: number;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitError: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly message: string;
    readonly willRetry: boolean;
    readonly codexErrorInfo?: unknown;
    readonly additionalDetails?: string | null;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitGoalUpdated: (input: {
    readonly threadId: string;
    readonly status: string;
    readonly turnId?: string | null;
    readonly objective?: string;
    readonly tokenBudget?: number | null;
    readonly tokensUsed?: number;
    readonly timeUsedSeconds?: number;
    readonly createdAt?: number;
    readonly updatedAt?: number;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly emitSubagentStarted: (input: {
    readonly parentThreadId: string;
    readonly parentTurnId: string;
    readonly childThreadId: string;
    readonly id?: string;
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
  readonly emitTextTurn: (input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly text: string;
    readonly itemId?: string;
  }) => Effect.Effect<void, CodexError.CodexAppServerError>;
  readonly crash: (error: CodexError.CodexAppServerError) => Effect.Effect<void>;
  readonly requests: () => ReadonlyArray<RecordedCodexRequest>;
  readonly notifications: () => ReadonlyArray<RecordedCodexRequest>;
}

function extractCodexTurnText(
  input: ReadonlyArray<(typeof CodexClient.V2TurnStartParams.Type)["input"][number]>,
): string {
  return input.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function stringField(params: unknown, key: string, fallback: string): string {
  if (typeof params === "object" && params !== null && key in params) {
    const value = (params as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return fallback;
}

/**
 * Fast, in-process fake `CodexAppServerClient` + `CodexAppServerClientFactory` layer for
 * testing `CodexAdapter` protocol faults, races, and contract conformance without
 * hand-authoring 100-line JSON-RPC replay preambles.
 */
export const makeFakeCodexClient = Effect.fn("CodexFakeClient.make")(function* (
  options: FakeCodexClientOptions = {},
): Effect.fn.Return<
  {
    readonly client: CodexClient.CodexAppServerClient["Service"];
    readonly factoryLayer: Layer.Layer<CodexAdapterSupport.CodexAppServerClientFactory>;
    readonly controller: FakeCodexClientController;
  },
  never,
  Scope.Scope
> {
  const termination = yield* Deferred.make<never, CodexError.CodexAppServerError>();
  const fibers = yield* FiberSet.make();
  const recordedRequests: Array<RecordedCodexRequest> = [];
  const recordedNotifications: Array<RecordedCodexRequest> = [];
  const notificationHandlers = new Map<
    string,
    (params: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>
  >();
  const requestHandlers = new Map<
    string,
    (params: unknown) => Effect.Effect<unknown, CodexError.CodexAppServerError>
  >();
  let unknownNotificationHandler:
    | ((method: string, params: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>)
    | undefined;
  let unknownRequestHandler:
    | ((method: string, params: unknown) => Effect.Effect<unknown, CodexError.CodexAppServerError>)
    | undefined;

  let threadCounter = 0;
  let turnCounter = 0;
  let itemCounter = 0;
  let lastTurn: { readonly threadId: string; readonly turnId: string } | undefined;

  const controller: FakeCodexClientController = {
    emitNotification: Effect.fn("CodexFakeClient.emitNotification")(function* (
      method: string,
      params: unknown,
    ) {
      const handler = notificationHandlers.get(method);
      if (handler !== undefined) {
        return yield* handler(params);
      }
      if (unknownNotificationHandler !== undefined) {
        return yield* unknownNotificationHandler(method, params);
      }
    }),
    sendServerRequest: Effect.fn("CodexFakeClient.sendServerRequest")(function* (
      method: string,
      params: unknown,
    ) {
      const handler = requestHandlers.get(method);
      if (handler !== undefined) {
        return yield* handler(params);
      }
      if (unknownRequestHandler !== undefined) {
        return yield* unknownRequestHandler(method, params);
      }
      return yield* Effect.die(`CodexFakeClient: no server request handler for ${method}`);
    }),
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
      const itemId = input.itemId ?? `item-msg-${++itemCounter}`;
      yield* controller.emitNotification("item/started", {
        threadId: input.threadId,
        turnId: input.turnId,
        startedAtMs: 1_782_622_440_000,
        item: { type: "agentMessage", id: itemId, text: "" },
      });
      yield* controller.emitNotification("item/agentMessage/delta", {
        threadId: input.threadId,
        turnId: input.turnId,
        itemId,
        delta: input.text,
      });
      yield* controller.emitNotification("item/completed", {
        threadId: input.threadId,
        turnId: input.turnId,
        completedAtMs: 1_782_622_441_000,
        item: { type: "agentMessage", id: itemId, text: input.text },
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
          startedAt: input.startedAt ?? 1_782_622_440,
          completedAt: null,
          durationMs: null,
        },
      });
    }),
    emitItem: Effect.fn("CodexFakeClient.emitItem")(function* (input) {
      const atMs =
        input.atMs ?? (input.phase === "started" ? 1_782_622_440_000 : 1_782_622_441_000);
      yield* controller.emitNotification(
        input.phase === "started" ? "item/started" : "item/completed",
        {
          threadId: input.threadId,
          turnId: input.turnId,
          ...(input.phase === "started" ? { startedAtMs: atMs } : { completedAtMs: atMs }),
          item: input.item,
        },
      );
    }),
    emitCommand: Effect.fn("CodexFakeClient.emitCommand")(function* (input) {
      const phase = input.phase ?? (input.status === "inProgress" ? "started" : "completed");
      yield* controller.emitItem({
        phase,
        threadId: input.threadId,
        turnId: input.turnId,
        ...(input.atMs === undefined ? {} : { atMs: input.atMs }),
        item: {
          type: "commandExecution",
          id: input.id,
          command: input.command,
          cwd: input.cwd ?? "/workspace",
          processId: input.processId ?? null,
          source: "agent",
          status: input.status,
          commandActions: input.commandActions ?? [],
          aggregatedOutput: input.aggregatedOutput ?? null,
          exitCode: input.exitCode ?? (input.status === "completed" ? 0 : null),
          durationMs: input.durationMs ?? (input.status === "inProgress" ? null : 10),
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
          additionalDetails: input.additionalDetails ?? null,
        },
      });
    }),
    emitGoalUpdated: Effect.fn("CodexFakeClient.emitGoalUpdated")(function* (input) {
      yield* controller.emitNotification("thread/goal/updated", {
        threadId: input.threadId,
        turnId: input.turnId ?? null,
        goal: {
          threadId: input.threadId,
          objective: input.objective ?? "Ship the feature",
          status: input.status,
          tokenBudget: input.tokenBudget ?? null,
          tokensUsed: input.tokensUsed ?? 0,
          timeUsedSeconds: input.timeUsedSeconds ?? 3,
          createdAt: input.createdAt ?? 1_782_622_440,
          updatedAt: input.updatedAt ?? 1_782_622_450,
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
          id: input.id ?? `subagent-${input.childThreadId}`,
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
    emitTextTurn: Effect.fn("CodexFakeClient.emitTextTurn")(function* (input) {
      yield* controller.emitAgentText(input);
      yield* controller.completeTurn({
        threadId: input.threadId,
        turnId: input.turnId,
        status: "completed",
      });
    }),
    crash: (error) => Deferred.fail(termination, error).pipe(Effect.asVoid),
    requests: () => recordedRequests.slice(),
    notifications: () => recordedNotifications.slice(),
  };

  const defaultHandleRequest = (
    method: string,
    params: unknown,
  ): Effect.Effect<unknown, CodexError.CodexAppServerError> => {
    switch (method) {
      case "initialize":
        return Effect.succeed({
          userAgent:
            options.userAgent ?? "T3 Code/0.200.0 (Linux 6.8.0; x86_64) test (T3 Code; 0.1.0)",
          codexHome: options.codexHome ?? "/tmp/fake-codex-home",
          platformFamily: "unix",
          platformOs: "linux",
        });
      case "config/read":
        return Effect.succeed({ config: {}, origins: {} });
      case "thread/start": {
        const id = `fake-codex-thread-${++threadCounter}`;
        const cwd = stringField(params, "cwd", process.cwd());
        return Effect.succeed({
          thread: {
            id,
            preview: "",
            cwd,
            createdAt: 1,
            updatedAt: 1,
            turns: [],
            cliVersion: "0.200.0",
            ephemeral: false,
            modelProvider: "openai",
            projectId: null,
            sessionId: id,
            source: "cli",
            status: { type: "idle" },
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          cwd,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: { type: "dangerFullAccess" },
        });
      }
      case "thread/resume": {
        const threadId = stringField(params, "threadId", "fake-codex-thread-1");
        return Effect.succeed({
          thread: {
            id: threadId,
            preview: "",
            cwd: process.cwd(),
            createdAt: 1,
            updatedAt: 1,
            turns: [],
          },
          model: "gpt-5.4",
          modelProvider: "openai",
          cwd: process.cwd(),
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite" },
        });
      }
      case "turn/start": {
        return Effect.gen(function* () {
          const decoded = yield* decodeCodexTurnStartParams(params).pipe(
            Effect.mapError((cause) =>
              codexTransportError(`Invalid turn/start params: ${String(cause)}`),
            ),
          );
          const turnId = `fake-codex-turn-${++turnCounter}`;
          const threadId = decoded.threadId;
          const prompt = extractCodexTurnText(decoded.input);
          lastTurn = { threadId, turnId };
          const runTurn = Effect.gen(function* () {
            yield* controller.emitNotification("turn/started", {
              threadId,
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
            });
            if (options.onTurnStart !== undefined) {
              yield* options.onTurnStart({ threadId, turnId, prompt, params, controller });
            } else {
              yield* controller.emitTextTurn({ threadId, turnId, text: `Reply to: ${prompt}` });
            }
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
      case "turn/steer": {
        const turnId = stringField(
          params,
          "expectedTurnId",
          lastTurn?.turnId ?? "fake-codex-turn-1",
        );
        return Effect.succeed({ turnId });
      }
      case "thread/name/set":
        return Effect.succeed({});
      case "thread/unsubscribe":
        return Effect.succeed({ status: "notLoaded" });
      case "thread/unarchive":
        return Effect.succeed({
          thread: {
            id: stringField(params, "threadId", "fake-codex-thread-1"),
            preview: "",
            cwd: process.cwd(),
            createdAt: 1,
            updatedAt: 1,
            turns: [],
          },
        });
      case "thread/read":
        return Effect.succeed({
          thread: {
            id: stringField(params, "threadId", "fake-codex-thread-1"),
            preview: "",
            cwd: process.cwd(),
            createdAt: 1,
            updatedAt: 1,
            historyMode: "paginated",
            status: { type: "idle" },
            turns: [],
          },
        });
      case "thread/turns/list":
        return Effect.succeed({ data: [], nextCursor: null });
      case "thread/revert":
        return Effect.succeed({
          thread: {
            id: stringField(params, "threadId", "fake-codex-thread-1"),
            preview: "",
            cwd: process.cwd(),
            createdAt: 1,
            updatedAt: 1,
            historyMode: "paginated",
            status: { type: "idle" },
            turns: [],
          },
        });
      case "thread/fork": {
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
      case "thread/rollback":
        return Effect.succeed({
          thread: {
            id: stringField(params, "threadId", "fake-codex-thread-1"),
            preview: "",
            cwd: process.cwd(),
            createdAt: 1,
            updatedAt: 1,
            turns: [],
          },
        });
      case "thread/backgroundTerminals/list":
        return Effect.succeed({ data: [], nextCursor: null });
      case "thread/backgroundTerminals/terminate":
        return Effect.succeed({ terminated: true });
      case "thread/goal/get":
        return Effect.succeed({ goal: null });
      case "thread/goal/set":
        return Effect.succeed({ goal: null });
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
      const fallback = () => defaultHandleRequest(method, params);
      return options.onRequest
        ? options.onRequest(method, params, controller, fallback)
        : fallback();
    });

  const dispatchNotify = (
    method: string,
    params: unknown,
  ): Effect.Effect<void, CodexError.CodexAppServerError> =>
    Effect.suspend(() => {
      recordedNotifications.push({ method, params });
      return options.onNotify ? options.onNotify(method, params, controller) : Effect.void;
    });

  const client: CodexClient.CodexAppServerClient["Service"] = {
    raw: {
      notifications: Stream.never,
      requests: Stream.never,
      request: (method, params) => dispatchRequest(method, params),
      notify: (method, params) => dispatchNotify(method, params),
      respond: () => Effect.void,
      respondError: () => Effect.void,
    },
    awaitTermination: Deferred.await(termination),
    request: ((method, payload) =>
      dispatchRequest(method, payload)) as CodexClient.CodexAppServerClient["Service"]["request"],
    notify: (method, payload) => dispatchNotify(method, payload),
    handleServerRequest: (method, handler) =>
      Effect.sync(() => {
        requestHandlers.set(
          method,
          handler as (params: unknown) => Effect.Effect<unknown, CodexError.CodexAppServerError>,
        );
      }),
    handleServerNotification: (method, handler) =>
      Effect.sync(() => {
        notificationHandlers.set(
          method,
          handler as (params: unknown) => Effect.Effect<void, CodexError.CodexAppServerError>,
        );
      }),
    handleUnknownServerRequest: (handler) =>
      Effect.sync(() => {
        unknownRequestHandler = handler;
      }),
    handleUnknownServerNotification: (handler) =>
      Effect.sync(() => {
        unknownNotificationHandler = handler;
      }),
  };

  const openClient = Effect.fn("CodexFakeClient.open")(function* () {
    return yield* Effect.succeed(client);
  });

  const factoryLayer = Layer.succeed(
    CodexAdapterSupport.CodexAppServerClientFactory,
    CodexAdapterSupport.CodexAppServerClientFactory.of({
      open: openClient,
    }),
  );

  return { client, factoryLayer, controller };
});

export const codexTransportError = (detail: string) =>
  new CodexError.CodexAppServerProcessExitedError({
    code: 1,
    stderr: detail,
  });

export const codexRpcError = (method: string, code: number, message: string, data?: unknown) =>
  new CodexError.CodexAppServerRequestError({
    code,
    errorMessage: message,
    method,
    ...(data === undefined ? {} : { data }),
  });
