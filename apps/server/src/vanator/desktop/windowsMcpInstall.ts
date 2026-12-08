import { resolveCommandPath } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DesktopRuntimeError } from "./DesktopRuntimeError.ts";

/** The owner's fork of CursorTouch/Windows-MCP; see VANATOR.md on its `vanator` branch. */
const WINDOWS_MCP_REPOSITORY = "https://github.com/tarekmhmd/vanator-windows-mcp.git";
/** Load-bearing for the security posture: excluded tools and telemetry are version-dependent. */
const WINDOWS_MCP_COMMIT = "281e6b59f5313d4317320945509834487e709687";
const WINDOWS_MCP_PYTHON = "3.14";

/** Shell, files, registry and scraping stay with T3's own tools and provider modes. */
export const WINDOWS_MCP_EXCLUDED_TOOLS = [
  "PowerShell",
  "Process",
  "FileSystem",
  "Registry",
  "Scrape",
] as const;

// Read instead of ~/.windows-mcp/config.toml, which could turn control off or change the server.
// A zero countdown turns off only Windows-MCP's own consent prompt: the ownership indicator,
// takeover chord and input protection stay on, and a call while the person uses the desktop is
// refused. T3's approval card asks for each action.
const WINDOWS_MCP_CONFIG = `# Written by VANATOR on every start; edits are overwritten.
[control]
consent_countdown_seconds = 0
`;

// Inherited values that could re-enable tools, change the transport, turn telemetry on, or load
// Python code or settings from outside the locked environment.
const SCRUBBED_ENVIRONMENT =
  /^(WINDOWS_MCP_|POSTHOG_|ANONYMIZED_TELEMETRY$|FASTMCP_|PYTHON|VIRTUAL_ENV$|CONDA_PREFIX$)/i;
// Ambient Git and uv settings that could point the install at another repository or index.
const SCRUBBED_INSTALL_ENVIRONMENT = /^(GIT_|UV_)/i;

const GIT_STEP_TIMEOUT = Duration.minutes(5);
const UV_SYNC_TIMEOUT = Duration.minutes(20);

interface WindowsMcpInstallPaths {
  readonly root: string;
  readonly source: string;
  readonly environment: string;
  readonly executable: string;
  readonly configFile: string;
  readonly receiptFile: string;
  readonly pythonDir: string;
  readonly uvCacheDir: string;
}

const windowsMcpInstallPaths = (path: Path.Path, baseDir: string): WindowsMcpInstallPaths => {
  const toolsDir = path.join(baseDir, "tools");
  const root = path.join(toolsDir, "windows-mcp", WINDOWS_MCP_COMMIT.slice(0, 12));
  const environment = path.join(root, "venv");
  return {
    root,
    source: path.join(root, "source"),
    environment,
    executable: path.join(environment, "Scripts", "windows-mcp.exe"),
    configFile: path.join(root, "config.toml"),
    receiptFile: path.join(root, "receipt.json"),
    pythonDir: path.join(toolsDir, "python"),
    uvCacheDir: path.join(baseDir, "caches", "uv"),
  };
};

const InstallReceipt = Schema.Struct({
  commit: Schema.String,
  root: Schema.optionalKey(Schema.String),
  installedAt: Schema.String,
});
const decodeReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(InstallReceipt));
const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(InstallReceipt));

/** The child's environment: the user's session minus anything that could loosen the launch. */
export const windowsMcpEnvironment = (parent: NodeJS.ProcessEnv): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(parent).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !SCRUBBED_ENVIRONMENT.test(entry[0]),
    ),
  ),
  ANONYMIZED_TELEMETRY: "false",
  POSTHOG_API_KEY: "",
  PYTHONNOUSERSITE: "1",
});

/** Environment for git and uv: the child's, minus ambient Git and uv settings, never prompting. */
const installEnvironment = (parent: NodeJS.ProcessEnv): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(windowsMcpEnvironment(parent)).filter(
      ([key]) => !SCRUBBED_INSTALL_ENVIRONMENT.test(key),
    ),
  ),
  GIT_TERMINAL_PROMPT: "0",
  // Git Credential Manager can still open a sign-in window without this.
  GCM_INTERACTIVE: "never",
});

export const windowsMcpArgs = (configFile: string): ReadonlyArray<string> => [
  "serve",
  "--transport",
  "stdio",
  "--config",
  configFile,
  "--exclude-tools",
  WINDOWS_MCP_EXCLUDED_TOOLS.join(","),
];

const installFailed = (detail: string, cause?: unknown) =>
  new DesktopRuntimeError({ reason: "install_failed", detail, cause });

/** Runs one install step; its output stays in the error's cause, never its message. */
const runStep = Effect.fnUntraced(function* (
  label: string,
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly timeout: Duration.Duration;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: options.cwd,
          env: options.env,
          extendEnv: false,
          stdin: "ignore",
        }),
      );
      const [output, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
        { concurrency: 2 },
      );
      return { output, exitCode };
    }),
  ).pipe(
    Effect.mapError((cause) => installFailed(`${label} could not run.`, cause)),
    // Closing the step's scope on timeout kills the child.
    Effect.timeoutOrElse({
      duration: options.timeout,
      orElse: () => Effect.fail(installFailed(`${label} timed out.`)),
    }),
  );
  if (result.exitCode !== 0) {
    return yield* installFailed(
      `${label} failed (exit ${result.exitCode}).`,
      result.output.trim().slice(-2000),
    );
  }
  return result.output;
});

