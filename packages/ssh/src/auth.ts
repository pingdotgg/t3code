// oxlint-disable effecttsgo/node-builtin-import -- Scoped loopback HTTP askpass bridge uses node:http and constant-time bearer token verification via node:crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SshPasswordPromptError } from "./errors.ts";

export interface SshPasswordRequest {
  readonly destination: string;
  readonly username: string | null;
  readonly prompt: string;
  readonly attempt: number;
  readonly kind?: "secret" | "notice";
  readonly cacheable?: boolean;
}

export type AskpassPromptKind = "reject" | "notice" | "ephemeral-secret" | "cacheable-secret";

const PRE_8_4_CONFIRM_PROMPT_PATTERN =
  /authenticity of host\b|Are you sure you want to continue connecting|\(yes\/no|Add key .* to agent\?/iu;

const NOTICE_PROMPT_PATTERN = /^Confirm user presence for key /u;

const EPHEMERAL_SECRET_PROMPT_PATTERN =
  /\b(?:pin|verification code|security code|sms code|one-time|otp|passcode|token|2fa|mfa|authenticator|duo|challenge|response)\b/iu;

export function normalizeAskpassPromptKey(prompt: string): string {
  return prompt.trim();
}

export function classifyAskpassPrompt(
  prompt: string,
  askpassPromptEnv?: string,
): AskpassPromptKind {
  const mode = askpassPromptEnv?.trim().toLowerCase() ?? "";
  if (mode === "confirm") {
    return "reject";
  }
  if (mode === "" && PRE_8_4_CONFIRM_PROMPT_PATTERN.test(prompt)) {
    return "reject";
  }
  if (mode === "none" || NOTICE_PROMPT_PATTERN.test(prompt.trim())) {
    return "notice";
  }
  if (EPHEMERAL_SECRET_PROMPT_PATTERN.test(prompt)) {
    return "ephemeral-secret";
  }
  return "cacheable-secret";
}

interface SshAskpassFile {
  readonly path: string;
  readonly contents: string;
  readonly mode?: number;
}

export interface SshAskpassHelperDescriptor {
  readonly helperPath: string;
  readonly files: ReadonlyArray<SshAskpassFile>;
}

export interface LiveSshAskpassSession {
  readonly env: Readonly<Record<string, string>>;
  readonly servedCacheKeys: ReadonlySet<string>;
  readonly getCancellationError: () => SshPasswordPromptError | null;
}

export interface LiveSshAskpassConfig {
  readonly destination: string;
  readonly username: string | null;
  readonly cache: Map<string, string>;
  readonly promptService: SshPasswordPromptShape | null;
  readonly onSession?: (session: LiveSshAskpassSession) => void;
}

export interface SshAuthOptions {
  readonly authSecret?: string | null;
  readonly batchMode?: "yes" | "no";
  readonly interactiveAuth?: boolean;
  readonly liveAskpass?: LiveSshAskpassConfig;
}

export interface SshPasswordPromptShape {
  readonly isAvailable: boolean;
  readonly request: (
    request: SshPasswordRequest,
  ) => Effect.Effect<string | null, SshPasswordPromptError>;
}

export class SshPasswordPrompt extends Context.Service<SshPasswordPrompt, SshPasswordPromptShape>()(
  "@t3tools/ssh/auth/SshPasswordPrompt",
) {
  static readonly disabledLayer = Layer.succeed(
    SshPasswordPrompt,
    SshPasswordPrompt.of({
      isAvailable: false,
      request: Effect.fn("SshPasswordPrompt.request")(function () {
        return Effect.succeed(null);
      }),
    }),
  );
}

export interface SshChildEnvironmentOptions {
  readonly interactiveAuth?: boolean;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly askpassDirectory?: string;
  readonly authSecret?: string | null;
  readonly liveAskpassEnv?: Readonly<Record<string, string>>;
}

const SSH_ASKPASS_DIR_NAME = "t3code-ssh-askpass";
const MAX_ASKPASS_BODY_BYTES = 64 * 1024;

const AskpassRequestBodySchema = Schema.fromJsonString(
  Schema.Struct({
    prompt: Schema.String,
    promptMode: Schema.optional(Schema.String),
  }),
);
const decodeAskpassRequestBody = Schema.decodeUnknownOption(AskpassRequestBodySchema);

const AskpassSecretResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    secret: Schema.String,
  }),
);
const encodeAskpassSecretResponse = Schema.encodeSync(AskpassSecretResponseSchema);

