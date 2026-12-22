// oxlint-disable effecttsgo/node-builtin-import -- ssh starts the askpass helper itself, so the bridge back is a loopback node:http server guarded by a node:crypto token.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { SshPasswordPromptError } from "./errors.ts";

export interface SshPasswordRequest {
  readonly destination: string;
  readonly username: string | null;
  readonly prompt: string;
  readonly attempt: number;
  /** A notice asks for a touch on the security key and takes no answer. */
  readonly kind: "secret" | "notice";
  readonly cacheable: boolean;
}

type AskpassPromptKind = "reject" | "notice" | "ephemeral-secret" | "cacheable-secret";

// OpenSSH before 8.4 does not set SSH_ASKPASS_PROMPT, so its confirmations are known by their text.
const CONFIRM_PROMPT_PATTERN =
  /authenticity of host\b|Are you sure you want to continue connecting|\(yes\/no|Add key .* to agent\?/iu;

const NOTICE_PROMPT_PATTERN = /^Confirm user presence for key /u;

// These name a key path or host, which may itself contain a word from the pattern below.
const REUSABLE_SECRET_PROMPT_PATTERN = /^Enter passphrase for |'s password:\s*$/u;

const ONE_TIME_SECRET_PROMPT_PATTERN =
  /\b(?:pin|code|one-time|otp|passcode|token|2fa|mfa|authenticator|duo|challenge|response)\b/iu;

// OpenSSH puts the login in front of a keyboard-interactive prompt.
const KEYBOARD_INTERACTIVE_PREFIX_PATTERN = /^\([^)]*\) /u;

export function classifyAskpassPrompt(prompt: string, promptMode = ""): AskpassPromptKind {
  if (promptMode === "confirm" || (promptMode === "" && CONFIRM_PROMPT_PATTERN.test(prompt))) {
    return "reject";
  }
  if (promptMode === "none" || NOTICE_PROMPT_PATTERN.test(prompt)) {
    return "notice";
  }
  if (REUSABLE_SECRET_PROMPT_PATTERN.test(prompt)) {
    return "cacheable-secret";
  }
  return ONE_TIME_SECRET_PROMPT_PATTERN.test(
    prompt.replace(KEYBOARD_INTERACTIVE_PREFIX_PATTERN, ""),
  )
    ? "ephemeral-secret"
    : "cacheable-secret";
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

export interface LiveSshAskpassConfig {
  readonly destination: string;
  readonly username: string | null;
  /** Reusable answers for this target, by prompt text. */
  readonly cache: Map<string, string>;
  /** Null answers from the cache only. */
  readonly promptService: SshPasswordPromptShape | null;
  /** Skip every login that needs a secret. ssh still announces a touch in batch mode. */
  readonly batchMode: boolean;
  /** The helper files, when a caller already prepares them. */
  readonly client?: Effect.Effect<SshAskpassClient, PlatformError.PlatformError>;
  /** How many prompts wait for the user. Deadlines pause meanwhile. */
  readonly openPrompts?: SubscriptionRef.SubscriptionRef<number>;
}

/** Without `liveAskpass`, ssh runs in batch mode and fails instead of asking. */
export interface SshAuthOptions {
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
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly client?: Effect.Effect<SshAskpassClient, PlatformError.PlatformError>;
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

const encodeAskpassSecretResponse = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ secret: Schema.String })),
);

interface AskpassReply {
  readonly status: number;
  readonly secret?: string;
}

function isAuthorizedAskpassRequest(header: string | undefined, expected: Buffer): boolean {
  const actual = Buffer.from(header ?? "", "utf8");
  return actual.length === expected.length && NodeCrypto.timingSafeEqual(actual, expected);
}

function sendAskpassReply(res: NodeHttp.ServerResponse, reply: AskpassReply): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(reply.status);
  res.end(
    reply.secret === undefined ? undefined : encodeAskpassSecretResponse({ secret: reply.secret }),
  );
}

export class SshAskpassServerError extends Schema.TaggedError<SshAskpassServerError>()(
  "SshAskpassServerError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to start the SSH askpass server.";
  }
}

