import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ndjson from "effect/encoding/Ndjson";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSettingsService from "../serverSettings.ts";

export const GEMINI_DECISION_MCP_SERVER = "gemini-decision";
export const FORUM_DECISION_TIMEOUT = Duration.seconds(15);

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_RESPONSE_LINE_BYTES = 1_048_576;
const SAFE_MODEL_ID = /^[A-Za-z0-9._:/-]{1,64}$/;
const INITIALIZE_ID = 1;
const DECIDE_CALL_ID = 2;

export const FORUM_DECISION_ACTIONS = [
  "continue",
  "investigate",
  "challenge",
  "conclude",
  "reopen",
] as const;

export const ForumDecisionAction = Schema.Literals(FORUM_DECISION_ACTIONS);
export type ForumDecisionAction = typeof ForumDecisionAction.Type;

const NonNegativeInt = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

export const ForumDecisionInput = Schema.Struct({
  findings: NonNegativeInt,
  challenges: NonNegativeInt,
  replies: NonNegativeInt,
  remaining: NonNegativeInt,
  participants: NonNegativeInt,
  previous: Schema.NullOr(ForumDecisionAction),
});
export type ForumDecisionInput = typeof ForumDecisionInput.Type;

export interface ForumDecisionResult {
  readonly action: ForumDecisionAction;
  readonly reason: string;
}

const ALLOWED_INPUT_KEYS = new Set([
  "findings",
  "challenges",
  "replies",
  "remaining",
  "participants",
  "previous",
]);

export const ForumDecisionErrorReason = Schema.Literals([
  "invalid-input",
  "not-configured",
  "disabled",
  "unsupported-transport",
  "settings-unavailable",
  "spawn-failed",
  "timeout",
  "protocol-error",
  "tool-error",
  "invalid-response",
]);
export type ForumDecisionErrorReason = typeof ForumDecisionErrorReason.Type;

export class ForumDecisionError extends Schema.TaggedError<ForumDecisionError>()(
  "ForumDecisionError",
  {
    reason: ForumDecisionErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-input":
        return "All Hands decision input must contain only anonymous non-negative integer counters and a valid previous action or null.";
      case "not-configured":
        return `The ${GEMINI_DECISION_MCP_SERVER} MCP server is not configured. Add an enabled stdio server named "${GEMINI_DECISION_MCP_SERVER}" under Settings -> Tools to run advisory All Hands assessment.`;
      case "disabled":
        return `The ${GEMINI_DECISION_MCP_SERVER} MCP server is disabled in T3 settings. Enable it under Settings -> Tools to run advisory All Hands assessment.`;
      case "unsupported-transport":
        return `The ${GEMINI_DECISION_MCP_SERVER} MCP server must use the stdio transport for advisory All Hands assessment.`;
      case "settings-unavailable":
        return `Unable to read T3 settings while resolving the ${GEMINI_DECISION_MCP_SERVER} MCP server.`;
      case "spawn-failed":
        return `Failed to start the configured ${GEMINI_DECISION_MCP_SERVER} stdio MCP server. Verify the command and executable path in Settings -> Tools.`;
      case "timeout":
        return `The ${GEMINI_DECISION_MCP_SERVER} MCP server timed out after ${Duration.toSeconds(FORUM_DECISION_TIMEOUT)}s during advisory All Hands assessment.`;
      case "protocol-error":
        return `The ${GEMINI_DECISION_MCP_SERVER} MCP server closed or returned an invalid JSON-RPC message.`;
      case "tool-error":
        return `The ${GEMINI_DECISION_MCP_SERVER} MCP server returned an error from the decide tool. Check its credential and API connectivity.`;
      case "invalid-response":
        return `The ${GEMINI_DECISION_MCP_SERVER} MCP server returned an invalid or incomplete decision response.`;
    }
  }
}

export const isForumDecisionError = Schema.is(ForumDecisionError);

const McpToolCallResult = Schema.Struct({
  content: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      text: Schema.optionalKey(Schema.String),
    }),
  ),
  isError: Schema.optionalKey(Schema.Boolean),
});

const DecideChoiceAnswer = Schema.Struct({
  type: Schema.Literal("choice"),
  choice: ForumDecisionAction,
  confidence: Schema.optionalKey(Schema.Finite),
  probabilities: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
});

const DecideToolPayload = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  answers: Schema.Struct({
    action: DecideChoiceAnswer,
  }),
});

const decodeInput = Schema.decodeUnknownEffect(ForumDecisionInput);
const decodeToolCallResult = Schema.decodeUnknownEffect(McpToolCallResult);
const decodeDecidePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(DecideToolPayload));