function isAuthorizedAskpassRequest(header: string | undefined, expected: Buffer): boolean {
  if (typeof header !== "string") {
    return false;
  }
  const actual = Buffer.from(header, "utf8");
  if (actual.length !== expected.length) {
    return false;
  }
  return NodeCrypto.timingSafeEqual(actual, expected);
}

function sendEmptyAskpassResponse(res: NodeHttp.ServerResponse, status: number): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(status);
  res.end();
}

function sendSecretAskpassResponse(res: NodeHttp.ServerResponse, secret: string): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const body = encodeAskpassSecretResponse({ secret });
  res.writeHead(statusOk, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

const statusOk = 200;

class SshAskpassServerError extends Schema.TaggedError<SshAskpassServerError>()(
  "SshAskpassServerError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const acquireLiveSshAskpass = Effect.fn("ssh/auth.acquireLiveSshAskpass")(function* (
  config: LiveSshAskpassConfig,
): Effect.fn.Return<LiveSshAskpassSession, SshAskpassServerError, Scope.Scope> {
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const expectedAuthHeader = Buffer.from(`Bearer ${token}`, "utf8");
  const servedCacheKeys = new Set<string>();
  const usedKeys = new Set<string>();
  const activeFibers = new Set<Fiber.Fiber<void, never>>();
  const hostDisplay = config.username
    ? `${config.username}@${config.destination}`
    : config.destination;
  let cancellationError: SshPasswordPromptError | null = null;
  let attempt = 0;
  let closed = false;

  const handleAskpassPayload = (rawBody: string, res: NodeHttp.ServerResponse): void => {
    if (closed || res.writableEnded || res.destroyed) {
      return;
    }
    const decoded = decodeAskpassRequestBody(rawBody);
    if (Option.isNone(decoded)) {
      sendEmptyAskpassResponse(res, 400);
      return;
    }
    if (cancellationError !== null) {
      sendEmptyAskpassResponse(res, 409);
      return;
    }
    const { prompt, promptMode } = decoded.value;
    const classification = classifyAskpassPrompt(prompt, promptMode);

    if (classification === "reject") {
      sendEmptyAskpassResponse(res, 403);
      return;
    }

    const promptKey = normalizeAskpassPromptKey(prompt);
    if (
      classification === "cacheable-secret" &&
      !usedKeys.has(promptKey) &&
      config.cache.has(promptKey)
    ) {
      const cachedSecret = config.cache.get(promptKey);
      if (cachedSecret !== undefined) {
        usedKeys.add(promptKey);
        servedCacheKeys.add(promptKey);
        sendSecretAskpassResponse(res, cachedSecret);
        return;
      }
    }

    const promptService = config.promptService;
    if (promptService === null || !promptService.isAvailable) {
      sendEmptyAskpassResponse(res, 403);
      return;
    }

    attempt += 1;
    const currentAttempt = attempt;
    let settled = false;
    let clientClosed = false;
    let fiber: Fiber.Fiber<void, never> | undefined;

    const onResponseClose = () => {
      if (settled || res.writableEnded) {
        return;
      }
      clientClosed = true;
      if (fiber !== undefined) {
        runFork(Fiber.interrupt(fiber));
      }
    };
    res.once("close", onResponseClose);

    const startedFiber = runFork(
      promptService
        .request({
          destination: config.destination,
          username: config.username,
          prompt,
          attempt: currentAttempt,
          kind: classification === "notice" ? "notice" : "secret",
          cacheable: classification === "cacheable-secret",
        })
        .pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              settled = true;
              res.removeListener("close", onResponseClose);
              if (fiber !== undefined) {
                activeFibers.delete(fiber);
              }
              if (closed || clientClosed || res.writableEnded || res.destroyed) {
                return;
              }
              if (Exit.isFailure(exit)) {
                if (Cause.hasInterruptsOnly(exit.cause)) {
                  sendEmptyAskpassResponse(res, 409);
                  return;
                }
                const errorOpt = Cause.findErrorOption(exit.cause);
                cancellationError ??= Option.isSome(errorOpt)
                  ? errorOpt.value
                  : new SshPasswordPromptError({
                      message: `SSH authentication cancelled for ${hostDisplay}.`,
                      cause: Cause.squash(exit.cause),
                    });
                sendEmptyAskpassResponse(res, 409);
                return;
              }
              if (exit.value === null) {
                cancellationError ??= new SshPasswordPromptError({
                  message: `SSH authentication cancelled for ${hostDisplay}.`,
                });
                sendEmptyAskpassResponse(res, 409);
                return;
              }
              if (classification === "notice") {
                sendEmptyAskpassResponse(res, 204);
                return;
              }
              if (classification === "cacheable-secret") {
                usedKeys.add(promptKey);
                if (exit.value.length > 0) {
                  config.cache.set(promptKey, exit.value);
                }
              }
              sendSecretAskpassResponse(res, exit.value);
            }),
          ),
          Effect.ignore,
        ),
    );
    fiber = startedFiber;
    if (!settled) {
      activeFibers.add(startedFiber);
      if (closed || clientClosed) {
        runFork(Fiber.interrupt(startedFiber));
      }
    }
  };

  const server = NodeHttp.createServer((req, res) => {
    if (closed) {
      sendEmptyAskpassResponse(res, 503);
      return;
    }
    if (req.url !== "/askpass") {
      sendEmptyAskpassResponse(res, 404);
      return;
    }
    if (req.method !== "POST") {
      sendEmptyAskpassResponse(res, 405);
      return;
    }
    if (!isAuthorizedAskpassRequest(req.headers.authorization, expectedAuthHeader)) {
      sendEmptyAskpassResponse(res, 401);
      return;
    }

    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge) {
        return;
      }
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buffer.length;
      if (totalBytes > MAX_ASKPASS_BODY_BYTES) {
        tooLarge = true;
        sendEmptyAskpassResponse(res, 400);
        req.resume();
        return;
      }
      chunks.push(buffer);
    });
    req.on("error", () => {
      sendEmptyAskpassResponse(res, 400);
    });
    req.on("end", () => {
      if (tooLarge || res.writableEnded || res.destroyed) {
        return;
      }
      handleAskpassPayload(Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  server.requestTimeout = 0;
  server.keepAliveTimeout = 1_000;

  const port = yield* Effect.acquireRelease(
    Effect.callback<number, SshAskpassServerError>((resume) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        resume(Effect.fail(new SshAskpassServerError({ message: error.message, cause: error })));
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const address = server.address();
        if (address === null || typeof address === "string") {
          resume(
            Effect.fail(
              new SshAskpassServerError({
                message: "SSH askpass server did not bind to a loopback port.",
              }),
            ),
          );
          return;
        }
        resume(Effect.succeed(address.port));
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    }),
    () =>
      Effect.gen(function* () {
        closed = true;
        const fibers = [...activeFibers];
        activeFibers.clear();
        if (fibers.length > 0) {
          yield* Effect.forEach(fibers, Fiber.interrupt, {
            concurrency: "unbounded",
            discard: true,
          }).pipe(Effect.ignore);
        }
        yield* Effect.callback<void>((resume) => {
          if (!server.listening) {
            resume(Effect.void);
            return;
          }
          server.closeAllConnections?.();
          server.close(() => resume(Effect.void));
        }).pipe(Effect.ignore);
      }),
  );

  const session: LiveSshAskpassSession = {
    env: {
      T3_SSH_ASKPASS_URL: `http://127.0.0.1:${port}/askpass`,
      T3_SSH_ASKPASS_TOKEN: token,
    },
    servedCacheKeys,
    getCancellationError: () => cancellationError,
  };
  config.onSession?.(session);
  return session;
});

