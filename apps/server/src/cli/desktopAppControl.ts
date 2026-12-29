// oxlint-disable effecttsgo/global-timers -- The Node socket client owns its response deadline and clears it on every completion path.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect stat follows symlinks; IPC ownership validation requires lstat.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import type {
  DesktopAppActivationPlatform,
  DesktopAppControlRequest,
} from "@t3tools/contracts/desktopAppActivation";
import {
  MACOS_SOCKET_RECLAIM_INTERVAL_MS,
  resolveDesktopAppControlAddress,
  type DesktopAppControlAddress,
} from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";

import { resolveBaseDir } from "../os-jank.ts";

const SOCKET_RETRY_MS = 200;
const MAX_RESPONSE_BYTES = 64 * 1024;

class DesktopAppSshUnsupportedError extends Schema.TaggedError<DesktopAppSshUnsupportedError>()(
  "DesktopAppSshUnsupportedError",
  { command: Schema.String },
) {
  override get message(): string {
    return `\`${this.command}\` only controls a desktop app on the same machine. It cannot run over SSH.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

class DesktopAppPlatformUnsupportedError extends Schema.TaggedError<DesktopAppPlatformUnsupportedError>()(
  "DesktopAppPlatformUnsupportedError",
  { command: Schema.String, platform: Schema.String },
) {
  override get message(): string {
    return `\`${this.command}\` is not supported on ${this.platform}.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

class DesktopAppUnreachableError extends Schema.TaggedError<DesktopAppUnreachableError>()(
  "DesktopAppUnreachableError",
  {
    command: Schema.String,
    candidateAddresses: Schema.Array(Schema.String),
    requestId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not reach the T3 Code desktop app. Start or update the desktop app on this machine, then run \`${this.command}\` again. A running T3 Code server is not enough.`;
  }
}