const DECISION_QUESTION = {
  action: {
    type: "choice",
    instructions:
      "Select the next advisory All Hands orchestration action from these anonymous progress counters. Prefer continuing, investigating, or challenging while evidence is incomplete or objections remain and budget allows. Conclude when remaining budget is exhausted or discussion has converged with no unresolved challenges. Reopen only after a prior conclude when new findings or challenges appear with remaining budget.",
    criteria: {
      continue:
        "Continue active discussion while participants still have productive work and budget remains.",
      investigate:
        "Gather more evidence when findings are low relative to open challenges and budget remains.",
      challenge:
        "Request a counter-check or objection when findings have accumulated with few challenges and budget remains.",
      conclude:
        "Conclude and synthesize when remaining budget is exhausted or progress has converged without unresolved challenges.",
      reopen:
        "Reopen after a prior conclude when new findings or challenges exist and budget remains.",
    },
  },
} as const;

const validateAnonymousInput = Effect.fnUntraced(function* (input: ForumDecisionInput) {
  if (!Predicate.isObject(input) || Array.isArray(input)) {
    return yield* new ForumDecisionError({ reason: "invalid-input" });
  }
  const keys = Object.keys(input);
  if (keys.some((key) => !ALLOWED_INPUT_KEYS.has(key))) {
    return yield* new ForumDecisionError({ reason: "invalid-input" });
  }
  const decoded = yield* decodeInput(input).pipe(
    Effect.mapError((cause) => new ForumDecisionError({ reason: "invalid-input", cause })),
  );
  // Copy only the six anonymous fields so no unexpected property can reach the free tier.
  return {
    findings: decoded.findings,
    challenges: decoded.challenges,
    replies: decoded.replies,
    remaining: decoded.remaining,
    participants: decoded.participants,
    previous: decoded.previous,
  } satisfies ForumDecisionInput;
});

function formatDecisionReason(
  model: string | undefined,
  choice: ForumDecisionAction,
  answer: {
    readonly confidence?: number | undefined;
    readonly probabilities?: Readonly<Record<string, number>> | undefined;
  },
  input: ForumDecisionInput,
): string {
  const safeModel =
    model !== undefined && SAFE_MODEL_ID.test(model) ? model : GEMINI_DECISION_MCP_SERVER;
  const metrics: Array<string> = [];
  if (
    answer.confidence !== undefined &&
    Number.isFinite(answer.confidence) &&
    answer.confidence >= 0 &&
    answer.confidence <= 1
  ) {
    metrics.push(`confidence ${Math.round(answer.confidence * 100)}%`);
  }
  const probability = answer.probabilities?.[choice];
  if (
    probability !== undefined &&
    Number.isFinite(probability) &&
    probability >= 0 &&
    probability <= 1
  ) {
    metrics.push(`p=${probability.toFixed(2)}`);
  }
  const detail = metrics.length > 0 ? ` (${metrics.join(", ")})` : "";
  return `${safeModel} selected "${choice}"${detail} from counters (findings=${input.findings}, challenges=${input.challenges}, replies=${input.replies}, remaining=${input.remaining}, participants=${input.participants}, previous=${input.previous ?? "none"}).`;
}

const writeFrame = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  frame: unknown,
): Effect.Effect<void, ForumDecisionError> =>
  Stream.make(frame).pipe(
    Stream.pipeThroughChannel(Ndjson.encode()),
    Stream.run(handle.stdin),
    Effect.mapError((cause) => new ForumDecisionError({ reason: "protocol-error", cause })),
  );

const failPending = (
  pending: ReadonlyArray<Deferred.Deferred<unknown, ForumDecisionError>>,
  error: ForumDecisionError,
) => Effect.forEach(pending, (deferred) => Deferred.fail(deferred, error), { discard: true });