/** Serves the prompts of one ssh process until the scope closes, and returns the env it needs. */
export const acquireLiveSshAskpass = Effect.fn("ssh/auth.acquireLiveSshAskpass")(function* (
  config: LiveSshAskpassConfig,
): Effect.fn.Return<Readonly<Record<string, string>>, SshAskpassServerError, Scope.Scope> {
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const expectedAuthHeader = Buffer.from(`Bearer ${token}`, "utf8");
  let cancelled = false;
  let attempt = 0;

  // The enclosing ssh run owns the span for each prompt.
  const answer = Effect.fnUntraced(function* (body: string): Effect.fn.Return<AskpassReply> {
    const request = Option.getOrUndefined(decodeAskpassRequestBody(body));
    if (request === undefined) {
      return { status: 400 };
    }
    if (cancelled) {
      return { status: 409 };
    }
    const kind = classifyAskpassPrompt(request.prompt, request.promptMode);
    if (kind === "reject") {
      return { status: 403 };
    }
    if (config.promptService === null || (config.batchMode && kind !== "notice")) {
      return { status: 403 };
    }
    const cacheable = kind === "cacheable-secret";
    attempt += 1;
    const secret = yield* config.promptService
      .request({
        destination: config.destination,
        username: config.username,
        prompt: request.prompt,
        attempt,
        kind: kind === "notice" ? "notice" : "secret",
        cacheable,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (secret === null) {
      cancelled = true;
      return { status: 409 };
    }
    if (kind === "notice") {
      return { status: 204 };
    }
    if (cacheable && secret !== "") {
      config.cache.set(request.prompt, secret);
    }
    return { status: 200, secret };
  });

  const runFork = yield* FiberSet.makeRuntime<never>();
  const server = NodeHttp.createServer((req, res) => {
    if (
      req.method !== "POST" ||
      !isAuthorizedAskpassRequest(req.headers.authorization, expectedAuthHeader)
    ) {
      sendAskpassReply(res, { status: 401 });
      return;
    }
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_ASKPASS_BODY_BYTES) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const fiber = runFork(
        answer(Buffer.concat(chunks).toString("utf8")).pipe(
          Effect.map((reply) => sendAskpassReply(res, reply)),
        ),
      );
      // ssh kills the helper of a touch notice once the key was touched.
      res.once("close", () => fiber.interruptUnsafe());
    });
  });
  // The helper's request stays open for as long as the user takes.
  server.requestTimeout = 0;

  const port = yield* Effect.acquireRelease(
    Effect.callback<number, SshAskpassServerError>((resume) => {
      server.once("error", (cause) => resume(Effect.fail(new SshAskpassServerError({ cause }))));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resume(
          address === null || typeof address === "string"
            ? Effect.die("The SSH askpass server has no TCP port.")
            : Effect.succeed(address.port),
        );
      });
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  );

  return {
    T3_SSH_ASKPASS_URL: `http://127.0.0.1:${port}/askpass`,
    T3_SSH_ASKPASS_TOKEN: token,
    // The helper prints these itself, so a remembered answer needs no Node process on POSIX.
    T3_SSH_ASKPASS_CACHED: String(config.cache.size),
    ...Object.fromEntries(
      [...config.cache].flatMap(([prompt, secret], index) => [
        [`T3_SSH_ASKPASS_PROMPT_${index + 1}`, prompt],
        [`T3_SSH_ASKPASS_ANSWER_${index + 1}`, secret],
      ]),
    ),
  };
});

/** Completes after `durationMs` without an open prompt. A closed prompt starts it over. */
export const awaitSshDeadline = (
  openPrompts: SubscriptionRef.SubscriptionRef<number> | undefined,
  durationMs: number,
): Effect.Effect<void> =>
  openPrompts === undefined
    ? Effect.sleep(durationMs)
    : SubscriptionRef.changes(openPrompts).pipe(
        Stream.switchMap((open) =>
          open > 0 ? Stream.never : Stream.fromEffect(Effect.sleep(durationMs)),
        ),
        Stream.runHead,
        Effect.asVoid,
      );

function joinSshAskpassPath(
  directory: string,
  fileName: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  return platform === "win32" ? `${trimmed}\\${fileName}` : `${trimmed}/${fileName}`;
}

const ASKPASS_POSIX_SCRIPT = `#!/bin/sh
# ssh runs this through SSH_ASKPASS. It hands a prompt without a remembered answer to
# ssh-askpass.cjs.
i=1
while [ "$i" -le "\${T3_SSH_ASKPASS_CACHED:-0}" ]; do
  eval "prompt=\\$T3_SSH_ASKPASS_PROMPT_$i answer=\\$T3_SSH_ASKPASS_ANSWER_$i"
  if [ "$1" = "$prompt" ]; then
    printf '%s\\n' "$answer"
    exit 0
  fi
  i=$((i + 1))
done
export ELECTRON_RUN_AS_NODE=1
exec "$T3_SSH_ASKPASS_EXEC" "$T3_SSH_ASKPASS_SCRIPT" "$@"
`;

