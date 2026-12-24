import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as CliError from "effect/cli/CliError";
import * as HttpClient from "effect/http/HttpClient";
import * as Schema from "effect/Schema";

import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";
import {
  publishServiceLauncher,
  restoreMarkerPath,
  serviceLauncherDir,
  serviceLauncherIsRunning,
  serviceLauncherLockPath,
  serviceTaskName,
  waitForServiceLauncherExit,
} from "../serviceLauncher.ts";
import {
  ensurePinnedRuntimeInstalled,
  launcherOwnsVersionsDir,
  pinnedRuntimePaths,
  pinnedRuntimeVersionsDir,
  type PinnedRuntimePaths,
  type PinnedRuntimePreflightBlockedError,
  type PinnedRuntimeProgress,
} from "./pinnedRuntime.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
  SERVICE_UNIT_ENV,
  compareExactServiceVersions,
  decodeServiceUnit,
  disabledServiceTask,
  encodeServiceTask,
  isExactServiceVersion,
  serviceProgramLauncherVersionOf,
  serviceTaskIsDisabled,
  serviceUnitBaseDirOf as bootServiceBaseDirOf,
  serviceUnitEnvironmentValueOf,
  serviceUnitLauncherVersionOf,
  parseServiceState,
  serviceStateActiveVersion,
  serviceStateHasPendingUpdate,
  systemdUnitDirectoryOf,
  type ServiceState,
} from "./serviceProtocol.ts";

export {
  serviceUnitBaseDirOf as bootServiceBaseDirOf,
  serviceUnitProgramOf as bootServiceProgramOf,
} from "./serviceProtocol.ts";

const BOOT_SERVICE_NAME = "t3code";
export const BOOT_SERVICE_UNIT_FILE = `${BOOT_SERVICE_NAME}.service`;
// `.service` suffix keeps the label distinct from the desktop app's bundle id
// (com.t3tools.t3code), so launchd and TCC records never collide.
export const BOOT_SERVICE_LAUNCHD_LABEL = "com.t3tools.t3code.service";
export const BOOT_SERVICE_PLIST_FILE = `${BOOT_SERVICE_LAUNCHD_LABEL}.plist`;
export const BOOT_SERVICE_LOG_FILE = "boot-service.log";
/** `schtasks /Query /HRESULT` exits with this when the task is not registered. */
const WINDOWS_TASK_NOT_FOUND = 0x80070002;
/** Task Scheduler keeps its own copy; this one lets status and repair read the task back. */
const BOOT_SERVICE_TASK_FILE = `${BOOT_SERVICE_NAME}-task.xml`;

/** systemd expands `%` specifiers, including in unquoted append-log paths. */
function escapeSystemdSpecifiers(value: string): string {
  return value.replaceAll("%", "%%");
}

