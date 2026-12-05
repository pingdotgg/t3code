// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite, worker_threads, and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import type {
  AcpPromptHistoryReadMode,
  AcpPromptHistorySnapshot,
} from "@t3tools/provider-acp/server/adapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityTransportTimeoutFailure } from "../../fork/antigravityCliRuntime/antigravityTransportTimeout.ts";
import {
  antigravityManagedPath,
  antigravityStateContainer,
  type AntigravityStateLocation,
} from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// CORTEX_STEP_STATUS_DONE.
const DONE_STEP_STATUS = 3;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
// A protobuf length byte leads it and can be a capital, so only a google.rpc.Code name starts it.
const STATUS_ERROR =
  /(CANCELLED|UNKNOWN|INVALID_ARGUMENT|DEADLINE_EXCEEDED|NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|OUT_OF_RANGE|UNIMPLEMENTED|INTERNAL|UNAVAILABLE|DATA_LOSS|UNAUTHENTICATED) \(code (\d{3})\): (\P{Cc}+)/u;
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
const QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)/;
const RESET_DELAY = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])/;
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

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const lastStepAfter =
  (index: number, turnStartIndex: number) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const hasStatus =
      database.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'status'").get() !==
      undefined;
    const row = database
      .prepare(
        `SELECT step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.type !== "number") return undefined;
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      type: row.type,
      status: typeof row.status === "number" ? row.status : null,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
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
    const timeout = antigravityTransportTimeoutFailure(text);
    if (timeout !== undefined) return reusable(timeout);
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const [, httpStatus, message, status] = apiError;
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && step?.reachedModel === true;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: status ?? null,
    retryable: rateLimited || transientNotFound || Number(httpStatus) >= 500,
    resetAt: resetAtFrom(text, now) ?? null,
  });
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: { readonly retired?: boolean },
) => Effect.Effect<ReturnType<typeof turnFailure> | "completed">;

interface PromptBaseline {
  readonly conversationsRoot: string;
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
  state: AntigravityStateLocation,
  sessionId: string,
  turnStart?: PromptOutcomeCheck,
) {
  const typedOnly: PromptOutcomeCheck = (result) =>
    DateTime.now.pipe(Effect.map((now) => turnFailure(result.stopReason, undefined, now)));
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const databaseSegment = [`${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const conversationsRoot = await antigravityStateContainer(state, "conversations");
      if (conversationsRoot === undefined) return undefined;
      const database = await antigravityManagedPath(conversationsRoot, databaseSegment, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(
          NodePath.join(conversationsRoot, ...databaseSegment),
        ).then(
          () => true,
          () => false,
        );
        return present ? undefined : { conversationsRoot, identity: undefined, startIndex: -1 };
      }
      return { conversationsRoot, identity: database.info, startIndex: undefined };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  const startIndex =
    before.startIndex ??
    (yield* readSteps(
      NodePath.join(before.conversationsRoot, ...databaseSegment),
      lastStepIndex,
    ).pipe(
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
    turnBaseline.conversationsRoot === before.conversationsRoot &&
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
      try: () => antigravityManagedPath(before.conversationsRoot, databaseSegment, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const sameFile =
      after !== undefined &&
      (before.identity === undefined ||
        (after.info.dev === before.identity.dev && after.info.ino === before.identity.ino));
    const step = sameFile
      ? yield* readSteps(after.path, lastStepAfter(startIndex, turnStartIndex)).pipe(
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
    const finished =
      retired &&
      failure === undefined &&
      step?.type === PLANNER_RESPONSE_STEP_TYPE &&
      step.status === DONE_STEP_STATUS;
    return finished ? ("completed" as const) : failure;
  });
  promptBaselines.set(check, {
    conversationsRoot: before.conversationsRoot,
    sessionId,
    identity: before.identity,
    startIndex,
  });
  return check;
});

const HISTORY_READ_TIMEOUT_MS = 1_000;

// Inline worker source matches nodeSqliteClient.ts so bundles and single-executable builds need no extra file.
const promptHistoryWorkerSource = `
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

function kmpPrefixTable(needle) {
  const table = new Int32Array(needle.length);
  let j = 0;
  for (let i = 1; i < needle.length; i++) {
    while (j > 0 && needle[i] !== needle[j]) j = table[j - 1];
    if (needle[i] === needle[j]) j++;
    table[i] = j;
  }
  return table;
}

function kmpContains(haystack, needle) {
  if (needle.length === 0) return true;
  if (needle.length > haystack.length) return false;
  const table = kmpPrefixTable(needle);
  let j = 0;
  for (let i = 0; i < haystack.length; i++) {
    while (j > 0 && haystack[i] !== needle[j]) j = table[j - 1];
    if (haystack[i] === needle[j]) {
      j++;
      if (j === needle.length) return true;
    }
  }
  return false;
}

function payloadBytes(payload) {
  if (payload === null || payload === undefined) return null;
  if (payload instanceof Uint8Array) return payload;
  if (typeof payload === "string") return Buffer.from(payload, "utf8");
  return null;
}

function frameRow(hash, idx, status, bytes) {
  const statusStr = status === null || status === undefined ? "null" : String(status);
  hash.update(String(idx) + ":" + statusStr + ":" + String(bytes.byteLength) + ":");
  hash.update(bytes);
  hash.update("\\0");
}

function readSnapshot(root, appFolder, sessionId, mode) {
  let current;
  let segments;
  if (appFolder === "antigravity-acp") {
    try {
      current = fs.realpathSync(root);
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    segments = ["antigravity-acp", "conversations", sessionId + ".db"];
  } else if (appFolder === "antigravity-cli") {
    try {
      current = fs.realpathSync(path.join(root, "antigravity-cli", "conversations"));
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    try {
      const containerStat = fs.lstatSync(current, { bigint: true });
      if (!containerStat.isDirectory()) return { kind: "unreadable" };
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    segments = [sessionId + ".db"];
  } else {
    return { kind: "unreadable" };
  }
  let beforeStat;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\\\")
    ) {
      return { kind: "unreadable" };
    }
    current = path.join(current, segment);
    try {
      beforeStat = fs.lstatSync(current, { bigint: true });
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    if (beforeStat.isSymbolicLink()) return { kind: "unreadable" };
    const expectFile = i === segments.length - 1;
    if (expectFile ? !beforeStat.isFile() : !beforeStat.isDirectory()) {
      return { kind: "unreadable" };
    }
  }
  try {
    if (fs.realpathSync(current) !== current) return { kind: "unreadable" };
  } catch (error) {
    return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  let db;
  try {
    db = new DatabaseSync(current, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    db.exec("BEGIN");
    let inTx = true;
    try {
      const hasSteps = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get();
      if (hasSteps === undefined) return { kind: "unreadable" };
      const stepCols = new Set(
        db
          .prepare("PRAGMA table_info(steps)")
          .all()
          .map((row) => String(row.name))
      );
      if (
        !stepCols.has("idx") ||
        !stepCols.has("step_type") ||
        !stepCols.has("status") ||
        !stepCols.has("step_payload")
      ) {
        return { kind: "unreadable" };
      }
      const summary = db
        .prepare(
          "SELECT COUNT(*) AS stepCount, MAX(idx) AS maxIdx, " +
            "SUM(CASE WHEN step_type = 23 OR status = 5 THEN 1 ELSE 0 END) AS compactionCount, " +
            "MAX(CASE WHEN step_type = 23 OR status = 5 THEN idx ELSE NULL END) AS maxCompactionIdx " +
            "FROM steps"
        )
        .get();
      const stepCount = Number(summary && summary.stepCount ? summary.stepCount : 0);
      let result;
      if (stepCount === 0) {
        result = { kind: "empty" };
      } else {
        if (typeof summary.maxIdx !== "number") return { kind: "unreadable" };
        const tipIdx = summary.maxIdx;
        const compactionCount = Number(summary.compactionCount || 0);
        const boundary =
          compactionCount > 0 && typeof summary.maxCompactionIdx === "number"
            ? summary.maxCompactionIdx
            : -1;
        const compacted = compactionCount > 0;
        const epoch =
          beforeStat.dev.toString() +
          ":" +
          beforeStat.ino.toString() +
          ":" +
          String(boundary) +
          ":" +
          String(compactionCount);
        if (!mode) {
          result = { kind: "present", epoch, compacted, tipIdx };
        } else if (mode.kind === "verifyCursor") {
          const agg = db
            .prepare(
              "SELECT " +
                "SUM(CASE WHEN step_type = 17 THEN 1 ELSE 0 END) AS errorCount, " +
                "SUM(CASE WHEN step_type = 15 THEN 1 ELSE 0 END) AS plannerCount, " +
                "SUM(CASE WHEN step_type = 15 AND (status IS NULL OR status != 3) THEN 1 ELSE 0 END) AS nonDonePlannerCount " +
                "FROM steps WHERE idx > ?"
            )
            .get(mode.stepCursor);
          const fullHash = crypto.createHash("sha256");
          let lastUiIdx = -1;
          let lastUiStatus = null;
          const stmt = db.prepare(
            "SELECT idx, status, step_payload FROM steps WHERE idx > ? AND step_type = 14 ORDER BY idx ASC"
          );
          const iterator = stmt.iterate(boundary);
          try {
            for (const row of iterator) {
              if (typeof row.idx !== "number") return { kind: "unreadable" };
              const bytes = payloadBytes(row.step_payload);
              if (bytes === null) return { kind: "unreadable" };
              frameRow(fullHash, row.idx, row.status, bytes);
              lastUiIdx = row.idx;
              lastUiStatus = typeof row.status === "number" ? row.status : null;
            }
          } finally {
            try { iterator.return(); } catch {}
          }
          const historyDigest = fullHash.digest("base64url");
          const cursorStillValid =
            Number(agg && agg.errorCount ? agg.errorCount : 0) === 0 &&
            Number(agg && agg.plannerCount ? agg.plannerCount : 0) >= 1 &&
            Number(agg && agg.nonDonePlannerCount ? agg.nonDonePlannerCount : 0) === 0 &&
            lastUiIdx === mode.stepCursor &&
            lastUiStatus === 3 &&
            historyDigest === mode.historyDigest;
          result = { kind: "present", epoch, compacted, tipIdx, cursorStillValid };
        } else if (mode.kind === "verifyPrompt") {
          const agg = db
            .prepare(
              "SELECT " +
                "SUM(CASE WHEN step_type = 17 THEN 1 ELSE 0 END) AS errorCount, " +
                "SUM(CASE WHEN step_type = 15 AND (status IS NULL OR status != 3) THEN 1 ELSE 0 END) AS nonDonePlannerCount, " +
                "SUM(CASE WHEN step_type = 14 THEN 1 ELSE 0 END) AS uiCountAfterBeforeTip " +
                "FROM steps WHERE idx > ?"
            )
            .get(mode.beforeTipIdx);
          const needles = (mode.requiredTexts || [])
            .filter((t) => typeof t === "string" && t.length > 0)
            .map((t) => Buffer.from(t, "utf8"));
          const fullHash = crypto.createHash("sha256");
          const prefixHash =
            typeof mode.expectedPrefixDigest === "string"
              ? crypto.createHash("sha256")
              : null;
          let newUiPostBoundaryCount = 0;
          let newUi = null;
          const stmt = db.prepare(
            "SELECT idx, status, step_payload FROM steps WHERE idx > ? AND step_type = 14 ORDER BY idx ASC"
          );
          const iterator = stmt.iterate(boundary);
          try {
            for (const row of iterator) {
              if (typeof row.idx !== "number") return { kind: "unreadable" };
              const bytes = payloadBytes(row.step_payload);
              if (bytes === null) return { kind: "unreadable" };
              frameRow(fullHash, row.idx, row.status, bytes);
              if (prefixHash !== null && row.idx <= mode.beforeTipIdx) {
                frameRow(prefixHash, row.idx, row.status, bytes);
              }
              if (row.idx > mode.beforeTipIdx) {
                newUiPostBoundaryCount += 1;
                if (newUiPostBoundaryCount === 1) {
                  let matchesRequired = true;
                  for (let n = 0; n < needles.length; n++) {
                    if (!kmpContains(bytes, needles[n])) {
                      matchesRequired = false;
                      break;
                    }
                  }
                  newUi = {
                    idx: row.idx,
                    status: typeof row.status === "number" ? row.status : null,
                    matchesRequired,
                  };
                }
              }
            }
          } finally {
            try { iterator.return(); } catch {}
          }
          const baseOk =
            Number(agg && agg.errorCount ? agg.errorCount : 0) === 0 &&
            Number(agg && agg.nonDonePlannerCount ? agg.nonDonePlannerCount : 0) === 0 &&
            Number(agg && agg.uiCountAfterBeforeTip ? agg.uiCountAfterBeforeTip : 0) === 1 &&
            newUiPostBoundaryCount === 1 &&
            newUi !== null &&
            newUi.status === 3 &&
            newUi.matchesRequired;
          const hasFollowingPlanner =
            baseOk &&
            db
              .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = 15 LIMIT 1")
              .get(newUi.idx) !== undefined;
          const prefixMatches =
            prefixHash !== null && prefixHash.digest("base64url") === mode.expectedPrefixDigest;
          result = hasFollowingPlanner
            ? {
                kind: "present",
                epoch,
                compacted,
                tipIdx,
                verifiedPrompt: {
                  stepCursor: newUi.idx,
                  historyDigest: fullHash.digest("base64url"),
                  prefixMatches,
                },
              }
            : { kind: "present", epoch, compacted, tipIdx };
        } else {
          return { kind: "unreadable" };
        }
      }
      const afterStat = fs.lstatSync(current, { bigint: true });
      if (
        afterStat.isSymbolicLink() ||
        !afterStat.isFile() ||
        afterStat.dev !== beforeStat.dev ||
        afterStat.ino !== beforeStat.ino
      ) {
        return { kind: "unreadable" };
      }
      db.exec("COMMIT");
      inTx = false;
      return result;
    } finally {
      if (inTx) {
        try { db.exec("ROLLBACK"); } catch {}
      }
    }
  } catch {
    return { kind: "unreadable" };
  } finally {
    if (db !== undefined) {
      try { db.close(); } catch {}
    }
  }
}

parentPort.on("message", (request) => {
  const snapshot = readSnapshot(request.root, request.appFolder, request.sessionId, request.mode);
  parentPort.postMessage({ id: request.id, snapshot });
});
`;

interface PendingHistoryRequest {
  readonly finish: (snapshot: AcpPromptHistorySnapshot) => void;
}

interface HistoryWorkerInstance {
  readonly worker: NodeWorkerThreads.Worker;
  readonly pending: Map<number, PendingHistoryRequest>;
  terminated: boolean;
}

let activeHistoryWorker: HistoryWorkerInstance | undefined;
let nextHistoryRequestId = 1;

function terminateHistoryWorker(instance: HistoryWorkerInstance): void {
  if (instance.terminated) return;
  instance.terminated = true;
  if (activeHistoryWorker === instance) {
    activeHistoryWorker = undefined;
  }
  const inFlight = [...instance.pending.values()];
  instance.pending.clear();
  for (const request of inFlight) {
    request.finish({ kind: "unreadable" });
  }
  void instance.worker.terminate();
}

function ensureHistoryWorker(): HistoryWorkerInstance {
  if (activeHistoryWorker !== undefined && !activeHistoryWorker.terminated) {
    return activeHistoryWorker;
  }
  const worker = new NodeWorkerThreads.Worker(promptHistoryWorkerSource, { eval: true });
  worker.unref();
  const instance: HistoryWorkerInstance = {
    worker,
    pending: new Map(),
    terminated: false,
  };
  worker.on(
    "message",
    (reply: { readonly id: number; readonly snapshot: AcpPromptHistorySnapshot }) => {
      const request = instance.pending.get(reply.id);
      if (request === undefined) return;
      request.finish(reply.snapshot);
    },
  );
  worker.on("error", () => {
    terminateHistoryWorker(instance);
  });
  worker.on("exit", () => {
    terminateHistoryWorker(instance);
  });
  activeHistoryWorker = instance;
  return instance;
}

function dispatchHistoryWorkerRequest(
  state: AntigravityStateLocation,
  sessionId: string,
  mode: AcpPromptHistoryReadMode | undefined,
  timeoutMs: number,
  onResult: (snapshot: AcpPromptHistorySnapshot) => void,
): () => void {
  let instance: HistoryWorkerInstance;
  try {
    instance = ensureHistoryWorker();
  } catch {
    onResult({ kind: "unreadable" });
    return () => {};
  }
  const id = nextHistoryRequestId++;
  let settled = false;
  const finish = (snapshot: AcpPromptHistorySnapshot) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    instance.pending.delete(id);
    if (instance.pending.size === 0 && !instance.terminated) {
      instance.worker.unref();
    }
    onResult(snapshot);
  };
  // @effect-diagnostics-next-line globalTimers:off -- worker read timeout runs on real wall-clock time, not TestClock.
  const timer = setTimeout(() => {
    if (settled) return;
    terminateHistoryWorker(instance);
  }, timeoutMs);
  timer.unref?.();
  instance.pending.set(id, { finish });
  instance.worker.ref();
  try {
    const message = {
      id,
      root: state.root,
      appFolder: state.appFolder,
      sessionId,
      mode,
    };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    instance.worker.postMessage(message);
  } catch {
    terminateHistoryWorker(instance);
  }
  return () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    instance.pending.delete(id);
    if (instance.pending.size === 0 && !instance.terminated) {
      instance.worker.unref();
    }
  };
}

export function readAntigravityPromptHistoryEpoch(
  state: AntigravityStateLocation,
  sessionId: string,
  mode?: AcpPromptHistoryReadMode,
  options?: { readonly timeoutMs?: number },
): Effect.Effect<AcpPromptHistorySnapshot> {
  if (!NATIVE_SESSION_ID.test(sessionId)) {
    return Effect.succeed({ kind: "unreadable" });
  }
  const timeoutMs = options?.timeoutMs ?? HISTORY_READ_TIMEOUT_MS;
  return Effect.callback<AcpPromptHistorySnapshot>((resume) => {
    const cancel = dispatchHistoryWorkerRequest(state, sessionId, mode, timeoutMs, (snapshot) => {
      resume(Effect.succeed(snapshot));
    });
    return Effect.sync(cancel);
  });
}