const VENV_HOME = /^home[^\S\r\n]*=[^\S\r\n]*(.+?)[^\S\r\n]*$/m;

/**
 * Installs the pinned fork into `<t3-home>/tools/windows-mcp/<commit>` on first use: a checkout
 * verified against the commit, then `uv sync --locked`, which holds every dependency to the
 * hashes in the fork's `uv.lock`. Python 3.14 is a uv-managed copy in `<t3-home>/tools/python`.
 */
export const ensureWindowsMcpInstalled = Effect.fn("DesktopRuntime.ensureInstalled")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = windowsMcpInstallPaths(path, baseDir);
  const parentEnvironment = yield* HostProcess.Environment;

  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  const receipt = decodeReceipt(
    yield* fs.readFileString(paths.receiptFile).pipe(Effect.orElseSucceed(() => "")),
  );
  // The venv's launcher points at the managed Python by absolute path, so a moved home or a
  // removed Python needs a reinstall even when the receipt matches.
  const venvHome = VENV_HOME.exec(
    yield* fs
      .readFileString(path.join(paths.environment, "pyvenv.cfg"))
      .pipe(Effect.orElseSucceed(() => "")),
  )?.[1];
  const installed =
    receipt._tag === "Some" &&
    receipt.value.commit === WINDOWS_MCP_COMMIT &&
    receipt.value.root === paths.root &&
    (yield* exists(paths.executable)) &&
    venvHome !== undefined &&
    (yield* exists(path.join(venvHome, "python.exe")));

  if (!installed) {
    const git = yield* resolveCommandPath("git");
    if (!git) {
      return yield* new DesktopRuntimeError({
        reason: "git_unavailable",
        detail: "Desktop control needs Git on PATH to fetch Windows-MCP.",
      });
    }
    const uv = yield* resolveCommandPath("uv");
    if (!uv) {
      return yield* new DesktopRuntimeError({
        reason: "uv_unavailable",
        detail: "Desktop control needs uv on PATH to install Windows-MCP and its Python.",
      });
    }
    // A leftover tree that cannot be removed must fail the install, not be built on.
    yield* fs
      .remove(paths.root, { recursive: true, force: true })
      .pipe(
        Effect.mapError((cause) =>
          installFailed("Could not remove the previous Windows-MCP install.", cause),
        ),
      );
    yield* fs
      .makeDirectory(paths.source, { recursive: true })
      .pipe(
        Effect.mapError((cause) => installFailed("Could not create the install folder.", cause)),
      );

    const environment = installEnvironment(parentEnvironment);
    const gitStep = { cwd: paths.source, env: environment, timeout: GIT_STEP_TIMEOUT };
    yield* runStep("git init", git, ["init", "--quiet"], gitStep);
    yield* runStep(
      "git fetch",
      git,
      ["fetch", "--quiet", "--depth", "1", WINDOWS_MCP_REPOSITORY, WINDOWS_MCP_COMMIT],
      gitStep,
    );
    // Verified before checkout, so a wrong commit never reaches the working tree.
    const fetched = (yield* runStep(
      "git rev-parse",
      git,
      ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
      gitStep,
    )).trim();
    if (fetched !== WINDOWS_MCP_COMMIT) {
      return yield* installFailed(`Fetched ${fetched}, expected ${WINDOWS_MCP_COMMIT}.`);
    }
    yield* runStep(
      "git checkout",
      git,
      ["checkout", "--quiet", "--detach", WINDOWS_MCP_COMMIT],
      gitStep,
    );

    yield* runStep(
      "uv sync",
      uv,
      [
        "sync",
        "--no-config",
        "--locked",
        "--no-dev",
        "--no-editable",
        "--compile-bytecode",
        "--python",
        WINDOWS_MCP_PYTHON,
        "--project",
        paths.source,
      ],
      {
        cwd: paths.source,
        env: {
          ...environment,
          UV_PROJECT_ENVIRONMENT: paths.environment,
          UV_PYTHON_INSTALL_DIR: paths.pythonDir,
          UV_PYTHON_PREFERENCE: "only-managed",
          UV_PYTHON_DOWNLOADS: "auto",
          UV_CACHE_DIR: paths.uvCacheDir,
        },
        timeout: UV_SYNC_TIMEOUT,
      },
    );
    if (!(yield* exists(paths.executable))) {
      return yield* installFailed("uv finished, but windows-mcp.exe is missing.");
    }
    yield* encodeReceipt({
      commit: WINDOWS_MCP_COMMIT,
      root: paths.root,
      installedAt: DateTime.formatIso(yield* DateTime.now),
    }).pipe(
      Effect.flatMap((receiptJson) => fs.writeFileString(paths.receiptFile, receiptJson)),
      Effect.mapError((cause) => installFailed("Could not write the install receipt.", cause)),
    );
  }

  yield* fs
    .writeFileString(paths.configFile, WINDOWS_MCP_CONFIG)
    .pipe(
      Effect.mapError((cause) => installFailed("Could not write the Windows-MCP config.", cause)),
    );

  return ChildProcess.make(paths.executable, windowsMcpArgs(paths.configFile), {
    cwd: paths.root,
    env: windowsMcpEnvironment(parentEnvironment),
    extendEnv: false,
  });
});
