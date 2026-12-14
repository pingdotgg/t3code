// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the native session log.
import * as NodeSqlite from "node:sqlite";

import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { antigravityQuotaMeter } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  antigravityStepCreatedAtMs,
  classifyAntigravityScheduleStep,
  INVOKE_SUBAGENT_STEP_TYPE,
  listActiveDetachedAntigravityChildren,
  MAX_STEP_BYTES,
  PLANNER_TOOL_CALLS,
  protoFields,
  STEP_PLANNER_RESPONSE,
} from "./AntigravityChildWork.ts";
import { antigravityManagedPathState, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";
import {
  type AntigravityScheduleClassification,
  type AntigravityScheduleDrift,
  UNPARSED_SCHEDULE_GRACE_MS,
} from "./AntigravitySchedule.ts";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_STATUS_DONE and _ERROR: a step that leaves no work running.
const STEP_STATUS_DONE = 3;
const STEP_STATUS_ERROR = 7;
// The harness error text leads the payload; a Go stack trace follows it. An error step too large
// to decode is read for its text only.
const ERROR_TEXT_SLICE_BYTES = 64 * 1024;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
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
// The agent's local proxy loses Google mid-reply (it waits 300s for the next bytes) and writes
// its own status line into the open stream.
const BROKEN_STREAM = /invalid stream chunk: HTTP\/1\.[01] (\d{3})\b/;
// The harness's own error line, ahead of the next protobuf field or the stack trace.
const HARNESS_ERROR_LINE = /agent executor error: ([^\u0000-\u001f\ufffd]+)/;
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const QUOTA_MODEL = /\bmetadata"?\s*:\s*(?:map\[|\{)[^\]}]*?\bmodel"?\s*:\s*"?([^\s\]",}]+)/;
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

interface ErrorStep {
  readonly payload: Uint8Array;
  readonly createdAtMs: number | undefined;
  readonly reachedModel: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect(), busy: Schema.Boolean },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

// SQLite's primary result codes; an extended code keeps its primary code in the low byte.
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const isBusy = (cause: unknown) => {
  const code = Predicate.isObject(cause) ? cause.errcode : undefined;
  return typeof code === "number" && [SQLITE_BUSY, SQLITE_LOCKED].includes(code & 0xff);
};

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

/** One read that never waits on the agent's write lock; `undefined` before the log has steps. */
const queryOnce = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 0");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        if (!hasSteps) return { value: undefined, lastIndex: -1 };
        return { value: read(database), lastIndex: lastStepIndex(database) };
      } finally {
        database.close();
      }
    },
    catch: (cause) => new AntigravitySessionLogError({ cause, busy: isBusy(cause) }),
  });

/**
 * The latest error step the prompt added that no finished reply followed, read whole up to the
 * step bound so its creation time decodes, else a slice for its text.
 */
const latestErrorStepAfter =
  (index: number) =>
  (database: NodeSqlite.DatabaseSync): ErrorStep | undefined => {
    const row = database
      .prepare(
        `SELECT idx, CASE WHEN length(step_payload) <= ? THEN step_payload
                     ELSE substr(step_payload, 1, ?) END AS payload,
                length(step_payload) <= ? AS whole
         FROM steps AS error
         WHERE idx > ? AND step_type = ? AND NOT EXISTS (
           SELECT 1 FROM steps AS reply WHERE reply.idx > error.idx AND reply.step_type = ?
             AND coalesce(reply.status, ?) = ?)
         ORDER BY idx DESC LIMIT 1`,
      )
      .get(
        MAX_STEP_BYTES,
        ERROR_TEXT_SLICE_BYTES,
        MAX_STEP_BYTES,
        index,
        ERROR_STEP_TYPE,
        PLANNER_RESPONSE_STEP_TYPE,
        STEP_STATUS_DONE,
        STEP_STATUS_DONE,
      );
    if (typeof row?.idx !== "number" || !(row.payload instanceof Uint8Array)) return undefined;
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1")
        .get(index, row.idx, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      payload: row.payload,
      createdAtMs: row.whole === 1 ? antigravityStepCreatedAtMs(row.payload) : undefined,
      reachedModel,
    };
  };