function joinSshAskpassPath(
  directory: string,
  fileName: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  return platform === "win32" ? `${trimmed}\\${fileName}` : `${trimmed}/${fileName}`;
}

const ASKPASS_POSIX_SCRIPT = `#!/bin/sh
# Invoked by ssh via SSH_ASKPASS. In live mode, delegates to ssh-askpass.cjs
# over the scoped loopback bridge; otherwise answers from T3_SSH_AUTH_SECRET.
if [ "\${T3_SSH_ASKPASS_URL+x}" = "x" ] && [ -n "$T3_SSH_ASKPASS_URL" ]; then
  export ELECTRON_RUN_AS_NODE=1
  exec "$T3_SSH_ASKPASS_EXEC" "$T3_SSH_ASKPASS_SCRIPT" "$@"
fi
if [ "\${T3_SSH_AUTH_SECRET+x}" = "x" ]; then
  printf "%s\\n" "$T3_SSH_AUTH_SECRET"
  exit 0
fi
printf 'T3 Code ssh-askpass invoked without T3_SSH_AUTH_SECRET.\\n' >&2
exit 1
`;

// Shared across platforms: Win32-OpenSSH starts `"<node>" "<this file>"` directly;
// POSIX and Cygwin/MSYS ssh exec ssh-askpass.sh which forwards to this script in
// live askpass mode. Falls back to T3_SSH_AUTH_SECRET when T3_SSH_ASKPASS_URL is absent.
const ASKPASS_NODE_SCRIPT = `"use strict";
const askpassUrl = process.env.T3_SSH_ASKPASS_URL;
const askpassToken = process.env.T3_SSH_ASKPASS_TOKEN;

if (askpassUrl && askpassToken) {
  const http = require("node:http");
  const prompt = process.argv.slice(2).join(" ");
  const promptMode = process.env.SSH_ASKPASS_PROMPT || "";
  const payload = JSON.stringify({ prompt, promptMode });

  let settled = false;
  const finish = (code, stdout) => {
    if (settled) return;
    settled = true;
    if (typeof stdout === "string") {
      process.stdout.write(stdout, () => process.exit(code));
    } else {
      process.exit(code);
    }
  };

  let req;
  try {
    const url = new URL(askpassUrl);
    req = http.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(payload),
          authorization: "Bearer " + askpassToken,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode === 204) {
            finish(0);
            return;
          }
          if (res.statusCode === 200) {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              if (body && typeof body.secret === "string") {
                finish(0, body.secret + "\\n");
                return;
              }
            } catch {}
          }
          finish(1);
        });
        res.on("error", () => finish(1));
        res.on("close", () => finish(1));
      },
    );
  } catch {
    finish(1);
    return;
  }

  const abort = () => {
    if (settled) return;
    settled = true;
    try {
      req.destroy();
    } catch {}
    process.exit(1);
  };
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);
  req.on("error", () => finish(1));
  req.end(payload);
  return;
}

if ("T3_SSH_AUTH_SECRET" in process.env) {
  process.stdout.write((process.env.T3_SSH_AUTH_SECRET || "") + "\\n");
  process.exit(0);
}
process.stderr.write("T3 Code ssh-askpass invoked without T3_SSH_AUTH_SECRET.\\n");
process.exit(1);
`;

