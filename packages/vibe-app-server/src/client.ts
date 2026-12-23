import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as VibeError from "./errors.ts";
import * as VibeProtocol from "./protocol.ts";

const ServerInfo = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
});
export type ServerInfo = typeof ServerInfo.Type;
const InitializeResult = Schema.Struct({ serverInfo: ServerInfo });

const TokenUsage = Schema.Struct({
  inputTokens: Schema.optional(Schema.Number),
  outputTokens: Schema.optional(Schema.Number),
  cachedTokens: Schema.optional(Schema.Number),
  cachedInputTokens: Schema.optional(Schema.Number),
});

const PublicSession = Schema.Struct({
  id: Schema.String,
  rootSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  parentSessionId: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.Unknown),
  createdAt: Schema.optional(Schema.Number),
  updatedAt: Schema.optional(Schema.Number),
  cwd: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  tokenUsage: Schema.optional(Schema.NullOr(TokenUsage)),
});

export const PublicTurn = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  status: Schema.String,
  startedAt: Schema.optional(Schema.Number),
  completedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  error: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
export type PublicTurn = typeof PublicTurn.Type;

export const TERMINAL_TURN_STATUSES = ["completed", "failed", "interrupted", "cancelled"] as const;

export const PublicSessionState = Schema.Struct({
  eventId: Schema.optional(Schema.Number),
  session: PublicSession,
  history: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  turns: Schema.optional(Schema.NullOr(Schema.Array(PublicTurn))),
  childSessions: Schema.optional(Schema.Array(Schema.Unknown)),
});
export type PublicSessionState = typeof PublicSessionState.Type;

const SessionStateResult = Schema.Struct({
  lastEventId: Schema.optional(Schema.Number),
  state: PublicSessionState,
});

const PageResult = Schema.Struct({
  items: Schema.Array(Schema.Unknown),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
});

const SessionListResult = PageResult.mapFields((fields) => ({
  ...fields,
  items: Schema.Array(PublicSession),
}));

const AccountBudgetView = Schema.Struct({
  usagePercentage: Schema.Number,
  resetAt: Schema.optional(Schema.NullOr(Schema.String)),
  paygEnabled: Schema.optional(Schema.Boolean),
});
const AccountPlanView = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  title: Schema.optional(Schema.NullOr(Schema.String)),
});
export const AccountView = Schema.Struct({
  status: Schema.String,
  plan: Schema.optional(Schema.NullOr(AccountPlanView)),
  budget: Schema.optional(Schema.NullOr(AccountBudgetView)),
});
export type AccountView = typeof AccountView.Type;
const AccountReadResult = Schema.Struct({ account: AccountView });

const IdentityScope = Schema.NullOr(Schema.Struct({ id: Schema.String }));
const IdentityView = Schema.Struct({
  id: Schema.String,
  workspace: Schema.optional(IdentityScope),
  organization: Schema.optional(IdentityScope),
});
const IdentityReadResult = Schema.Struct({
  identity: Schema.optional(Schema.NullOr(IdentityView)),
});

