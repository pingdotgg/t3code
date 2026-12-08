import { resolveCommandPath } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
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

// Read instead of ~/.windows-mcp/config.toml, whose `tools` list would override the exclusions.
// A zero countdown turns off only Windows-MCP's own consent prompt: the ownership indicator,
// takeover chord and input protection stay on, and a call while the person uses the desktop is
// refused. T3's approval card asks for each action.
const WINDOWS_MCP_CONFIG = `# Written by VANATOR on every start; edits are overwritten.
[control]
consent_countdown_seconds = 0
`;

// Inherited values that could re-enable tools, change the transport or turn telemetry on.
const SCRUBBED_ENVIRONMENT = /^(WINDOWS_MCP_|POSTHOG_|ANONYMIZED_TELEMETRY$)/i;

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

const InstallReceipt = Schema.Struct({ commit: Schema.String, installedAt: Schema.String });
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

/** Runs one install step; its combined output only ever reaches the error detail. */
const runStep = Effect.fnUntraced(function* (
  label: string,
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string> },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          ...options,
          ...(options.env === undefined ? {} : { extendEnv: false }),
          stdin: "ignore",
        }),
      );
      const [output, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.all)), handle.exitCode],
        { concurrency: 2 },
      );
      return { output, exitCode };
    }),
  ).pipe(Effect.mapError((cause) => installFailed(`${label} could not run.`, cause)));
  if (result.exitCode !== 0) {
    return yield* installFailed(
      `${label} failed (exit ${result.exitCode}): ${result.output.trim().slice(-2000)}`,
    );
  }
  return result.output;
});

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

  const receipt = decodeReceipt(
    yield* fs.readFileString(paths.receiptFile).pipe(Effect.orElseSucceed(() => "")),
  );
  const installed =
    receipt._tag === "Some" &&
    receipt.value.commit === WINDOWS_MCP_COMMIT &&
    (yield* fs.exists(paths.executable).pipe(Effect.orElseSucceed(() => false)));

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
    yield* fs
      .remove(paths.root, { recursive: true })
      .pipe(Effect.catchTags({ PlatformError: () => Effect.void }));
    yield* fs
      .makeDirectory(paths.source, { recursive: true })
      .pipe(
        Effect.mapError((cause) => installFailed("Could not create the install folder.", cause)),
      );

    const inSource = { cwd: paths.source };
    yield* runStep("git init", git, ["init", "--quiet"], inSource);
    yield* runStep(
      "git fetch",
      git,
      ["fetch", "--quiet", "--depth", "1", WINDOWS_MCP_REPOSITORY, WINDOWS_MCP_COMMIT],
      inSource,
    );
    yield* runStep(
      "git checkout",
      git,
      ["checkout", "--quiet", "--detach", "FETCH_HEAD"],
      inSource,
    );
    const head = (yield* runStep("git rev-parse", git, ["rev-parse", "HEAD"], inSource)).trim();
    if (head !== WINDOWS_MCP_COMMIT) {
      return yield* installFailed(`Fetched ${head}, expected ${WINDOWS_MCP_COMMIT}.`);
    }

    yield* runStep(
      "uv sync",
      uv,
      [
        "sync",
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
          ...windowsMcpEnvironment(parentEnvironment),
          UV_PROJECT_ENVIRONMENT: paths.environment,
          UV_PYTHON_INSTALL_DIR: paths.pythonDir,
          UV_PYTHON_PREFERENCE: "only-managed",
          UV_CACHE_DIR: paths.uvCacheDir,
        },
      },
    );
    if (!(yield* fs.exists(paths.executable).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* installFailed("uv finished, but windows-mcp.exe is missing.");
    }
    yield* encodeReceipt({
      commit: WINDOWS_MCP_COMMIT,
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