const buildSshAskpassHelperDescriptor = Effect.fn("ssh/auth.buildSshAskpassHelperDescriptor")(
  function* (input: {
    readonly directory: string;
  }): Effect.fn.Return<SshAskpassHelperDescriptor, never, Path.Path> {
    const platform = yield* HostProcess.Platform;
    const path = yield* Path.Path;
    const directory = input.directory;

    if (platform === "win32") {
      const helperPath = joinSshAskpassPath(directory, "ssh-askpass.cjs", platform);
      return {
        helperPath,
        files: [
          { path: helperPath, contents: ASKPASS_NODE_SCRIPT },
          {
            path: joinSshAskpassPath(directory, "ssh-askpass.sh", platform),
            contents: ASKPASS_POSIX_SCRIPT,
          },
        ],
      };
    }

    const helperPath = path.join(directory, "ssh-askpass.sh");
    return {
      helperPath,
      files: [
        {
          path: helperPath,
          contents: ASKPASS_POSIX_SCRIPT,
          mode: 0o700,
        },
        {
          path: path.join(directory, "ssh-askpass.cjs"),
          contents: ASKPASS_NODE_SCRIPT,
          mode: 0o600,
        },
      ],
    };
  },
);

const ensureSshAskpassHelpers = Effect.fn("ssh/auth.ensureSshAskpassHelpers")(function* (input: {
  readonly directory: string;
}): Effect.fn.Return<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const descriptor = yield* buildSshAskpassHelperDescriptor(input);
  const platform = yield* HostProcess.Platform;

  yield* fs.makeDirectory(path.dirname(descriptor.helperPath), { recursive: true });

  for (const file of descriptor.files) {
    const existing = yield* fs.exists(file.path);
    const current = existing ? yield* fs.readFileString(file.path) : null;
    if (current !== file.contents) {
      yield* fs.writeFileString(file.path, file.contents);
    }
    if (file.mode !== undefined && platform !== "win32") {
      yield* fs.chmod(file.path, file.mode);
    }
  }

  return descriptor.helperPath;
});

