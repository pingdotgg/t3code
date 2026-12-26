import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { VcsError } from "@t3tools/contracts/vcs";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import { retryAtFromHeader } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type { OriginOperation, OriginResponse } from "./originApi.ts";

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
const RATE_LIMITED_DETAIL = "Cursor Origin API rate limit exceeded.";
export const UNAUTHENTICATED_DETAIL =
  "Cursor Origin CLI is not signed in. Run `origin auth login` and retry.";

/** Why `origin` exited with an error. The order matters: most messages suggest a new login. */
function explainExit(
  input: OriginOperation,
  stdout: string,
  stderr: string,
): Pick<OriginCliError, "reason" | "detail"> {
  const text = `${stderr}\n${stdout}`;
  // A token that could not be renewed, or a key that cannot be used right now. The CLI keeps the
  // login and tries it again next time.
  if (/could not be refreshed|login is kept/iu.test(text))
    return {
      reason: "failed",
      detail:
        "Cursor Origin CLI could not use its saved login. Try again, and run `origin auth login` if this continues.",
    };
  // Either variable overrides the login. The CLI says the same whether Cursor refused the API key
  // or could not answer.
  if (/failed to exchange api key/iu.test(text))
    return {
      reason: "unauthenticated",
      detail:
        "Cursor Origin could not exchange `CURSOR_API_KEY` for a session. Try again, and replace or unset the key if this continues.",
    };
  if (/CURSOR_AUTH_TOKEN [\w ]+ has expired/iu.test(text))
    return {
      reason: "unauthenticated",
      detail: "The token in `CURSOR_AUTH_TOKEN` has expired. Replace or unset it.",
    };
  if (
    /not authenticated|not (?:logged|signed) in|origin auth login|unauthenticated|unauthorized/iu.test(
      text,
    )
  )
    return { reason: "unauthenticated", detail: UNAUTHENTICATED_DETAIL };
  const rateLimited = /rate.?limit|too many requests|\b429\b/iu.test(text);
  // A request the CLI gave up on before sending it, so nothing here is Origin's answer.
  if (input.method !== undefined)
    return rateLimited
      ? { reason: "rate-limited", detail: RATE_LIMITED_DETAIL }
      : { reason: "failed", detail: "Cursor Origin CLI could not send the request." };
  const detail =
    input.operation === "authToken"
      ? "Cursor Origin CLI could not hand over a session token. Check `origin auth status`."
      : (errorBodyMessage(stdout) ??
        stderr
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find((line) => line.length > 0)
          ?.replace(/^Error:\s*/u, "") ??
        "Cursor Origin CLI command failed.");
  if (rateLimited) return { reason: "rate-limited", detail };
  if (/\bnot[_ ]found\b/iu.test(text)) return { reason: "not-found", detail };
  return { reason: "failed", detail };
}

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
    const missing = isMissingExecutable(cause);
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
  static fromExit(
    input: OriginOperation,
    output: { readonly stdout: string; readonly stderr: string },
  ): OriginCliError {
    return new OriginCliError({
      operation: input.operation,
      cwd: input.cwd,
      ...explainExit(input, output.stdout, output.stderr),
      cause: output.stderr.trim(),
    });
  }

  /** A non-2xx API response. */
  static fromResponse(
    input: OriginOperation,
    response: OriginResponse,
    now: number,
  ): OriginCliError {
    const reason: OriginCliError["reason"] =
      response.status === 401
        ? "unauthenticated"
        : response.status === 429
          ? "rate-limited"
          : response.status === 404
            ? "not-found"
            : "failed";
    const reset = Number(response.headers["x-ratelimit-reset"]) * 1_000;
    const retryAt =
      reason !== "rate-limited"
        ? undefined
        : (retryAtFromHeader(response.headers["retry-after"], now) ??
          (Number.isFinite(reset) && reset > now ? reset : undefined));
    return new OriginCliError({
      operation: input.operation,
      cwd: input.cwd,
      reason,
      httpStatus: response.status,
      ...(retryAt === undefined ? {} : { retryAt }),
      detail:
        reason === "unauthenticated"
          ? UNAUTHENTICATED_DETAIL
          : reason === "rate-limited"
            ? RATE_LIMITED_DETAIL
            : (errorBodyMessage(response.body) ??
              `Cursor Origin request failed (HTTP ${response.status}).`),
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