const ConfigModelEntry = Schema.Struct({
  name: Schema.String,
  alias: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  thinking: Schema.optional(Schema.String),
  thinkingLevels: Schema.optional(Schema.Array(Schema.String)),
  /** Set when the account's plan cannot run the model. */
  requires: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
export const ConfigView = Schema.Struct({
  defaultModelAlias: Schema.optional(Schema.String),
  models: Schema.optional(Schema.Array(ConfigModelEntry)),
});
const ConfigReadResult = Schema.Struct({ config: ConfigView });
export type ConfigView = typeof ConfigView.Type;

const ModelWriteResult = Schema.Struct({
  rejected: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.NullOr(Schema.String)),
  failures: Schema.optional(Schema.Array(Schema.String)),
});

const SuggestPromptResult = Schema.Struct({
  text: Schema.optional(Schema.NullOr(Schema.String)),
});

const SessionCompactResult = Schema.Struct({
  summary: Schema.String,
  state: PublicSessionState,
  sessionLog: Schema.optional(Schema.Unknown),
});

const VoiceTranscribeStartResult = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
const VoiceTranscribeStopResult = Schema.Struct({
  ok: Schema.Boolean,
  text: Schema.optional(Schema.String),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
const VoiceTranscribeCancelResult = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export const VoiceTranscriptionDelta = Schema.Struct({
  text: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type VoiceTranscriptionDelta = typeof VoiceTranscriptionDelta.Type;

type ServerRequestHandler = (
  method: string,
  params: unknown,
) => Effect.Effect<unknown, VibeError.VibeAppServerError>;
type ServerNotificationHandler = (
  method: string,
  params: unknown,
) => Effect.Effect<void, VibeError.VibeAppServerError>;

const decode =
  <A>(schema: Schema.Schema<A>) =>
  (raw: unknown): Effect.Effect<A, VibeError.VibeAppServerError> =>
    Schema.decodeUnknownEffect(schema as Schema.Codec<A, unknown>)(raw).pipe(
      Effect.mapError(
        (error) =>
          new VibeError.VibeAppServerProtocolError({
            detail: "Invalid Vibe app-server response.",
            cause: error,
          }),
      ),
    );

export const make = Effect.fn("@t3tools/vibe-app-server/VibeAppServerClient.make")(function* (
  stdio: Stdio.Stdio,
  processExit?: Effect.Effect<VibeError.VibeAppServerError>,
) {
  let unknownRequestHandler: ServerRequestHandler | undefined;
  let unknownNotificationHandler: ServerNotificationHandler | undefined;

  const protocol = yield* VibeProtocol.makeVibeAppServerProtocol({
    stdio,
    ...(processExit === undefined ? {} : { processExit }),
    onNotification: (notification) =>
      unknownNotificationHandler?.(notification.method, notification.params ?? {}) ?? Effect.void,
    onRequest: (request) =>
      unknownRequestHandler?.(request.method, request.params ?? {}) ??
      Effect.fail(
        new VibeError.VibeAppServerRequestError({
          method: request.method,
          code: "method_not_found",
          detail: `Method not found: ${request.method}`,
        }),
      ),
  });
  const { request } = protocol;
  const typed = <A>(method: string, schema: Schema.Schema<A>, params?: unknown) =>
    Effect.flatMap(request(method, params), decode(schema));

  return {
    awaitTermination: protocol.awaitTermination,
    request,
    handleUnknownServerRequest: (handler: ServerRequestHandler) =>
      Effect.sync(() => {
        unknownRequestHandler = handler;
      }),
    handleUnknownServerNotification: (handler: ServerNotificationHandler) =>
      Effect.sync(() => {
        unknownNotificationHandler = handler;
      }),

    initialize: (input: { clientName: string; clientVersion: string; capabilities?: unknown }) =>
      typed("initialize", InitializeResult, {
        // Vibe ignores a browser sign-in for a client with no entrypoint; "programmatic" still
        // prefers an API key from the environment.
        clientInfo: {
          name: input.clientName,
          version: input.clientVersion,
          entrypoint: "programmatic",
        },
        capabilities: input.capabilities,
      }),
    initialized: () => protocol.notify("initialized", {}),
    accountRead: (sessionId: string) =>
      Effect.map(typed("account/read", AccountReadResult, { sessionId }), ({ account }) => account),
    identityRead: (sessionId: string) =>
      Effect.map(
        typed("identity/read", IdentityReadResult, { sessionId }),
        ({ identity }) => identity ?? null,
      ),
    configRead: () =>
      Effect.map(typed("config/read", ConfigReadResult, {}), ({ config }) => config),
    configModelWrite: (input: {
      sessionId: string;
      modelAlias?: string | undefined;
      reasoningEffort?: string | undefined;
      sessionOnly?: boolean;
    }) => typed("config/model/write", ModelWriteResult, input),
    sessionStart: (params: unknown) => typed("session/start", SessionStateResult, params),
    sessionResume: (input: { sessionId: string; agentConfig?: unknown; historyLimit?: number }) =>
      typed("session/resume", SessionStateResult, input),
    sessionRead: (input: { sessionId: string; history?: unknown; turns?: unknown }) =>
      typed("session/read", SessionStateResult, input),
    sessionList: (params?: unknown) => typed("session/list", SessionListResult, params ?? {}),
    sessionReadyWait: (sessionId: string) => request("session/ready/wait", { sessionId }),
    sessionDelete: (sessionId: string) => request("session/delete", { sessionId }),
    sessionStop: (input: { sessionId: string }) => request("session/stop", input),
    sessionSuggestPrompt: (input: { sessionId: string }) =>
      typed("session/suggestPrompt", SuggestPromptResult, input),
    sessionCompact: (input: { sessionId: string; extraInstructions?: string | undefined }) =>
      typed("session/compact", SessionCompactResult, {
        sessionId: input.sessionId,
        extraInstructions: input.extraInstructions ?? "",
      }),
    voiceTranscribeStart: (input: { sessionId: string; language?: string | undefined }) =>
      typed("voice/transcribeStart", VoiceTranscribeStartResult, {
        sessionId: input.sessionId,
        language: input.language ?? "auto",
      }),
    voiceTranscribeStop: (input: { sessionId: string }) =>
      typed("voice/transcribeStop", VoiceTranscribeStopResult, input),
    voiceTranscribeCancel: (input: { sessionId: string }) =>
      typed("voice/transcribeCancel", VoiceTranscribeCancelResult, input),
    turnStart: (input: {
      sessionId: string;
      message: ReadonlyArray<unknown>;
      userDisplayContent?: {
        readonly version: string;
        readonly host: string;
        readonly content: ReadonlyArray<Record<string, unknown>>;
      };
      clientUserMessageId?: string | undefined;
    }) => typed("turn/start", Schema.Struct({ turn: PublicTurn }), input),
    turnSteer: (input: {
      sessionId: string;
      expectedTurnId: string;
      message: ReadonlyArray<unknown>;
      clientUserMessageId?: string | undefined;
    }) => typed("turn/steer", Schema.Struct({ accepted: Schema.Literal(true) }), input),
    turnInterrupt: (input: { sessionId: string; expectedTurnId: string }) =>
      request("turn/interrupt", input),
    sessionHistoryList: (input: {
      sessionId: string;
      cursor?: string | null | undefined;
      limit: number;
    }) =>
      typed("session/history/list", PageResult, {
        sessionId: input.sessionId,
        page: { limit: input.limit, cursor: input.cursor ?? undefined },
      }),
    callbackResult: (input: { sessionId: string; callbackId: string; result: unknown }) =>
      request("callback/result", {
        sessionId: input.sessionId,
        result: { callbackId: input.callbackId, output: input.result },
      }),
  };
});
export type VibeAppServerClient = Effect.Success<ReturnType<typeof make>>;

export const makeChildProcessClient = Effect.fn(
  "@t3tools/vibe-app-server/VibeAppServerClient.makeChildProcessClient",
)(function* (handle: ChildProcessSpawner.ChildProcessHandle) {
  const encoder = new TextEncoder();
  // Drain the child's stderr in a scoped fiber, or a chatty server can block on a full pipe.
  yield* Effect.forkScoped(handle.stderr.pipe(Stream.runDrain));
  const stdio = Stdio.make({
    args: Effect.succeed([]),
    stdin: handle.stdout,
    stdout: () =>
      Sink.mapInput(handle.stdin, (chunk: string | Uint8Array) =>
        typeof chunk === "string" ? encoder.encode(chunk) : chunk,
      ),
    stderr: () => Sink.drain,
  });
  const processExit = handle.exitCode.pipe(
    Effect.map(
      (code): VibeError.VibeAppServerError =>
        new VibeError.VibeAppServerTerminatedError({ exitCode: Number(code) }),
    ),
    Effect.catchCause((cause): Effect.Effect<VibeError.VibeAppServerError> =>
      Effect.succeed(new VibeError.VibeAppServerTerminatedError({ exitCode: null, cause })),
    ),
  );
  return yield* make(stdio, processExit);
});
