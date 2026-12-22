// oxlint-disable effecttsgo/node-builtin-import -- ssh reaches the app through a loopback Node listener that its askpass helper posts to.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SshCommandError, SshPasswordPromptError } from "./errors.ts";

export interface SshPasswordRequest {
  readonly destination: string;
  readonly username: string | null;
  readonly prompt: string;
  readonly attempt: number;
  /** A notice asks for no answer: it stays up until ssh is done, e.g. with a security key touch. */
  readonly kind?: "secret" | "notice";
  /** False for answers that are used once, such as a PIN or a verification code. */
  readonly cacheable?: boolean;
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

/** How the askpass helper of one ssh process answers. Without `endpoint` it only replays `cached`. */
export interface SshAskpassOptions {
  readonly endpoint?: { readonly url: string; readonly token: string };
  /** Answers remembered for this host, keyed by the exact prompt ssh printed. */
  readonly cached: ReadonlyMap<string, string>;
}

export interface SshAuthOptions {
  readonly batchMode?: "yes" | "no";
  readonly askpass?: SshAskpassOptions;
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
  readonly askpass?: SshAskpassOptions;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly askpassDirectory?: string;
}

const SSH_ASKPASS_DIR_NAME = "t3code-ssh-askpass";

function joinSshAskpassPath(
  directory: string,
  fileName: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  return platform === "win32" ? `${trimmed}\\${fileName}` : `${trimmed}/${fileName}`;
}

// ssh starts the helper once per prompt, with the prompt as its argument and SSH_ASKPASS_PROMPT
// set to "none" for a notice or "confirm" for a yes/no question. A remembered answer is printed
// only for the exact prompt it was given to, so a password never lands in a PIN prompt. Every
// other prompt goes to the app through the Node helper.
const ASKPASS_POSIX_SCRIPT = `#!/bin/sh
if [ -z "\${SSH_ASKPASS_PROMPT-}" ]; then
  i=0
  while [ "$i" -lt "\${T3_SSH_ASKPASS_CACHED:-0}" ]; do
    eval "cached_prompt=\\\${T3_SSH_ASKPASS_PROMPT_$i-} cached_answer=\\\${T3_SSH_ASKPASS_ANSWER_$i-}"
    if [ "$cached_prompt" = "$1" ]; then
      printf "%s\\n" "$cached_answer"
      exit 0
    fi
    i=$((i + 1))
  done
fi
if [ -n "\${T3_SSH_ASKPASS_URL-}" ] && [ -n "\${T3_SSH_ASKPASS_NODE-}" ]; then
  ELECTRON_RUN_AS_NODE=1 exec "$T3_SSH_ASKPASS_NODE" "$T3_SSH_ASKPASS_SCRIPT" "$1"
fi
exit 1
`;

// Windows has no helper form every ssh can start. Win32-OpenSSH starts `"<node>" "<this file>"`
// directly; Cygwin/MSYS ssh (Git for Windows) execs ssh-askpass.sh through its own sh.
const ASKPASS_NODE_SCRIPT = `const env = process.env;
const hint = env.SSH_ASKPASS_PROMPT || "";
const prompt = process.argv.slice(2).pop() || "";
if (hint === "") {
  const cached = Number.parseInt(env.T3_SSH_ASKPASS_CACHED || "0", 10) || 0;
  for (let i = 0; i < cached; i += 1) {
    if (env["T3_SSH_ASKPASS_PROMPT_" + i] === prompt) {
      require("node:fs").writeSync(1, (env["T3_SSH_ASKPASS_ANSWER_" + i] || "") + "\\n");
      process.exit(0);
    }
  }
}
if (!env.T3_SSH_ASKPASS_URL) {
  process.exit(1);
}
const body = JSON.stringify({ hint, prompt });
const request = require("node:http").request(
  env.T3_SSH_ASKPASS_URL,
  {
    method: "POST",
    headers: {
      authorization: "Bearer " + (env.T3_SSH_ASKPASS_TOKEN || ""),
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    },
  },
  (response) => {
    let answer = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => {
      answer += chunk;
    });
    response.on("end", () => {
      if (response.statusCode !== 200) {
        process.exit(1);
      }
      process.stdout.write(answer + "\\n", () => process.exit(0));
    });
  },
);
request.on("error", () => process.exit(1));
request.end(body);
`;

const buildSshAskpassHelperDescriptor = Effect.fn("ssh/auth.buildSshAskpassHelperDescriptor")(
  function* (input: {
    readonly directory: string;
  }): Effect.fn.Return<SshAskpassHelperDescriptor, never, Path.Path> {
    const platform = yield* HostProcess.Platform;
    const path = yield* Path.Path;
    const directory = input.directory;

    const nodeHelperPath =
      platform === "win32"
        ? joinSshAskpassPath(directory, "ssh-askpass.cjs", platform)
        : path.join(directory, "ssh-askpass.cjs");
    const shellHelperPath =
      platform === "win32"
        ? joinSshAskpassPath(directory, "ssh-askpass.sh", platform)
        : path.join(directory, "ssh-askpass.sh");
    return {
      helperPath: platform === "win32" ? nodeHelperPath : shellHelperPath,
      files: [
        { path: nodeHelperPath, contents: ASKPASS_NODE_SCRIPT },
        { path: shellHelperPath, contents: ASKPASS_POSIX_SCRIPT, mode: 0o700 },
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
  const askpass = input.askpass;
  if (askpass === undefined) {
    return baseEnv;
  }

  const platform = yield* HostProcess.Platform;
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
  const nodeHelperPath = helperPath.replace(/\.sh$/u, ".cjs");

  const askpassEnv: Record<string, string> = {
    SSH_ASKPASS_REQUIRE: "force",
    T3_SSH_ASKPASS_CACHED: String(askpass.cached.size),
    // The app's own binary runs the Node helper.
    T3_SSH_ASKPASS_NODE: yield* HostProcess.ExecutablePath,
    T3_SSH_ASKPASS_SCRIPT: nodeHelperPath,
  };
  let index = 0;
  for (const [prompt, answer] of askpass.cached) {
    askpassEnv[`T3_SSH_ASKPASS_PROMPT_${index}`] = prompt;
    askpassEnv[`T3_SSH_ASKPASS_ANSWER_${index}`] = answer;
    index += 1;
  }
  if (askpass.endpoint !== undefined) {
    askpassEnv.T3_SSH_ASKPASS_URL = askpass.endpoint.url;
    askpassEnv.T3_SSH_ASKPASS_TOKEN = askpass.endpoint.token;
  }

  if (platform === "win32") {
    // Win32-OpenSSH uses a value that starts with a quote as the command line as written; an
    // unquoted one is split after a lower-case ".exe" only. The single-executable t3.exe ignores
    // a script argument, so it loads the helper through NODE_OPTIONS instead.
    const preload = (yield* HostProcess.IsExecutable)
      ? { NODE_OPTIONS: `--require "${nodeHelperPath.replaceAll("\\", "/")}"` }
      : {};
    return {
      ...baseEnv,
      ...askpassEnv,
      ELECTRON_RUN_AS_NODE: "1",
      ...preload,
      SSH_ASKPASS: (yield* isWin32OpenSsh())
        ? `"${askpassEnv.T3_SSH_ASKPASS_NODE}" "${nodeHelperPath}"`
        : nodeHelperPath.replace(/\.cjs$/u, ".sh"),
    };
  }

  return {
    ...baseEnv,
    ...askpassEnv,
    SSH_ASKPASS: helperPath,
    ...(baseEnv.DISPLAY || hostDisplay ? {} : { DISPLAY: "t3code" }),
  };
});

export type SshAskpassPromptKind = "reject" | "notice" | "cacheable-secret" | "one-time-secret";

// Only a prompt that plainly asks for an account password or a key passphrase is remembered. A
// PIN, a code, or a prompt we do not recognise is asked for every time.
export function classifySshAskpassPrompt(input: {
  readonly hint: string;
  readonly prompt: string;
}): SshAskpassPromptKind {
  if (input.hint === "confirm") return "reject";
  if (input.hint === "none") return "notice";
  // The app never answers host key questions; older ssh sends them without the confirm hint.
  if (/\(yes\/no(?:\/\[fingerprint\])?\)|please type 'yes'/iu.test(input.prompt)) return "reject";
  // ssh's own password and passphrase prompts carry a user, host or key path, which say nothing
  // about what is asked for.
  if (/^[^\n]*@[^\n]*'s password:\s*$/u.test(input.prompt)) return "cacheable-secret";
  if (/^Enter passphrase for key '[^\n]*':\s*$/u.test(input.prompt)) return "cacheable-secret";
  // Anything else is the server's wording, after the "(user@host) " ssh may put in front of it.
  const wording = input.prompt.replace(/^\([^)\n]*@[^)\n]*\)\s*/u, "");
  return /(?:password|passphrase)[^:]*:\s*$/iu.test(wording) &&
    !/one[- ]?time|otp|verification|code|token|\bpin\b/iu.test(wording)
    ? "cacheable-secret"
    : "one-time-secret";
}

const MAX_ASKPASS_REQUEST_BYTES = 64 * 1024;

type SshAskpassHandler = (request: {
  readonly hint: string;
  readonly prompt: string;
}) => Effect.Effect<string | null>;

export interface SshAskpassSession {
  /** `cached` also receives the password and passphrase answers the user gives in this session. */
  readonly askpass: SshAskpassOptions;
  /** Whether the user has typed an answer to a prompt of this session. */
  readonly answered: () => boolean;
  /** Fails once the user cancels a prompt; never succeeds. */
  readonly cancelled: Effect.Effect<never, SshPasswordPromptError>;
}

export interface SshLiveAskpassShape {
  /** Lets the ssh processes of one login attempt put their prompts to the user, until the scope closes. */
  readonly openSession: (input: {
    readonly target: DesktopSshEnvironmentTarget;
    readonly cached: ReadonlyMap<string, string>;
    readonly prompt: SshPasswordPromptShape;
  }) => Effect.Effect<SshAskpassSession, SshCommandError, Scope.Scope>;
}

/**
 * A loopback endpoint the askpass helper posts ssh's prompts to. The listener starts with the
 * first session, so a process whose logins never need a prompt never opens it.
 */
export const makeSshLiveAskpass = Effect.fn("ssh/auth.makeSshLiveAskpass")(
  function* (): Effect.fn.Return<SshLiveAskpassShape, never, Scope.Scope> {
    const handlers = new Map<string, SshAskpassHandler>();
    const runFork = Effect.runForkWith(yield* Effect.context());

    const server = NodeHttp.createServer((request, response) => {
      const finish = (status: number, body = "") => {
        response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
        response.end(body);
      };
      const token = /^Bearer (.+)$/u.exec(request.headers.authorization ?? "")?.[1];
      const handler = token === undefined ? undefined : handlers.get(token);
      if (request.method !== "POST" || handler === undefined) {
        finish(handler === undefined ? 401 : 405);
        return;
      }
      const chunks: Array<Buffer> = [];
      let size = 0;
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ASKPASS_REQUEST_BYTES) {
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => {
        let parsed: { hint?: unknown; prompt?: unknown };
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          finish(400);
          return;
        }
        const fiber = runFork(
          handler({
            hint: typeof parsed.hint === "string" ? parsed.hint : "",
            prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
          }).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (response.writableEnded) return;
                if (Exit.isSuccess(exit) && exit.value !== null) finish(200, exit.value);
                else finish(403);
              }),
            ),
          ),
        );
        // ssh ends the helper when a notice is over (the key was touched) or the login is abandoned.
        response.once("close", () => {
          if (!response.writableEnded) runFork(Fiber.interrupt(fiber));
        });
      });
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
    );

    let listening: Promise<number> | undefined;
    const port = Effect.tryPromise({
      try: () =>
        (listening ??= new Promise<number>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              reject(new Error("SSH askpass listener has no port."));
              return;
            }
            resolve(address.port);
          });
        })),
      catch: (cause) => {
        listening = undefined;
        return new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message: "Failed to prepare SSH authentication helpers.",
          cause,
        });
      },
    });

    const openSession: SshLiveAskpassShape["openSession"] = Effect.fn(
      "ssh/auth.openAskpassSession",
    )(function* (input) {
      const url = `http://127.0.0.1:${yield* port}/`;
      const token = NodeCrypto.randomBytes(32).toString("hex");
      const destination = input.target.alias.trim() || input.target.hostname.trim();
      const remembered = new Map(input.cached);
      const attempts = new Map<string, number>();
      let answered = false;
      const cancellation = yield* Deferred.make<never, SshPasswordPromptError>();
      const cancel = (error: SshPasswordPromptError) =>
        Deferred.fail(cancellation, error).pipe(Effect.as(null));

      const handler: SshAskpassHandler = Effect.fn("ssh/auth.answerAskpassPrompt")(function* (
        request,
      ) {
        const kind = classifySshAskpassPrompt(request);
        if (kind === "reject" || (yield* Deferred.isDone(cancellation))) {
          return null;
        }
        const prompt = request.prompt.trim();
        const attempt = (attempts.get(request.prompt) ?? 0) + 1;
        attempts.set(request.prompt, attempt);
        const answer = yield* input.prompt.request({
          destination,
          username: input.target.username,
          prompt,
          attempt,
          kind: kind === "notice" ? "notice" : "secret",
          cacheable: kind === "cacheable-secret",
        });
        if (answer === null) {
          return yield* cancel(
            new SshPasswordPromptError({
              message: `SSH authentication cancelled for ${destination}.`,
            }),
          );
        }
        answered ||= kind !== "notice";
        if (kind === "cacheable-secret") {
          remembered.set(request.prompt, answer);
        }
        return kind === "notice" ? "" : answer;
      }, Effect.catch(cancel));

      handlers.set(token, handler);
      yield* Effect.addFinalizer(() => Effect.sync(() => handlers.delete(token)));
      return {
        askpass: { endpoint: { url, token }, cached: remembered },
        answered: () => answered,
        cancelled: Deferred.await(cancellation),
      };
    });

    return { openSession };
  },
);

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
