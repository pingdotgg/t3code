import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildEnvironmentCaptureCommand,
  extractEnvironmentValues,
  listExistingPosixCliDirs,
  listLoginShellCandidates,
  makeWindowsPathReader,
  mergePathEntries,
  mergePathValues,
  readEnvironmentFromLoginShell,
  readPathFromLaunchctl,
  resolveWindowsEnvironment,
  setWindowsPath,
  WindowsPathRegistry,
  WindowsShellEnvironment,
} from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the shared login shell probe runs synchronously through execFileSync.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);
const readWindowsPath = makeWindowsPathReader(
  async () => requireForKoffi("koffi") as typeof import("koffi"),
);

function logPathHydrationWarning(message: string, error?: unknown): void {
  process.stderr.write(
    `[server] ${message} ${error instanceof Error ? error.message : (error ?? "")}\n`,
  );
}

// Claude Code's cloud backends, keyed by the switch that selects each, with the settings that
// backend reads. Model pins name a cloud deployment or inference profile, so they travel too.
const CLAUDE_CLOUD_PROVIDER_ENV_NAMES = {
  CLAUDE_CODE_USE_BEDROCK: [
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_PROFILE",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  ],
  CLAUDE_CODE_USE_VERTEX: [
    "CLOUD_ML_REGION",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "ANTHROPIC_VERTEX_BASE_URL",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  ],
  CLAUDE_CODE_USE_FOUNDRY: [
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
    // Entra ID service principal, read by Azure's DefaultAzureCredential when no key is set.
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_CLIENT_CERTIFICATE_PATH",
    "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  ],
} as const;
const CLAUDE_CLOUD_MODEL_ENV_NAMES = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
] as const;
const CLAUDE_CLOUD_PROVIDER_SWITCHES = Object.keys(CLAUDE_CLOUD_PROVIDER_ENV_NAMES) as Array<
  keyof typeof CLAUDE_CLOUD_PROVIDER_ENV_NAMES
>;

// __MISE_DIFF is mise's record of the PATH entries it added. It must travel
// with the shell's PATH, or `mise x` can rebuild PATH behind a same-named
// wrapper (`exec mise x claude -- claude`) that then re-runs itself forever.
const LOGIN_SHELL_ENV_NAMES = [
  "PATH",
  "__MISE_DIFF",
  "FNM_MULTISHELL_PATH",
  "JAVA_HOME",
  "T3CODE_FEATURE_FLAGS",
  ...CLAUDE_CLOUD_PROVIDER_SWITCHES,
  ...Object.values(CLAUDE_CLOUD_PROVIDER_ENV_NAMES).flat(),
  ...CLAUDE_CLOUD_MODEL_ENV_NAMES,
];
const LOGIN_SHELL_TIMEOUT = Duration.seconds(5);
const SLOW_LOGIN_SHELL_TIMEOUT_MS = 20_000;

type PosixShellProbeExecFile = NonNullable<Parameters<typeof readEnvironmentFromLoginShell>[2]>;

export const PosixShellProbeExecFile = Context.Reference<PosixShellProbeExecFile>(
  "t3/os-jank/PosixShellProbeExecFile",
  {
    defaultValue: () => NodeChildProcess.execFileSync,
  },
);

function readSlowLoginShellEnvironment(
  shell: string,
  execFile: PosixShellProbeExecFile,
): Partial<Record<string, string>> {
  return readEnvironmentFromLoginShell(shell, LOGIN_SHELL_ENV_NAMES, (file, args, options) =>
    execFile(file, args, {
      ...options,
      timeout: SLOW_LOGIN_SHELL_TIMEOUT_MS,
    }),
  );
}

function applyLoginShellEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  shellEnvironment: Partial<Record<string, string>>,
  fallbackPath?: string,
): void {
  const shellPath = shellEnvironment.PATH;
  // fnm gives every probe shell its own multishell folder; drop the last probe's on a re-read.
  const multishell = shellPath ? shellEnvironment.FNM_MULTISHELL_PATH : undefined;
  const staleMultishell = multishell ? env.FNM_MULTISHELL_PATH : undefined;
  // The probe inherits our PATH, so the stale folder is in the shell's PATH too.
  const withoutStale = (path: string | undefined) =>
    staleMultishell && staleMultishell !== multishell
      ? path
          ?.split(":")
          .filter((entry) => entry !== staleMultishell && !entry.startsWith(`${staleMultishell}/`))
          .join(":")
      : path;
  const mergedPath = mergePathEntries(
    withoutStale(shellPath ?? fallbackPath),
    withoutStale(env.PATH),
    platform,
  );
  if (mergedPath) {
    env.PATH = mergedPath;
  }
  if (shellPath && shellEnvironment.__MISE_DIFF) {
    env.__MISE_DIFF = shellEnvironment.__MISE_DIFF;
  }
  if (multishell) {
    env.FNM_MULTISHELL_PATH = multishell;
  }
  // Android SDK tools are Java programs. A keg-only JDK (Homebrew's openjdk)
  // is only reachable through the JAVA_HOME the shell profile sets.
  if (!env.JAVA_HOME && shellEnvironment.JAVA_HOME) {
    env.JAVA_HOME = shellEnvironment.JAVA_HOME;
  }
  // A headless server (systemd, launchd) reads no profile, yet flags belong where users export them.
  if (env.T3CODE_FEATURE_FLAGS === undefined && shellEnvironment.T3CODE_FEATURE_FLAGS) {
    env.T3CODE_FEATURE_FLAGS = shellEnvironment.T3CODE_FEATURE_FLAGS;
  }
  applyClaudeCloudProviderEnvironment(env, shellEnvironment);
}

