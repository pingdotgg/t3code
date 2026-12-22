// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityPlannerStepHasToolCalls } from "./AntigravityChildWork.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_USER_INPUT in the native trajectory.
const USER_INPUT_STEP_TYPE = 14;
// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_STATUS_DONE.
const DONE_STEP_STATUS = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// Match AntigravityChildWork's per-step cap when inspecting a planner response for tool calls.
const MAX_PLANNER_PAYLOAD_BYTES = 1024 * 1024;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
// Go harness transport/stream errors when no HTTP status code was returned.
const HARNESS_API_ERROR = /API error(?: \(attempt \d+\))?: \P{Cc}+/u;
// Concrete transport failures, absent from ordinary stack traces, so they hold even without a
// decoded harness message.
const TRANSIENT_TRANSPORT_ERROR =
  /\b(?:connection reset by peer|broken pipe|stream reading error|stream idle timeout|context deadline exceeded|i\/o timeout|TLS handshake timeout|Client\.Timeout|connection refused|no such host|temporary failure in name resolution|network is unreachable|use of closed network connection|client connection lost|server sent GOAWAY)\b/i;
// Go's HTTP/2 layer renders a stream failure as "http2: stream error: stream ID 1; INTERNAL_ERROR",
// where the trailing colon is not a word boundary.
const TRANSIENT_STREAM_ERROR = /\bstream error\s*:/i;
// Match "unexpected EOF" or a transport's ": EOF" case-sensitively for EOF, so a lowercase "eof"
// in an arbitrary message such as "syntax error before eof" is not a transport failure.
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end.
const TRANSIENT_EOF = /\bunexpected EOF(?![A-Za-z_])|:\s*EOF(?![A-Za-z_])/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
// Loose harness renderings of a network outage; trusted only in the harness's own message.
const TRANSIENT_HARNESS_WORD =
  /\b(?:bad gateway|service unavailable|gateway timeout|overloaded)\b/i;
const isTransientTransport = (text: string, concreteOnly: boolean) =>
  TRANSIENT_TRANSPORT_ERROR.test(text) ||
  TRANSIENT_STREAM_ERROR.test(text) ||
  TRANSIENT_EOF.test(text) ||
  NETWORK_ISSUE_BANNER.test(text) ||
  (!concreteOnly && TRANSIENT_HARNESS_WORD.test(text));
const ERROR_STEP_ROOT_FIELDS = new Set([24]);
const ERROR_STEP_BODY_FIELDS = new Set([3]);
const ERROR_STEP_DETAIL_FIELDS = new Set([2]);
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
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
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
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
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
  readonly plannerFinal: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<
  AntigravitySessionLogError,
  { readonly brand: unique symbol }
>()("AntigravitySessionLogError", { cause: Schema.Defect() }) {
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

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const lastStepAfter =
  (index: number, turnStartIndex: number, steered: boolean) =>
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
    if (plannerFinal && hasFormat) {
      if (row.format !== 0 || typeof row.idx !== "number") {
        plannerFinal = false;
      } else {
        const full = database
          .prepare(
            "SELECT step_payload AS payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
          )
          .get(row.idx, MAX_PLANNER_PAYLOAD_BYTES);
        plannerFinal =
          full?.payload instanceof Uint8Array &&
          antigravityPlannerStepHasToolCalls(full.payload) === false;
      }
    }
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      type: row.type,
      status,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
      plannerFinal,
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
  return delayMs > 0 ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs })) : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function protobufErrorMessage(payload: Uint8Array | null): string | undefined {
  if (payload === null) return undefined;
  // The payload is truncated at MAX_ERROR_PAYLOAD_BYTES, so a large Go stack trace after the
  // message leaves the containers short; keep their truncated bytes and read the leaf strictly.
  const body = protobufFields(payload, ERROR_STEP_ROOT_FIELDS, true).get(24);
  if (!(body instanceof Uint8Array)) return undefined;
  const detail = protobufFields(body, ERROR_STEP_BODY_FIELDS, true).get(3);
  if (!(detail instanceof Uint8Array)) return undefined;
  const message = protobufFields(detail, ERROR_STEP_DETAIL_FIELDS).get(2);
  if (!(message instanceof Uint8Array)) return undefined;
  const text = new TextDecoder().decode(message).trim();
  return text.length > 0 ? text : undefined;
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

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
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
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(text, now) ?? null,
      }),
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
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message: "Verify your Google account, then retry this turn.",
        code: "VALIDATION_REQUIRED",
        retryable: false,
        verificationUrl: verification.metadata?.validation_url,
      }),
    );
  }
  if (apiError === null) {
    const harnessMessage =
      protobufErrorMessage(step?.payload ?? null) ?? HARNESS_API_ERROR.exec(text)?.[0].trim();
    // Without the harness's own message, only concrete transport patterns may match the raw
    // payload; loose words could appear in an ordinary stack trace.
    if (isTransientTransport(harnessMessage ?? text, harnessMessage === undefined)) {
      return {
        failure: makeProviderFailure({
          class: "transport_error",
          message: harnessMessage ?? "Antigravity stopped this turn because of a network error.",
          retryable: true,
        }),
        threadDisposition: "reusable",
        resumeWith: "continue",
      };
    }
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: harnessMessage ?? "Antigravity stopped this turn because of an error.",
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
  const serverError = Number(httpStatus) >= 500;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: status ?? null,
    retryable: rateLimited || transientNotFound || serverError,
    resetAt: resetAtFrom(text, now) ?? null,
  });
  return transientNotFound || serverError
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

