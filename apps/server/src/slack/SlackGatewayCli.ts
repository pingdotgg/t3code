import { NonNegativeInt, SlackError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { SpawnExecutableResolution, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import {
  SLACK_READ_TOOLS,
  SlackGateway,
  SlackToolResponses,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import * as SlackGatewayHttp from "./SlackGatewayHttp.ts";

export const decodeJson = decodeJsonResult(Schema.Unknown);
const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
const windowsShellShim = /\.(?:bat|cmd)[\\/]*$/i;
const isRetryDelay = Schema.is(NonNegativeInt);
const decodeResponse: {
  readonly [T in SlackReadTool]: (
    input: unknown,
  ) => Result.Result<SlackToolResponse<T>, Schema.SchemaError>;
} = {
  slack_search: Schema.decodeUnknownResult(SlackToolResponses.slack_search),
  slack_get_channel_history: Schema.decodeUnknownResult(
    SlackToolResponses.slack_get_channel_history,
  ),
  slack_get_thread_replies: Schema.decodeUnknownResult(SlackToolResponses.slack_get_thread_replies),
  slack_get_channel_info: Schema.decodeUnknownResult(SlackToolResponses.slack_get_channel_info),
  slack_list_channels: Schema.decodeUnknownResult(SlackToolResponses.slack_list_channels),
  slack_get_user_profile: Schema.decodeUnknownResult(SlackToolResponses.slack_get_user_profile),
  slack_get_users: Schema.decodeUnknownResult(SlackToolResponses.slack_get_users),
  slack_stream_ticket: Schema.decodeUnknownResult(SlackToolResponses.slack_stream_ticket),
};
const isSlackFailure = Schema.is(
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.optional(Schema.Unknown),
    retry_after: Schema.optional(Schema.Unknown),
    needed: Schema.optional(Schema.Unknown),
  }),
);

const gatewayFrame = /<untrusted(?:\s[^>]*)?>([\s\S]*?)<\/untrusted>/g;
const gatewayOpeningTag = /<untrusted(?:\s[^>]*)?>/;

export function stripGatewayFrames(input: unknown): unknown {
  const pending: object[] = [];
  const copy = (value: unknown): unknown => {
    if (typeof value === "string") {
      // Slack escapes literal `<` in message text, so raw frames come from the gateway.
      let text = value;
      while (true) {
        const unwrapped = text.replace(gatewayFrame, "$1");
        if (unwrapped === text) {
          return text !== value && gatewayOpeningTag.test(text) ? value : text;
        }
        text = unwrapped;
      }
    }
    if (value === null || typeof value !== "object") return value;
    const container = Array.isArray(value) ? [...value] : { ...value };
    pending.push(container);
    return container;
  };

  const result = copy(input);
  while (pending.length > 0) {
    const container = pending.pop()!;
    for (const [key, value] of Object.entries(container)) {
      Reflect.set(container, key, copy(value));
    }
  }
  return result;
}

export function resultError(body: unknown, message: string): SlackError | undefined {
  if (!isSlackFailure(body)) return undefined;

  switch (body.error) {
    case "ratelimited":
      return new SlackError({
        reason: "rate-limited",
        message,
        retryAfterSeconds: isRetryDelay(body.retry_after) ? body.retry_after : 30,
      });
    case "channel_not_found":
      return new SlackError({ reason: "not-found", message });
    case "missing_scope":
      return new SlackError({
        reason: "missing-scope",
        message,
        ...(typeof body.needed === "string" ? { neededScope: body.needed } : {}),
      });
    case "not_authed":
    case "invalid_auth":
    case "token_revoked":
    case "account_inactive":
      return new SlackError({ reason: "unauthenticated", message });
    default:
      return new SlackError({ reason: "failed", message });
  }
}

function processError(tool: string, cause: ProcessRunner.ProcessRunError): SlackError {
  if (
    cause._tag === "ProcessSpawnError" &&
    cause.cause instanceof PlatformError.PlatformError &&
    cause.cause.reason._tag === "NotFound"
  ) {
    return new SlackError({
      reason: "missing-tool",
      message: `Slack CLI executable for ${tool} was not found (no exit code).`,
      cause,
    });
  }
  if (cause._tag === "ProcessTimeoutError") {
    return new SlackError({
      reason: "unavailable",
      message: `Slack CLI call to ${tool} timed out (no exit code).`,
      cause,
    });
  }
  return new SlackError({
    reason: "failed",
    message: `Slack CLI call to ${tool} failed before reporting an exit code.`,
    cause,
  });
}

export function decodeGatewayStderr(output: string): unknown {
  const stderr = output.trimEnd();
  if (stderr === "") return undefined;

  const lineStart = Math.max(stderr.lastIndexOf("\n"), stderr.lastIndexOf("\r")) + 1;
  const lastLine = decodeJson(stderr.slice(lineStart));
  return Result.isSuccess(lastLine) ? lastLine.success : undefined;
}

export function exitError(code: number | null, message: string): SlackError {
  switch (code) {
    case 2:
      return new SlackError({ reason: "unauthenticated", message });
    case 3:
      return new SlackError({ reason: "not-found", message });
    case 5:
      return new SlackError({ reason: "unavailable", message });
    default:
      return new SlackError({ reason: "failed", message });
  }
}

/** A gateway answer in the CLI's terms, whichever transport carried it. */
export interface GatewayOutput {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly via: "cli" | "http";
}

export const outputFailureMessage = (tool: string, output: GatewayOutput) =>
  output.via === "http"
    ? `Slack gateway call to ${tool} failed.`
    : `Slack CLI call to ${tool} failed (exit code ${output.code ?? "unavailable"}).`;

// The gateway may wrap a whole tool body in one frame, and the body handling expects bare JSON.
const readableBody = (text: string) => {
  if (Result.isSuccess(decodeJson(text))) return text;
  const stripped = stripGatewayFrames(text);
  return typeof stripped === "string" && Result.isSuccess(decodeJson(stripped)) ? stripped : text;
};

// A tool error answers like a failed CLI exit, so both adapters map it the same way.
const httpOutput = (text: string, isError: boolean): GatewayOutput => ({
  code: isError ? 1 : 0,
  stdout: readableBody(text),
  stderr: "",
  via: "http",
});

// The read and write adapters own the spans for gateway calls.
export const makeProcess = Effect.fnUntraced(function* (options: {
  readonly command: Effect.Effect<string>;
  readonly tools: ReadonlyArray<string>;
  /** Tools a repeat would post twice; their calls never move to the CLI once HTTP may have sent them. */
  readonly oneShotTools?: ReadonlyArray<string>;
}) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const http = yield* SlackGatewayHttp.make;
  const spawns = yield* Semaphore.make(4);
  const requests = yield* Semaphore.make(8);
  const announced = new Set<GatewayOutput["via"]>();
  const announce = (via: GatewayOutput["via"], reason?: string) =>
    announced.has(via)
      ? Effect.void
      : Effect.sync(() => announced.add(via)).pipe(
          Effect.andThen(
            via === "http"
              ? Effect.logInfo("Slack gateway calls go over MCP HTTP.")
              : Effect.logInfo("Slack gateway calls go through the mcp-gateway CLI.", { reason }),
          ),
        );
  const resolveExecutable = yield* SpawnExecutableResolution;
  // ProcessRunner falls back to cmd.exe when Windows resolution returns a batch shim.
  const resolveDirectExecutable: SpawnExecutableResolver = (command, platform, env) => {
    const direct = (resolved: string | undefined) =>
      platform === "win32" && resolved !== undefined && windowsShellShim.test(resolved)
        ? undefined
        : resolved;
    const resolved = resolveExecutable(command, platform, env);
    return typeof resolved === "string" || resolved === undefined
      ? direct(resolved)
      : resolved.then(direct);
  };

  const runCli = Effect.fnUntraced(function* (tool: string, stdin: string) {
    const command = yield* options.command;
    if (windowsShellShim.test(command) && (yield* HostProcess.Platform) === "win32") {
      return yield* new SlackError({
        reason: "missing-tool",
        message: `Slack CLI executable for ${tool} requires a shell (no exit code).`,
      });
    }
    const output = yield* processRunner
      .run({
        command,
        args: ["call", tool, "--json", "-", "--max-output", "0", "--timeout", "20s"],
        stdin,
        timeout: "25 seconds",
        maxOutputBytes: 8 * 1024 * 1024,
        outputMode: "error",
      })
      .pipe(
        spawns.withPermits(1),
        Effect.provideService(SpawnExecutableResolution, resolveDirectExecutable),
        Effect.mapError((cause) => processError(tool, cause)),
      );

    if (output.timedOut) {
      return yield* new SlackError({
        reason: "unavailable",
        message: `Slack CLI call to ${tool} timed out (no exit code).`,
      });
    }
    const { code, stdout, stderr } = output;
    return { code, stdout, stderr, via: "cli" } satisfies GatewayOutput;
  });

  return Effect.fnUntraced(function* (
    tool: string,
    args: unknown,
  ): Effect.fn.Return<GatewayOutput, SlackError> {
    if (!options.tools.includes(tool)) {
      return yield* new SlackError({
        reason: "failed",
        message: "Slack CLI call refused for an unsupported tool (no exit code).",
      });
    }
    yield* Effect.annotateCurrentSpan("slack.tool", tool);

    const stdin = encodeJson(args);
    if (Result.isFailure(stdin)) {
      return yield* new SlackError({
        reason: "failed",
        message: `Slack CLI arguments for ${tool} could not be encoded (no exit code).`,
      });
    }
    const answer = yield* http({
      tool,
      args,
      oneShot: options.oneShotTools?.includes(tool) ?? false,
    }).pipe(requests.withPermits(1));
    if (answer._tag === "Answered") {
      yield* announce("http");
      return httpOutput(answer.text, answer.isError);
    }
    yield* announce("cli", answer.reason);
    return yield* runCli(tool, stdin.success);
  });
});

export const make = Effect.fn("SlackGatewayCli.make")(function* (options: {
  readonly command: Effect.Effect<string>;
}) {
  const run = yield* makeProcess({ command: options.command, tools: SLACK_READ_TOOLS });

  const call = Effect.fn("SlackGatewayCli.call")(function* <T extends SlackReadTool>(
    tool: T,
    args: SlackToolArgs[T],
  ): Effect.fn.Return<SlackToolResponse<T>, SlackError> {
    const output = yield* run(tool, args);
    const { code } = output;
    const message = outputFailureMessage(tool, output);
    const stdout = decodeJson(output.stdout);
    if (Result.isSuccess(stdout)) {
      const error = resultError(stdout.success, message);
      if (error !== undefined) return yield* error;
    }

    const stderrError = resultError(decodeGatewayStderr(output.stderr), message);
    if (stderrError !== undefined) return yield* stderrError;

    if (code === 0 && Result.isSuccess(stdout)) {
      const decoded = decodeResponse[tool](stripGatewayFrames(stdout.success));
      if (Result.isSuccess(decoded)) return decoded.success;
    }
    return yield* exitError(code, message);
  });

  return SlackGateway.of({ call });
});