// Claude Code's own reading of a switch: "0" or "false" leaves the backend off.
function isClaudeEnvTruthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

// A WSL backend, systemd or launchd reads no profile, so a cloud backend exported there would
// leave Claude on first-party Anthropic, signed out. Only a backend the profile turns on is
// copied, so a stray AWS_PROFILE or model pin never reaches anyone else's Claude.
function applyClaudeCloudProviderEnvironment(
  env: NodeJS.ProcessEnv,
  shellEnvironment: Partial<Record<string, string>>,
): void {
  // A switch the launcher set, even to "0", is its choice; the profile does not override it.
  if (CLAUDE_CLOUD_PROVIDER_SWITCHES.some((name) => env[name])) return;
  const selected = CLAUDE_CLOUD_PROVIDER_SWITCHES.filter((name) =>
    isClaudeEnvTruthy(shellEnvironment[name]),
  );
  if (selected.length === 0) return;
  for (const name of [
    ...selected,
    ...selected.flatMap((name) => CLAUDE_CLOUD_PROVIDER_ENV_NAMES[name]),
    ...CLAUDE_CLOUD_MODEL_ENV_NAMES,
  ]) {
    if (env[name] === undefined && shellEnvironment[name] !== undefined) {
      env[name] = shellEnvironment[name];
    }
  }
}

function hydratePosixPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  execFile: PosixShellProbeExecFile,
): void {
  let shellEnvironment: Partial<Record<string, string>> = {};
  let waitedForSlowShell = false;
  for (const shell of listLoginShellCandidates(platform, env.SHELL)) {
    try {
      shellEnvironment = readEnvironmentFromLoginShell(shell, LOGIN_SHELL_ENV_NAMES, execFile);
    } catch (error) {
      logPathHydrationWarning(`Failed to read PATH from login shell ${shell}.`, error);
      // A profile can be slow only while the machine boots. Wait for it once,
      // here: providers copy this env when they are built, so a later read
      // would never reach them.
      if (!waitedForSlowShell && (error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT") {
        waitedForSlowShell = true;
        try {
          shellEnvironment = readSlowLoginShellEnvironment(shell, execFile);
        } catch (retryError) {
          logPathHydrationWarning(
            `Failed to read PATH from slow login shell ${shell}.`,
            retryError,
          );
        }
      }
    }

    if (shellEnvironment.PATH) break;
  }

  const launchctlPath =
    platform === "darwin" && !shellEnvironment.PATH ? readPathFromLaunchctl(execFile) : undefined;
  applyLoginShellEnvironment(env, platform, shellEnvironment, launchctlPath);
  if (!shellEnvironment.PATH && !launchctlPath) {
    const withCliDirs = mergePathEntries(
      env.PATH,
      listExistingPosixCliDirs(env, platform).join(":"),
      platform,
    );
    if (withCliDirs) env.PATH = withCliDirs;
  }
}

function hydratePosixHome(
  env: NodeJS.ProcessEnv,
  resolveHomeDir = () => NodeOS.userInfo().homedir,
): void {
  if ((env.HOME?.trim() ?? "").length > 0) return;

  const homeDir = resolveHomeDir();
  if (homeDir.length > 0) {
    env.HOME = homeDir;
  }
}

export const fixPath = Effect.fn("fixPath")(function* (options?: {
  readonly shellEnvironmentPrepared?: boolean | undefined;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;

  if (platform === "win32") {
    // Desktop already populated the child env; repeating PowerShell probes costs seconds.
    if (options?.shellEnvironmentPrepared === true) return;
    const repairedEnvironment = yield* resolveWindowsEnvironment(env).pipe(
      Effect.provideService(WindowsPathRegistry, readWindowsPath),
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
          return {} as Partial<NodeJS.ProcessEnv>;
        }),
      ),
    );
    for (const [key, value] of Object.entries(repairedEnvironment)) {
      if (value === undefined) continue;
      if (key === "PATH") {
        setWindowsPath(env, value);
      } else {
        env[key] = value;
      }
    }
    return;
  }

  if (platform !== "darwin" && platform !== "linux") return;

  yield* Effect.sync(() => hydratePosixHome(env)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate HOME from the user account.", defect);
      }),
    ),
  );
  if (options?.shellEnvironmentPrepared === true) return;
  const execFile = yield* PosixShellProbeExecFile;
  yield* Effect.sync(() => hydratePosixPath(env, platform, execFile)).pipe(
    Effect.catchDefect((defect) =>
      Effect.sync(() => {
        logPathHydrationWarning("Failed to hydrate PATH from the user environment.", defect);
      }),
    ),
  );
});

