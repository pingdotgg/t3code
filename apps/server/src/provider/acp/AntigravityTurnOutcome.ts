// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  decodeAntigravityStepMetadataUsage,
  sumAntigravityUsageEntries,
  type AntigravityStepUsageEntry,
} from "../Drivers/antigravityUsageReader.ts";
import { antigravityIsCompactInput, antigravityPlannerStepReply } from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_USER_INPUT in the native trajectory.
const USER_INPUT_STEP_TYPE = 14;
// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_TYPE_CHECKPOINT: a compaction's summary.
const CHECKPOINT_STEP_TYPE = 23;
// CORTEX_STEP_STATUS_DONE.
const DONE_STEP_STATUS = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// Match AntigravityChildWork's per-step cap when decoding a whole step.
const MAX_STEP_PAYLOAD_BYTES = 1024 * 1024;
// A run_command step's metadata can pass 512 KiB. Beyond these caps the turn's usage stays unknown.
const MAX_STEP_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_TURN_METADATA_BYTES = 16 * 1024 * 1024;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
const KNOWN_GRPC_STATUS_PATTERN =
  "CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED";
// Antigravity 1.5 writes "STATUS (code NNN): message". A gateway can use the HTTP code as STATUS.
// A protobuf length byte before STATUS can be an ASCII letter (e.g. 0x4d 'M' before PERMISSION_DENIED),
// so match canonical gRPC codes and numeric HTTP statuses before falling back to generic uppercase.
const KNOWN_STATUS_ERROR = new RegExp(
  `(${KNOWN_GRPC_STATUS_PATTERN}|\\d{3}) \\(code (\\d{3})\\): (\\P{Cc}+)`,
  "u",
);
const STATUS_ERROR = /((?<![A-Z_])[A-Z_]+|\d{3}) \(code (\d{3})\): (\P{Cc}+)/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const decodeApiErrorEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Number,
        message: Schema.optionalKey(Schema.String),
        status: Schema.optionalKey(Schema.String),
        details: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      }),
    }),
  ),
);
const decodeVerificationError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeVerificationErrorInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optionalKey(Schema.Unknown) })),
    ),
  }),
);
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
const RATE_LIMIT_EXCEEDED = /\breason"?\s*:\s*"?RATE_LIMIT_EXCEEDED\b/;
const QUOTA_PERIOD_MESSAGE =
  /\b(?:individual quota reached|reached your (?:antigravity |current )?quota|quota (?:reached|exhausted))\b/iu;
const UNAUTHENTICATED_ERROR = /(?:\bHTTP\s+401\b|"code"\s*:\s*401\b|\bUNAUTHENTICATED\b)/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
// The harness refuses a history whose inline media outgrew its request budget, before any model
// call. The media sits in the native history, so every later prompt fails the same way.
const INLINE_MEDIA_BUDGET_EXCEEDED = /\bmediaresolve: request inline media budget exceeded\b/;
// Gemini rejects a saved empty, corrupted, or malformed media item with 400 INVALID_ARGUMENT and
// `reason: INVALID_MEDIA`. It sits in the native history, so every later prompt fails the same way.
const INVALID_MEDIA_MESSAGE =
  /^Unable to process input: the file or media data is empty, corrupted, or malformed\./;