// Keep setup serialized through cancellation so writes finish before another command uses the helper.
let defaultSshAskpassRuntimeDirectory: string | undefined;
const defaultSshAskpassLock = Semaphore.makeUnsafe(1);

const ensureDefaultSshAskpassHelpers = Effect.fn("ssh/auth.ensureDefaultSshAskpassHelpers")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const userId = yield* HostProcess.UserId;
    let runtimeDirectory = defaultSshAskpassRuntimeDirectory;
    if (runtimeDirectory !== undefined) {
      const cached = runtimeDirectory;
      const reusable = yield* Effect.all([fs.realPath(cached), fs.stat(cached)]).pipe(
        Effect.map(
          ([resolved, info]) =>
            resolved === cached &&
            info.type === "Directory" &&
            (userId === undefined || Option.getOrUndefined(info.uid) === userId),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (!reusable) {
        runtimeDirectory = undefined;
      }
    }
    runtimeDirectory ??= yield* fs.realPath(
      yield* fs.makeTempDirectory({ prefix: "t3code-ssh-runtime-" }),
    );
    const helperPath = yield* ensureSshAskpassHelpers({
      directory: path.join(runtimeDirectory, SSH_ASKPASS_DIR_NAME),
    });
    defaultSshAskpassRuntimeDirectory = runtimeDirectory;
    return helperPath;
  },
  (effect) => defaultSshAskpassLock.withPermit(Effect.uninterruptible(effect)),
);