export const evaluateForumDecision = Effect.fn("ForumDecision.evaluate")(function* (
  input: ForumDecisionInput,
): Effect.fn.Return<
  ForumDecisionResult,
  ForumDecisionError,
  ServerSettingsService.ServerSettingsService | ChildProcessSpawner.ChildProcessSpawner
> {
  const anonymousInput = yield* validateAnonymousInput(input);
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const settings = yield* serverSettings.getSettings.pipe(
    Effect.mapError((cause) => new ForumDecisionError({ reason: "settings-unavailable", cause })),
  );
  const configured = Object.hasOwn(settings.mcpServers, GEMINI_DECISION_MCP_SERVER)
    ? settings.mcpServers[GEMINI_DECISION_MCP_SERVER]
    : undefined;
  if (configured === undefined) {
    return yield* new ForumDecisionError({ reason: "not-configured" });
  }
  if (!configured.enabled) {
    return yield* new ForumDecisionError({ reason: "disabled" });
  }
  if (configured.transport.type !== "stdio") {
    return yield* new ForumDecisionError({ reason: "unsupported-transport" });
  }
  const { command, args, env } = configured.transport;

  const rawResult = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        spawner
          .spawn(
            ChildProcess.make(command, args, {
              env: mcpServerVariableRecord(env),
              extendEnv: true,
              shell: false,
              stdin: { stream: "pipe", endOnDone: false },
              stdout: "pipe",
              stderr: "ignore",
              killSignal: "SIGTERM",
              forceKillAfter: Duration.seconds(2),
            }),
          )
          .pipe(
            Effect.mapError((cause) => new ForumDecisionError({ reason: "spawn-failed", cause })),
          ),
        (child) => child.kill().pipe(Effect.ignore),
      );

      const initDeferred = yield* Deferred.make<unknown, ForumDecisionError>();
      const callDeferred = yield* Deferred.make<unknown, ForumDecisionError>();
      const pending = [initDeferred, callDeferred] as const;

      const handleLine = (value: unknown): Effect.Effect<void, ForumDecisionError> => {
        if (!Predicate.isObject(value) || Array.isArray(value)) {
          return failPending(pending, new ForumDecisionError({ reason: "protocol-error" }));
        }
        const envelope = value as Record<string, unknown>;
        if (!Object.hasOwn(envelope, "id") || envelope.id === undefined || envelope.id === null) {
          return Effect.void;
        }
        const target =
          envelope.id === INITIALIZE_ID
            ? initDeferred
            : envelope.id === DECIDE_CALL_ID
              ? callDeferred
              : undefined;
        if (target === undefined) {
          return failPending(pending, new ForumDecisionError({ reason: "protocol-error" }));
        }
        if (envelope.error !== undefined) {
          return Deferred.fail(target, new ForumDecisionError({ reason: "protocol-error" })).pipe(
            Effect.asVoid,
          );
        }
        if (!Object.hasOwn(envelope, "result") || envelope.result === undefined) {
          return Deferred.fail(target, new ForumDecisionError({ reason: "protocol-error" })).pipe(
            Effect.asVoid,
          );
        }
        return Deferred.succeed(target, envelope.result).pipe(Effect.asVoid);
      };

      yield* handle.stdout.pipe(
        Stream.pipeThroughChannel(
          Ndjson.decode({ ignoreEmptyLines: true, maxLineBytes: MAX_RESPONSE_LINE_BYTES }),
        ),
        Stream.runForEach(handleLine),
        Effect.andThen(failPending(pending, new ForumDecisionError({ reason: "protocol-error" }))),
        Effect.catch((cause) =>
          failPending(pending, new ForumDecisionError({ reason: "protocol-error", cause })),
        ),
        Effect.forkScoped,
      );

      yield* writeFrame(handle, {
        jsonrpc: "2.0",
        id: INITIALIZE_ID,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "t3-forum-decision", version: "1.0.0" },
        },
      });
      const initResult = yield* Deferred.await(initDeferred);
      if (!Predicate.isObject(initResult) || Array.isArray(initResult)) {
        return yield* new ForumDecisionError({ reason: "protocol-error" });
      }

      yield* writeFrame(handle, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      yield* writeFrame(handle, {
        jsonrpc: "2.0",
        id: DECIDE_CALL_ID,
        method: "tools/call",
        params: {
          name: "decide",
          arguments: {
            input: anonymousInput,
            questions: DECISION_QUESTION,
          },
        },
      });
      return yield* Deferred.await(callDeferred);
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: FORUM_DECISION_TIMEOUT,
      orElse: () => Effect.fail(new ForumDecisionError({ reason: "timeout" })),
    }),
  );

  const toolResult = yield* decodeToolCallResult(rawResult).pipe(
    Effect.mapError((cause) => new ForumDecisionError({ reason: "invalid-response", cause })),
  );
  if (toolResult.isError === true) {
    return yield* new ForumDecisionError({ reason: "tool-error" });
  }
  const text = toolResult.content.find(
    (entry) => entry.type === "text" && typeof entry.text === "string",
  )?.text;
  if (text === undefined) {
    return yield* new ForumDecisionError({ reason: "invalid-response" });
  }
  const payload = yield* decodeDecidePayload(text).pipe(
    Effect.mapError((cause) => new ForumDecisionError({ reason: "invalid-response", cause })),
  );
  const answer = payload.answers.action;
  return {
    action: answer.choice,
    reason: formatDecisionReason(payload.model, answer.choice, answer, anonymousInput),
  };
});