const conversationSegments = ["antigravity-acp", "conversations"];

type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: { readonly retired?: boolean },
) => Effect.Effect<ReturnType<typeof turnFailure> | "completed">;

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly startIndex: number;
}

// Where each check's prompt started, so a prompt-steer can read the whole turn.
const promptBaselines = new WeakMap<PromptOutcomeCheck, PromptBaseline>();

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
  const check: PromptOutcomeCheck = Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: { readonly retired?: boolean },
  ) {
    // The same file as before the prompt, or one this prompt created, still unlinked.
    const after = yield* Effect.tryPromise({
      try: () => antigravityManagedPath(before.root, segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const sameFile =
      after !== undefined &&
      (before.identity === undefined ||
        (after.info.dev === before.identity.dev && after.info.ino === before.identity.ino));
    const step = sameFile
      ? yield* readSteps(
          after.path,
          lastStepAfter(startIndex, turnStartIndex, turnStart !== undefined),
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
    const failure = turnFailure(result.stopReason, step, now);
    // The reply finished but session/prompt never answered.
    const finished = retired && failure === undefined && step?.plannerFinal === true;
    return finished ? ("completed" as const) : failure;
  });
  promptBaselines.set(check, {
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
  });
  return check;
});

function protobufFields(
  bytes: Uint8Array,
  wanted: ReadonlySet<number>,
  allowTruncated = false,
): Map<number, number | Uint8Array> {
  const result = new Map<number, number | Uint8Array>();
  let offset = 0;
  const varint = () => {
    const first = bytes[offset++];
    if (first === undefined) return undefined;
    if (first < 128) return first;
    let value = BigInt(first & 127);
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) return undefined;
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
      }
    }
    return undefined;
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (tag === undefined) return result;
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) return result;
    if (wire === 0) {
      const value = varint();
      if (value === undefined) return result;
      if (wanted.has(number) && !result.has(number)) result.set(number, value);
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (length === undefined) return result;
      if (length > bytes.length - offset) {
        // A container cut off by MAX_ERROR_PAYLOAD_BYTES still holds the fields before the cut.
        if (allowTruncated && wire === 2 && wanted.has(number) && !result.has(number)) {
          result.set(number, bytes.subarray(offset));
        }
        return result;
      }
      if (wire === 2 && wanted.has(number) && !result.has(number)) {
        result.set(number, bytes.subarray(offset, offset + length));
      }
      offset += length;
    } else {
      return result;
    }
  }
  return result;
}

const GEN_ROOT_FIELDS = new Set([1]);
const GEN_DATA_FIELDS = new Set([4]);
const GEN_USAGE_FIELDS = new Set([3, 9, 10]);

/** Primary output tokens (including thinking) from one `gen_metadata.data` protobuf row. */
function genMetadataOutputTokens(bytes: Uint8Array): number {
  const root = protobufFields(bytes, GEN_ROOT_FIELDS).get(1);
  if (!(root instanceof Uint8Array)) return 0;
  const usageBytes = protobufFields(root, GEN_DATA_FIELDS).get(4);
  if (!(usageBytes instanceof Uint8Array)) return 0;
  const usage = protobufFields(usageBytes, GEN_USAGE_FIELDS);
  const output = typeof usage.get(3) === "number" ? (usage.get(3) as number) : 0;
  const thinking = typeof usage.get(9) === "number" ? (usage.get(9) as number) : 0;
  const text = typeof usage.get(10) === "number" ? (usage.get(10) as number) : 0;
  return Math.max(output, thinking + text);
}

