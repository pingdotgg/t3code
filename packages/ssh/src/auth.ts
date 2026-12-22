import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SshPasswordPromptError } from "./errors.ts";

export interface SshPasswordRequest {
  readonly destination: string;
  readonly username: string | null;
  readonly prompt: string;
  readonly attempt: number;
  /** A PIN for the key `prompt` names, or a touch notice that stands until it is interrupted. */
  readonly securityKey?: "pin" | "touch";
}

/** ssh's own PIN prompt names the key, so the PIN only ever answers that exact prompt. */
export interface SshSecurityKeyPin {
  readonly prompt: string;
  readonly pin: string;
}

export type SshSecurityKeyEvent =
  | { readonly _tag: "TouchStarted" }
  | { readonly _tag: "TouchEnded" }
  | { readonly _tag: "PinRequested"; readonly prompt: string };

export interface SshSecurityKeyOptions {
  /** From `prepareBatchAskpass`; null leaves a batch-mode ssh to its own askpass. */
  readonly batchAskpass: string | null;
  readonly pin: SshSecurityKeyPin | null;
  readonly onEvent: (event: SshSecurityKeyEvent) => Effect.Effect<void>;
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

export interface SshAuthOptions {
  readonly authSecret?: string | null;
  readonly batchMode?: "yes" | "no";
  readonly interactiveAuth?: boolean;
  readonly securityKey?: SshSecurityKeyOptions;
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
  readonly securityKey?: SshSecurityKeyOptions;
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

// The helpers report to T3 Code through the stderr they share with ssh.
const ASKPASS_MARKER = "T3_SSH_ASKPASS_";
const ASKPASS_TOUCH_STARTED = `${ASKPASS_MARKER}TOUCH_STARTED`;
const ASKPASS_TOUCH_ENDED = `${ASKPASS_MARKER}TOUCH_ENDED`;
const ASKPASS_PIN_REQUESTED = `${ASKPASS_MARKER}PIN_REQUESTED `;
const MAX_ASKPASS_MARKER_LENGTH = 8_192;

const ASKPASS_POSIX_SCRIPT = `#!/bin/sh
# Invoked by ssh via SSH_ASKPASS when T3 Code runs ssh with answers from the
# renderer's in-app prompt. We never expose a native dialog here - if
# T3_SSH_AUTH_SECRET is missing, that's a caller bug and we fail loudly.
if [ "\${SSH_ASKPASS_PROMPT-}" = "none" ]; then
  # ssh waits for a security key touch and sends SIGTERM when the wait is over.
  trap 'echo "${ASKPASS_TOUCH_ENDED}" >&2; exit 0' TERM
  echo "${ASKPASS_TOUCH_STARTED}" >&2
  while kill -0 "$PPID" 2>/dev/null; do
    sleep 1 >/dev/null 2>&1 &
    wait "$!"
  done
  exit 0
fi
case "\${1-}" in
  "Enter PIN for E"*-SK*" key "*)
    # A wrong PIN uses up one of the key's few attempts, so no other secret goes here.
    printf '${ASKPASS_PIN_REQUESTED}%s\\n' "$1" >&2
    if [ "\${T3_SSH_SECURITY_KEY_PIN_PROMPT-}" = "$1" ]; then
      printf "%s\\n" "$T3_SSH_SECURITY_KEY_PIN"
      exit 0
    fi
    exit 1
    ;;
esac
if [ "\${T3_SSH_SYSTEM_ASKPASS-}" = "1" ]; then
  # Batch mode does not reach a ProxyJump ssh. Its questions go where they go without this helper:
  # to the askpass built into the ssh that asks.
  ssh_binary="/proc/$PPID/exe"
  [ -e "$ssh_binary" ] || ssh_binary=$(ps -o comm= -p "$PPID")
  system_askpass=$(LC_ALL=C grep -ao '/[[:alnum:]/._+-]*ssh-askpass' "$ssh_binary" | head -n 1)
  [ -x "$system_askpass" ] && exec "$system_askpass" "$@"
  exit 1
fi
# A secret is no answer to a yes/no question, and ssh repeats the host key one until it gets one.
[ "\${SSH_ASKPASS_PROMPT-}" = "confirm" ] && exit 1
case "\${1-}" in
  *"Are you sure you want to continue connecting"* | *"Please type 'yes'"* | \
    *"Accept updated hostkeys?"* | "Add key "*" to agent?"*) exit 1 ;;
esac
if [ "\${T3_SSH_AUTH_SECRET+x}" = "x" ]; then
  printf "%s\\n" "$T3_SSH_AUTH_SECRET"
  exit 0
fi
printf 'T3 Code ssh-askpass invoked without T3_SSH_AUTH_SECRET.\\n' >&2
exit 1
`;

// Windows has no helper form every ssh can start. Win32-OpenSSH starts `"<node>" "<this file>"`
// directly; Cygwin/MSYS ssh (Git for Windows) execs ssh-askpass.sh through its own sh. Either
// way ssh appends the prompt as a plain trailing argument, which the helpers only compare.
const ASKPASS_WINDOWS_NODE_SCRIPT = `// Invoked by ssh via SSH_ASKPASS when T3 Code runs ssh with answers from the
// renderer's in-app prompt; if the secret is missing, that's a caller bug and
// we fail loudly. Windows shows its own dialog for a security key touch.
if (process.env.SSH_ASKPASS_PROMPT === "none") {
  process.exit(0);
}
// A wrong PIN uses up one of the key's few attempts, so no other secret goes here.
const pinPrompt = /Enter PIN for E[A-Z0-9]*-SK\\S* key .*/.exec(process.argv.join(" "));
if (pinPrompt) {
  process.stderr.write("${ASKPASS_PIN_REQUESTED}" + pinPrompt[0] + "\\n");
  if (process.env.T3_SSH_SECURITY_KEY_PIN_PROMPT !== pinPrompt[0]) process.exit(1);
  process.stdout.write((process.env.T3_SSH_SECURITY_KEY_PIN || "") + "\\n");
  process.exit(0);
}
// A secret is no answer to a yes/no question, and ssh repeats the host key one until it gets one.
const prompt = process.argv.join(" ");
if (
  process.env.SSH_ASKPASS_PROMPT === "confirm" ||
  /Are you sure you want to continue connecting|Please type 'yes'|Accept updated hostkeys\\?/.test(prompt) ||
  (prompt.includes("Add key ") && prompt.includes(" to agent?"))
) {
  process.exit(1);
}
if ("T3_SSH_AUTH_SECRET" in process.env) {
  process.stdout.write((process.env.T3_SSH_AUTH_SECRET || "") + "\\n");
  process.exit(0);
}
process.stderr.write("T3 Code ssh-askpass invoked without T3_SSH_AUTH_SECRET.\\n");
process.exit(1);
`;

function parseSecurityKeyEvent(line: string): SshSecurityKeyEvent | null {
  const text = line.replace(/\r?\n$/u, "");
  if (text === ASKPASS_TOUCH_STARTED) return { _tag: "TouchStarted" };
  if (text === ASKPASS_TOUCH_ENDED) return { _tag: "TouchEnded" };
  return text.startsWith(ASKPASS_PIN_REQUESTED)
    ? { _tag: "PinRequested", prompt: text.slice(ASKPASS_PIN_REQUESTED.length) }
    : null;
}

/** Decodes ssh's stderr, taking the askpass helpers' reports out of it. */
export const decodeSshStderr = <E>(
  stderr: Stream.Stream<Uint8Array, E>,
  securityKey: SshSecurityKeyOptions | undefined,
): Stream.Stream<string, E> => {
  const text = stderr.pipe(Stream.decodeText());
  if (securityKey === undefined) return text;
  return text.pipe(
    Stream.mapAccum(
      () => "",
      (held, chunk) => {
        const lines = (held + chunk).split(/(?<=\n)/u);
        const last = lines.at(-1) ?? "";
        const maybeMarker =
          !last.endsWith("\n") &&
          last.length <= MAX_ASKPASS_MARKER_LENGTH &&
          (last.startsWith(ASKPASS_MARKER) || ASKPASS_MARKER.startsWith(last));
        return maybeMarker ? [last, lines.slice(0, -1)] : ["", lines];
      },
      { onHalt: (held) => [held] },
    ),
    // Runs per stderr line inside the ssh command's own span.
    Stream.mapEffect((line) => {
      const event = parseSecurityKeyEvent(line);
      return event === null ? Effect.succeed(line) : securityKey.onEvent(event).pipe(Effect.as(""));
    }),
  );
};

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
          { path: helperPath, contents: ASKPASS_WINDOWS_NODE_SCRIPT },
          {
            path: joinSshAskpassPath(directory, "ssh-askpass.sh", platform),
            contents: ASKPASS_POSIX_SCRIPT,
          },
        ],
      };
    }

    return {
      helperPath: path.join(directory, "ssh-askpass.sh"),
      files: [
        {
          path: path.join(directory, "ssh-askpass.sh"),
          contents: ASKPASS_POSIX_SCRIPT,
          mode: 0o700,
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

/**
 * The askpass helper for batch-mode ssh, which still reports a security key touch and asks for its
 * PIN through askpass. Null where ssh already has a dialog for both: Win32-OpenSSH, and an askpass
 * the user has set up. Callers run it beside work they wait for anyway.
 */
export const prepareBatchAskpass = Effect.fn("ssh/auth.prepareBatchAskpass")(
  function* () {
    const userAskpass = yield* Config.String("SSH_ASKPASS").pipe(Effect.orElseSucceed(() => ""));
    if (userAskpass) return null;
    if ((yield* HostProcess.Platform) === "win32" && (yield* isWin32OpenSsh())) return null;
    const helperPath = yield* ensureDefaultSshAskpassHelpers();
    return helperPath.replace(/\.cjs$/u, ".sh");
  },
  Effect.orElseSucceed(() => null),
);

export const buildSshChildEnvironment = Effect.fn("ssh/auth.buildSshChildEnvironment")(function* (
  input: SshChildEnvironmentOptions = {},
): Effect.fn.Return<
  NodeJS.ProcessEnv,
  PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const baseEnv = { ...input.baseEnv };
  const batchAskpass = input.interactiveAuth ? null : (input.securityKey?.batchAskpass ?? null);
  if (!input.interactiveAuth && batchAskpass === null) {
    return baseEnv;
  }

  const platform = yield* HostProcess.Platform;
  const hostEnv = (name: string) =>
    input.baseEnv
      ? Effect.succeed(input.baseEnv[name])
      : Config.String(name).pipe(
          Config.option,
          Effect.orElseSucceed(() => Option.none<string>()),
          Effect.map(Option.getOrUndefined),
        );
  const hostDisplay = yield* hostEnv("DISPLAY");
  const securityKeyPin = input.securityKey?.pin ?? null;
  const authSecretEnv = {
    ...(input.authSecret === undefined ? {} : { T3_SSH_AUTH_SECRET: input.authSecret ?? "" }),
    ...(securityKeyPin === null
      ? {}
      : {
          T3_SSH_SECURITY_KEY_PIN_PROMPT: securityKeyPin.prompt,
          T3_SSH_SECURITY_KEY_PIN: securityKeyPin.pin,
        }),
  };

  if (batchAskpass !== null) {
    // ssh's own rule for whether it may use its askpass; WAYLAND_DISPLAY counts since OpenSSH 10.
    const require = (yield* hostEnv("SSH_ASKPASS_REQUIRE"))?.toLowerCase();
    const useSystemAskpass =
      require === "force" ||
      (require !== "never" && Boolean(hostDisplay || (yield* hostEnv("WAYLAND_DISPLAY"))));
    return {
      ...baseEnv,
      SSH_ASKPASS: batchAskpass,
      SSH_ASKPASS_REQUIRE: "force",
      ...(useSystemAskpass ? { T3_SSH_SYSTEM_ASKPASS: "1" } : { DISPLAY: "t3code" }),
      ...authSecretEnv,
    };
  }

  const helperPath =
    input.askpassDirectory === undefined
      ? yield* ensureDefaultSshAskpassHelpers()
      : yield* ensureSshAskpassHelpers({ directory: input.askpassDirectory });

  if (platform === "win32") {
    if (!(yield* isWin32OpenSsh())) {
      return {
        ...baseEnv,
        SSH_ASKPASS: helperPath.replace(/\.cjs$/u, ".sh"),
        SSH_ASKPASS_REQUIRE: "force",
        ...authSecretEnv,
      };
    }
    // Win32-OpenSSH uses a value that starts with a quote as the command line as written; an
    // unquoted one is split after a lower-case ".exe" only. The single-executable t3.exe ignores
    // a script argument, so it loads the helper through NODE_OPTIONS instead.
    const execPath = yield* HostProcess.ExecutablePath;
    const preload = (yield* HostProcess.IsExecutable)
      ? { NODE_OPTIONS: `--require "${helperPath.replaceAll("\\", "/")}"` }
      : {};
    return {
      ...baseEnv,
      SSH_ASKPASS: `"${execPath}" "${helperPath}"`,
      SSH_ASKPASS_REQUIRE: "force",
      ELECTRON_RUN_AS_NODE: "1",
      ...preload,
      ...authSecretEnv,
    };
  }

  return {
    ...baseEnv,
    SSH_ASKPASS: helperPath,
    SSH_ASKPASS_REQUIRE: "force",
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

// Only tells about a PIN that was sent: for one that was withheld, ssh's text depends on the key.
export function isSshWrongSecurityKeyPin(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(": incorrect passphrase supplied to decrypt private key");
}

// A local agent signing failure cannot be remedied by the remote account password.
export function isSshAgentSigningFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /sign_and_send_pubkey: signing failed(?: for [^\n]* from agent:|: (?:agent refused operation|communication with agent failed))/u.test(
    message,
  );
}