function resetAtFrom(text: string, anchor: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || anchor === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0
    ? DateTime.formatIso(DateTime.add(anchor, { milliseconds: delayMs }))
    : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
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

function verificationErrorInfo(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

/** The harness's first error line, once: it renders a wrapped error as `text: text`. */
function harnessErrorLine(text: string): string | undefined {
  const line = HARNESS_ERROR_LINE.exec(text)?.[1]?.trim();
  if (!line) return undefined;
  const half = line.slice(0, (line.length - 2) / 2);
  return line === `${half}: ${half}` ? half : line;
}

export interface AntigravityTurnFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
  readonly resumeWith?: string;
}

// Google's edge gives these while a backend is out; the orchestrator continues such a turn.
const OUTAGE_HTTP_STATUSES = new Set(["502", "503", "504"]);

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: ErrorStep | undefined,
  anchor: DateTime.Utc | undefined,
  model: string,
): AntigravityTurnFailure | undefined {
  const errorText =
    step === undefined
      ? undefined
      : new TextDecoder().decode(step.payload.subarray(0, ERROR_TEXT_SLICE_BYTES));
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  // A refusal holds only the quota meter it names, so work on another meter of the account does
  // not lift it. The error names the refused model; else it is the turn's. Neither known (an
  // unresolved default could run on any quota): the account.
  const refused = QUOTA_MODEL.exec(text)?.[1];
  const modelScope =
    (refused === undefined ? undefined : antigravityQuotaMeter([], refused)) ??
    (model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : antigravityQuotaMeter([], model));
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(text, anchor) ?? null,
        modelScope,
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
  const line = harnessErrorLine(text);
  const brokenStream = apiError === null ? BROKEN_STREAM.exec(line ?? "") : null;
  if (brokenStream !== null && Number(brokenStream[1]) >= 500) {
    return reusable(
      makeProviderFailure({
        class: "transport_error",
        message: line!,
        code: "broken_stream_5xx",
        retryable: true,
      }),
    );
  }
  const httpStatus = apiError?.[1] ?? brokenStream?.[1];
  if (httpStatus === undefined) {
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: line ?? "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const status = apiError?.[3];
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  const outage = OUTAGE_HTTP_STATUSES.has(httpStatus) || status === "UNAVAILABLE";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : outage ? "transport_error" : "provider_error",
    message: apiError?.[2]!.trim() ?? line!,
    // A status line in place of Google's status name leaves the HTTP status as the code.
    code: status === undefined || /^\d/.test(status) ? httpStatus : status,
    retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
    resetAt: resetAtFrom(text, anchor) ?? null,
    modelScope: rateLimited ? modelScope : undefined,
  });
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

const conversationSegments = ["antigravity-acp", "conversations"];

// The agent writes the log from its own process. A read that meets its lock sleeps between tries
// instead of blocking the server's thread in SQLite.
const BUSY_RETRY_DELAYS: ReadonlyArray<Duration.Input> = ["50 millis", "100 millis", "200 millis"];

interface LogIdentity {
  readonly dev: number;
  readonly ino: number;
}

const sameIdentity = (left: LogIdentity, right: LogIdentity) =>
  left.dev === right.dev && left.ino === right.ino;

/** One read of the session log. Only `read` is evidence. */
type LogRead<A> =
  | {
      readonly _tag: "read";
      readonly value: A | undefined;
      readonly lastIndex: number;
      readonly identity: LogIdentity;
    }
  /** A component of the path does not exist yet: a fresh profile's first prompt creates it. */
  | { readonly _tag: "absent" }
  /** A link, another file, or another database than the one this prompt started on. */
  | { readonly _tag: "foreign" }
  | { readonly _tag: "log_busy"; readonly identity: LogIdentity }
  | { readonly _tag: "unreadable"; readonly identity: LogIdentity };