const openGenMetadataDatabase = (file: string) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, {
        readOnly: true,
        allowExtension: false,
      });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        return database;
      } catch (cause) {
        try {
          database.close();
        } catch {}
        throw cause;
      }
    },
    catch: sessionLogError,
  });

const withGenMetadataDatabase = <A>(
  file: string,
  use: (database: NodeSqlite.DatabaseSync) => Effect.Effect<A, AntigravitySessionLogError>,
) =>
  Effect.acquireUseRelease(
    openGenMetadataDatabase(file),
    (database) =>
      Effect.try({
        try: () =>
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'")
            .get() !== undefined,
        catch: sessionLogError,
      }).pipe(Effect.flatMap((hasTable) => (hasTable ? use(database) : Effect.undefined))),
    (database) =>
      Effect.sync(() => {
        try {
          database.close();
        } catch {}
      }),
  );

/**
 * Tracks cumulative output tokens written to Antigravity's local `gen_metadata` table during a
 * running turn. ACP `usage_update` notifications omit output counts until `session/prompt` ends.
 */
export const watchAntigravityRunningOutputTokens = Effect.fn(
  "AntigravityTurnOutcome.watchRunningOutputTokens",
)(function* (profileDirectory: string, sessionId: string) {
  const empty: Effect.Effect<number | undefined> = Effect.undefined;
  if (!NATIVE_SESSION_ID.test(sessionId)) return empty;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...conversationSegments)).then(
          () => true,
          () => false,
        );
        return present ? undefined : { root, identity: undefined, startIndex: -1 };
      }
      const database = await antigravityManagedPath(root, segments, "file");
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
  if (before === undefined) return empty;
  const initialIndex =
    before.startIndex ??
    (yield* withGenMetadataDatabase(NodePath.join(before.root, ...segments), (database) =>
      Effect.try({
        try: () => {
          const index = database.prepare("SELECT max(idx) AS idx FROM gen_metadata").get()?.idx;
          return typeof index === "number" ? index : -1;
        },
        catch: sessionLogError,
      }),
    ).pipe(
      Effect.map((index) => index ?? -1),
      Effect.orElseSucceed(() => undefined),
    ));
  if (initialIndex === undefined) return empty;

  const readLock = yield* Semaphore.make(1);
  let fileIdentity = before.identity;
  let lastIndex = initialIndex;
  let accumulatedOutputTokens = 0;

  return readLock
    .withPermit(
      Effect.gen(function* () {
        const after = yield* Effect.tryPromise({
          try: () => antigravityManagedPath(before.root, segments, "file"),
          catch: sessionLogError,
        }).pipe(Effect.orElseSucceed(() => undefined));
        const sameFile =
          after !== undefined &&
          (fileIdentity === undefined ||
            (after.info.dev === fileIdentity.dev && after.info.ino === fileIdentity.ino));
        if (!sameFile) return accumulatedOutputTokens > 0 ? accumulatedOutputTokens : undefined;
        fileIdentity ??= after.info;
        // Page one row at a time (`idx` is `INTEGER PRIMARY KEY`, aliasing rowid) so multi-MB blobs do not stall the thread.
        const delta = yield* withGenMetadataDatabase(after.path, (database) =>
          Effect.gen(function* () {
            const statement = yield* Effect.try({
              try: () =>
                database.prepare(
                  "SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC LIMIT 1",
                ),
              catch: sessionLogError,
            });
            let nextIndex = lastIndex;
            let added = 0;
            while (true) {
              const row = yield* Effect.try({
                try: () => statement.get(nextIndex),
                catch: sessionLogError,
              });
              if (row === undefined || typeof row["idx"] !== "number") break;
              nextIndex = row["idx"];
              if (row["data"] instanceof Uint8Array) {
                added += genMetadataOutputTokens(row["data"]);
              }
              yield* Effect.yieldNow;
            }
            return { nextIndex, added };
          }),
        ).pipe(Effect.orElseSucceed(() => undefined));
        if (delta !== undefined) {
          lastIndex = delta.nextIndex;
          accumulatedOutputTokens += delta.added;
        }
        return accumulatedOutputTokens > 0 ? accumulatedOutputTokens : undefined;
      }),
    )
    .pipe(
      Effect.withSpan("AntigravityTurnOutcome.readRunningOutputTokens", {
        attributes: routineSpan,
      }),
    );
});