const INVALID_MEDIA_GO_DETAILS =
  /Status: INVALID_ARGUMENT, Details: \[map\[[^\n]*\breason:INVALID_MEDIA\b/;
const decodeInvalidMediaError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(400),
        status: Schema.Literal("INVALID_ARGUMENT"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const isInvalidMediaErrorInfo = Schema.is(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    reason: Schema.Literal("INVALID_MEDIA"),
  }),
);
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
// Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status.
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end.
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/;
// With an API key, agy reports a dropped stream without the "stream reading error" prefix.
const STREAM_READING_EOF =
  /\b(?:stream reading error: (?:[^\n]{0,256}\b)?|generating and executing: )unexpected EOF(?![A-Za-z_])/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
  /** The error step, when the stream dropped before any answer. */
  readonly lostStreamAt: number | undefined;
  /** The previous prompt ended that way too, in a session that has answered before. */
  readonly repeatedStreamEof: boolean;
  readonly promptFinished: boolean;
  readonly blankReply: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        return hasSteps ? read(database) : undefined;
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

const isStreamEofStep = (type: unknown, payload: unknown) => {
  if (type !== ERROR_STEP_TYPE || !(payload instanceof Uint8Array)) return false;
  const text = new TextDecoder().decode(payload);
  // An HTTP error can quote the same words in its body.
  return (
    STREAM_READING_EOF.test(text) && API_ERROR.exec(text) === null && statusError(text) === null
  );
};

/**
 * A fresh session helps only if this one ever answered. A checkpoint shortened the history, so
 * this drop is not the same failure again.
 */
const freshSessionCanHelp = (database: NodeSqlite.DatabaseSync, turnStartIndex: number) =>
  database
    .prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM steps WHERE step_type = ? AND status = ?)
         AND NOT EXISTS (SELECT 1 FROM steps WHERE idx > ? AND step_type = ? AND status = ?)`,
    )
    .get(
      PLANNER_RESPONSE_STEP_TYPE,
      DONE_STEP_STATUS,
      turnStartIndex,
      CHECKPOINT_STEP_TYPE,
      DONE_STEP_STATUS,
    ) !== undefined;

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const lastStepAfter =
  (index: number, turnStartIndex: number, steered: boolean, previousLostStream: boolean) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const columns = new Set(
      database
        .prepare("SELECT name FROM pragma_table_info('steps')")
        .all()
        .flatMap((column) => (typeof column.name === "string" ? [column.name] : [])),
    );
    const hasStatus = columns.has("status");
    const hasFormat = columns.has("step_format");
    const row = database
      .prepare(
        `SELECT idx, step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           ${hasFormat ? "step_format" : "NULL"} AS format,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.type !== "number") return undefined;
    const status = typeof row.status === "number" ? row.status : null;
    // A DONE planner step with tool calls still expects tool execution, not turn completion.
    let plannerFinal = row.type === PLANNER_RESPONSE_STEP_TYPE && status === DONE_STEP_STATUS;
    // A steer's reply only counts once agy has read the steer.
    if (plannerFinal && steered) {
      plannerFinal =
        typeof row.idx === "number" &&
        database
          .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
          .get(index, row.idx, USER_INPUT_STEP_TYPE) !== undefined;
    }
    let blankReply = false;
    if (plannerFinal && hasFormat) {
      if (row.format !== 0 || typeof row.idx !== "number") {
        plannerFinal = false;
      } else {
        const full = database
          .prepare(
            "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
          )
          .get(row.idx, MAX_STEP_PAYLOAD_BYTES);
        const reply =
          full?.payload instanceof Uint8Array
            ? antigravityPlannerStepReply(full.payload)
            : undefined;
        plannerFinal = reply?.hasToolCalls === false;
        blankReply = plannerFinal && reply?.blank === true;
      }
    }
    // Only a bare /compact ends at its checkpoint; the model carries on after an automatic compaction.
    let compacted = false;
    if (
      row.type === CHECKPOINT_STEP_TYPE &&
      status === DONE_STEP_STATUS &&
      hasFormat &&
      typeof row.idx === "number"
    ) {
      const input = database
        .prepare(
          `SELECT step_payload AS payload FROM steps
           WHERE idx = ? AND idx > ? AND step_type = ? AND step_format = 0
             AND length(step_payload) <= ?`,
        )
        .get(row.idx - 1, index, USER_INPUT_STEP_TYPE, MAX_STEP_PAYLOAD_BYTES);
      compacted =
        input?.payload instanceof Uint8Array && antigravityIsCompactInput(input.payload) === true;
    }
    // A dropped stream leaves its planner step behind unfinished.
    const reachedModel =
      database
        .prepare(
          `SELECT 1 FROM steps WHERE idx > ? AND step_type = ?
           ${hasStatus ? `AND status = ${DONE_STEP_STATUS}` : ""} LIMIT 1`,
        )
        .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    const payload = row.payload instanceof Uint8Array ? row.payload : null;
    const lostStreamAt =
      hasStatus &&
      !reachedModel &&
      typeof row.idx === "number" &&
      isStreamEofStep(row.type, payload)
        ? row.idx
        : undefined;
    return {
      type: row.type,
      status,
      payload,
      reachedModel,
      lostStreamAt,
      repeatedStreamEof:
        lostStreamAt !== undefined &&
        previousLostStream &&
        freshSessionCanHelp(database, turnStartIndex),
      promptFinished: plannerFinal || compacted,
      blankReply,
    };
  };