// Anything that does not identify as Win32-OpenSSH gets the shell helper. A client that cannot
// start it fails to authenticate.
const isWin32OpenSsh = Effect.fn("ssh/auth.isWin32OpenSsh")(
  function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(ChildProcess.make("ssh.exe", ["-V"]));
    const banner = yield* handle.stderr.pipe(Stream.decodeText(), Stream.mkString);
    return banner.includes("OpenSSH_for_Windows");
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

export const buildSshChildEnvironment = Effect.fn("ssh/auth.buildSshChildEnvironment")(function* (
  input: SshChildEnvironmentOptions = {},
): Effect.fn.Return<
  NodeJS.ProcessEnv,
  PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const baseEnv = { ...input.baseEnv };
  if (!input.interactiveAuth) {
    return baseEnv;
  }

  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const hostDisplay = input.baseEnv
    ? input.baseEnv.DISPLAY
    : yield* Config.String("DISPLAY").pipe(
        Config.option,
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.map(Option.getOrUndefined),
      );
  const helperPath =
    input.askpassDirectory === undefined
      ? yield* ensureDefaultSshAskpassHelpers()
      : yield* ensureSshAskpassHelpers({ directory: input.askpassDirectory });

  const authSecretEnv =
    input.authSecret === undefined ? {} : { T3_SSH_AUTH_SECRET: input.authSecret ?? "" };

  if (platform === "win32") {
    // Live askpass is only used when SshPasswordPrompt is provided (Electron/Node), not in single-executable CLI builds.
    if (!(yield* isWin32OpenSsh())) {
      const liveEnv: NodeJS.ProcessEnv =
        input.liveAskpassEnv === undefined
          ? {}
          : {
              ...input.liveAskpassEnv,
              T3_SSH_ASKPASS_EXEC: yield* HostProcess.ExecutablePath,
              T3_SSH_ASKPASS_SCRIPT: helperPath,
            };
      return {
        ...baseEnv,
        SSH_ASKPASS: helperPath.replace(/\.cjs$/u, ".sh"),
        SSH_ASKPASS_REQUIRE: "force",
        ...liveEnv,
        ...authSecretEnv,
      };
    }
    // Win32-OpenSSH uses a value that starts with a quote as the command line as written; an
    // unquoted one is split after a lower-case ".exe" only. The single-executable t3.exe ignores
    // a script argument, so it loads the legacy helper through NODE_OPTIONS instead.
    const execPath = yield* HostProcess.ExecutablePath;
    const preload =
      input.liveAskpassEnv === undefined && (yield* HostProcess.IsExecutable)
        ? { NODE_OPTIONS: `--require "${helperPath.replaceAll("\\", "/")}"` }
        : {};
    const liveEnv: NodeJS.ProcessEnv =
      input.liveAskpassEnv === undefined
        ? {}
        : {
            ...input.liveAskpassEnv,
            T3_SSH_ASKPASS_EXEC: execPath,
            T3_SSH_ASKPASS_SCRIPT: helperPath,
          };
    return {
      ...baseEnv,
      SSH_ASKPASS: `"${execPath}" "${helperPath}"`,
      SSH_ASKPASS_REQUIRE: "force",
      ELECTRON_RUN_AS_NODE: "1",
      ...preload,
      ...liveEnv,
      ...authSecretEnv,
    };
  }

  const scriptPath = path.join(path.dirname(helperPath), "ssh-askpass.cjs");
  const liveEnv: NodeJS.ProcessEnv =
    input.liveAskpassEnv === undefined
      ? {}
      : {
          ...input.liveAskpassEnv,
          T3_SSH_ASKPASS_EXEC: yield* HostProcess.ExecutablePath,
          T3_SSH_ASKPASS_SCRIPT: scriptPath,
        };

  return {
    ...baseEnv,
    SSH_ASKPASS: helperPath,
    SSH_ASKPASS_REQUIRE: "force",
    ...liveEnv,
    ...authSecretEnv,
    ...(baseEnv.DISPLAY || hostDisplay ? {} : { DISPLAY: "t3code" }),
  };
});

export function isSshAuthFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  return (
    /permission denied \((?:publickey|password|keyboard-interactive|hostbased|gssapi-with-mic)[^)]*\)/u.test(
      normalized,
    ) ||
    /authentication failed/u.test(normalized) ||
    /too many authentication failures/u.test(normalized)
  );
}

// A local agent signing failure cannot be remedied by the remote account password.
export function isSshAgentSigningFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /sign_and_send_pubkey: signing failed(?: for [^\n]* from agent:|: (?:agent refused operation|communication with agent failed))/u.test(
    message,
  );
}
