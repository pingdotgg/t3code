import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { VcsError } from "@t3tools/contracts/vcs";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { retryAtFromHeader } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type { OriginRequest } from "./originApi.ts";

/** The message an Origin error body carries, Connect-style or REST-style. */
function errorBodyMessage(body: string): string | null {
  const decoded = decodeJsonResult(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      error: Schema.optional(
        Schema.Union([Schema.String, Schema.Struct({ message: Schema.optional(Schema.String) })]),
      ),
    }),
  )(body);
  if (Result.isFailure(decoded)) return null;
  const { message, error } = decoded.success;
  return message ?? (typeof error === "string" ? error : error?.message) ?? null;
}

export const UNREACHABLE_DETAIL = "Could not reach Cursor Origin.";
export const CUT_OFF_DETAIL =
  "The connection to Cursor Origin was lost partway through its answer.";
export const TOO_LARGE_DETAIL = "Cursor Origin sent a response too large to read.";
export const UNAUTHENTICATED_DETAIL =
  "Cursor Origin CLI is not signed in. Run `origin auth login` and retry.";

/** What was being done. `method` is set when that was a request. */
type OriginOperation = Pick<OriginRequest, "operation" | "cwd"> &
  Partial<Pick<OriginRequest, "method">>;

export class OriginCliError extends Schema.TaggedError<OriginCliError>()("OriginCliError", {
  operation: Schema.String,
  cwd: Schema.String,
  detail: Schema.String,
  userFacingDetail: Schema.optional(Schema.String),
  reason: Schema.Literals([
    "missing-tool",
    "unauthenticated",
    "rate-limited",
    "not-found",
    "invalid-response",
    "failed",
  ]),
  httpStatus: Schema.optional(Schema.Int),
  /** When a rate-limited request may be sent again, in epoch milliseconds. */
  retryAt: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Cursor Origin failed in ${this.operation}: ${this.detail}`;
  }

  /** `origin` could not be run, or did not finish. */
  static fromVcsError(input: OriginOperation, cause: VcsError): OriginCliError {
    if (cause._tag !== "VcsProcessSpawnError")
      return OriginCliError.unanswered(
        input,
        cause._tag === "VcsProcessTimeoutError"
          ? "Cursor Origin CLI did not answer in time."
          : cause._tag === "VcsProcessOutputLimitError"
            ? TOO_LARGE_DETAIL
            : "Cursor Origin CLI stopped before it answered.",
        cause,
      );
    const missing =
      cause.cause instanceof PlatformError.PlatformError && cause.cause.reason._tag === "NotFound";
    return new OriginCliError({
      operation: input.operation,
      cwd: input.cwd,
      reason: missing ? "missing-tool" : "failed",
      detail: missing
        ? "Cursor Origin CLI (`origin`) is required but not available on PATH."
        : "Cursor Origin CLI could not be run.",
      cause,
    });
  }

  /** A failed `origin` command, read from its exit and output. */
  static fromExit(input: {
    readonly operation: string;
    readonly cwd: string;
    readonly stdout: string;
    readonly stderr: string;
  }): OriginCliError {
    const text = `${input.stderr}\n${input.stdout}`;
    const cliMessage =
      input.stderr
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
        ?.replace(/^Error:\s*/u, "") ?? "Cursor Origin CLI command failed.";
    // A token that could not be renewed, or a key that cannot be used right now. The CLI keeps the
    // login and tries it again next time, though it also suggests a new one.
    if (/could not be refreshed|login is kept/iu.test(text))
      return new OriginCliError({
        operation: input.operation,
        cwd: input.cwd,
        reason: "failed",
        detail: cliMessage,
      });
    // `origin auth login` does not help here, as either variable overrides the login.
    if (/failed to exchange api key|CURSOR_AUTH_TOKEN [\w ]+ has expired/iu.test(text))
      return new OriginCliError({
        operation: input.operation,
        cwd: input.cwd,
        reason: "unauthenticated",
        detail:
          "Cursor Origin did not accept `CURSOR_API_KEY` or `CURSOR_AUTH_TOKEN`. Replace or unset it.",
      });
    const reason: OriginCliError["reason"] =
      /not authenticated|not (?:logged|signed) in|origin auth login|unauthenticated|unauthorized/iu.test(
        text,
      )
        ? "unauthenticated"
        : /rate.?limit|too many requests|\b429\b/iu.test(text)
          ? "rate-limited"
          : /\bnot[_ ]found\b/iu.test(text)
            ? "not-found"
            : "failed";
    return new OriginCliError({
      operation: input.operation,
      cwd: input.cwd,
      reason,
      detail:
        reason === "unauthenticated"
          ? UNAUTHENTICATED_DETAIL
          : input.operation === "authToken"
            ? "Cursor Origin CLI could not hand over a session token. Check `origin auth status`."
            : (errorBodyMessage(input.stdout) ?? cliMessage),
    });
  }

  /** A non-2xx API response. */
  static fromResponse(input: {
    readonly operation: string;
    readonly cwd: string;
    readonly status: number;
    readonly body: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly now: number;
  }): OriginCliError {
    const reason: OriginCliError["reason"] =
      input.status === 401
        ? "unauthenticated"
        : input.status === 429
          ? "rate-limited"
          : input.status === 404
            ? "not-found"
            : "failed";
    const reset = Number(input.headers["x-ratelimit-reset"]) * 1_000;
    const retryAt =
      reason !== "rate-limited"
        ? undefined
        : (retryAtFromHeader(input.headers["retry-after"], input.now) ??
          (Number.isFinite(reset) && reset > input.now ? reset : undefined));
    return new OriginCliError({
      operation: input.operation,
      cwd: input.cwd,
      reason,
      httpStatus: input.status,
      ...(retryAt === undefined ? {} : { retryAt }),
      detail:
        reason === "unauthenticated"
          ? UNAUTHENTICATED_DETAIL
          : reason === "rate-limited"
            ? "Cursor Origin API rate limit exceeded."
            : (errorBodyMessage(input.body) ??
              `Cursor Origin request failed (HTTP ${input.status}).`),
    });
  }

  /** A command or request that started and never gave a full answer. A write may have landed. */
  static unanswered(input: OriginOperation, detail: string, cause?: unknown): OriginCliError {
    return new OriginCliError({
      operation: input.operation,
      cwd: input.cwd,
      reason: "failed",
      detail:
        input.method === undefined || input.method === "GET"
          ? detail
          : `${detail} The change may have been made, so check before you retry.`,
      ...(cause === undefined ? {} : { cause }),
    });
  }
}