function quoteSystemdValue(value: string): string {
  const escaped = escapeSystemdSpecifiers(value);
  return /[\s"'\\]/.test(escaped)
    ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    : escaped;
}

/** Windows paths cannot contain `"`; only backslashes before the closing quote need doubling. */
const quoteWindowsArgument = (value: string) => `"${value.replace(/(\\+)$/, "$1$1")}"`;

export interface BootServicePlan {
  readonly program: ReadonlyArray<string>;
  readonly baseDir: string;
  readonly logPath: string;
  readonly unitPath: string;
  readonly installBinDir?: string;
  /** The manager accepted a detached install; its outcome is written to `logPath`. */
  readonly handedOff?: boolean;
}

// systemd refuses an executable with a quote, backslash or control character even when
// quoted. The executable lives under the T3 home, so this also catches a home with a newline.
const systemdUnsafeValue = (plan: BootServicePlan) =>
  /[\x00-\x1f\x7f"'\\]/.test(plan.program[0] ?? "");

/** Service units cannot rely on the user's shell or PATH. */
export function renderBootServiceUnit(plan: BootServicePlan): string {
  if (systemdUnsafeValue(plan)) {
    throw new BootServiceBaseDirUnsupportedError({ baseDir: plan.baseDir });
  }
  // The user manager has no reliable network-online target; server networking retries itself.
  return [
    "[Unit]",
    "Description=T3 Code server",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=%h",
    `Environment=T3CODE_HOME=${quoteSystemdValue(plan.baseDir)}`,
    ...(plan.installBinDir === undefined
      ? []
      : [`Environment=T3CODE_INSTALL_BIN_DIR=${quoteSystemdValue(plan.installBinDir)}`]),
    `Environment=${SERVICE_UNIT_ENV}=${BOOT_SERVICE_UNIT_FILE}`,
    `ExecStart=${plan.program.map(quoteSystemdValue).join(" ")}`,
    // Let the launcher mark an explicit stop before it signals the server.
    // systemd still SIGKILLs the whole cgroup if graceful shutdown times out.
    "KillMode=mixed",
    // Helpers share this cgroup; default OOMPolicy=stop would stop the unit if one is OOM-killed.
    "OOMPolicy=continue",
    "Restart=always",
    "RestartSec=5",
    // Weights favor the server over the sibling agents slice; IOWeight needs a delegated io controller.
    "CPUWeight=1000",
    "IOWeight=1000",
    // Reclaim takes the agents' unprotected pages first. The kernel caps this at the
    // protection of user.slice and user@.service, which only root can grant.
    "MemoryLow=1536M",
    // A user manager's own score, the lowest it may set: below its other services (200) and agents (300).
    // `t3 service protect` lowers it further through a drop-in.
    "OOMScoreAdjust=100",
    `StandardOutput=append:${escapeSystemdSpecifiers(plan.logPath)}`,
    `StandardError=append:${escapeSystemdSpecifiers(plan.logPath)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Launch agents cannot rely on the user's shell or PATH. */
function renderLaunchAgentPlist(agent: {
  readonly label: string;
  readonly program: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly logPath: string;
  readonly keepAlive: boolean;
  readonly extraKeys?: ReadonlyArray<string>;
}): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${agent.label}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...agent.program.map((argument) => `    <string>${escapeXmlText(argument)}</string>`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(agent.environment).flatMap(([name, value]) =>
      value === undefined
        ? []
        : [`    <key>${name}</key>`, `    <string>${escapeXmlText(value)}</string>`],
    ),
    `  </dict>`,
    `  <key>WorkingDirectory</key>`,
    `  <string>${escapeXmlText(agent.homeDir)}</string>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <${agent.keepAlive}/>`,
    ...(agent.extraKeys ?? []),
    `  <key>StandardOutPath</key>`,
    `  <string>${escapeXmlText(agent.logPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${escapeXmlText(agent.logPath)}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

export function renderBootServicePlist(
  plan: BootServicePlan,
  options: { readonly homeDir: string; readonly environmentPath: string },
): string {
  return renderLaunchAgentPlist({
    label: BOOT_SERVICE_LAUNCHD_LABEL,
    program: plan.program,
    environment: {
      PATH: options.environmentPath,
      T3CODE_HOME: plan.baseDir,
      T3CODE_INSTALL_BIN_DIR: plan.installBinDir,
      [SERVICE_UNIT_ENV]: BOOT_SERVICE_PLIST_FILE,
    },
    homeDir: options.homeDir,
    logPath: plan.logPath,
    keepAlive: true,
    // Allow 90s stops for update handoffs.
    // Interactive avoids background throttling.
    // AbandonProcessGroup=false reaps agents only on launcher exit, preserving them across child updates.
    extraKeys: [
      `  <key>ThrottleInterval</key>`,
      `  <integer>5</integer>`,
      `  <key>ExitTimeOut</key>`,
      `  <integer>90</integer>`,
      `  <key>ProcessType</key>`,
      `  <string>Interactive</string>`,
    ],
  });
}

const LAUNCHD_HANDOFF_SCRIPT =
  'plist=$1; target=$2; shift 2; "$@"; status=$?; rm -f "$plist"; launchctl bootout "$target" >/dev/null 2>&1 || true; exit "$status"';

// Shell, not `t3 service restart`: the unit's launcher copy lacks the modules a CLI command loads.
// Retry bootstrap on transient post-bootout EIO so a race never leaves KeepAlive unloaded.
const LAUNCHD_RELOAD_SCRIPT =
  'launchctl bootout --wait "$1"; launchctl enable "$1"; i=0; while [ "$i" -lt 10 ]; do launchctl bootstrap "$2" "$3" && exit 0; i=$((i + 1)); sleep 1; done; exit 1';

// Relaunch never re-enables a disabled launch agent.
const LAUNCHD_RELAUNCH_SCRIPT =
  'launchctl bootout --wait "$1"; i=0; while [ "$i" -lt 10 ]; do launchctl bootstrap "$2" "$3" && exit 0; i=$((i + 1)); sleep 1; done; exit 1';

/**
 * Task Scheduler can neither set variables nor redirect output, so the launcher takes them as
 * flags. A console program started by a task opens a window unless a headless console hosts it.
 * No XML declaration: the file is written as UTF-16LE with a BOM (see `encodeServiceTask`).
 */
export function renderBootServiceTask(
  plan: BootServicePlan,
  options: { readonly userId: string; readonly homeDir: string; readonly conhostPath: string },
): string {
  const launcherArguments = [
    ...plan.program,
    "--base-dir",
    plan.baseDir,
    "--log-file",
    plan.logPath,
    "--service-unit",
    BOOT_SERVICE_TASK_FILE,
  ]
    .map(quoteWindowsArgument)
    .join(" ");
  // conhost reports exit code 0 whatever the launcher returns, so restart-on-failure never
  // fires. A repeating trigger with IgnoreNew starts the task again within a minute instead.
  // Priority 5 is normal; the default 7 runs below it.
  return [
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <RegistrationInfo>`,
    `    <Description>T3 Code server</Description>`,
    `  </RegistrationInfo>`,
    `  <Triggers>`,
    `    <LogonTrigger>`,
    `      <UserId>${escapeXmlText(options.userId)}</UserId>`,
    `    </LogonTrigger>`,
    `    <TimeTrigger>`,
    `      <StartBoundary>2000-01-01T00:00:00</StartBoundary>`,
    `      <Repetition>`,
    `        <Interval>PT1M</Interval>`,
    `      </Repetition>`,
    `    </TimeTrigger>`,
    `  </Triggers>`,
    `  <Principals>`,
    `    <Principal id="Author">`,
    `      <UserId>${escapeXmlText(options.userId)}</UserId>`,
    `      <LogonType>InteractiveToken</LogonType>`,
    `      <RunLevel>LeastPrivilege</RunLevel>`,
    `    </Principal>`,
    `  </Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
    `    <Priority>5</Priority>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>${escapeXmlText(options.conhostPath)}</Command>`,
    `      <Arguments>--headless ${escapeXmlText(launcherArguments)}</Arguments>`,
    `      <WorkingDirectory>${escapeXmlText(options.homeDir)}</WorkingDirectory>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    ``,
  ].join("\n");
}

export type BootServiceStep = {
  readonly step: string;
  /** Non-zero exit is logged and ignored. */
  readonly optional?: boolean;
  readonly timeout?: Duration.Input;
} & (
  | { readonly command: string; readonly args: ReadonlyArray<string> }
  /** A step no command can do, such as waiting for the Windows launcher to exit. */
  | { readonly run: Effect.Effect<void, BootServiceCommandError> }
);

/** Must exceed systemd TimeoutStopSec and launchd ExitTimeOut (both 90s) to avoid shutdown races. */
const STOP_STEP_TIMEOUT = Duration.seconds(120);

interface BootServiceHandoff {
  readonly prepare: ReadonlyArray<BootServiceStep>;
  readonly restart: ReadonlyArray<BootServiceStep>;
}

export interface BootServiceManager {
  readonly kind: "systemd" | "launchd" | "schtasks";
  readonly unitPath: string;
  readonly render: (plan: BootServicePlan) => string;
  readonly stop: ReadonlyArray<BootServiceStep>;
  readonly activate: ReadonlyArray<BootServiceStep>;
  readonly restart: ReadonlyArray<BootServiceStep>;
  /** Queue a restart owned by the manager, since stopping would kill the caller. */
  readonly handoff?: BootServiceHandoff;
  readonly deactivate: ReadonlyArray<BootServiceStep>;
  readonly finalize: ReadonlyArray<BootServiceStep>;
  /** The unit starts a copy of the runtime kept here instead of its versioned directory. */
  readonly launcherDir?: string;
}

const defaultSystemdUnitDir = (path: Path.Path, homeDir: string, xdgConfigHome: string) =>
  path.join(
    path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(homeDir, ".config"),
    "systemd",
    "user",
  );

const scheduledTaskPath = (path: Path.Path, localAppData: string) =>
  path.join(localAppData, "t3code", BOOT_SERVICE_TASK_FILE);

const launchdPlistPath = (path: Path.Path, homeDir: string) =>
  path.join(homeDir, "Library", "LaunchAgents", BOOT_SERVICE_PLIST_FILE);

function systemdManager(input: {
  readonly path: Path.Path;
  readonly unitDir: string;
}): BootServiceManager {
  const unitPath = input.path.join(input.unitDir, BOOT_SERVICE_UNIT_FILE);
  // Once StartLimitBurst trips, systemd refuses every start until the failed state is cleared.
  const resetFailed = {
    step: "clearing the service's failed state",
    optional: true,
    command: "systemctl",
    args: ["--user", "reset-failed", BOOT_SERVICE_UNIT_FILE],
  };
  const reload = [
    {
      step: "reloading systemd user units",
      command: "systemctl",
      args: ["--user", "daemon-reload"],
    },
    {
      step: "restoring systemd-oomd's watch on the user manager",
      optional: true,
      command: "/bin/sh",
      args: ["-c", RESTORE_OOMD_WATCH_SCRIPT],
    },
  ];
  const prepareActivation = [
    ...reload,
    {
      step: "enabling the service",
      command: "systemctl",
      args: ["--user", "enable", BOOT_SERVICE_UNIT_FILE],
    },
    resetFailed,
  ];
  return {
    kind: "systemd",
    unitPath,
    render: renderBootServiceUnit,
    stop: [
      {
        step: "stopping the installed service",
        command: "systemctl",
        args: ["--user", "stop", BOOT_SERVICE_UNIT_FILE],
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    activate: [
      ...prepareActivation,
      {
        step: "starting the service",
        command: "systemctl",
        args: ["--user", "restart", BOOT_SERVICE_UNIT_FILE],
      },
    ],
    restart: [
      resetFailed,
      {
        step: "restarting the service after a failed update",
        command: "systemctl",
        args: ["--user", "restart", BOOT_SERVICE_UNIT_FILE],
      },
    ],
    handoff: {
      prepare: prepareActivation,
      restart: [
        {
          step: "restarting the service",
          command: "systemctl",
          args: ["--user", "restart", "--no-block", BOOT_SERVICE_UNIT_FILE],
        },
      ],
    },
    deactivate: [
      {
        step: "stopping the service",
        command: "systemctl",
        args: ["--user", "disable", "--now", BOOT_SERVICE_UNIT_FILE],
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    finalize: reload,
  };
}

function launchdManager(input: {
  readonly path: Path.Path;
  readonly homeDir: string;
  readonly baseDir: string;
  readonly uid: number;
  readonly environmentPath: string;
}): BootServiceManager {
  const unitPath = launchdPlistPath(input.path, input.homeDir);
  const domainTarget = `gui/${input.uid}`;
  const serviceTarget = `${domainTarget}/${BOOT_SERVICE_LAUNCHD_LABEL}`;
  // Unloaded jobs may reject bootout/enable. Bootstrap starts RunAtLoad/KeepAlive jobs; kickstart would restart them.
  return {
    kind: "launchd",
    unitPath,
    render: (plan) =>
      renderBootServicePlist(plan, {
        homeDir: input.homeDir,
        environmentPath: input.environmentPath,
      }),
    // bootout --wait is undocumented but waits through ExitTimeOut, preventing bootstrap EIO races.
    stop: [
      {
        step: "stopping the installed launch agent",
        command: "launchctl",
        args: ["bootout", "--wait", serviceTarget],
        optional: true,
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    activate: [
      // A persisted `launchctl disable` override refuses bootstrap; clear it.
      {
        step: "enabling the launch agent",
        command: "launchctl",
        args: ["enable", serviceTarget],
        optional: true,
      },
      {
        step: "starting the service",
        command: "launchctl",
        args: ["bootstrap", domainTarget, unitPath],
      },
    ],
    restart: [
      {
        step: "restarting the service after a failed update",
        command: "launchctl",
        args: ["bootstrap", domainTarget, unitPath],
      },
    ],
    // Persisted launchctl disable overrides would block reinstall.
    deactivate: [
      {
        step: "stopping the service",
        command: "launchctl",
        args: ["bootout", "--wait", serviceTarget],
        optional: true,
        timeout: STOP_STEP_TIMEOUT,
      },
    ],
    finalize: [],
    // TCC keys the launch agent's privacy grants to its program path, so it must not change.
    launcherDir: serviceLauncherDir(input.baseDir),
  };
}

export interface WindowsSession {
  readonly localAppData: string;
  /** `DOMAIN\user`, the account whose logon starts the task. */
  readonly userId: string;
  readonly taskName: string;
  readonly systemRoot: string;
}

/** The steps one `schtasks` command cannot do. */
interface WindowsTaskSteps {
  /** Disables the task, or the repeating trigger restarts a service that should stay stopped. */
  readonly disable: Effect.Effect<void, BootServiceCommandError>;
  /** Enables the task, registering it again if it was deleted. */
  readonly enable: Effect.Effect<void, BootServiceCommandError>;
  /** Ends the task and waits for its launcher to exit; Task Scheduler does not wait. */
  readonly stopLauncher: Effect.Effect<void, BootServiceCommandError>;
  readonly remove: Effect.Effect<void, BootServiceCommandError>;
}

const schtasksPath = (systemRoot: string) => `${systemRoot}\\System32\\schtasks.exe`;

function schtasksManager(input: {
  readonly path: Path.Path;
  readonly homeDir: string;
  readonly session: WindowsSession;
  readonly steps: WindowsTaskSteps;
}): BootServiceManager {
  const unitPath = scheduledTaskPath(input.path, input.session.localAppData);
  const schtasks = schtasksPath(input.session.systemRoot);
  const task = ["/TN", input.session.taskName];
  const register = {
    step: "registering the scheduled task",
    command: schtasks,
    args: ["/Create", "/XML", unitPath, ...task, "/F"],
  };
  const run = { step: "starting the service", command: schtasks, args: ["/Run", ...task] };
  const stop: ReadonlyArray<BootServiceStep> = [
    { step: "disabling the scheduled task", run: input.steps.disable },
    {
      step: "stopping the installed service",
      run: input.steps.stopLauncher,
      timeout: STOP_STEP_TIMEOUT,
    },
  ];
  return {
    kind: "schtasks",
    unitPath,
    render: (plan) =>
      renderBootServiceTask(plan, {
        userId: input.session.userId,
        homeDir: input.homeDir,
        conhostPath: input.path.join(input.session.systemRoot, "System32", "conhost.exe"),
      }),
    stop,
    // Registration also enables the task.
    activate: [register, run],
    restart: [
      { step: "enabling the scheduled task", run: input.steps.enable },
      { ...run, step: "restarting the service after a failed update" },
    ],
    // Ending the task kills only its console host; the launcher sees the console close and
    // stops gracefully while the replacement waits for its lock.
    handoff: {
      prepare: [register],
      restart: [
        {
          step: "ending the scheduled task",
          command: schtasks,
          args: ["/End", ...task],
          optional: true,
        },
        { ...run, step: "restarting the service" },
      ],
    },
    deactivate: [...stop, { step: "removing the scheduled task", run: input.steps.remove }],
    finalize: [],
  };
}

function selectBootServiceManager(input: {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly baseDir: string;
  readonly xdgConfigHome: string;
  readonly systemdUnitDir: string | undefined;
  readonly uid: number | undefined;
  readonly path: Path.Path;
  readonly environmentPath: string;
  readonly windows?: { readonly session: WindowsSession; readonly steps: WindowsTaskSteps };
}): BootServiceManager | undefined {
  if (input.homeDir === "") {
    return undefined;
  }
  if (input.platform === "win32" && input.windows !== undefined) {
    return schtasksManager({ path: input.path, homeDir: input.homeDir, ...input.windows });
  }
  if (input.platform === "linux") {
    return systemdManager({
      path: input.path,
      unitDir:
        input.systemdUnitDir ??
        defaultSystemdUnitDir(input.path, input.homeDir, input.xdgConfigHome),
    });
  }
  if (input.platform === "darwin" && input.uid !== undefined) {
    return launchdManager({
      path: input.path,
      homeDir: input.homeDir,
      baseDir: input.baseDir,
      uid: input.uid,
      environmentPath: input.environmentPath,
    });
  }
  return undefined;
}

// Single quotes only: Windows argument quoting would escape double quotes for PowerShell's parser.
const LIST_SERVICE_LAUNCHERS_SCRIPT =
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
  "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process " +
  "-Filter 'CommandLine LIKE ''%service-launcher%''' " +
  "| Select-Object ProcessId, ParentProcessId, Name, CommandLine)";

const WindowsProcess = Schema.Struct({
  ProcessId: Schema.Number,
  ParentProcessId: Schema.Number,
  Name: Schema.String,
  CommandLine: Schema.NullOr(Schema.String),
});

const decodeWindowsProcesses = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(WindowsProcess)),
);

/**
 * The console hosts still running a launcher for `baseDir`. A host keeps the task's own quoting
 * of the launcher's arguments; the launcher's command line is quoted again by conhost.
 */
function launcherConsoleHostsOf(
  processes: ReadonlyArray<typeof WindowsProcess.Type>,
  baseDir: string,
): ReadonlyArray<number> {
  const launcherArguments = ["__service-launcher", "--base-dir", baseDir]
    .map(quoteWindowsArgument)
    .join(" ")
    .toLowerCase();
  return processes.flatMap((host) =>
    host.Name.toLowerCase() === "conhost.exe" &&
    ` ${host.CommandLine?.toLowerCase() ?? ""} `.includes(` ${launcherArguments} `) &&
    processes.some((launcher) => launcher.ParentProcessId === host.ProcessId)
      ? [host.ProcessId]
      : [],
  );
}

const decodeSystemdUnitPaths = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.String) })),
);

// The manager may not share the installer's environment; JSON preserves spaces in its paths.
const readSystemdUnitDirectory = Effect.fn("cloud.boot_service.read_systemd_unit_directory")(
  function* (runner: ProcessRunner.ProcessRunner["Service"]) {
    const result = yield* runner.run({
      command: "busctl",
      args: [
        "--user",
        "--json=short",
        "get-property",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "UnitPath",
      ],
      timeout: Duration.seconds(5),
    });
    if (result.code !== 0) return undefined;
    const { data } = yield* decodeSystemdUnitPaths(result.stdout);
    return systemdUnitDirectoryOf(data);
  },
  Effect.orElseSucceed(() => undefined),
);

/** Where this platform's service manager keeps the unit, whether or not one is installed. */
export const bootServiceUnitPath = Effect.fn("cloud.boot_service.unit_path")(function* () {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  if (homeDir === "") return undefined;
  if (platform === "darwin") return launchdPlistPath(path, homeDir);
  if (platform === "win32") {
    const localAppData = (yield* HostProcess.Environment).LOCALAPPDATA ?? "";
    return localAppData === "" ? undefined : scheduledTaskPath(path, localAppData);
  }
  if (platform !== "linux") return undefined;
  const unitDir =
    (yield* readSystemdUnitDirectory(yield* ProcessRunner.ProcessRunner)) ??
    defaultSystemdUnitDir(path, homeDir, (yield* HostProcess.Environment).XDG_CONFIG_HOME ?? "");
  return path.join(unitDir, BOOT_SERVICE_UNIT_FILE);
});

export class BootServiceUnsupportedError extends Schema.TaggedError<BootServiceUnsupportedError>()(
  "BootServiceUnsupportedError",
  { platform: Schema.String },
) {
  override get message(): string {
    return `Background setup supports Linux with systemd, macOS with launchd, and Windows with Task Scheduler; this machine reports '${this.platform}'.`;
  }
}

export class BootServiceCommandError extends Schema.TaggedError<BootServiceCommandError>()(
  "BootServiceCommandError",
  {
    step: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.exitCode === undefined
      ? `Background setup failed while ${this.step}.`
      : `Background setup failed while ${this.step} (exit code ${this.exitCode}).`;
  }
}

export class BootServiceInstallError extends Schema.TaggedError<BootServiceInstallError>()(
  "BootServiceInstallError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not set up the T3 Code background service.";
  }
}

const BootServiceProblem = Schema.Literals([
  "user-manager-unavailable",
  "linger-unavailable",
  "linger-disabled",
  "service-disabled",
  "service-stopped",
  "restart-pending",
]);
type BootServiceProblem = typeof BootServiceProblem.Type;

export function formatBootServiceProblem(
  problem: BootServiceProblem,
  commands: { readonly install: string; readonly restart: string } = {
    install: "t3 service install",
    restart: "t3 service restart",
  },
): string {
  switch (problem) {
    case "user-manager-unavailable":
      return "Cannot reach the systemd user manager. Run `systemctl --user status` in a login session for the service user. Install your distribution's systemd user-session support if it is missing; do not run T3 with sudo.";
    case "linger-unavailable":
      return 'Cannot check whether this user can run services after logout. Run `loginctl show-user "$(id -un)" --property=Linger` and check that systemd-logind is available.';
    case "linger-disabled":
      return 'Lingering is disabled. T3 Code will stop when your last login session ends and will not start at boot. Run `sudo loginctl enable-linger "$(id -un)"` on this machine, then retry the service command as your normal user.';
    case "service-disabled":
      return `The service is not enabled to start automatically. Run \`${commands.install}\` to repair it.`;
    case "service-stopped":
      return `The service is not running. Check the service log (on Linux, also \`systemctl --user status t3code.service\`), then run \`${commands.install}\`.`;
    case "restart-pending":
      return `A newer version is installed but the service is still running the previous one. Run \`${commands.restart}\` to switch.`;
  }
}

export class BootServicePrerequisiteError extends Schema.TaggedError<BootServicePrerequisiteError>()(
  "BootServicePrerequisiteError",
  { problem: BootServiceProblem, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `[${this.problem}] ${formatBootServiceProblem(this.problem)}`;
  }
}

export class BootServiceUpdatePendingError extends Schema.TaggedError<BootServiceUpdatePendingError>()(
  "BootServiceUpdatePendingError",
  { recoveryCommand: Schema.optional(Schema.String) },
) {
  override get message(): string {
    if (this.recoveryCommand !== undefined) {
      return `A remote server update is still pending, but its service definition is missing. With the service stopped, run this on the server machine: ${this.recoveryCommand}\nWait for the update to finish or roll back, stop the foreground launcher with Ctrl-C, then retry the install.`;
    }
    return "A remote server update is still pending. Wait for it to finish, then retry.";
  }
}

export class BootServiceDowngradeRefusedError extends Schema.TaggedError<BootServiceDowngradeRefusedError>()(
  "BootServiceDowngradeRefusedError",
  {
    installedVersion: Schema.String,
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return `Refusing to replace t3@${this.installedVersion} with older t3@${this.targetVersion}. Run the command again with --allow-downgrade to continue.`;
  }
}

export const formatBootServiceBaseDirOption = (baseDir: string) =>
  `--base-dir '${baseDir.replaceAll("'", `'"'"'`)}'`;

export class BootServiceOtherBaseDirError extends Schema.TaggedError<BootServiceOtherBaseDirError>()(
  "BootServiceOtherBaseDirError",
  {
    installedBaseDir: Schema.String,
    baseDir: Schema.String,
  },
) {
  override get message(): string {
    return `The T3 Code service on this machine serves ${this.installedBaseDir}, not ${this.baseDir}. Pass ${formatBootServiceBaseDirOption(this.installedBaseDir)} to manage it, or run \`t3 service uninstall ${formatBootServiceBaseDirOption(this.installedBaseDir)}\` first to move it; both data directories are kept.`;
  }

  // A refusal the user fixes by rerunning, so the CLI prints the message, not a stack trace.
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class BootServiceBaseDirUnsupportedError extends Schema.TaggedError<BootServiceBaseDirUnsupportedError>()(
  "BootServiceBaseDirUnsupportedError",
  { baseDir: Schema.String },
) {
  override get message(): string {
    return `systemd cannot run T3 Code from ${JSON.stringify(this.baseDir)}: the path contains a quote, backslash or control character. Choose another T3 home with --base-dir.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export type BootServiceError =
  | BootServiceUnsupportedError
  | BootServiceBaseDirUnsupportedError
  | BootServiceOtherBaseDirError
  | BootServiceCommandError
  | BootServiceInstallError
  | BootServicePrerequisiteError
  | BootServiceUpdatePendingError
  | BootServiceDowngradeRefusedError
  | PinnedRuntimePreflightBlockedError;

export interface BootServiceStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly current: boolean;
  readonly installedVersion?: string;
  readonly installedBaseDir?: string;
  /** Set when the installed unit serves a different T3 home than this CLI. */
  readonly otherBaseDir?: string;
  readonly problems?: ReadonlyArray<BootServiceProblem>;
  readonly unitPath: string;
  readonly logPath: string;
}

export class BootService extends Context.Service<
  BootService,
  {
    readonly install: (options?: {
      readonly allowDowngrade?: boolean;
      readonly start?: boolean;
      readonly onProgress?: (progress: PinnedRuntimeProgress) => void;
    }) => Effect.Effect<BootServicePlan, BootServiceError>;
    /**
     * Only when the unit serves this base dir: the unit name is per user, so
     * another home's service is left alone, which resolves `skipped`. From
     * inside the service the restart can only be `queued` with the service
     * manager, since the stop ends this process.
     */
    readonly restart: Effect.Effect<"restarted" | "queued" | "skipped", BootServiceError>;
    /**
     * Queues a service restart from inside a running service once the launcher
     * has repointed the unit to `targetVersion` (or newer). Never writes unit
     * files or re-enables disabled services; returns `skipped` outside a
     * managed service or when the unit is not ready.
     */
    readonly relaunch: (input: {
      readonly targetVersion: string;
      readonly waitForRepointTimeout?: Duration.Input;
      readonly launcherPid?: number;
    }) => Effect.Effect<"queued" | "skipped", BootServiceError>;
    /**
     * Runs the operation with this home's service stopped; other homes are left alone.
     * Restores a previously enabled or loaded service even if stopping failed.
     * The operation's failure takes precedence over a restart failure.
     */
    readonly withStopped: <A, E, R>(
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | BootServiceError, R>;
    readonly uninstall: Effect.Effect<boolean, BootServiceError>;
    readonly status: Effect.Effect<BootServiceStatus, BootServiceError>;
  }
>()("t3/cloud/bootService") {}

export interface BootServiceHost {
  readonly execPath: string;
}

export const make = Effect.fn("cloud.boot_service.make")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly cliVersion: string;
  readonly host?: BootServiceHost;
  /** Defer busctl and PATH canonicalization until a service method runs (for server startup). */
  readonly deferTargetResolution?: boolean;
}) {
  const hostExecPath = yield* HostProcess.ExecutablePath;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const uid = yield* HostProcess.UserId;
  const httpClient = yield* HttpClient.HttpClient;
  const releaseBaseUrl = Option.getOrUndefined(
    yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option),
  );
  const homeDir = yield* Config.String(platform === "win32" ? "USERPROFILE" : "HOME").pipe(
    Config.withDefault(""),
  );
  const xdgConfigHome = yield* Config.String("XDG_CONFIG_HOME").pipe(Config.withDefault(""));
  const installerPath = yield* Config.String("PATH").pipe(Config.withDefault(""));
  const installBinDir = Option.getOrUndefined(
    yield* Config.String("T3CODE_INSTALL_BIN_DIR").pipe(Config.option),
  );
  const xdgRuntimeDir = yield* Config.String("XDG_RUNTIME_DIR").pipe(Config.withDefault(""));
  // Root under sudo must not reach or start a separate root service.
  const rootUnderSudo =
    uid === 0 && (yield* Config.String("SUDO_USER").pipe(Config.withDefault(""))) !== "";
  const runningInsideService = [
    BOOT_SERVICE_UNIT_FILE,
    BOOT_SERVICE_PLIST_FILE,
    BOOT_SERVICE_TASK_FILE,
  ].includes(yield* Config.String(SERVICE_UNIT_ENV).pipe(Config.withDefault("")));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  // Without a login session nothing sets this, so `--user` commands cannot find the user bus.
  // The directory only appears once lingering starts the manager, so it need not exist yet.
  const userManagerEnv =
    platform === "linux" && xdgRuntimeDir === "" && uid !== undefined && !rootUnderSudo
      ? { XDG_RUNTIME_DIR: `/run/user/${uid}` }
      : undefined;
  const runner: ProcessRunner.ProcessRunner["Service"] =
    userManagerEnv === undefined
      ? processRunner
      : {
          run: (request) =>
            processRunner.run({ ...request, env: { ...userManagerEnv, ...request.env } }),
        };
  const host = input.host ?? { execPath: hostExecPath };
  const runtimePaths = pinnedRuntimePaths(path, input.baseDir, input.cliVersion, platform);
  const { dbPath } = yield* ServerConfig.deriveServerPaths(input.baseDir, undefined);
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const pwd = yield* Config.String("PWD").pipe(Config.withDefault(""));
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  const canonicalPath = (dir: string) =>
    fs.realPath(dir).pipe(Effect.orElseSucceed(() => path.resolve(dir)));
  const isHomeOrAbove = (directory: string) => homeDir !== "" && isInside(directory, homeDir);
  // The nearest enclosing repository below home, else the directory itself.
  const projectRoot = Effect.fn("cloud.boot_service.projectRoot")(function* (directory: string) {
    if (!path.isAbsolute(directory) || isHomeOrAbove(directory)) return undefined;
    for (let candidate = directory; ; candidate = path.dirname(candidate)) {
      if (yield* fs.exists(path.join(candidate, ".git")).pipe(Effect.orElseSucceed(() => false)))
        return candidate;
      const parent = path.dirname(candidate);
      if (parent === candidate || isHomeOrAbove(parent)) return directory;
    }
  });
  const resolveEnvironmentPath = Effect.fn("cloud.boot_service.resolve_environment_path")(
    function* () {
      // A package runner (npx, pnpm dlx, npm run) or a project shell puts the project's own
      // executables on PATH; the always-on service must not keep resolving names there. The shell's
      // PWD keeps the project's path as reached through a symlink.
      const projectDirectories = [
        yield* projectRoot(workingDirectory),
        yield* projectRoot(pwd),
      ].filter((directory) => directory !== undefined);
      const xmlSafeInstallerDirectories = installerPath.split(":").filter(
        (directory) =>
          path.isAbsolute(directory) &&
          !/\/node_modules\/\.bin(\/|$)/.test(directory) &&
          !projectDirectories.some((project) => isInside(project, directory)) &&
          Array.from(directory).every((character) => {
            const code = character.charCodeAt(0);
            return code >= 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
          }),
      );
      // During an update, the running CLI and a PATH inherited from the service name the runtime
      // being replaced, possibly through another spelling of a symlinked T3 home. The service and
      // its agent shells should find the runtime it starts.
      const realVersionsDir = yield* canonicalPath(versionsDir);
      // The npm launcher runs its default home's runtime even when installing for another home.
      const hostDirectory = path.dirname(host.execPath);
      const hostHome = path.dirname(path.dirname(path.dirname(hostDirectory)));
      const hostIsPinnedRuntime =
        pinnedRuntimePaths(path, hostHome, path.basename(hostDirectory), platform).entryPath ===
        path.resolve(host.execPath);
      const pathDirectories = yield* Effect.forEach(
        [
          ...xmlSafeInstallerDirectories,
          hostIsPinnedRuntime ? runtimePaths.versionDir : hostDirectory,
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          "/usr/sbin",
          "/sbin",
        ],
        (directory) =>
          Effect.map(canonicalPath(directory), (realDirectory) =>
            launcherOwnsVersionsDir(path, versionsDir, directory) ||
            launcherOwnsVersionsDir(path, realVersionsDir, realDirectory)
              ? runtimePaths.versionDir
              : directory,
          ),
      );
      return Array.from(new Set(pathDirectories)).join(":");
    },
  );
  let environmentPath = installerPath;

  const windowsVariable = (name: string) =>
    platform === "win32" ? Config.String(name).pipe(Config.withDefault("")) : Config.succeed("");
  const windowsSession: WindowsSession = {
    localAppData: yield* windowsVariable("LOCALAPPDATA"),
    userId: `${yield* windowsVariable("USERDOMAIN")}\\${yield* windowsVariable("USERNAME")}`,
    taskName: serviceTaskName(
      yield* windowsVariable("USERDOMAIN"),
      yield* windowsVariable("USERNAME"),
    ),
    systemRoot:
      (yield* windowsVariable("SystemRoot")) || (yield* windowsVariable("windir")) || "C:\\Windows",
  };
  // The unit is per user, so the launcher to stop is the one serving the installed unit's home.
  const installedBaseDirOf = (unit: Option.Option<string>) =>
    Option.getOrUndefined(Option.flatMapNullishOr(unit, bootServiceBaseDirOf)) ?? input.baseDir;
  const launcherLockPath = (unit: Option.Option<string>) =>
    serviceLauncherLockPath(installedBaseDirOf(unit));
  const windowsTask = ["/TN", windowsSession.taskName];
  const schtasks = schtasksPath(windowsSession.systemRoot);
  const taskkill = `${windowsSession.systemRoot}\\System32\\taskkill.exe`;
  const powershell = `${windowsSession.systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const registerWindowsTask = (xmlPath: string) =>
    runStep("registering the scheduled task", schtasks, [
      "/Create",
      "/XML",
      xmlPath,
      ...windowsTask,
      "/F",
    ]);
  /** Runs a command that changes the task; false when the task is not registered. */
  const changeWindowsTask = Effect.fn("cloud.boot_service.change_windows_task")(function* (
    step: string,
    verb: string,
    flag: string,
  ) {
    const toError = (cause: unknown) => new BootServiceCommandError({ step, cause });
    const changed = yield* runner
      .run({ command: schtasks, args: [verb, ...windowsTask, flag] })
      .pipe(Effect.mapError(toError));
    if (changed.code === 0) return true;
    const queried = yield* runner
      .run({
        command: schtasks,
        args: ["/Query", ...windowsTask, "/HRESULT"],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.mapError(toError));
    if (Number(queried.code) >>> 0 === WINDOWS_TASK_NOT_FOUND) return false;
    return yield* new BootServiceCommandError({
      step,
      exitCode: Number(changed.code),
      stdoutLength: changed.stdout.length,
      stderrLength: changed.stderr.length,
    });
  });
  // A repair can stop a launcher whose task was deleted; starting it again needs the task.
  const enableWindowsTask = changeWindowsTask(
    "enabling the scheduled task",
    "/Change",
    "/ENABLE",
  ).pipe(
    Effect.flatMap((registered) => (registered ? Effect.void : registerWindowsTask(unitPath))),
  );
  // Under the unit lease: a launcher registering its task again reads whether it is disabled
  // first, and must not do that around this.
  const disableWindowsTask = Effect.suspend(() =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireServiceSelectionLock(unitPath),
        catch: (cause) =>
          new BootServiceCommandError({ step: "disabling the scheduled task", cause }),
      }),
      () =>
        changeWindowsTask("disabling the scheduled task", "/Change", "/DISABLE").pipe(
          Effect.asVoid,
        ),
      (release) => Effect.sync(release),
    ),
  );
  const readUnit = () => fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit));
  /**
   * Task Scheduler runs its own copy of the task, so an install that starts nothing still
   * registers the new one. A task that was disabled or absent stays stopped.
   */
  const refreshWindowsTask = Effect.fn("cloud.boot_service.refresh_windows_task")(function* (
    unit: string,
  ) {
    const registered = yield* probe(schtasks, ["/Query", ...windowsTask, "/XML"]);
    if (
      Option.isSome(registered) &&
      registered.value.code === 0 &&
      !serviceTaskIsDisabled(registered.value.stdout)
    ) {
      return yield* registerWindowsTask(unitPath);
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const disabledPath = yield* fs.makeTempFileScoped({
          directory: path.dirname(unitPath),
          prefix: ".service-task-",
        });
        yield* fs.writeFile(disabledPath, encodeServiceTask(disabledServiceTask(unit)));
        yield* registerWindowsTask(disabledPath);
      }),
    );
  });
  // Ending the task closes the launcher's console, which the launcher takes as its SIGTERM.
  // Task Scheduler then reports the task stopped at once, so the lock says when it really is.
  const stopWindowsLauncher = Effect.gen(function* () {
    const unit = yield* readUnit().pipe(Effect.option);
    const lockPath = launcherLockPath(unit);
    const ended = yield* runner
      .run({ command: schtasks, args: ["/End", ...windowsTask] })
      .pipe(Effect.option);
    // A launcher whose task was deleted while it ran is out of /End's reach; closing its console
    // host stops it the same way.
    if (Option.isNone(ended) || ended.value.code !== 0) {
      const processes = yield* runner
        .run({
          command: powershell,
          args: ["-NoProfile", "-NonInteractive", "-Command", LIST_SERVICE_LAUNCHERS_SCRIPT],
          timeout: Duration.seconds(30),
        })
        .pipe(
          Effect.flatMap((listed) => decodeWindowsProcesses(listed.stdout.trim() || "[]")),
          Effect.orElseSucceed(() => []),
        );
      for (const consoleHost of launcherConsoleHostsOf(processes, installedBaseDirOf(unit))) {
        yield* runner
          .run({ command: taskkill, args: ["/PID", String(consoleHost), "/F"] })
          .pipe(Effect.ignore);
      }
    }
    yield* Effect.tryPromise({
      try: (signal) => waitForServiceLauncherExit(lockPath, signal),
      catch: (cause) =>
        new BootServiceCommandError({ step: "stopping the installed service", cause }),
    });
  });
  const logPath = path.join(input.logsDir, BOOT_SERVICE_LOG_FILE);
  const resolveTarget = (systemdUnitDir: string | undefined) => {
    const manager = selectBootServiceManager({
      platform,
      homeDir,
      baseDir: input.baseDir,
      xdgConfigHome,
      systemdUnitDir,
      uid,
      path,
      environmentPath,
      ...(windowsSession.localAppData === "" || windowsSession.userId === "\\"
        ? {}
        : {
            windows: {
              session: windowsSession,
              steps: {
                disable: disableWindowsTask,
                enable: enableWindowsTask,
                stopLauncher: stopWindowsLauncher,
                remove: changeWindowsTask("removing the scheduled task", "/Delete", "/F").pipe(
                  Effect.asVoid,
                ),
              },
            },
          }),
    });
    const unitPath = manager?.unitPath ?? "";
    const launcherDir = manager?.launcherDir;
    const launcherPaths: PinnedRuntimePaths =
      launcherDir === undefined
        ? runtimePaths
        : {
            versionDir: launcherDir,
            entryPath: path.join(launcherDir, path.basename(runtimePaths.entryPath)),
            sentinelPath: path.join(launcherDir, path.basename(runtimePaths.sentinelPath)),
          };
    const plan: BootServicePlan = {
      program: [launcherPaths.entryPath, "__service-launcher"],
      baseDir: input.baseDir,
      logPath,
      unitPath,
    };
    return { manager, unitPath, plan, launcherPaths };
  };
  let targetResolved = false;
  let systemdUnitDir: string | undefined;
  let { manager: detectedManager, unitPath, plan, launcherPaths } = resolveTarget(undefined);
  // Defer busctl and PATH canonicalization until a service method runs so server startup pays nothing.
  const ensureTarget = Effect.gen(function* () {
    if (targetResolved) return;
    const resolvedEnvPath = yield* resolveEnvironmentPath();
    const resolvedSystemdUnitDir =
      platform === "linux" ? yield* readSystemdUnitDirectory(runner) : undefined;
    environmentPath = resolvedEnvPath;
    systemdUnitDir = resolvedSystemdUnitDir;
    ({ manager: detectedManager, unitPath, plan, launcherPaths } = resolveTarget(systemdUnitDir));
    targetResolved = true;
  });
  if (input.deferTargetResolution !== true) {
    yield* ensureTarget;
  }
  const statePath = path.join(input.baseDir, "runtime", SERVICE_STATE_FILE);
  const restartPendingPath = path.join(input.baseDir, "runtime", SERVICE_RESTART_PENDING_FILE);
  const isThisHome = (dir: string) =>
    Effect.zipWith(canonicalPath(dir), canonicalPath(input.baseDir), (a, b) => a === b);
  const otherBaseDirOf = (unit: string) => {
    const installedBaseDir = bootServiceBaseDirOf(unit);
    return installedBaseDir === undefined
      ? Effect.undefined
      : Effect.map(isThisHome(installedBaseDir), (same) => (same ? undefined : installedBaseDir));
  };
  const writeDurably = (filePath: string, contents: string | Uint8Array) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = path.dirname(filePath);
        yield* fs.makeDirectory(directory, { recursive: true });
        const tempPath = yield* fs.makeTempFileScoped({ directory, prefix: ".service-write-" });
        yield* typeof contents === "string"
          ? fs.writeFileString(tempPath, contents, { mode: 0o600 })
          : fs.writeFile(tempPath, contents, { mode: 0o600 });
        // Opened read-write: Windows refuses to flush a handle without write access.
        yield* (yield* fs.open(tempPath, { flag: "r+" })).sync;
        yield* fs.rename(tempPath, filePath);
        // Windows has no directory fsync (EPERM); NTFS journals the rename.
        yield* (yield* fs.open(directory, { flag: "r" })).sync.pipe(
          Effect.catchIf(
            (error) => (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "EPERM",
            () => Effect.void,
          ),
        );
      }),
    ).pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));
  const planForUnit = (unit: string): BootServicePlan => {
    const effectiveInstallBinDir =
      installBinDir || serviceUnitEnvironmentValueOf(unit, "T3CODE_INSTALL_BIN_DIR");
    return effectiveInstallBinDir ? { ...plan, installBinDir: effectiveInstallBinDir } : plan;
  };
  // `__service-launcher` loads only Node built-ins, so the executable alone is the launcher.
  const publishLauncher = Effect.tryPromise({
    try: () =>
      publishServiceLauncher(launcherPaths.versionDir, runtimePaths.entryPath, input.cliVersion),
    catch: (cause) => new BootServiceInstallError({ cause }),
  });

  const requireManager = ensureTarget.pipe(
    Effect.andThen(
      Effect.suspend(() =>
        detectedManager === undefined
          ? new BootServiceUnsupportedError({ platform })
          : Effect.succeed(detectedManager),
      ),
    ),
  );

  const logFailure = (error: { readonly message: string }) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        fs.writeFileString(logPath, `${DateTime.formatIso(now)} ${error.message}\n`, { flag: "a" }),
      ),
      Effect.ignore,
    );

  const runStep = Effect.fn("cloud.boot_service.run_step")(function* (
    step: string,
    command: string,
    args: ReadonlyArray<string>,
    options?: { readonly timeout?: Duration.Input },
  ) {
    return yield* runner.run({ command, args, timeout: options?.timeout }).pipe(
      Effect.mapError((cause) => new BootServiceCommandError({ step, cause })),
      Effect.filterOrFail(
        (result) => result.code === 0,
        (result) =>
          new BootServiceCommandError({
            step,
            exitCode: Number(result.code),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
      ),
      Effect.tapError(logFailure),
    );
  });

  const runSteps = (steps: ReadonlyArray<BootServiceStep>) =>
    Effect.forEach(
      steps,
      (entry) => {
        const run =
          "run" in entry
            ? entry.run.pipe(
                Effect.timeoutOrElse({
                  duration: entry.timeout ?? Duration.seconds(60),
                  orElse: () => Effect.fail(new BootServiceCommandError({ step: entry.step })),
                }),
                Effect.tapError(logFailure),
              )
            : runStep(
                entry.step,
                entry.command,
                entry.args,
                entry.timeout === undefined ? undefined : { timeout: entry.timeout },
              );
        return entry.optional === true ? run.pipe(Effect.ignore) : run.pipe(Effect.asVoid);
      },
      { discard: true },
    );

  const probe = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: Duration.seconds(5) }).pipe(Effect.option);
  const succeeded = (result: Option.Option<ProcessRunner.ProcessRunOutput>) =>
    Option.isSome(result) && result.value.code === 0;
  const launchdJobState = probe("launchctl", [
    "print",
    `gui/${uid}/${BOOT_SERVICE_LAUNCHD_LABEL}`,
  ]).pipe(
    Effect.map((result) => {
      if (succeeded(result)) return "loaded";
      // launchctl exits 113 when the service is absent from the gui domain.
      return Option.isSome(result) && result.value.code === 113 ? "unloaded" : "unknown";
    }),
  );
  const launchdJobLoaded = Effect.map(launchdJobState, (state) => state === "loaded");
  const launchdServiceDisabled = probe("launchctl", ["print-disabled", `gui/${uid}`]).pipe(
    Effect.map(
      (disabled) =>
        Option.isSome(disabled) &&
        disabled.value.code === 0 &&
        // Older macOS versions print `true` instead of `disabled`.
        (disabled.value.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => disabled`) ||
          disabled.value.stdout.includes(`"${BOOT_SERVICE_LAUNCHD_LABEL}" => true`)),
    ),
  );
  const readLaunchdProblems = Effect.fn("cloud.boot_service.read_launchd_problems")(function* () {
    const [loaded, disabled] = yield* Effect.all([launchdJobLoaded, launchdServiceDisabled], {
      concurrency: "unbounded",
    });
    const problems: BootServiceProblem[] = [];
    if (disabled) {
      problems.push("service-disabled");
    }
    if (!loaded) problems.push("service-stopped");
    return problems;
  });
  const lingerArgs = [
    "show-user",
    ...(uid === undefined ? [] : [String(uid)]),
    "--property=Linger",
    "--value",
  ];
  const readSystemdProblems = Effect.fn("cloud.boot_service.read_systemd_problems")(function* (
    includeService: boolean,
  ) {
    const [manager, linger] = yield* Effect.all(
      [probe("systemctl", ["--user", "show-environment"]), probe("loginctl", lingerArgs)],
      { concurrency: "unbounded" },
    );
    const problems: BootServiceProblem[] = [];
    if (!succeeded(manager)) problems.push("user-manager-unavailable");
    const lingering = succeeded(linger) && Option.isSome(linger) ? linger.value.stdout.trim() : "";
    if (lingering !== "yes") {
      problems.push(lingering === "no" ? "linger-disabled" : "linger-unavailable");
    }
    if (includeService && succeeded(manager)) {
      const [enabled, active] = yield* Effect.all(
        [
          probe("systemctl", ["--user", "is-enabled", BOOT_SERVICE_UNIT_FILE]),
          probe("systemctl", ["--user", "is-active", BOOT_SERVICE_UNIT_FILE]),
        ],
        { concurrency: "unbounded" },
      );
      if (
        !succeeded(enabled) ||
        (Option.isSome(enabled) && enabled.value.stdout.trim() !== "enabled")
      ) {
        problems.push("service-disabled");
      }
      if (!succeeded(active)) problems.push("service-stopped");
    }
    return problems;
  });

  const requireSystemdPrerequisites = Effect.gen(function* () {
    const problems = yield* readSystemdProblems(false);
    const firstProblem = problems[0];
    if (firstProblem === undefined) return;
    // Logind reports a user without a session, whose manager is not running yet, as linger-unavailable.
    const withoutSession =
      problems.includes("linger-unavailable") && problems.includes("user-manager-unavailable");
    const lingerDisabled = problems.includes("linger-disabled");
    if (rootUnderSudo || (!lingerDisabled && !withoutSession)) {
      return yield* new BootServicePrerequisiteError({ problem: firstProblem });
    }
    yield* runStep("enabling lingering for this user", "loginctl", [
      "enable-linger",
      "--no-ask-password",
      ...(uid === undefined ? [] : [String(uid)]),
    ]).pipe(
      Effect.mapError(
        // Without a session this also fails on hosts that do not run systemd at all.
        (cause) =>
          new BootServicePrerequisiteError({
            problem: lingerDisabled ? "linger-disabled" : firstProblem,
            cause,
          }),
      ),
    );
    // Lingering starts the user manager asynchronously.
    const remaining = yield* readSystemdProblems(false).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        times: 10,
        while: (current) => current.includes("user-manager-unavailable"),
      }),
    );
    if (remaining[0]) return yield* new BootServicePrerequisiteError({ problem: remaining[0] });
  });

  const withSelectionLock = <A, E, R>(selectionPath: string, operation: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireServiceSelectionLock(selectionPath),
        catch: (cause) => new BootServiceInstallError({ cause }),
      }),
      () => operation,
      (release) => Effect.sync(release),
    );

  // Running means the launcher holds its lock: a task can stay running after the
  // launcher exits, while agents it left behind hold the console host open.
  const readSchtasksProblems = Effect.fn("cloud.boot_service.read_schtasks_problems")(function* (
    unit: Option.Option<string>,
  ) {
    const [task, running] = yield* Effect.all(
      [
        probe(schtasks, ["/Query", "/TN", windowsSession.taskName, "/XML"]),
        Effect.promise(() => serviceLauncherIsRunning(launcherLockPath(unit))),
      ],
      { concurrency: "unbounded" },
    );
    const problems: BootServiceProblem[] = [];
    if (Option.isNone(task) || task.value.code !== 0 || serviceTaskIsDisabled(task.value.stdout)) {
      problems.push("service-disabled");
    }
    if (!running) problems.push("service-stopped");
    return problems;
  });

  // Reuse the desktop marker so already released servers recognize the restart.
  const restartMarker = path.join(input.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
  const markRestart = fs.writeFileString(restartMarker, "", { mode: 0o600 }).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning("Could not mark the service restart to preserve its relay tunnel", {
        errorTag: error._tag,
      }).pipe(Effect.as(false)),
    ),
  );
  const stopForRestart = (steps: ReadonlyArray<BootServiceStep>, queued = false) =>
    Effect.acquireUseRelease(
      markRestart,
      () => runSteps(steps),
      (marked, exit) =>
        // When a restart is queued, the outgoing server still needs to read the marker.
        marked && (!queued || Exit.isFailure(exit))
          ? fs.remove(restartMarker, { force: true }).pipe(Effect.ignore)
          : Effect.void,
    );
  const handOffRestart = (handoff: BootServiceHandoff) =>
    runSteps(handoff.prepare).pipe(Effect.andThen(stopForRestart(handoff.restart, true)));
  // `bootout` from inside the launch agent kills this process before `bootstrap` runs, so a
  // one-shot agent runs the command outside that job. Only a reload picks up a rewritten plist.
  const handOffToLaunchAgent = Effect.fn("cloud.boot_service.hand_off_to_launch_agent")(function* (
    program: ReadonlyArray<string>,
    run: typeof runSteps = runSteps,
  ) {
    const domainTarget = `gui/${uid}`;
    const runtimeDir = path.join(input.baseDir, "runtime");
    const id = (yield* Random.nextIntBetween(0, 0xffffffff)).toString(16).padStart(8, "0");
    const label = `${BOOT_SERVICE_LAUNCHD_LABEL}.handoff.${id}`;
    const plistPath = path.join(runtimeDir, `.handoff-${id}.plist`);
    const plist = renderLaunchAgentPlist({
      label,
      program: [
        "/bin/sh",
        "-c",
        LAUNCHD_HANDOFF_SCRIPT,
        "_",
        plistPath,
        `${domainTarget}/${label}`,
        ...program,
      ],
      environment: {
        HOME: homeDir,
        PATH: environmentPath,
        T3CODE_INSTALL_BIN_DIR: installBinDir,
        [SERVICE_UNIT_ENV]: "",
      },
      homeDir,
      logPath,
      keepAlive: false,
    });
    yield* fs.makeDirectory(runtimeDir, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(plistPath, plist, { mode: 0o600 })),
      Effect.mapError((cause) => new BootServiceInstallError({ cause })),
      Effect.andThen(
        run([
          {
            step: "handing off to a one-shot launch agent",
            command: "launchctl",
            args: ["bootstrap", domainTarget, plistPath],
          },
        ]),
      ),
      Effect.onError(() => fs.remove(plistPath, { force: true }).pipe(Effect.ignore)),
    );
  });

  const install = Effect.fn("cloud.boot_service.install")(function* (options?: {
    readonly allowDowngrade?: boolean;
    readonly start?: boolean;
    readonly onProgress?: (progress: PinnedRuntimeProgress) => void;
  }) {
    let manager = yield* requireManager;
    if (manager.kind === "systemd" && systemdUnsafeValue(plan)) {
      return yield* new BootServiceBaseDirUnsupportedError({ baseDir: input.baseDir });
    }
    // The unit is per user. Rewriting one that serves another home moves the
    // service onto this home's data, which looks like every thread vanished.
    const refuseOtherBaseDir = Effect.gen(function* () {
      const existingUnit = yield* readUnit().pipe(Effect.option);
      const installedBaseDir = Option.isSome(existingUnit)
        ? yield* otherBaseDirOf(existingUnit.value)
        : undefined;
      if (installedBaseDir !== undefined) {
        return yield* new BootServiceOtherBaseDirError({
          installedBaseDir,
          baseDir: input.baseDir,
        });
      }
    });
    yield* refuseOtherBaseDir;
    yield* fs
      .makeDirectory(input.logsDir, { recursive: true })
      .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));

    if (manager.kind === "systemd") {
      yield* requireSystemdPrerequisites.pipe(Effect.tapError(logFailure));
      // Without a session the manager was unreachable at construction, and the one lingering
      // started may use another config root than this shell's XDG_CONFIG_HOME.
      if (systemdUnitDir === undefined) {
        systemdUnitDir = yield* readSystemdUnitDirectory(runner);
        ({
          manager: detectedManager,
          unitPath,
          plan,
          launcherPaths,
        } = resolveTarget(systemdUnitDir));
        manager = yield* requireManager;
        yield* refuseOtherBaseDir;
      }
    }

    yield* ensurePinnedRuntimeInstalled({
      ...(options?.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      baseDir: input.baseDir,
      version: input.cliVersion,
      fs,
      path,
      runner,
      httpClient,
      platform,
      arch,
      releaseBaseUrl,
      validate: (runtime) =>
        runStagedServicePreflight({
          runner,
          runtime,
          targetVersion: input.cliVersion,
          databasePath: dbPath,
        }),
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "PinnedRuntimeInstallError"
          ? new BootServiceCommandError({
              step: error.step,
              exitCode: error.exitCode,
              stdoutLength: error.stdoutLength,
              stderrLength: error.stderrLength,
              cause: error,
            })
          : error,
      ),
    );
    const installed = yield* fs
      .exists(unitPath)
      .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));
    // Stop outside the selection lock: the launcher may be waiting to acquire it.
    const start = options?.start !== false;
    if (installed && start && runningInsideService && manager.kind === "systemd") {
      // Stopping the unit from inside it kills this process before the start.
      // A transient unit runs the same install from outside, stop first, so it
      // still serialises with a remote update the launcher may be starting.
      yield* runStep("handing the install to a transient unit", "systemd-run", [
        "--user",
        "--collect",
        "--quiet",
        // Transient properties reach systemd literally, unlike unit-file specifiers.
        `--property=StandardOutput=append:${logPath}`,
        `--property=StandardError=append:${logPath}`,
        `--setenv=${SERVICE_UNIT_ENV}=`,
        runtimePaths.entryPath,
        "service",
        "install",
        "--base-dir",
        // systemd expands $VAR in arguments (not in the executable path).
        input.baseDir.replaceAll("$", () => "$$"),
        ...(options?.allowDowngrade === true ? ["--allow-downgrade"] : []),
      ]);
      const unit = yield* readUnit().pipe(
        Effect.mapError((cause) => new BootServiceInstallError({ cause })),
      );
      return { ...planForUnit(unit), handedOff: true };
    }
    if (
      installed &&
      start &&
      runningInsideService &&
      manager.kind === "launchd" &&
      (yield* launchdJobState) !== "unloaded"
    ) {
      yield* handOffToLaunchAgent([
        runtimePaths.entryPath,
        "service",
        "install",
        "--base-dir",
        input.baseDir,
        ...(options?.allowDowngrade === true ? ["--allow-downgrade"] : []),
      ]);
      const unit = yield* readUnit().pipe(
        Effect.mapError((cause) => new BootServiceInstallError({ cause })),
      );
      return { ...planForUnit(unit), handedOff: true };
    }
    // Task Scheduler restarts the task itself, so the files are written as for a deferred
    // restart while this launcher keeps running, then the restart is handed to the manager.
    const handoff =
      installed && start && runningInsideService && manager.kind === "schtasks"
        ? manager.handoff
        : undefined;
    if (installed && start && handoff === undefined) {
      yield* stopForRestart(manager.stop);
    }

    // State first, then unit. The launcher acquires only one at a time, and a
    // failure to lock the unit must never prevent its durable update commit.
    const installedPlan = yield* withSelectionLock(
      statePath,
      withSelectionLock(
        unitPath,
        Effect.gen(function* () {
          const currentlyInstalled = yield* fs.exists(unitPath);
          const previousStateText = yield* fs.readFileString(statePath).pipe(Effect.option);
          if (Option.isSome(previousStateText)) {
            const installedVersion = serviceStateActiveVersion(previousStateText.value);
            // Uninstall keeps the state file, so without a unit nothing can finish the update and
            // this install's preflight vouches for the database. An interrupted rollback is the
            // exception: only the old launcher finishes restoring the snapshot.
            const pendingUpdate = serviceStateHasPendingUpdate(previousStateText.value)
              ? (parseServiceState(previousStateText.value)?.update ?? null)
              : undefined;
            if (
              pendingUpdate !== undefined &&
              (currentlyInstalled ||
                pendingUpdate === null ||
                (yield* fs.exists(restoreMarkerPath(input.baseDir, pendingUpdate.id))))
            ) {
              const windows = platform === "win32";
              const quote = (word: string) => `'${word.replaceAll("'", windows ? "''" : "'\\''")}'`;
              const launcher = (version: string) =>
                quote(pinnedRuntimePaths(path, input.baseDir, version, platform).entryPath);
              return yield* new BootServiceUpdatePendingError(
                !currentlyInstalled && installedVersion !== undefined
                  ? {
                      // PowerShell has no inline variable assignment; the launcher takes a flag.
                      recoveryCommand: windows
                        ? `& ${launcher(installedVersion)} __service-launcher --base-dir ${quote(input.baseDir)}`
                        : `T3CODE_HOME=${quote(input.baseDir)} ${launcher(installedVersion)} __service-launcher`,
                    }
                  : {},
              );
            }
            // Read the final version after stopping the launcher; a remote update may finish after the status check.
            // Uninstall keeps the state file, so without a unit there is no service to downgrade.
            if (
              currentlyInstalled &&
              installedVersion !== undefined &&
              options?.allowDowngrade !== true &&
              compareExactServiceVersions(input.cliVersion, installedVersion) < 0
            ) {
              return yield* new BootServiceDowngradeRefusedError({
                installedVersion,
                targetVersion: input.cliVersion,
              });
            }
          }
          yield* fs
            .makeDirectory(path.dirname(unitPath), { recursive: true })
            .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause })));
          // Files can match the new version even when activation fails; keep that install retryable.
          yield* fs.writeFileString(restartPendingPath, `${input.cliVersion}\n`, { mode: 0o600 });
          const plan = planForUnit(currentlyInstalled ? yield* readUnit() : "");
          yield* writeDurably(
            statePath,
            // oxlint-disable-next-line effecttsgo/global-json-in-effect -- fixed launcher-owned document.
            `${JSON.stringify(
              {
                protocol: SERVICE_LAUNCHER_PROTOCOL,
                activeVersion: input.cliVersion,
              } satisfies ServiceState,
              null,
              2,
            )}\n`,
          );
          if (
            (!start || handoff !== undefined) &&
            (currentlyInstalled || Option.isSome(previousStateText))
          ) {
            const written = yield* fs.readFileString(statePath);
            if (serviceStateActiveVersion(written) !== input.cliVersion) {
              return yield* new BootServiceUpdatePendingError();
            }
          }
          if (manager.launcherDir !== undefined) yield* publishLauncher;
          const unit = manager.render(plan);
          yield* writeDurably(
            unitPath,
            manager.kind === "schtasks" ? encodeServiceTask(unit) : unit,
          );
          if (!start && manager.kind === "schtasks") yield* refreshWindowsTask(unit);
          return plan;
        }),
      ),
    ).pipe(
      Effect.tap(
        Effect.gen(function* () {
          if (handoff !== undefined) {
            yield* handOffRestart(handoff);
          } else if (start) {
            yield* runSteps(manager.activate);
            yield* withSelectionLock(
              statePath,
              Effect.gen(function* () {
                // A concurrent deferred install may now be waiting for a newer restart.
                const selected = parseServiceState(yield* fs.readFileString(statePath));
                if (selected?.activeVersion === input.cliVersion && selected.update === undefined) {
                  yield* fs.remove(restartPendingPath, { force: true });
                }
              }),
            );
          }
        }),
      ),
      Effect.mapError((cause) =>
        cause._tag === "PlatformError" ? new BootServiceInstallError({ cause }) : cause,
      ),
      Effect.tapError(() =>
        installed && start && handoff === undefined
          ? runSteps(manager.restart).pipe(Effect.ignore)
          : Effect.void,
      ),
    );
    return handoff !== undefined ? { ...installedPlan, handedOff: true } : installedPlan;
  });

  const restart: BootService["Service"]["restart"] = Effect.gen(function* () {
    const manager = yield* requireManager;
    const unit = yield* readUnit().pipe(Effect.option);
    if (Option.isNone(unit)) return "skipped" as const;
    const installedBaseDir = bootServiceBaseDirOf(unit.value);
    if (installedBaseDir === undefined || !(yield* isThisHome(installedBaseDir))) {
      return "skipped" as const;
    }
    if (
      runningInsideService &&
      manager.kind === "launchd" &&
      (yield* launchdJobState) !== "unloaded"
    ) {
      const domainTarget = `gui/${uid}`;
      yield* handOffToLaunchAgent(
        [
          "/bin/sh",
          "-c",
          LAUNCHD_RELOAD_SCRIPT,
          "_",
          `${domainTarget}/${BOOT_SERVICE_LAUNCHD_LABEL}`,
          domainTarget,
          unitPath,
        ],
        // Marked like the other queued restarts, so the outgoing server keeps its relay tunnel.
        (steps) => stopForRestart(steps, true),
      );
      return "queued" as const;
    }
    // Writes no state, and the launcher lets an update transition in flight
    // finish before the queued stop tears it down.
    if (runningInsideService && manager.handoff !== undefined) {
      yield* handOffRestart(manager.handoff);
      return "queued" as const;
    }
    yield* stopForRestart(manager.stop);
    yield* runSteps(manager.activate).pipe(
      Effect.tapError(() => runSteps(manager.restart).pipe(Effect.ignore)),
    );
    yield* fs.remove(restartPendingPath, { force: true });
    return "restarted" as const;
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "PlatformError" ? new BootServiceInstallError({ cause }) : cause,
    ),
    Effect.withSpan("cloud.boot_service.restart"),
  );

  const relaunch: BootService["Service"]["relaunch"] = Effect.fn("cloud.boot_service.relaunch")(
    function* (options) {
      const skip = (reason: string, details?: Record<string, unknown>) =>
        Effect.logInfo("Skipped launcher replacement relaunch", {
          reason,
          targetVersion: options.targetVersion,
          ...details,
        }).pipe(Effect.as("skipped" as const));
      if (!runningInsideService) return yield* skip("not-inside-service");
      yield* ensureTarget;
      const manager = detectedManager;
      if (manager === undefined) return yield* skip("unsupported-manager");
      const readRepointed = Effect.gen(function* () {
        const unit = yield* readUnit().pipe(Effect.option);
        if (Option.isNone(unit)) return undefined;
        const installedBaseDir = bootServiceBaseDirOf(unit.value);
        if (installedBaseDir === undefined || !(yield* isThisHome(installedBaseDir))) {
          return undefined;
        }
        const parsed = serviceUnitLauncherVersionOf(unit.value);
        if (parsed === undefined) return undefined;
        if (parsed.kind === "version") {
          return {
            version: parsed.version,
            program: parsed.program,
            isLauncherCopy: false,
          } as const;
        }
        const sentinel = yield* fs
          .readFileString(path.join(serviceLauncherDir(input.baseDir), ".install-complete"))
          .pipe(Effect.option);
        const version = Option.isSome(sentinel) ? sentinel.value.trim() : "";
        if (!isExactServiceVersion(version)) return undefined;
        return {
          version,
          program: parsed.program,
          isLauncherCopy: true,
        } as const;
      });
      const meetsTarget = (
        repointed:
          | {
              readonly version: string;
              readonly program: string;
              readonly isLauncherCopy: boolean;
            }
          | undefined,
      ) =>
        repointed !== undefined &&
        compareExactServiceVersions(repointed.version, options.targetVersion) >= 0;

      const waitBudgetMs = Duration.toMillis(
        Duration.fromInputUnsafe(options.waitForRepointTimeout ?? Duration.seconds(30)),
      );
      const deadlineMs = (yield* Clock.currentTimeMillis) + waitBudgetMs;
      let repointed = yield* readRepointed;
      while (!meetsTarget(repointed)) {
        const remainingMs = deadlineMs - (yield* Clock.currentTimeMillis);
        if (remainingMs <= 0) return yield* skip("repoint-timeout", { unitPath, repointed });
        yield* Effect.sleep(Duration.millis(Math.min(10, remainingMs)));
        repointed = yield* readRepointed;
      }
      if (repointed === undefined) return yield* skip("unit-not-repointed");

      // Acquiring and releasing the unit lease ensures the launcher's unit.reload() finished.
      // Use an interruptible tryPromise so timeout/SIGTERM aborts polling while still releasing
      // if renameSync wins the race.
      const leaseTimeoutMs = Math.max(100, deadlineMs - (yield* Clock.currentTimeMillis));
      const leaseSettled = yield* Effect.tryPromise({
        try: (signal) =>
          acquireServiceSelectionLock(unitPath, { signal, retryMs: 10 }).then((release) =>
            release(),
          ),
        catch: (cause) => new BootServiceInstallError({ cause }),
      }).pipe(Effect.timeoutOption(Duration.millis(leaseTimeoutMs)), Effect.option);
      if (Option.isNone(leaseSettled) || Option.isNone(leaseSettled.value)) {
        return yield* skip("unit-lease-timeout");
      }

      repointed = yield* readRepointed;
      if (!meetsTarget(repointed) || repointed === undefined) {
        return yield* skip("unit-changed-after-lease");
      }

      const relaunchCommandTimeout = Duration.seconds(15);

      if (manager.kind === "systemd") {
        const readSystemdState = Effect.gen(function* () {
          const shown = yield* probe("systemctl", [
            "--user",
            "show",
            "--property=MainPID",
            "--property=ExecStart",
            "--property=ActiveState",
            BOOT_SERVICE_UNIT_FILE,
          ]);
          if (Option.isNone(shown) || shown.value.code !== 0) return undefined;
          const mainPid = /^MainPID=(\d+)$/m.exec(shown.value.stdout)?.[1];
          const execStartPath = /^ExecStart=\{\s*path=(.*?)\s*;\s*argv\[\]=/m.exec(
            shown.value.stdout,
          )?.[1];
          const activeState = /^ActiveState=(.+)$/m.exec(shown.value.stdout)?.[1]?.trim();
          return { mainPid, execStartPath, activeState };
        });
        const expectedPid = String(options.launcherPid ?? process.ppid);
        let systemdState = yield* readSystemdState;
        if (systemdState?.mainPid !== expectedPid) {
          return yield* skip("systemd-main-pid-mismatch", {
            expectedPid,
            mainPid: systemdState?.mainPid,
          });
        }
        const execMatches = (execStartPath: string | undefined) => {
          if (execStartPath === undefined) return false;
          const loaded = serviceProgramLauncherVersionOf(execStartPath);
          return (
            loaded?.kind === "version" &&
            compareExactServiceVersions(loaded.version, options.targetVersion) >= 0
          );
        };
        if (!execMatches(systemdState.execStartPath)) {
          yield* runStep("reloading systemd user units", "systemctl", [
            "--user",
            "daemon-reload",
          ]).pipe(Effect.ignore);
          systemdState = yield* readSystemdState;
          if (systemdState?.mainPid !== expectedPid || !execMatches(systemdState.execStartPath)) {
            return yield* skip("systemd-exec-start-stale", {
              execStartPath: systemdState?.execStartPath,
            });
          }
        }
        yield* Effect.logInfo("Queueing service restart to replace the outdated launcher", {
          manager: manager.kind,
          targetVersion: options.targetVersion,
        });
        if (systemdState.activeState === "failed") {
          yield* runSteps([
            {
              step: "clearing the service's failed state",
              optional: true,
              command: "systemctl",
              args: ["--user", "reset-failed", BOOT_SERVICE_UNIT_FILE],
              timeout: relaunchCommandTimeout,
            },
          ]);
        }
        yield* stopForRestart(
          [
            {
              step: "restarting the service",
              command: "systemctl",
              args: ["--user", "restart", "--no-block", BOOT_SERVICE_UNIT_FILE],
              timeout: relaunchCommandTimeout,
            },
          ],
          true,
        );
        return "queued" as const;
      }

      if (manager.kind === "launchd") {
        const domainTarget = `gui/${uid}`;
        const serviceTarget = `${domainTarget}/${BOOT_SERVICE_LAUNCHD_LABEL}`;
        if (yield* launchdServiceDisabled) {
          return yield* skip("launchd-disabled");
        }
        const printed = yield* probe("launchctl", ["print", serviceTarget]);
        if (Option.isNone(printed) || printed.value.code !== 0) {
          return yield* skip("launchd-not-loaded");
        }
        const expectedPid = String(options.launcherPid ?? process.ppid);
        const loadedPid = /^\s*pid\s*=\s*(\d+)$/m.exec(printed.value.stdout)?.[1];
        if (loadedPid !== expectedPid) {
          return yield* skip("launchd-pid-mismatch", { expectedPid, loadedPid });
        }
        if (repointed.isLauncherCopy) {
          // Verify the copied launcher runs cleanly before terminating or reloading the running one.
          const healthy = yield* probe(repointed.program, ["--version"]);
          if (Option.isNone(healthy) || healthy.value.code !== 0) {
            return yield* skip("launchd-launcher-probe-failed", { program: repointed.program });
          }
        }
        const loadedProgram = /^\s*program\s*=\s*(.+)$/m.exec(printed.value.stdout)?.[1]?.trim();
        const sameFixedProgram =
          repointed.isLauncherCopy &&
          loadedProgram !== undefined &&
          (loadedProgram === repointed.program ||
            (yield* canonicalPath(loadedProgram)) === (yield* canonicalPath(repointed.program)));
        if (sameFixedProgram) {
          yield* Effect.logInfo("Queueing service restart to replace the outdated launcher", {
            manager: manager.kind,
            targetVersion: options.targetVersion,
          });
          yield* stopForRestart(
            [
              {
                step: "restarting the launch agent",
                command: "launchctl",
                args: ["kill", "SIGTERM", serviceTarget],
                timeout: relaunchCommandTimeout,
              },
            ],
            true,
          );
          return "queued" as const;
        }
        yield* Effect.logInfo("Queueing service restart to replace the outdated launcher", {
          manager: manager.kind,
          targetVersion: options.targetVersion,
        });
        yield* handOffToLaunchAgent(
          ["/bin/sh", "-c", LAUNCHD_RELAUNCH_SCRIPT, "_", serviceTarget, domainTarget, unitPath],
          (steps) =>
            stopForRestart(
              steps.map((step) => ({ ...step, timeout: relaunchCommandTimeout })),
              true,
            ),
        );
        return "queued" as const;
      }

      // Task Scheduler: verify the registered task is enabled and already points at the new runtime.
      const registered = yield* probe(schtasks, ["/Query", ...windowsTask, "/XML"]);
      if (
        Option.isNone(registered) ||
        registered.value.code !== 0 ||
        serviceTaskIsDisabled(registered.value.stdout)
      ) {
        return yield* skip("schtasks-unavailable-or-disabled", {
          code: Option.isSome(registered) ? Number(registered.value.code) : undefined,
        });
      }
      const registeredVersion = serviceUnitLauncherVersionOf(registered.value.stdout);
      if (
        registeredVersion?.kind !== "version" ||
        compareExactServiceVersions(registeredVersion.version, options.targetVersion) < 0
      ) {
        return yield* skip("schtasks-version-mismatch", { registeredVersion });
      }
      yield* Effect.logInfo("Queueing service restart to replace the outdated launcher", {
        manager: manager.kind,
        targetVersion: options.targetVersion,
      });
      // Fork an interruptible fiber so each schtasks timeout still fires, while joining
      // uninterruptibly ensures SIGTERM from `/End` cannot abort the paired `/Run`.
      let taskEnded = false;
      const windowsRelaunch = yield* Effect.forkDetach(
        stopForRestart(
          [
            {
              step: "ending the scheduled task",
              timeout: relaunchCommandTimeout,
              run: runStep("ending the scheduled task", schtasks, ["/End", ...windowsTask], {
                timeout: relaunchCommandTimeout,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    taskEnded = true;
                  }),
                ),
                Effect.ignore,
              ),
            },
            {
              step: "restarting the service",
              timeout: relaunchCommandTimeout,
              run: runStep("restarting the service", schtasks, ["/Run", ...windowsTask], {
                timeout: relaunchCommandTimeout,
              }).pipe(
                Effect.catchIf(
                  () => taskEnded,
                  (error) =>
                    Effect.logWarning(
                      "Scheduled task ended but immediate /Run failed; waiting for repeating trigger",
                      { reason: error.message },
                    ),
                ),
              ),
            },
          ],
          true,
        ),
      );
      yield* Effect.uninterruptible(Fiber.join(windowsRelaunch));
      return "queued" as const;
    },
  );

  const withStopped = Effect.fn("cloud.boot_service.with_stopped")(function* <A, E, R>(
    operation: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E | BootServiceError, R> {
    yield* ensureTarget;
    if (detectedManager === undefined) return yield* operation;
    const manager = detectedManager;
    const unit = yield* readUnit().pipe(Effect.option);
    if (Option.isNone(unit)) return yield* operation;
    const installedBaseDir = bootServiceBaseDirOf(unit.value);
    if (installedBaseDir === undefined || !(yield* isThisHome(installedBaseDir))) {
      return yield* operation;
    }
    // `is-active` misses crash-looping systemd units; launchd can be loaded without a pid.
    // Always stop; restore only if previously active, enabled, or loaded,
    // so disabled crash loops stay stopped.
    const restore =
      manager.kind === "systemd"
        ? yield* Effect.map(
            Effect.all(
              [
                probe("systemctl", ["--user", "is-enabled", BOOT_SERVICE_UNIT_FILE]),
                probe("systemctl", ["--user", "is-active", BOOT_SERVICE_UNIT_FILE]),
              ],
              { concurrency: "unbounded" },
            ),
            ([enabled, active]) => succeeded(active) || succeeded(enabled),
          )
        : manager.kind === "schtasks"
          ? // A task disabled while its launcher runs was left that way by an interrupted stop.
            yield* Effect.map(
              readSchtasksProblems(unit),
              (problems) =>
                !problems.includes("service-disabled") || !problems.includes("service-stopped"),
            )
          : yield* launchdJobLoaded;
    return yield* Effect.acquireUseRelease(
      // Require every stop before repair when restoring, so the server releases the database.
      // Otherwise stops are best-effort; launchd rejects bootout of an unloaded job.
      // A failed stop may still stop the service, so restoration runs either way.
      runSteps(manager.stop.map((step) => ({ ...step, optional: !restore }))).pipe(Effect.exit),
      (stopped): Effect.Effect<A, E | BootServiceError, R> =>
        Exit.isSuccess(stopped) ? operation : Effect.failCause(stopped.cause),
      (_, exit) => {
        if (!restore) return Effect.void;
        // Start only: `activate` would also enable a unit the user disabled.
        // When the operation itself failed, its error is the one worth reporting.
        const start = runSteps(manager.restart);
        return Exit.isFailure(exit) ? Effect.ignore(start) : start;
      },
    );
  });

  const uninstall: BootService["Service"]["uninstall"] = Effect.gen(function* () {
    const manager = yield* requireManager;
    if (
      !(yield* fs
        .exists(unitPath)
        .pipe(Effect.mapError((cause) => new BootServiceInstallError({ cause }))))
    )
      return false;
    yield* runSteps(manager.deactivate);
    yield* fs.remove(unitPath).pipe(
      Effect.andThen(
        manager.launcherDir === undefined
          ? Effect.void
          : fs.remove(manager.launcherDir, { recursive: true, force: true }),
      ),
      Effect.mapError((cause) => new BootServiceInstallError({ cause })),
    );
    yield* runSteps(manager.finalize);
    return true;
  }).pipe(Effect.withSpan("cloud.boot_service.uninstall"));

  const status: BootService["Service"]["status"] = Effect.gen(function* () {
    yield* ensureTarget;
    const manager = detectedManager;
    if (manager === undefined) {
      return { supported: false, installed: false, current: false, unitPath, logPath };
    }
    if (!(yield* fs.exists(unitPath))) {
      return { supported: true, installed: false, current: false, unitPath, logPath };
    }
    const runtimeCurrent = (paths: PinnedRuntimePaths) =>
      Effect.all([
        fs.exists(paths.entryPath),
        fs.readFileString(paths.sentinelPath).pipe(Effect.option),
      ]).pipe(
        Effect.map(
          ([entryExists, sentinel]) =>
            entryExists && Option.isSome(sentinel) && sentinel.value.trim() === input.cliVersion,
        ),
      );
    const [unit, runtimeIsCurrent, launcherIsCurrent, stateText] = yield* Effect.all([
      readUnit(),
      runtimeCurrent(runtimePaths),
      runtimeCurrent(launcherPaths),
      fs.readFileString(statePath).pipe(Effect.option),
    ]);
    const state = Option.isSome(stateText) ? parseServiceState(stateText.value) : undefined;
    const installedVersion = Option.isSome(stateText)
      ? serviceStateActiveVersion(stateText.value)
      : undefined;
    const installedBaseDir = bootServiceBaseDirOf(unit);
    const otherBaseDir = yield* otherBaseDirOf(unit);
    // Another spelling of this home is current; repairing it would flip the unit between spellings.
    const thisHomeUnit =
      installedBaseDir !== undefined && otherBaseDir === undefined
        ? unit.replaceAll(installedBaseDir, () => input.baseDir)
        : unit;
    const normalizeUnit = (contents: string) =>
      manager.kind === "launchd"
        ? contents.replace(/(<key>PATH<\/key>\n\s*<string>)[^<]*(<\/string>)/, "$1$2")
        : contents;
    const problems: BootServiceProblem[] =
      manager.kind === "systemd"
        ? [...(yield* readSystemdProblems(true))]
        : manager.kind === "schtasks"
          ? [...(yield* readSchtasksProblems(Option.some(unit)))]
          : [...(yield* readLaunchdProblems())];
    if (yield* fs.exists(restartPendingPath)) problems.push("restart-pending");
    return {
      supported: true,
      installed: true,
      ...(installedVersion === undefined ? {} : { installedVersion }),
      ...(installedBaseDir === undefined ? {} : { installedBaseDir }),
      ...(otherBaseDir === undefined ? {} : { otherBaseDir }),
      problems,
      current:
        problems.length === 0 &&
        !(manager.kind === "systemd" && systemdUnsafeValue(planForUnit(unit))) &&
        normalizeUnit(thisHomeUnit) === normalizeUnit(manager.render(planForUnit(unit))) &&
        runtimeIsCurrent &&
        launcherIsCurrent &&
        state?.activeVersion === input.cliVersion &&
        state?.update?.status !== "pending",
      unitPath,
      logPath,
    };
  }).pipe(
    Effect.mapError((cause) => new BootServiceInstallError({ cause })),
    Effect.withSpan("cloud.boot_service.status"),
  );

  return BootService.of({ install, restart, relaunch, withStopped, uninstall, status });
});

export const layer = (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly cliVersion: string;
  readonly host?: BootServiceHost;
  readonly deferTargetResolution?: boolean;
}) => Layer.effect(BootService, make(input));