function resetAtFrom(text: string, now: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) return undefined;
  const target = DateTime.make(DateTime.toEpochMillis(now) + delayMs);
  return Option.isSome(target) ? DateTime.formatIso(target.value) : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = KNOWN_STATUS_ERROR.exec(text) ?? STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function* errorJsonBodies(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json !== undefined) yield json;
  }
}

function verificationErrorInfo(text: string) {
  for (const json of errorJsonBodies(text)) {
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

function isInvalidMedia(text: string, httpStatus: string, message: string, status: string) {
  if (httpStatus !== "400" || status !== "INVALID_ARGUMENT") return false;
  if (INVALID_MEDIA_MESSAGE.test(message.trim()) || INVALID_MEDIA_GO_DETAILS.test(text))
    return true;
  for (const json of errorJsonBodies(text)) {
    const response = Option.getOrUndefined(decodeInvalidMediaError(json));
    if (response?.error.details.some(isInvalidMediaErrorInfo)) return true;
  }
  return false;
}

export interface AntigravityFailureContext {
  readonly httpStatus?: number;
  readonly reason?: "QUOTA_EXHAUSTED" | "RATE_LIMIT_EXCEEDED";
}

const failureContexts = new WeakMap<OrchestrationV2ProviderFailure, AntigravityFailureContext>();

function withFailureContext(
  failure: OrchestrationV2ProviderFailure,
  context: AntigravityFailureContext,
): OrchestrationV2ProviderFailure {
  if (context.httpStatus !== undefined || context.reason !== undefined) {
    failureContexts.set(failure, context);
  }
  return failure;
}

export function antigravityFailureContext(
  failure: OrchestrationV2ProviderFailure,
): AntigravityFailureContext | undefined {
  return failureContexts.get(failure);
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
  sessionStuck = false,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
      readonly rateLimited?: true;
    }
  | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  const explicitRateLimit = RATE_LIMIT_EXCEEDED.test(text);
  if (explicitRateLimit && apiError === null) {
    return {
      failure: withFailureContext(
        makeProviderFailure({
          class: "provider_error",
          message: "Antigravity rate limit reached. Try again shortly.",
          code: "RATE_LIMIT_EXCEEDED",
          retryable: true,
          resetAt: resetAtFrom(text, now) ?? null,
        }),
        { httpStatus: 429, reason: "RATE_LIMIT_EXCEEDED" },
      ),
      threadDisposition: "reusable",
      rateLimited: true,
    } as const;
  }
  if (!explicitRateLimit && (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text))) {
    return reusable(
      withFailureContext(
        makeProviderFailure({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
          retryable: true,
          resetAt: resetAtFrom(text, now) ?? null,
        }),
        {
          ...(apiError === null ? {} : { httpStatus: Number(apiError[1]) }),
          reason: "QUOTA_EXHAUSTED",
        },
      ),
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  if (INLINE_MEDIA_BUDGET_EXCEEDED.test(text)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation holds more images, audio or video than it can send to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INLINE_MEDIA_BUDGET_EXCEEDED",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return reusable(
      withFailureContext(
        makeProviderFailure({
          class: "permission_error",
          message: "Verify your Google account, then retry this turn.",
          code: "VALIDATION_REQUIRED",
          retryable: false,
          verificationUrl: verification.metadata?.validation_url,
        }),
        { httpStatus: 403 },
      ),
    );
  }
  if (
    apiError === null
      ? UNAUTHENTICATED_ERROR.test(text)
      : apiError[1] === "401" || apiError[3] === "UNAUTHENTICATED"
  ) {
    return reusable(
      withFailureContext(
        makeProviderFailure({
          class: "permission_error",
          message:
            "Antigravity rejected your credentials. Sign in again or check your credentials in Settings, then retry this turn.",
          code: "UNAUTHENTICATED",
          retryable: false,
        }),
        { httpStatus: 401 },
      ),
    );
  }
  if (apiError === null) {
    if (sessionStuck) {
      return {
        failure: makeProviderFailure({
          class: "transport_error",
          message:
            "Antigravity lost its connection to the server again before it could answer. The next message starts a fresh Antigravity session with this thread's context.",
          code: "NETWORK_ERROR",
          retryable: true,
        }),
        threadDisposition: "broken",
      };
    }
    const streamIdleTimeout = STREAM_IDLE_TIMEOUT.test(text);
    if (streamIdleTimeout || NETWORK_ISSUE_BANNER.test(text) || TRANSPORT_ERROR_LINE.test(text)) {
      const failure = makeProviderFailure({
        class: "transport_error",
        message: streamIdleTimeout
          ? "Antigravity timed out waiting for a response from the server. Retry this turn."
          : "There was a network issue connecting to Antigravity. Retry this turn.",
        code: streamIdleTimeout ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
        retryable: true,
      });
      return step?.reachedModel === true
        ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
        : reusable(failure);
    }
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const [, httpStatus, message, status] = apiError;
  if (isInvalidMedia(text, httpStatus!, message!, status!)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation contains empty or corrupted media and can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_MEDIA",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const trimmedMessage = message!.trim();
  const limitReason = !rateLimited
    ? undefined
    : RATE_LIMIT_EXCEEDED.test(text)
      ? "RATE_LIMIT_EXCEEDED"
      : QUOTA_PERIOD_MESSAGE.test(trimmedMessage)
        ? "QUOTA_EXHAUSTED"
        : undefined;
  const failure = withFailureContext(
    makeProviderFailure({
      class: rateLimited ? "usage_limit" : "provider_error",
      message: trimmedMessage,
      code: status ?? null,
      retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
      resetAt: resetAtFrom(text, now) ?? null,
    }),
    {
      httpStatus: Number(httpStatus),
      ...(limitReason === undefined ? {} : { reason: limitReason }),
    },
  );
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

const DISABLED_ACCOUNT_BANNER = /^⚠\uFE0F?\s+This service has been disabled in this account\b/imu;
const VERIFICATION_REQUIRED_BANNER = /^⚠\uFE0F?\s+Verification Required\b/imu;
const USAGE_LIMIT_BANNER = /^⚠\uFE0F?\s+Usage Limit Reached\b/imu;
const AGENT_ERROR_BANNER = /^⚠\uFE0F?\s+/u;
const AGENT_ERROR_PREFIX = new RegExp(
  `^(?:agent executor error:|generating and executing:|API error \\(attempt \\d+\\):|Error \\d{3}, Message:|(?:${KNOWN_GRPC_STATUS_PATTERN}|\\d{3}) \\(code \\d{3}\\):|request failed: stream idle timeout\\b|There was a network issue connecting to the server, please try again\\.)`,
  "u",
);

/** Parses an upstream failure agy streamed as message text when the session log cannot be read. */
export function antigravityStreamedFailure(
  text: string,
  now?: DateTime.Utc,
): OrchestrationV2ProviderFailure | undefined {
  const sample = text.trim().slice(0, MAX_ERROR_PAYLOAD_BYTES);
  if (sample.length === 0) return undefined;
  const hasErrorBanner = AGENT_ERROR_BANNER.test(sample);
  const body = hasErrorBanner ? sample.replace(AGENT_ERROR_BANNER, "") : sample;
  const envelopeJson = body.startsWith("{") ? balancedJsonObject(body, 0) : undefined;
  const envelope =
    envelopeJson === undefined
      ? undefined
      : Option.getOrUndefined(decodeApiErrorEnvelope(envelopeJson));
  if (envelope !== undefined) {
    const verification =
      envelopeJson === undefined ? undefined : verificationErrorInfo(envelopeJson);
    if (verification !== undefined) {
      return withFailureContext(
        makeProviderFailure({
          class: "permission_error",
          message: "Verify your Google account, then retry this turn.",
          code: "VALIDATION_REQUIRED",
          retryable: false,
          verificationUrl: verification.metadata?.validation_url,
        }),
        { httpStatus: 403 },
      );
    }
    const httpStatus = envelope.error.code;
    const status = envelope.error.status ?? null;
    if (httpStatus === 401 || status === "UNAUTHENTICATED") {
      return withFailureContext(
        makeProviderFailure({
          class: "permission_error",
          message:
            "Antigravity rejected your credentials. Sign in again or check your credentials in Settings, then retry this turn.",
          code: "UNAUTHENTICATED",
          retryable: false,
        }),
        { httpStatus: 401 },
      );
    }
    const detailsText =
      envelope.error.details === undefined ? "" : JSON.stringify(envelope.error.details);
    const message =
      envelope.error.message?.trim() || "Antigravity stopped this turn because of an error.";
    const rateLimited = httpStatus === 429 || status === "RESOURCE_EXHAUSTED";
    const explicitRateLimit = RATE_LIMIT_EXCEEDED.test(detailsText);
    const limitReason = !rateLimited
      ? undefined
      : explicitRateLimit
        ? "RATE_LIMIT_EXCEEDED"
        : QUOTA_EXHAUSTED.test(detailsText) || QUOTA_PERIOD_MESSAGE.test(message)
          ? "QUOTA_EXHAUSTED"
          : undefined;
    return withFailureContext(
      makeProviderFailure({
        class: rateLimited
          ? "usage_limit"
          : httpStatus === 403
            ? "permission_error"
            : "provider_error",
        message:
          limitReason === "QUOTA_EXHAUSTED"
            ? "You have reached your Antigravity quota for this period."
            : message,
        code: status,
        retryable: rateLimited || httpStatus >= 500,
        resetAt: resetAtFrom(detailsText, now) ?? resetAtFrom(message, now) ?? null,
      }),
      {
        httpStatus,
        ...(limitReason === undefined ? {} : { reason: limitReason }),
      },
    );
  }
  if (AGENT_ERROR_PREFIX.test(body)) {
    return turnFailure(
      "end_turn",
      {
        type: ERROR_STEP_TYPE,
        status: DONE_STEP_STATUS,
        payload: new TextEncoder().encode(body),
        reachedModel: false,
        lostStreamAt: undefined,
        repeatedStreamEof: false,
        promptFinished: false,
        blankReply: false,
      },
      now,
    )?.failure;
  }
  if (DISABLED_ACCOUNT_BANNER.test(sample)) {
    return withFailureContext(
      makeProviderFailure({
        class: "permission_error",
        message: "This service has been disabled in this account.",
        code: "PERMISSION_DENIED",
        retryable: false,
      }),
      { httpStatus: 403 },
    );
  }
  if (VERIFICATION_REQUIRED_BANNER.test(sample)) {
    return withFailureContext(
      makeProviderFailure({
        class: "permission_error",
        message: "Verify your Google account, then retry this turn.",
        code: "VALIDATION_REQUIRED",
        retryable: false,
      }),
      { httpStatus: 403 },
    );
  }
  if (USAGE_LIMIT_BANNER.test(sample)) {
    if (RATE_LIMIT_EXCEEDED.test(sample)) {
      return withFailureContext(
        makeProviderFailure({
          class: "provider_error",
          message: "Antigravity rate limit reached. Try again shortly.",
          code: "RATE_LIMIT_EXCEEDED",
          retryable: true,
          resetAt: resetAtFrom(sample, now) ?? null,
        }),
        { httpStatus: 429, reason: "RATE_LIMIT_EXCEEDED" },
      );
    }
    return withFailureContext(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(sample, now) ?? null,
      }),
      { httpStatus: 429, reason: "QUOTA_EXHAUSTED" },
    );
  }
  return undefined;
}

// agy retries an empty answer itself, but takes one of only whitespace as final.
const BLANK_REPLY = {
  failure: makeProviderFailure({
    class: "provider_error",
    message: "Antigravity ended this turn without an answer. Retry this turn.",
    code: "EMPTY_RESPONSE",
    retryable: true,
  }),
  threadDisposition: "reusable",
  blankReply: true,
  // A bare "continue" can start new work instead of giving the missing answer.
  resumeWith:
    "Your last reply was blank. Reply with your answer now, or carry on if the work is not finished.",
} as const;

const conversationSegments = ["antigravity-acp", "conversations"];

type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: {
    readonly retired?: boolean;
    readonly hasBackgroundWork?: Effect.Effect<boolean>;
  },
) => Effect.Effect<ReturnType<typeof turnFailure> | typeof BLANK_REPLY | "completed">;

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly startIndex: number;
  /** Planner steps up to `startIndex` whose usage an earlier read found missing. */
  readonly unfinished?: readonly number[];
}