class DesktopAppNoAnswerError extends Schema.TaggedError<DesktopAppNoAnswerError>()(
  "DesktopAppNoAnswerError",
  { command: Schema.String },
) {
  override get message(): string {
    return `T3 Code did not answer \`${this.command}\` in time. Run it again and answer any prompt in the desktop app.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const isDesktopAppNoAnswerError = Schema.is(DesktopAppNoAnswerError);

const isSocketUnavailable = (cause: unknown) =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ECONNREFUSED");

function isDesktopPlatform(platform: NodeJS.Platform): platform is DesktopAppActivationPlatform {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

async function exchange<Response extends { readonly requestId: string }>(
  input: {
    readonly command: string;
    readonly address: DesktopAppControlAddress;
    readonly fallbackAddress?: DesktopAppControlAddress;
    readonly userId: number | undefined;
    readonly platform: DesktopAppActivationPlatform;
    readonly request: DesktopAppControlRequest;
    readonly isResponse: (value: unknown) => value is Response;
    readonly responseTimeoutMs: number;
  },
  retryMs = input.platform === "darwin" ? MACOS_SOCKET_RECLAIM_INTERVAL_MS + SOCKET_RETRY_MS : 0,
): Promise<Response> {
  // An older desktop may need one poll to reclaim the socket. Never replay a sent request.
  const unavailable = async (error: Error) => {
    if (retryMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, SOCKET_RETRY_MS));
      return exchange(input, retryMs - SOCKET_RETRY_MS);
    }
    const { fallbackAddress, ...rest } = input;
    if (fallbackAddress === undefined) throw error;
    return exchange({ ...rest, address: fallbackAddress }, 0);
  };
  if (input.address.directory !== null) {
    let stat;
    try {
      stat = await NodeFSP.lstat(input.address.directory);
    } catch (error) {
      if (retryMs > 0 && error instanceof Error && "code" in error && error.code === "ENOENT") {
        return unavailable(error);
      }
      throw error;
    }
    if (
      !stat.isDirectory() ||
      input.userId === undefined ||
      stat.uid !== input.userId ||
      (stat.mode & 0o077) !== 0
    ) {
      throw new Error("The desktop app socket directory is not private or owned by this user.");
    }
  }
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection(input.address.address);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    let connected = false;

    const finish = (
      result:
        | { readonly type: "success"; readonly response: Response }
        | { readonly type: "failure"; readonly error: Error },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (result.type === "success") resolve(result.response);
      else reject(result.error);
    };

    const timeout = setTimeout(() => {
      finish({
        type: "failure",
        error: new DesktopAppNoAnswerError({ command: input.command }),
      });
    }, input.responseTimeoutMs);

    socket.once("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(input.request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_RESPONSE_BYTES) {
        finish({ type: "failure", error: new Error("The desktop app response is too large.") });
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        finish({
          type: "failure",
          error: new Error("The desktop app response is not valid JSON."),
        });
        return;
      }
      if (!input.isResponse(parsed)) {
        finish({ type: "failure", error: new Error("The desktop app response is invalid.") });
        return;
      }
      if (parsed.requestId !== input.request.requestId) {
        finish({
          type: "failure",
          error: new Error("The desktop app response did not match this request."),
        });
        return;
      }
      finish({ type: "success", response: parsed });
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (!settled && !connected && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) {
        settled = true;
        clearTimeout(timeout);
        socket.destroy();
        resolve(unavailable(error));
        return;
      }
      finish({ type: "failure", error });
    });
    socket.once("end", () => {
      finish({ type: "failure", error: new Error("The desktop app closed the connection.") });
    });
  });
}

const appEnvironment = Config.all({
  t3Home: Config.String("T3CODE_HOME").pipe(Config.option, Config.map(Option.getOrUndefined)),
  sshConnection: Config.String("SSH_CONNECTION").pipe(Config.option),
  sshTty: Config.String("SSH_TTY").pipe(Config.option),
});

/** Sends one request to the desktop app running on this machine as this user. */
export const requestDesktopApp = Effect.fn("cli.requestDesktopApp")(function* <
  Response extends { readonly requestId: string },
>(input: {
  readonly command: string;
  readonly baseDir: Option.Option<string>;
  readonly makeRequest: (context: {
    readonly requestId: string;
    readonly platform: DesktopAppActivationPlatform;
  }) => DesktopAppControlRequest;
  readonly isResponse: (value: unknown) => value is Response;
  readonly responseTimeoutMs: number;
}) {
  const { command, isResponse, responseTimeoutMs } = input;
  const environment = yield* appEnvironment;
  const platform = yield* HostProcess.Platform;
  if (Option.isSome(environment.sshConnection) || Option.isSome(environment.sshTty)) {
    return yield* new DesktopAppSshUnsupportedError({ command });
  }
  if (!isDesktopPlatform(platform)) {
    return yield* new DesktopAppPlatformUnsupportedError({ command, platform });
  }

  const path = yield* Path.Path;
  const configuredBaseDir = Option.getOrUndefined(input.baseDir) ?? environment.t3Home;
  const baseDir = yield* resolveBaseDir(configuredBaseDir);
  const allowDevFallback = Option.isNone(input.baseDir) && !environment.t3Home?.trim();
  const userId = yield* HostProcess.UserId;
  const resolveAddress = (stateSubdirectory: "userdata" | "dev") =>
    resolveDesktopAppControlAddress({
      stateDir: path.join(baseDir, stateSubdirectory),
      platform,
      tempDir: NodeOS.tmpdir(),
      userId,
      joinPath: path.join,
    });
  const random = yield* SecureRandom.SecureRandom;
  const requestId = yield* random.uuidV4();
  const address = resolveAddress("userdata");
  const fallbackAddress = allowDevFallback ? resolveAddress("dev") : undefined;

  return yield* Effect.tryPromise({
    try: () =>
      exchange({
        command,
        address,
        userId,
        platform,
        isResponse,
        responseTimeoutMs,
        ...(fallbackAddress === undefined ? {} : { fallbackAddress }),
        request: input.makeRequest({ requestId, platform }),
      }),
    catch: (cause) =>
      isDesktopAppNoAnswerError(cause)
        ? cause
        : new DesktopAppUnreachableError({
            command,
            candidateAddresses:
              fallbackAddress === undefined
                ? [address.address]
                : [address.address, fallbackAddress.address],
            requestId,
            cause,
          }),
  }).pipe(
    // A desktop app that is not running is an expected outcome: print its message, not a stack.
    Effect.catchIf(
      (error) => error._tag === "DesktopAppUnreachableError" && isSocketUnavailable(error.cause),
      (error) => Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
  );
});