/** Reads this session's own log read-only, from the file `pinned` names once known. */
const readSessionLog = Effect.fn("AntigravityTurnOutcome.readSessionLog")(function* <A>(
  profileDirectory: string,
  sessionId: string,
  pinned: LogIdentity | undefined,
  read: (database: NodeSqlite.DatabaseSync) => A,
) {
  const location = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      return root === undefined
        ? ({ _tag: "foreign" } as const)
        : await antigravityManagedPathState(
            root,
            [...conversationSegments, `${sessionId}.db`],
            "file",
          );
    },
    catch: (cause) => new AntigravitySessionLogError({ cause, busy: false }),
  }).pipe(Effect.orElseSucceed(() => ({ _tag: "foreign" }) as const));
  if (location._tag === "absent") return { _tag: "absent" } satisfies LogRead<A>;
  if (location._tag === "foreign") return { _tag: "foreign" } satisfies LogRead<A>;
  const identity = { dev: location.info.dev, ino: location.info.ino };
  if (pinned !== undefined && !sameIdentity(pinned, identity)) {
    return { _tag: "foreign" } satisfies LogRead<A>;
  }
  for (let attempt = 0; ; attempt += 1) {
    const result = yield* Effect.result(queryOnce(location.path, read));
    if (Result.isSuccess(result)) {
      return { _tag: "read", ...result.success, identity } satisfies LogRead<A>;
    }
    if (!result.failure.busy) return { _tag: "unreadable", identity } satisfies LogRead<A>;
    const delay = BUSY_RETRY_DELAYS[attempt];
    if (delay === undefined) return { _tag: "log_busy", identity } satisfies LogRead<A>;
    yield* Effect.sleep(delay);
  }
});

// PlannerResponse.response and .modified_response: the model's reply text.
const PLANNER_RESPONSE_TEXT_FIELDS = [1, 8];
// The newest unfinished steps read per query; a prompt with more of its own keeps running.
const MAX_UNFINISHED_ROWS = 64;

const replyDecoder = new TextDecoder("utf-8", { fatal: true });

/** A finished model reply that asks for no further tool calls. */
const isFinishedAnswer = (payload: Uint8Array) => {
  try {
    const planner = protoFields(payload).find(([field]) => field === STEP_PLANNER_RESPONSE)?.[1];
    if (planner === undefined) return false;
    const fields = protoFields(planner);
    return (
      !fields.some(([field]) => field === PLANNER_TOOL_CALLS) &&
      fields.some(
        ([field, value]) =>
          PLANNER_RESPONSE_TEXT_FIELDS.includes(field) &&
          replyDecoder.decode(value).trim().length > 0,
      )
    );
  } catch {
    // An undecodable step is no proof; the caller keeps treating the prompt as stalled.
    return false;
  }
};

interface UnfinishedStep {
  readonly index: number;
  readonly createdAtMs: number | undefined;
  readonly classify: (referenceTimeMs: number | undefined) => AntigravityScheduleClassification;
}

const unfinishedSteps = (
  database: NodeSqlite.DatabaseSync,
  where: string,
  ...params: ReadonlyArray<number>
): ReadonlyArray<UnfinishedStep> =>
  database
    .prepare(
      `SELECT idx, step_format AS format,
              CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload
       FROM steps WHERE status NOT IN (?, ?) AND ${where}
       ORDER BY idx DESC LIMIT ?`,
    )
    .all(MAX_STEP_BYTES, STEP_STATUS_DONE, STEP_STATUS_ERROR, ...params, MAX_UNFINISHED_ROWS)
    .map((row) => {
      const payload = row.format === 0 && row.payload instanceof Uint8Array ? row.payload : null;
      return {
        index: Number(row.idx),
        createdAtMs: payload === null ? undefined : antigravityStepCreatedAtMs(payload),
        classify: (referenceTimeMs) =>
          payload === null
            ? { _tag: "NotSchedule" }
            : classifyAntigravityScheduleStep(payload, referenceTimeMs),
      };
    });

// Only a step that names a schedule, or carries its arguments, can be one.
const MAY_BE_SCHEDULE = `(instr(step_payload, 'schedule') > 0
  OR instr(step_payload, 'DurationSeconds') > 0 OR instr(step_payload, 'CronExpression') > 0)`;