// Where each check's prompt started, so a prompt-steer or a usage read can cover the whole turn.
// A usage read adds the token for where it ended.
const promptBaselines = new WeakMap<object, PromptBaseline>();

// The error step of each session log whose latest prompt lost its stream before an answer, so
// the next prompt knows without reading the log. Losing an entry costs one more failed prompt.
const lostStreams = new Map<string, number>();
const MAX_LOST_STREAMS = 256;

/** The same file as before the prompt, or one this prompt created, still unlinked. */
const sameSessionLog = Effect.fnUntraced(function* ({
  root,
  sessionId,
  identity,
}: Pick<PromptBaseline, "root" | "sessionId" | "identity">) {
  const after = yield* Effect.tryPromise({
    try: () => antigravityManagedPath(root, [...conversationSegments, `${sessionId}.db`], "file"),
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  return after !== undefined &&
    (identity === undefined || (after.info.dev === identity.dev && after.info.ino === identity.ino))
    ? after
    : undefined;
});

// The adapter's Gemini mapping adds cache reads to `inputTokens` itself.
const toAcpUsage = (totals: UsageTokenTotals): EffectAcpSchema.Usage => {
  const inputTokens = totals.uncachedInputTokens + totals.cacheCreationTokens;
  return {
    inputTokens,
    cachedReadTokens: totals.cachedInputTokens,
    cachedWriteTokens: totals.cacheCreationTokens,
    outputTokens: totals.outputTokens,
    thoughtTokens: totals.reasoningTokens,
    totalTokens: inputTokens + totals.cachedInputTokens + totals.outputTokens,
  };
};

/** Throws on a row it cannot read, so a truncated total never passes for the turn's usage. */
function stepUsageAfter(
  database: NodeSqlite.DatabaseSync,
  { startIndex, unfinished = [] }: PromptBaseline,
) {
  const stillUnfinished: number[] = [];
  const entries: AntigravityStepUsageEntry[] = [];
  let endIndex = startIndex;
  let scannedBytes = 0;
  let partial = false;
  const rows = database
    .prepare(
      `SELECT idx, step_type AS type, metadata IS NULL AS missing,
         CASE WHEN length(metadata) <= ? THEN metadata END AS metadata
       FROM steps WHERE idx IN (
         SELECT value FROM json_each(?) UNION ALL SELECT idx FROM steps WHERE idx > ?
       ) ORDER BY idx`,
    )
    .iterate(MAX_STEP_METADATA_BYTES, JSON.stringify(unfinished), startIndex);
  for (const row of rows) {
    if (typeof row.idx !== "number") throw new Error("Unexpected Antigravity step index");
    let used: readonly AntigravityStepUsageEntry[] = [];
    if (row.missing === 0) {
      if (!(row.metadata instanceof Uint8Array)) {
        throw new Error("Unreadable Antigravity step metadata");
      }
      scannedBytes += row.metadata.byteLength;
      if (scannedBytes > MAX_TURN_METADATA_BYTES) {
        throw new Error("Antigravity turn metadata is too large");
      }
      used = decodeAntigravityStepMetadataUsage(row.metadata);
    }
    // A model step without usage has not finished recording.
    if (row.type === PLANNER_RESPONSE_STEP_TYPE && used.length === 0) {
      stillUnfinished.push(row.idx);
      // An earlier turn's missing step does not make this read's own usage partial.
      if (row.idx > startIndex) partial = true;
    }
    endIndex = Math.max(endIndex, row.idx);
    entries.push(...used);
  }
  const totals = sumAntigravityUsageEntries(entries);
  return totals === undefined
    ? undefined
    : { endIndex, unfinished: stillUnfinished, usage: toAcpUsage(totals), partial };
}

/** Sums the usage agy logged since `start`: a prompt's outcome check, or the `end` of an earlier read. */
export const readAntigravityTurnUsage = Effect.fn("AntigravityTurnOutcome.readTurnUsage")(
  function* (start: object) {
    const baseline = promptBaselines.get(start);
    if (baseline === undefined) return undefined;
    const log = yield* sameSessionLog(baseline);
    if (log === undefined) return undefined;
    const read = yield* readSteps(log.path, (database) => stepUsageAfter(database, baseline)).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not read the Antigravity turn's usage.", { cause: error }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    if (read === undefined) return undefined;
    const end = {};
    promptBaselines.set(end, {
      ...baseline,
      identity: log.info,
      startIndex: read.endIndex,
      unfinished: read.unfinished,
    });
    return { usage: read.usage, partial: read.partial, end };
  },
);

/**
 * agy logs a steer as user input only when it takes it, which can be long after the prompt was
 * sent, and the model has read it once a later planner step is done.
 */
export function antigravitySteerWasRead(check: PromptOutcomeCheck, text: string) {
  const baseline = promptBaselines.get(check);
  if (baseline === undefined) return undefined;
  return sameSessionLog(baseline).pipe(
    Effect.flatMap((log) =>
      log === undefined
        ? Effect.succeed(false)
        : readSteps(
            log.path,
            (database) =>
              database
                .prepare(
                  `SELECT 1 FROM steps AS input JOIN steps AS reply ON reply.idx > input.idx
                   WHERE input.idx > ? AND input.step_type = ? AND instr(input.step_payload, ?) > 0
                     AND reply.step_type = ? AND reply.status = ? LIMIT 1`,
                )
                .get(
                  baseline.startIndex,
                  USER_INPUT_STEP_TYPE,
                  new TextEncoder().encode(text),
                  PLANNER_RESPONSE_STEP_TYPE,
                  DONE_STEP_STATUS,
                ) !== undefined,
          ),
    ),
    Effect.map((read) => read === true),
    Effect.orElseSucceed(() => false),
    Effect.withSpan("AntigravityTurnOutcome.steerWasRead"),
  );
}

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  turnStart?: PromptOutcomeCheck,
) {
  const typedOnly: PromptOutcomeCheck = (result) =>
    DateTime.now.pipe(Effect.map((now) => turnFailure(result.stopReason, undefined, now)));
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...segments)).then(
          () => true,
          () => false,
        );
        return present ? undefined : { root, identity: undefined, startIndex: -1 };
      }
      return { root, identity: database.info, startIndex: undefined };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  const startIndex =
    before.startIndex ??
    (yield* readSteps(NodePath.join(before.root, ...segments), lastStepIndex).pipe(
      Effect.map((index) => index ?? -1),
      Effect.orElseSucceed(() => undefined),
    ));
  if (startIndex === undefined) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return typedOnly;
  }
  // A turn baseline from an earlier copy of this session's log has no bearing on this one.
  const turnBaseline = turnStart === undefined ? undefined : promptBaselines.get(turnStart);
  const turnStartIndex =
    turnBaseline !== undefined &&
    turnBaseline.root === before.root &&
    turnBaseline.sessionId === sessionId &&
    turnBaseline.startIndex <= startIndex &&
    (turnBaseline.identity === undefined ||
      (before.identity !== undefined &&
        turnBaseline.identity.dev === before.identity.dev &&
        turnBaseline.identity.ino === before.identity.ino))
      ? turnBaseline.startIndex
      : startIndex;
  const logPath = NodePath.join(before.root, ...segments);
  const previousLostStream = lostStreams.get(logPath) === turnStartIndex;
  if (!previousLostStream) lostStreams.delete(logPath);
  const check: PromptOutcomeCheck = Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: Parameters<PromptOutcomeCheck>[1],
  ) {
    const file = (yield* sameSessionLog({ ...before, sessionId }))?.path;
    const step =
      file !== undefined
        ? yield* readSteps(
            file,
            lastStepAfter(startIndex, turnStartIndex, turnStart !== undefined, previousLostStream),
          ).pipe(
            Effect.tapError(() =>
              Effect.logWarning("Could not read the Antigravity session log after the prompt."),
            ),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    // A retired prompt's check runs long after the error, so a relative delay has no anchor.
    const retired = options?.retired === true;
    const now = retired ? undefined : yield* DateTime.now;
    if (step?.lostStreamAt !== undefined) {
      const oldest = lostStreams.keys().next().value;
      if (oldest !== undefined && lostStreams.size >= MAX_LOST_STREAMS) lostStreams.delete(oldest);
      lostStreams.set(logPath, step.lostStreamAt);
    }
    // A fresh session ends the work this one still runs, so it waits for a later failure.
    const sessionStuck =
      step?.repeatedStreamEof === true &&
      !(options?.hasBackgroundWork !== undefined && (yield* options.hasBackgroundWork));
    const failure = turnFailure(result.stopReason, step, now, sessionStuck);
    if (failure !== undefined) return failure;
    if (step?.blankReply === true && result.stopReason === "end_turn") return BLANK_REPLY;
    // The prompt finished but session/prompt never answered.
    return retired && step?.promptFinished === true ? ("completed" as const) : undefined;
  });
  promptBaselines.set(check, {
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
  });
  return check;
});