// Win32-OpenSSH starts this file with node directly; every other ssh goes through ssh-askpass.sh.
const ASKPASS_NODE_SCRIPT = `"use strict";
const http = require("node:http");

const prompt = process.argv.slice(2).join(" ");
for (let i = 1; i <= Number(process.env.T3_SSH_ASKPASS_CACHED); i++) {
  if (process.env["T3_SSH_ASKPASS_PROMPT_" + i] === prompt) {
    process.stdout.write(process.env["T3_SSH_ASKPASS_ANSWER_" + i] + "\\n");
    return;
  }
}

const payload = JSON.stringify({
  prompt,
  promptMode: process.env.SSH_ASKPASS_PROMPT || "",
});
const fail = () => process.exit(1);

const req = http.request(
  process.env.T3_SSH_ASKPASS_URL,
  {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
      authorization: "Bearer " + process.env.T3_SSH_ASKPASS_TOKEN,
    },
  },
  (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("error", fail);
    res.on("end", () => {
      if (res.statusCode === 204) process.exit(0);
      if (res.statusCode !== 200) fail();
      const { secret } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      process.stdout.write(secret + "\\n", () => process.exit(0));
    });
  },
);
req.on("error", fail);
req.end(payload);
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

const win32OpenSshBySpawner = new WeakMap<
  ChildProcessSpawner.ChildProcessSpawner["Service"],
  boolean
>();

// Anything that does not identify as Win32-OpenSSH gets the shell helper. A client that cannot
// start it fails to authenticate. Every connect needs to know, so the answer is kept.
const isWin32OpenSsh = Effect.fn("ssh/auth.isWin32OpenSsh")(
  function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const known = win32OpenSshBySpawner.get(spawner);
    if (known !== undefined) {
      return known;
    }
    const handle = yield* spawner.spawn(ChildProcess.make("ssh.exe", ["-V"]));
    const banner = yield* handle.stderr.pipe(Stream.decodeText(), Stream.mkString);
    const isWin32 = banner.includes("OpenSSH_for_Windows");
    win32OpenSshBySpawner.set(spawner, isWin32);
    return isWin32;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

export interface SshAskpassClient {
  readonly helperPath: string;
  readonly isWin32OpenSsh: boolean;
}

export const prepareSshAskpassClient = Effect.fn("ssh/auth.prepareSshAskpassClient")(function* (
  directory?: string,
): Effect.fn.Return<
  SshAskpassClient,
  PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const platform = yield* HostProcess.Platform;
  return yield* Effect.all(
    {
      helperPath:
        directory === undefined
          ? ensureDefaultSshAskpassHelpers()
          : ensureSshAskpassHelpers({ directory }),
      isWin32OpenSsh: platform === "win32" ? isWin32OpenSsh() : Effect.succeed(false),
    },
    { concurrency: "unbounded" },
  );
});

export const buildSshChildEnvironment = Effect.fn("ssh/auth.buildSshChildEnvironment")(function* (
  input: SshChildEnvironmentOptions = {},
): Effect.fn.Return<
  NodeJS.ProcessEnv,
  PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const baseEnv = { ...input.baseEnv };
  if (input.liveAskpassEnv === undefined) {
    return baseEnv;
  }

  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const execPath = yield* HostProcess.ExecutablePath;
  const hostDisplay = input.baseEnv
    ? input.baseEnv.DISPLAY
    : yield* Config.String("DISPLAY").pipe(
        Config.option,
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.map(Option.getOrUndefined),
      );
  const client = yield* input.client ?? prepareSshAskpassClient();
  const { helperPath } = client;

  if (platform === "win32") {
    const env = {
      ...baseEnv,
      ...input.liveAskpassEnv,
      SSH_ASKPASS_REQUIRE: "force",
      T3_SSH_ASKPASS_EXEC: execPath,
      T3_SSH_ASKPASS_SCRIPT: helperPath,
    };
    // Win32-OpenSSH uses a value that starts with a quote as the command line as written; an
    // unquoted one is split after a lower-case ".exe" only.
    return client.isWin32OpenSsh
      ? { ...env, SSH_ASKPASS: `"${execPath}" "${helperPath}"`, ELECTRON_RUN_AS_NODE: "1" }
      : { ...env, SSH_ASKPASS: helperPath.replace(/\.cjs$/u, ".sh") };
  }

  return {
    ...baseEnv,
    ...input.liveAskpassEnv,
    SSH_ASKPASS: helperPath,
    SSH_ASKPASS_REQUIRE: "force",
    T3_SSH_ASKPASS_EXEC: execPath,
    T3_SSH_ASKPASS_SCRIPT: path.join(path.dirname(helperPath), "ssh-askpass.cjs"),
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