const endsOnFinishedAnswer =
  (startIndex: number, now: number, childRecordsKept: boolean) =>
  (database: NodeSqlite.DatabaseSync) => {
    // A reply that says it is waiting looks finished too. The prompt's own unfinished steps keep
    // it running, a daemon aside: background commands stay unfinished, and its own timer that
    // never fired is a stall, even past due.
    const own = unfinishedSteps(database, "idx > ?", startIndex);
    if (
      own.length >= MAX_UNFINISHED_ROWS ||
      own.some((step) => step.classify(undefined)._tag !== "DaemonSchedule")
    ) {
      return false;
    }
    // A timer or cron an earlier, cancelled prompt left unfinished holds the prompt only until
    // due from its creation; any other step it left unfinished holds nothing.
    const stale = unfinishedSteps(database, `idx <= ? AND ${MAY_BE_SCHEDULE}`, startIndex);
    if (
      stale.some((step) => {
        const schedule = step.classify(undefined);
        return schedule._tag === "ValidTimer" && schedule.deadlineMs > now;
      })
    ) {
      return false;
    }
    // Subagents before agy 1.5 report back into the open prompt. 1.5 keeps a record of each
    // detached child, so the caller has proven none still works.
    if (
      !childRecordsKept &&
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(startIndex, INVOKE_SUBAGENT_STEP_TYPE) !== undefined
    ) {
      return false;
    }
    const row = database
      .prepare(
        `SELECT step_type AS type, status, step_format AS format,
                CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_STEP_BYTES, startIndex);
    return (
      row?.type === PLANNER_RESPONSE_STEP_TYPE &&
      row.status === STEP_STATUS_DONE &&
      row.format === 0 &&
      row.payload instanceof Uint8Array &&
      isFinishedAnswer(row.payload)
    );
  };

/** What one prompt, or one attempt of it, added to the session log. */
export interface AntigravityPromptLog {
  /** The last step before the prompt; undefined when the log gave no evidence. */
  readonly startIndex: number | undefined;
  /**
   * Antigravity reports an upstream API failure as a chat message and `end_turn`; its log ends
   * that turn with an error step. Without that evidence a typed `refusal` still fails the turn.
   */
  readonly outcome: (
    result: EffectAcpSchema.PromptResponse,
    model: string,
    options?: { readonly retired?: boolean },
  ) => Effect.Effect<AntigravityTurnFailure | undefined>;
  /** The prompt's steps end on a finished reply with nothing left running. */
  readonly answered: Effect.Effect<boolean>;
  /**
   * When the prompt's latest unfinished native `schedule` is due, in epoch ms: silent on ACP until
   * then. A schedule this build cannot read gets a bounded grace instead.
   */
  readonly pendingTimer: (referenceTimeMs: number | undefined) => Effect.Effect<number | undefined>;
}

export interface AntigravitySessionLogWatcherOptions {
  /** A native schedule this build cannot read. Key names are for local logs only. */
  readonly onProtocolDrift?: (drift: AntigravityScheduleDrift) => Effect.Effect<void>;
}

/**
 * The one reader of a session's native log. Each prompt is marked once, read-only, from this
 * session's own unlinked database: a fresh profile's first prompt creates the file, which is
 * pinned on its first read, and a later replacement or link is no evidence.
 */
export function makeAntigravitySessionLogWatcher(
  profileDirectory: string,
  sessionId: string,
  options: AntigravitySessionLogWatcherOptions = {},
) {
  // The last step index seen in this session's database: the start when a mark meets its lock.
  let watermark: { readonly identity: LogIdentity; readonly index: number } | undefined;
  const reportedDrift = new Set<number>();

  const read = <A>(
    pinned: LogIdentity | undefined,
    query: (database: NodeSqlite.DatabaseSync) => A,
  ) =>
    readSessionLog(profileDirectory, sessionId, pinned, query).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result._tag === "read") {
            watermark = { identity: result.identity, index: result.lastIndex };
          } else if (
            (result._tag === "log_busy" || result._tag === "unreadable") &&
            watermark !== undefined &&
            !sameIdentity(watermark.identity, result.identity)
          ) {
            watermark = undefined;
          }
        }),
      ),
      Effect.tap((result) =>
        result._tag === "foreign"
          ? Effect.logWarning("The Antigravity session log is not this session's own file.")
          : result._tag === "log_busy"
            ? Effect.logWarning("The Antigravity session log stayed locked by the agent.")
            : result._tag === "unreadable"
              ? Effect.logWarning("Could not read the Antigravity session log.")
              : Effect.void,
      ),
    );

  const reportDrift = Effect.fn("AntigravitySessionLogWatcher.reportDrift")(function* (
    index: number,
    schedule: Extract<AntigravityScheduleClassification, { _tag: "UnparsedSchedule" }>,
  ) {
    if (reportedDrift.has(index)) return;
    reportedDrift.add(index);
    yield* Effect.logWarning("orchestration-v2.antigravity-schedule-unparsed", {
      drift: schedule.drift,
      keys: schedule.keys,
    });
    if (options.onProtocolDrift !== undefined) yield* options.onProtocolDrift(schedule.drift);
  });

  const promptLog = (
    startIndex: number | undefined,
    pinned: LogIdentity | undefined,
    // A start read from the watermark bounds what to read, but proves no answer.
    proven: boolean,
    markedAtMs: number,
  ): AntigravityPromptLog => {
    let identity = pinned;
    const readPrompt = <A>(
      query: (startIndex: number) => (database: NodeSqlite.DatabaseSync) => A,
    ) =>
      startIndex === undefined
        ? Effect.undefined
        : read(identity, query(startIndex)).pipe(
            Effect.map((result) => {
              if (result._tag !== "read") return undefined;
              identity ??= result.identity;
              return result.value;
            }),
          );
    return {
      startIndex,
      outcome: Effect.fn("AntigravitySessionLogWatcher.outcome")(
        function* (result, model, outcomeOptions) {
          const step = yield* readPrompt(latestErrorStepAfter);
          // A retired prompt's check runs long after the error, so only the step's own time anchors
          // a relative reset.
          const anchor =
            step?.createdAtMs !== undefined
              ? DateTime.makeUnsafe(step.createdAtMs)
              : outcomeOptions?.retired === true
                ? undefined
                : yield* DateTime.now;
          return turnFailure(result.stopReason, step, anchor, model);
        },
      ),
      answered: Effect.gen(function* () {
        if (!proven || startIndex === undefined) return false;
        const children = yield* listActiveDetachedAntigravityChildren({
          profileDirectory,
          rootSessionId: sessionId,
        });
        if (children._tag !== "none") return false;
        const now = yield* Clock.currentTimeMillis;
        return (
          (yield* readPrompt((start) => endsOnFinishedAnswer(start, now, children.recorded))) ===
          true
        );
      }),
      pendingTimer: Effect.fn("AntigravitySessionLogWatcher.pendingTimer")(
        function* (referenceTimeMs) {
          const steps = yield* readPrompt(
            (start) => (database: NodeSqlite.DatabaseSync) =>
              unfinishedSteps(database, "idx > ?", start).map((step) => ({
                ...step,
                schedule: step.classify(referenceTimeMs),
              })),
          );
          const deadlines: Array<number> = [];
          for (const step of steps ?? []) {
            if (step.schedule._tag === "ValidTimer") deadlines.push(step.schedule.deadlineMs);
            if (step.schedule._tag !== "UnparsedSchedule") continue;
            yield* reportDrift(step.index, step.schedule);
            deadlines.push((step.createdAtMs ?? markedAtMs) + UNPARSED_SCHEDULE_GRACE_MS);
          }
          return deadlines.length === 0 ? undefined : Math.max(...deadlines);
        },
      ),
    };
  };

  return {
    /**
     * Marks where the next prompt's steps begin. Each prompt and each retry of one marks its own
     * start: a prompt sent once the agent is idle follows the steps of the one before.
     */
    markPrompt: Effect.fn("AntigravitySessionLogWatcher.markPrompt")(function* () {
      const markedAtMs = yield* Clock.currentTimeMillis;
      if (!NATIVE_SESSION_ID.test(sessionId)) {
        return promptLog(undefined, undefined, false, markedAtMs);
      }
      const mark = yield* read(undefined, () => undefined);
      switch (mark._tag) {
        case "absent":
          return promptLog(-1, undefined, true, markedAtMs);
        case "read":
          return promptLog(mark.lastIndex, mark.identity, true, markedAtMs);
        case "foreign":
          return promptLog(undefined, undefined, false, markedAtMs);
        case "log_busy":
        case "unreadable":
          return watermark === undefined
            ? promptLog(undefined, undefined, false, markedAtMs)
            : promptLog(watermark.index, watermark.identity, false, markedAtMs);
      }
    }),
  };
}

export type AntigravitySessionLogWatcher = ReturnType<typeof makeAntigravitySessionLogWatcher>;