const readLoginShellOutput = Effect.fn("readLoginShellOutput")(
  function* (shell: string, names: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(shell, ["-ilc", buildEnvironmentCaptureCommand(shell, names)], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        // A profile that traps SIGTERM would otherwise hold the scope open
        // past the timeout while cleanup waits for the exit.
        forceKillAfter: "1 second",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
      { concurrency: 2 },
    );
    if (exitCode === 0) return stdout;
    yield* Effect.logWarning(
      `Login shell ${shell} exited with code ${exitCode} while reading its environment.`,
    );
    return "";
  },
  Effect.scoped,
  Effect.timeoutOption(LOGIN_SHELL_TIMEOUT),
);

// Runs even when the desktop prepared the environment: that capture was taken
// once at launch. Only the user's own shell counts; a fallback shell's PATH is
// not their environment. Failure leaves PATH alone.
export const refreshPathFromLoginShell = Effect.fn("refreshPathFromLoginShell")(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin" && platform !== "linux") return;
  const env = yield* HostProcess.Environment;
  const [shell] = listLoginShellCandidates(platform, env.SHELL);
  if (!shell) return;

  const output = yield* readLoginShellOutput(shell, LOGIN_SHELL_ENV_NAMES).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(`Failed to read PATH from login shell ${shell}.`, cause).pipe(
        Effect.as(Option.some("")),
      ),
    ),
  );
  if (Option.isNone(output)) {
    yield* Effect.logWarning(
      `Timed out reading PATH from login shell ${shell} after ${Duration.format(LOGIN_SHELL_TIMEOUT)}; PATH is unchanged.`,
    );
    return;
  }
  const shellEnvironment = extractEnvironmentValues(output.value, LOGIN_SHELL_ENV_NAMES);
  if (shellEnvironment.PATH) {
    applyLoginShellEnvironment(env, platform, shellEnvironment);
  } else {
    yield* Effect.logWarning(`Login shell ${shell} printed no PATH; PATH is unchanged.`);
  }
});

/**
 * Reads `names` from the user's login shell, where a desktop launch never saw their exports.
 * Gives nothing on Windows or when the shell can't be read.
 */
export const readLoginShellVariables = Effect.fn("readLoginShellVariables")(function* (
  names: ReadonlyArray<string>,
) {
  const platform = yield* HostProcess.Platform;
  if (names.length === 0 || (platform !== "darwin" && platform !== "linux")) return {};
  const [shell] = listLoginShellCandidates(platform, (yield* HostProcess.Environment).SHELL);
  if (!shell) return {};
  const output = yield* readLoginShellOutput(shell, names).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(`Failed to read variables from login shell ${shell}.`, cause).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
  );
  return Option.isNone(output) ? {} : extractEnvironmentValues(output.value, names);
});

// Installers write PATH to the registry, which the server's launch-time PATH never sees again.
// Returns whether PATH gained a directory.
export const refreshWindowsPath = Effect.fn("refreshWindowsPath")(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return false;
  const env = yield* HostProcess.Environment;
  const readEnvironment = yield* WindowsShellEnvironment;
  const { PATH: registryPath } = yield* readEnvironment(["PATH"], { loadProfile: false }).pipe(
    Effect.provideService(WindowsPathRegistry, readWindowsPath),
  );
  const currentPath = env.PATH ?? env.Path ?? env.path;
  const mergedPath = mergePathValues(currentPath, registryPath, "win32");
  if (!mergedPath || mergedPath === currentPath) return false;
  setWindowsPath(env, mergedPath);
  return true;
});

export const expandHomePath = Effect.fn(function* (input: string) {
  const { join } = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (input === "~") {
    return home;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(home, input.slice(2));
  }
  return input;
});

export const resolveBaseDir = Effect.fn(function* (raw: string | undefined) {
  const { join, resolve } = yield* Path.Path;
  if (!raw || raw.trim().length === 0) {
    return join(yield* HostProcess.HomeDirectory, ".t3");
  }
  return resolve(yield* expandHomePath(raw.trim()));
});
