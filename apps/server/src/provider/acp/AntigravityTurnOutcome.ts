// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  isAntigravitySignInRequiredError,
} from "../antigravityAuthSupport.ts";
import {
  antigravityAcpErrorText,
  antigravityReauthenticationCode,
  isAntigravityAcpRequestError,
} from "./AntigravityAcpErrorDetails.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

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
  /Error (\d{3}), Message: (?:(?!, Status: |Error \d{3}, Message: ).)+, Status: ([A-Z_]+|\d{3})/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\):/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const HTTP_ERROR = /\bHTTP(?:\/\d(?:\.\d)?)? ([45]\d{2})\b/u;
const API_FAILURE_MESSAGES: ReadonlyMap<string, string> = new Map([
  ["INVALID_ARGUMENT", "Request contains an invalid argument."],
  [
    "PERMISSION_DENIED",
    "Antigravity's account lacks permission for this request. Check the account and model in Antigravity provider settings.",
  ],
  [
    "UNAUTHENTICATED",
    "Antigravity's credentials were rejected. Check authentication in Antigravity provider settings.",
  ],
  ["NOT_FOUND", "Requested entity was not found."],
  ["RESOURCE_EXHAUSTED", "Resource has been exhausted (e.g. check quota)."],
  ["DEADLINE_EXCEEDED", "The Antigravity backend timed out (DEADLINE_EXCEEDED). Retry the turn."],
  ["UNAVAILABLE", "The Antigravity backend is unavailable (UNAVAILABLE). Retry the turn."],
  ["INTERNAL", "The Antigravity backend reported an internal error (INTERNAL). Retry the turn."],
  ["HTTP 413", "HTTP 413"],
  ["HTTP 429", "Antigravity rate-limited the request (HTTP 429). Retry later."],
]);
const ApiErrorResponse = Schema.Struct({
  error: Schema.Struct({
    code: Schema.Number,
    status: Schema.optionalKey(Schema.String),
    details: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
});
const decodeApiError = Schema.decodeUnknownOption(ApiErrorResponse);
const parseApiError = Schema.decodeUnknownOption(Schema.fromJsonString(ApiErrorResponse));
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

function apiResponse(text: string, data: unknown) {
  const structured = Option.getOrUndefined(decodeApiError(data));
  if (structured !== undefined) return structured.error;
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const decoded = Option.getOrUndefined(parseApiError(json));
    if (decoded !== undefined) return decoded.error;
  }
  return undefined;
}

function apiStatus(text: string) {
  const apiError = API_ERROR.exec(text);
  if (apiError !== null) return { code: Number(apiError[1]), status: apiError[2] };
  const statusError = STATUS_ERROR.exec(text);
  if (statusError !== null) return { code: Number(statusError[2]), status: statusError[1] };
  const http = HTTP_ERROR.exec(text);
  return http === null ? undefined : { code: Number(http[1]), status: undefined };
}

function verificationErrorInfo(error: (typeof ApiErrorResponse.Type)["error"] | undefined) {
  if (error?.code !== 403 || error.status !== "PERMISSION_DENIED") return undefined;
  for (const detail of error.details ?? []) {
    const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
    if (info !== undefined) return info;
  }
  return undefined;
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
) {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  return (
    upstreamOutcome(errorText ?? "", {
      refusal: stopReason === "refusal",
      reachedModel: step?.reachedModel === true,
      now,
    }) ?? {
      failure: makeProviderFailure({
        class: "provider_error",
        message: "Antigravity stopped this turn because of an error.",
      }),
      threadDisposition: "reusable" as const,
    }
  );
}

function upstreamOutcome(
  text: string,
  input: {
    readonly refusal?: boolean;
    readonly reachedModel?: boolean;
    readonly now?: DateTime.Utc | undefined;
    readonly data?: unknown;
    readonly acpCode?: number;
  },
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
    }
  | undefined {
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  const response = apiResponse(text, input.data);
  const apiError = response ?? apiStatus(text);
  if (input.refusal || QUOTA_EXHAUSTED.test(text)) {
    const status = apiError?.status;
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: status === "RESOURCE_EXHAUSTED" ? status : "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(text, input.now) ?? null,
      }),
    );
  }
  if (input.acpCode === undefined && INVALID_THINKING_SIGNATURE.test(text)) {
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
  const verification = verificationErrorInfo(response);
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
  const reauthentication = antigravityReauthenticationCode(text);
  if (reauthentication !== undefined) {
    const reason =
      reauthentication === "invalid_rapt" ? "invalid_grant / invalid_rapt" : reauthentication;
    const acp = input.acpCode === undefined ? "" : `; ACP ${input.acpCode}`;
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message: `Google requires Antigravity to reauthenticate (${reason}${acp}). Sign in again in Antigravity provider settings, then retry the turn.`,
        code: reauthentication,
        retryable: false,
      }),
    );
  }
  if (
    apiError === undefined ||
    !Number.isInteger(apiError.code) ||
    apiError.code < 400 ||
    apiError.code > 599
  ) {
    return undefined;
  }
  const { code: httpStatus, status } = apiError;
  const code =
    status !== undefined && API_FAILURE_MESSAGES.has(status) ? status : `HTTP ${httpStatus}`;
  const rateLimited = httpStatus === 429 || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === 404 && input.reachedModel === true;
  const failure = makeProviderFailure({
    class: rateLimited
      ? "usage_limit"
      : httpStatus === 401 || httpStatus === 403
        ? "permission_error"
        : "provider_error",
    message:
      API_FAILURE_MESSAGES.get(code) ??
      (httpStatus === 502 && text.includes("Bad Gateway: Failed to connect to backend API")
        ? "Bad Gateway: Failed to connect to backend API"
        : httpStatus >= 500
          ? `The Antigravity backend returned ${code}. Retry the turn.`
          : `The Antigravity backend rejected the request (${code}).`),
    code,
    retryable: rateLimited || transientNotFound || httpStatus >= 500,
    resetAt: resetAtFrom(text, input.now) ?? null,
  });
  return transientNotFound
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

export function antigravityAcpFailure(
  cause: unknown,
  stage: "session" | "prompt",
): OrchestrationV2ProviderFailure | undefined {
  if (isAntigravityAcpRequestError(cause)) {
    const outcome = upstreamOutcome(antigravityAcpErrorText(cause), {
      data: cause.data,
      acpCode: cause.code,
    });
    if (outcome !== undefined) return outcome.failure;
  }
  if (isAntigravitySignInRequiredError(cause)) {
    return makeProviderFailure({
      class: "permission_error",
      message: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      code: isAntigravityAcpRequestError(cause) ? String(cause.code) : null,
      retryable: false,
    });
  }
  if (!isAntigravityAcpRequestError(cause) || cause.method === undefined) return undefined;
  const code = String(cause.code);
  const action =
    cause.method === "authenticate"
      ? "could not authenticate"
      : stage === "session"
        ? "could not open the session"
        : "could not complete the turn";
  return makeProviderFailure({
    class: "provider_error",
    message: `Antigravity ${action} (ACP ${code}). ${cause.method === "authenticate" ? "Check authentication in Antigravity provider settings, then retry the turn." : "Retry the turn or check the server logs if it keeps failing."}`,
    code,
  });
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
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
  });
  return check;
});
