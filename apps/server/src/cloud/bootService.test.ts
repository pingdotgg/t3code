import { DESKTOP_UPDATE_RESTART_MARKER_FILE, type LaunchFenceHold } from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Cross-process launcher contention uses real filesystem leases and IPC barriers.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { CliError } from "effect/cli";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as ActivationGuard from "../launchFence/ActivationGuard.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";
import { serviceLauncherLockPath } from "../serviceLauncher.ts";
import * as BootService from "./bootService.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";
import {
  decodeServiceUnit,
  disabledServiceTask,
  parseServiceState,
  serviceTaskIsDisabled,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  serviceStateHasPendingUpdate,
  serviceUnitLogPathOf,
} from "./serviceProtocol.ts";

const leaseObserver = vi.hoisted(() => ({ contended: (_destination: string) => {} }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      try {
        return actual.renameSync(...args);
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          leaseObserver.contended(String(args[1]));
        }
        throw error;
      }
    },
  };
});

const SCHTASKS = "D:\\WinNT\\System32\\schtasks.exe";

const windowsTaskOptions = {
  userId: "PC\\theo",
  homeDir: "C:\\Users\\theo",
  conhostPath: "C:\\Windows\\System32\\conhost.exe",
};

it("reads the served RuCode home and log back out of a rendered unit, plist, or task", () => {
  const plan = (baseDir: string) => ({
    program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
    baseDir,
    logPath: `${baseDir}/userdata/logs/boot-service.log`,
    unitPath: "/home/theo/.config/systemd/user/t3code.service",
  });

  expect(
    BootService.bootServiceBaseDirOf(BootService.renderBootServiceUnit(plan("/home/theo/.t3"))),
  ).toBe("/home/theo/.t3");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%")),
    ),
  ).toBe("/home/theo/T3 Data/100%");
  expect(
    serviceUnitLogPathOf(BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%"))),
  ).toBe("/home/theo/T3 Data/100%/userdata/logs/boot-service.log");
  expect(
    serviceUnitLogPathOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b/userdata/logs/boot-service.log");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceTask(plan("C:\\Users\\theo\\T3 a&b\\"), windowsTaskOptions),
    ),
  ).toBe("C:\\Users\\theo\\T3 a&b\\");
  expect(BootService.bootServiceBaseDirOf("[Service]\nExecStart=/x\n")).toBeUndefined();
});

it("protects the server unit from agents under CPU and memory pressure", () => {
  const unit = BootService.renderBootServiceUnit({
    program: ["/home/theo/.t3/runtime/versions/1.2.3/t3", "__service-launcher"],
    baseDir: "/home/theo/.t3",
    logPath: "/home/theo/.t3/userdata/logs/boot-service.log",
    unitPath: "/home/theo/.config/systemd/user/t3code.service",
  });
  const service = unit.slice(unit.indexOf("[Service]"), unit.indexOf("[Install]"));
  for (const line of [
    "CPUWeight=1000",
    "IOWeight=1000",
    "MemoryLow=1536M",
    "OOMScoreAdjust=100",
    "OOMPolicy=continue",
  ]) {
    expect(service.split("\n")).toContain(line);
  }
});

it.each([
  ["a unit", "/home/theo/T3 Data/100%$x", BootService.renderBootServiceUnit],
  [
    "a plist",
    "/Users/theo/a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServicePlist(plan, { homeDir: "/Users/theo", environmentPath: "" }),
  ],
  [
    "a task",
    "C:\\Users\\theo\\T3 a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServiceTask(plan, windowsTaskOptions),
  ],
] as const)("reads the launcher back out of %s", (_, baseDir, render) => {
  const program = `${baseDir}/runtime/versions/1.2.3/t3`;
  expect(
    BootService.bootServiceProgramOf(
      render({ program: [program, "__service-launcher"], baseDir, logPath: "/log", unitPath: "" }),
    ),
  ).toBe(program);
});

// systemd rejects a unit whose executable has a control character, quote or backslash, even quoted.
it.each([
  ["a double quote", '/home/theo/T3 "Data"'],
  ["a single quote", "/home/theo/Theo's T3"],
  ["a backslash", "/home/theo/T3\\Data"],
  ["a newline", "/home/theo/T3\nData"],
])("renders a loadable unit, or refuses, for a RuCode home with %s", (_, baseDir) => {
  let unit: string;
  try {
    unit = BootService.renderBootServiceUnit({
      program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
      baseDir,
      logPath: `${baseDir}/userdata/logs/boot-service.log`,
      unitPath: "/home/theo/.config/systemd/user/t3code.service",
    });
  } catch {
    return;
  }
  for (const line of unit.split("\n")) {
    expect(line === "" || line.startsWith("[") || line.includes("=")).toBe(true);
  }
  const execStart = unit.split("\n").find((line) => line.startsWith("ExecStart="));
  const executable = execStart
    ?.slice("ExecStart=".length)
    .match(/^"((?:\\.|[^"\\])*)"|^(\S+)/)
    ?.slice(1)
    .find((group) => group !== undefined)
    ?.replace(/\\(.)/g, "$1");
  expect(executable).toBeDefined();
  const unsafe = [...(executable ?? "")].filter(
    (char) => char.charCodeAt(0) < 0x20 || `"'\\`.includes(char),
  );
  expect(unsafe).toEqual([]);
});

const macInstallerPath =
  "/opt/homebrew/bin:/Users/theo/.npm-global/bin:/Users/theo/.nvm/versions/node/v22.16.0/bin:/usr/bin:/bin";

const makeHarness = Effect.fn("test.make_boot_service_harness")(function* (
  platform: NodeJS.Platform = "linux",
  installerPath = macInstallerPath,
  xdgConfigHome?: string,
  managerXdgConfigHome = xdgConfigHome,
  installBinDir?: string,
  installerPwd?: string,
  homePrefix = "t3-boot-service-test-",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: homePrefix });
  const managerUnitDir = path.join(
    managerXdgConfigHome !== undefined && path.isAbsolute(managerXdgConfigHome)
      ? managerXdgConfigHome
      : path.join(home, ".config"),
    "systemd",
    "user",
  );
  const baseDir = path.join(home, ".t3");
  const statePath = path.join(baseDir, "runtime", "service-state.json");
  const runtime = pinnedRuntimePaths(path, baseDir, "1.2.3", platform);
  yield* fs.makeDirectory(path.dirname(runtime.entryPath), { recursive: true });
  yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n");
  yield* fs.writeFileString(runtime.sentinelPath, "1.2.3\n");

  const markersAtStop: boolean[] = [];
  const markersAtPreparation: boolean[] = [];
  const commands: string[] = [];
  const invocations: ProcessRunner.ProcessRunInput[] = [];
  const timeouts = new Map<string, unknown>();
  const control: {
    failCommand: string | undefined;
    interruptCommand?: string;
    stateAfterStop?: string;
    onStop?: Effect.Effect<void>;
    /** `undefined` makes `loginctl show-user` fail, as when logind does not know the user. */
    linger: string | undefined;
    loginctlUsername: string;
    managerReachable: boolean;
    /** The user bus is found only through `XDG_RUNTIME_DIR`, as without a login session. */
    busNeedsRuntimeDir: boolean;
    lingerStartsManager: boolean;
    enabled: boolean;
    active: boolean;
    /** systemd refuses starts until `reset-failed`, as after `StartLimitBurst` trips. */
    startLimitHit: boolean;
    /** A Windows launcher: it holds its lock until its task ends. */
    launcher?: { readonly close: () => void };
    /** Task Scheduler's own copy of the task. */
    task?: { xml: string; enabled: boolean };
    /** Runs before the next command, once. */
    beforeNextCommand?: Effect.Effect<void, BootService.BootServiceError>;
  } = {
    failCommand: undefined,
    linger: "yes",
    loginctlUsername: "login-user",
    managerReachable: true,
    busNeedsRuntimeDir: false,
    lingerStartsManager: true,
    enabled: true,
    active: true,
    startLimitHit: false,
  };
  const runner = ProcessRunner.ProcessRunner.of({
    run: Effect.fn("test.run_boot_service_command")(function* (
      input: ProcessRunner.ProcessRunInput,
    ) {
      const command = `${input.command} ${input.args.join(" ")}`;
      const before = control.beforeNextCommand;
      if (before !== undefined) {
        delete control.beforeNextCommand;
        yield* before;
      }
      commands.push(command);
      const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      if (
        command === "systemctl --user stop t3code.service" ||
        command === "systemctl --user disable --now t3code.service" ||
        command === "systemctl --user restart --no-block t3code.service" ||
        command.startsWith("launchctl bootout --wait ") ||
        (input.command === SCHTASKS && input.args[0] === "/End")
      ) {
        markersAtStop.push(yield* fs.exists(marker));
      }
      if (
        command === "systemctl --user daemon-reload" ||
        (input.command === SCHTASKS && input.args[0] === "/Create")
      ) {
        markersAtPreparation.push(yield* fs.exists(marker));
      }
      if (command === control.interruptCommand) return yield* Effect.interrupt;
      invocations.push(input);
      timeouts.set(command, input.timeout);
      if (command === "systemctl --user reset-failed t3code.service") control.startLimitHit = false;
      const refusedStart = control.startLimitHit && command.startsWith("systemctl --user restart ");
      // `--no-block` only queues the job, so systemd reports success even when it refuses it.
      const failed =
        command === control.failCommand ||
        (refusedStart && command === "systemctl --user restart t3code.service");
      if (!failed && command.startsWith("loginctl enable-linger --no-ask-password ")) {
        control.linger = "yes";
        control.managerReachable ||= control.lingerStartsManager;
      }
      if (
        !failed &&
        (command === "systemctl --user enable t3code.service" ||
          command.startsWith("launchctl enable "))
      ) {
        control.enabled = true;
      }
      const taskMissing =
        input.command === SCHTASKS && input.args[0] !== "/Create" && control.task === undefined;
      if (input.command === SCHTASKS && !failed) {
        if (input.args[0] === "/Create") {
          const xml = decodeServiceUnit(yield* fs.readFile(input.args[2] ?? ""));
          control.task = { xml, enabled: !serviceTaskIsDisabled(xml) };
        }
        if (control.task !== undefined && input.args[0] === "/Change") {
          control.task.enabled = input.args.includes("/ENABLE");
        }
        if (input.args[0] === "/Delete") delete control.task;
        if (input.args[0] === "/End") control.launcher?.close();
      }
      if (
        !refusedStart &&
        !failed &&
        (command.startsWith("systemctl --user restart ") ||
          command.startsWith("launchctl bootstrap "))
      ) {
        control.active = true;
      }
      // The manager loads units only from its own unit directory.
      const unitOutsideManager =
        command === "systemctl --user enable t3code.service" &&
        !(yield* fs.exists(path.join(managerUnitDir, "t3code.service")));
      // A timed-out stop may still stop the service.
      if (
        command === "systemctl --user stop t3code.service" ||
        command.startsWith("launchctl bootout --wait ")
      ) {
        control.active = false;
        yield* control.onStop ?? Effect.void;
      }
      if (
        control.stateAfterStop !== undefined &&
        (command === "systemctl --user stop t3code.service" ||
          command.startsWith("launchctl bootout --wait "))
      ) {
        yield* fs.writeFileString(statePath, control.stateAfterStop);
      }
      return {
        stdout:
          input.command === "busctl"
            ? JSON.stringify({
                type: "as",
                data: [
                  "/usr/lib/systemd/user",
                  `${managerUnitDir}.control`,
                  "/run/user/501/systemd/transient",
                  managerUnitDir,
                  "/etc/systemd/user",
                ],
              })
            : input.args[0] === "--version"
              ? `t3 v${/versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1] ?? "1.2.3"}\n`
              : input.command === SCHTASKS && input.args.includes("/XML")
                ? control.task?.enabled === false
                  ? disabledServiceTask(control.task.xml)
                  : (control.task?.xml ?? "")
                : input.command === "loginctl" && input.args[0] === "show-user"
                  ? `${input.args.includes("--property=Name") ? control.loginctlUsername : (control.linger ?? "")}\n`
                  : input.command === "launchctl" && input.args[0] === "print-disabled"
                    ? `disabled services = {\n\t"${BootService.BOOT_SERVICE_LAUNCHD_LABEL}" => ${control.enabled ? "enabled" : "disabled"}\n}\n`
                    : input.args[1] === "is-enabled"
                      ? control.enabled
                        ? "enabled\n"
                        : "disabled\n"
                      : "",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(
          taskMissing && input.args.includes("/HRESULT")
            ? 0x80070002
            : failed ||
                taskMissing ||
                unitOutsideManager ||
                ((command === "systemctl --user show-environment" || input.command === "busctl") &&
                  (!control.managerReachable ||
                    (control.busNeedsRuntimeDir && input.env?.XDG_RUNTIME_DIR === undefined))) ||
                (input.command === "loginctl" &&
                  input.args[0] === "show-user" &&
                  control.linger === undefined) ||
                (input.args[1] === "is-active" && !control.active) ||
                (input.command === "launchctl" && input.args[0] === "print" && !control.active) ||
                (input.args[1] === "is-enabled" && !control.enabled)
              ? 1
              : 0,
        ),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      };
    }, Effect.orDie),
  });
  const makeService = (
    environmentPath: string | undefined = installerPath,
    cliVersion = "1.2.3",
    serviceBaseDir = baseDir,
    insideService = false,
    hostExecPath = "/usr/bin/t3",
    underSudo = false,
    serviceInstallBinDir: string | null | undefined = installBinDir,
  ) =>
    Effect.gen(function* () {
      const paths = pinnedRuntimePaths(path, serviceBaseDir, cliVersion, platform);
      yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n");
      yield* fs.writeFileString(paths.sentinelPath, `${cliVersion}\n`);
      return yield* BootService.make({
        baseDir: serviceBaseDir,
        logsDir: path.join(serviceBaseDir, "userdata", "logs"),
        cliVersion,
        host: { execPath: hostExecPath },
      });
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.UserId, underSudo ? 0 : 501),
          Layer.succeed(HostProcess.ExecutablePath, hostExecPath),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no release download expected")),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: home,
                ...(serviceInstallBinDir === undefined || serviceInstallBinDir === null
                  ? {}
                  : { T3CODE_INSTALL_BIN_DIR: serviceInstallBinDir }),
                ...(xdgConfigHome === undefined ? {} : { XDG_CONFIG_HOME: xdgConfigHome }),
                USERPROFILE: home,
                LOCALAPPDATA: path.join(home, "AppData", "Local"),
                USERDOMAIN: "PC",
                windir: "D:\\WinNT",
                USERNAME: "theo",
                ...(installerPwd === undefined ? {} : { PWD: installerPwd }),
                ...(environmentPath === undefined || environmentPath === ""
                  ? {}
                  : { PATH: environmentPath }),
                ...(insideService
                  ? {
                      T3_BOOT_SERVICE_UNIT:
                        platform === "win32" ? "t3code-task.xml" : "t3code.service",
                    }
                  : {}),
                ...(underSudo ? { SUDO_USER: "julius" } : {}),
              },
            }),
          ),
        ),
      ),
    );
  const service = yield* makeService();
  return {
    service,
    makeService,
    fs,
    home,
    baseDir,
    statePath,
    commands,
    invocations,
    timeouts,
    markersAtStop,
    markersAtPreparation,
    control,
    runtime,
  };
});

const commandArgv = (invocations: ReadonlyArray<ProcessRunner.ProcessRunInput>) =>
  invocations.map(({ command, args }) => [command, ...args]);

const activationOperations = [
  {
    name: "install",
    action: (service: BootService.BootService["Service"]) => service.install(),
    expected: "systemctl --user restart t3code.service",
  },
  {
    name: "install for web service handover",
    action: (service: BootService.BootService["Service"]) =>
      service.install({ start: false, enable: true, allowWithoutLinger: true }),
    expected: "t3code.service",
  },
  {
    name: "restart",
    action: (service: BootService.BootService["Service"]) => service.restart,
    expected: "systemctl --user restart t3code.service",
  },
  {
    name: "start after exit",
    action: (service: BootService.BootService["Service"]) => service.startAfterExit(1234),
    expected: "while kill -0 1234",
  },
  {
    name: "stop and restore",
    action: (service: BootService.BootService["Service"], commands: string[]) =>
      service.withStopped(Effect.sync(() => commands.push("maintenance operation"))),
    expected: "maintenance operation",
  },
] satisfies ReadonlyArray<{
  name: string;
  action: (
    service: BootService.BootService["Service"],
    commands: string[],
  ) => Effect.Effect<unknown, BootService.BootServiceError>;
  expected: string;
}>;

it.layer(NodeServices.layer)("boot service activation fence", (it) => {
  it.effect.each(
    activationOperations.flatMap((operation) =>
      (
        [
          { scenario: "open", enforced: true, hold: null, queuedRuns: 0, reason: "open" },
          {
            scenario: "expired",
            enforced: true,
            hold: { state: "stale" },
            queuedRuns: 0,
            reason: "stale",
          },
          {
            scenario: "unreadable",
            enforced: true,
            hold: { state: "unreadable" },
            queuedRuns: 0,
            reason: "unreadable",
          },
          {
            scenario: "newly queued work",
            enforced: true,
            hold: { state: "closed" },
            queuedRuns: 1,
            reason: "protected-work",
          },
          {
            scenario: "closed and quiet",
            enforced: true,
            hold: { state: "closed" },
            queuedRuns: 0,
            reason: null,
          },
          { scenario: "unenforced", enforced: false, hold: null, queuedRuns: 1, reason: null },
        ] as const
      ).map((testCase) => ({ ...operation, ...testCase })),
    ),
  )(
    "$name on an installed service with $scenario",
    ({ action, expected, enforced, hold, queuedRuns, reason }) =>
      Effect.gen(function* () {
        const { service, makeService, fs, statePath, baseDir, commands, control } =
          yield* makeHarness();
        const { unitPath } = yield* service.install();
        const unit = yield* fs.readFileString(unitPath);
        const state = yield* fs.readFileString(statePath);
        let currentHold: LaunchFenceHold | null = { state: "closed" };
        let workQueued = 0;
        const guard = ActivationGuard.layerInProcess.pipe(
          Layer.provide(
            Layer.succeed(LaunchFence.LaunchFence, {
              enforced,
              read: Effect.sync(() => currentHold),
            }),
          ),
          Layer.provide(
            Layer.succeed(RestartGuard.RestartGuard, {
              ...RestartGuard.idle,
              protectedWork: RestartGuard.idle.protectedWork.pipe(
                Effect.map((idle) => ({ ...idle, queuedRuns: workQueued })),
              ),
            }),
          ),
        );
        const guardedService = yield* makeService(undefined, "1.2.4").pipe(Effect.provide(guard));
        yield* ActivationGuard.checkForHome(baseDir).pipe(Effect.provide(guard));
        currentHold = hold;
        workQueued = queuedRuns;
        commands.length = 0;

        if (reason !== null) {
          expect(yield* action(guardedService, commands).pipe(Effect.flip)).toMatchObject({
            _tag: "ActivationRefusedError",
            reason,
          });
          expect(
            commands.filter((command) =>
              /stop |restart |daemon-reload|systemd-run|maintenance operation/.test(command),
            ),
          ).toEqual([]);
          expect(yield* fs.readFileString(unitPath)).toBe(unit);
          expect(yield* fs.readFileString(statePath)).toBe(state);
          expect(control.active).toBe(true);
          return;
        }
        yield* action(guardedService, commands);
        if (expected === "t3code.service") {
          expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe(
            "1.2.4",
          );
        } else {
          expect(commands.find((command) => command.includes(expected))).toContain(expected);
        }
      }),
  );

  it.effect(
    "allows a new deferred install with an open fence but refuses a new install that starts",
    () =>
      Effect.gen(function* () {
        const { makeService, fs, statePath, commands } = yield* makeHarness();
        const service = yield* makeService().pipe(
          Effect.provide(ActivationGuard.layerInProcess),
          Effect.provideService(LaunchFence.LaunchFence, {
            enforced: true,
            read: Effect.succeed(null),
          }),
          Effect.provideService(RestartGuard.RestartGuard, RestartGuard.idle),
        );
        expect(yield* service.install().pipe(Effect.flip)).toMatchObject({ reason: "open" });
        expect(yield* fs.exists(statePath)).toBe(false);
        const plan = yield* service.install({ start: false });
        expect(yield* fs.exists(plan.unitPath)).toBe(true);
        expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.3");
        expect(commands).not.toContain("systemctl --user restart t3code.service");
      }),
  );

  it.effect.each([
    { name: "open", restoredHold: null },
    { name: "expired", restoredHold: { state: "stale" } },
    { name: "unreadable", restoredHold: { state: "unreadable" } },
    { name: "closed", restoredHold: { state: "closed" } },
  ] as const)("restores after a failed operation when the fence is $name", ({ restoredHold }) =>
    Effect.gen(function* () {
      const { service, makeService, commands, control } = yield* makeHarness();
      yield* service.install();
      let hold: LaunchFenceHold | null = { state: "closed" };
      const guardedService = yield* makeService().pipe(
        Effect.provide(ActivationGuard.layerInProcess),
        Effect.provideService(LaunchFence.LaunchFence, {
          enforced: true,
          read: Effect.sync(() => hold),
        }),
        Effect.provideService(RestartGuard.RestartGuard, RestartGuard.idle),
      );
      commands.length = 0;
      const error = yield* guardedService
        .withStopped(
          Effect.failSync(() => {
            hold = restoredHold;
            return control.active ? "operation ran before stop" : "update failed";
          }),
        )
        .pipe(Effect.flip);
      expect(error).toBe("update failed");
      expect(commands.slice(-3)).toEqual([
        "systemctl --user stop t3code.service",
        "systemctl --user reset-failed t3code.service",
        "systemctl --user restart t3code.service",
      ]);
      expect(control.active).toBe(true);
    }),
  );

  it.effect("checks again when work arrives during install preparation", () =>
    Effect.gen(function* () {
      const { service, makeService, fs, statePath, commands, control } = yield* makeHarness();
      const { unitPath } = yield* service.install();
      const originalUnit = yield* fs.readFileString(unitPath);
      const originalState = yield* fs.readFileString(statePath);
      const idle = yield* RestartGuard.idle.protectedWork;
      let work = idle;
      const guardedService = yield* makeService(undefined, "1.2.4").pipe(
        Effect.provide(ActivationGuard.layerInProcess),
        Effect.provideService(LaunchFence.LaunchFence, {
          enforced: true,
          read: Effect.succeed({ state: "closed" } as const),
        }),
        Effect.provideService(RestartGuard.RestartGuard, {
          ...RestartGuard.idle,
          protectedWork: Effect.sync(() => work),
        }),
      );
      control.beforeNextCommand = Effect.sync(() => {
        work = { ...idle, owedWakes: 1 };
      });
      commands.length = 0;
      expect(yield* guardedService.install().pipe(Effect.flip)).toMatchObject({
        reason: "protected-work",
      });
      expect(commands).not.toContain("systemctl --user stop t3code.service");
      expect(yield* fs.readFileString(unitPath)).toBe(originalUnit);
      expect(yield* fs.readFileString(statePath)).toBe(originalState);
    }),
  );

  it.effect(
    "restarts the previously selected service after a failed install even if the fence opens",
    () =>
      Effect.gen(function* () {
        const { service, makeService, fs, statePath, commands, control } = yield* makeHarness();
        const { unitPath } = yield* service.install();
        const originalUnit = yield* fs.readFileString(unitPath);
        let hold: LaunchFenceHold | null = { state: "closed" };
        const guardedService = yield* makeService(undefined, "1.2.4").pipe(
          Effect.provide(ActivationGuard.layerInProcess),
          Effect.provideService(LaunchFence.LaunchFence, {
            enforced: true,
            read: Effect.sync(() => hold),
          }),
          Effect.provideService(RestartGuard.RestartGuard, RestartGuard.idle),
        );
        control.onStop = Effect.sync(() => {
          hold = null;
        });
        control.stateAfterStop = JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
          update: {
            id: "pending",
            fromVersion: "1.2.3",
            targetVersion: "1.2.4",
            dbPath: "/scratch/state.sqlite",
            status: "pending",
          },
        });
        commands.length = 0;

        expect(yield* guardedService.install().pipe(Effect.flip)).toMatchObject({
          _tag: "BootServiceUpdatePendingError",
        });
        expect(commands.slice(-3)).toEqual([
          "systemctl --user stop t3code.service",
          "systemctl --user reset-failed t3code.service",
          "systemctl --user restart t3code.service",
        ]);
        expect(control.active).toBe(true);
        expect(yield* fs.readFileString(unitPath)).toBe(originalUnit);
        expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.3");
      }),
  );
});

it.layer(NodeServices.layer)("boot service install", (it) => {
  it.effect.each([
    {
      platform: "linux",
      steps: [
        ["systemctl", "--user", "daemon-reload"],
        ["/bin/sh", "-c", RESTORE_OOMD_WATCH_SCRIPT],
        ["systemctl", "--user", "enable", "t3code.service"],
        ["systemctl", "--user", "reset-failed", "t3code.service"],
      ],
    },
    { platform: "darwin", steps: [["launchctl", "enable", "gui/501/com.t3tools.t3code.service"]] },
  ] as const)("enables an installed unit without starting it on $platform", ({ platform, steps }) =>
    Effect.gen(function* () {
      const { service, fs, baseDir, invocations, control, runtime } = yield* makeHarness(platform);
      const path = yield* Path.Path;
      yield* service.install();
      control.enabled = false;
      control.active = false;
      invocations.length = 0;

      yield* service.install({ start: false, enable: true });

      expect(commandArgv(invocations)).toEqual(
        platform === "linux"
          ? [
              ["systemctl", "--user", "show-environment"],
              ["loginctl", "show-user", "501", "--property=Linger", "--value"],
              [runtime.entryPath, "--version"],
              ...steps,
            ]
          : [[runtime.entryPath, "--version"], ...steps],
      );
      expect(control.active).toBe(false);
      expect(yield* fs.readFileString(path.join(baseDir, "runtime", ".restart-pending"))).toBe(
        "1.2.3\n",
      );
    }),
  );

  it.effect.each([
    { platform: "linux", command: "systemctl --user enable t3code.service" },
    { platform: "darwin", command: "launchctl enable gui/501/com.t3tools.t3code.service" },
  ] as const)("reports an enable-only install failure on $platform", ({ platform, command }) =>
    Effect.gen(function* () {
      const { service, fs, statePath, control } = yield* makeHarness(platform);
      const { unitPath } = yield* service.status;
      control.failCommand = command;

      expect(
        yield* service.install({ start: false, enable: true }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "BootServiceCommandError",
        exitCode: 1,
      });
      expect(yield* fs.exists(unitPath)).toBe(true);
      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.3");
    }),
  );

  it.effect("still starts an install with enable and start both true", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      control.active = false;
      yield* service.install({ start: true, enable: true });
      expect(commands.at(-1)).toBe("systemctl --user restart t3code.service");
      expect(control.active).toBe(true);
    }),
  );

  it.effect("installs without lingering after rechecking the user manager", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, invocations, control, runtime } = yield* makeHarness();
      control.linger = "no";
      control.failCommand = "loginctl enable-linger --no-ask-password 501";
      invocations.length = 0;

      const plan = yield* service.install({ allowWithoutLinger: true });

      expect(commandArgv(invocations)).toEqual([
        ["systemctl", "--user", "show-environment"],
        ["loginctl", "show-user", "501", "--property=Linger", "--value"],
        ["loginctl", "enable-linger", "--no-ask-password", "501"],
        ["systemctl", "--user", "show-environment"],
        [runtime.entryPath, "--version"],
        ["systemctl", "--user", "daemon-reload"],
        ["/bin/sh", "-c", RESTORE_OOMD_WATCH_SCRIPT],
        ["systemctl", "--user", "enable", "t3code.service"],
        ["systemctl", "--user", "reset-failed", "t3code.service"],
        ["systemctl", "--user", "restart", "t3code.service"],
      ]);
      expect(yield* fs.exists(plan.unitPath)).toBe(true);
      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.3");
      expect(control.linger).toBe("no");
    }),
  );

  it.effect.each([
    { linger: "no", managerReachable: false, problem: "user-manager-unavailable" },
    { linger: "yes", managerReachable: false, problem: "user-manager-unavailable" },
    { linger: undefined, managerReachable: true, problem: "linger-unavailable" },
  ])("allows no other prerequisite failure with lingering $linger", (scenario) =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control } = yield* makeHarness();
      const { unitPath } = yield* service.status;
      control.linger = scenario.linger;
      control.managerReachable = scenario.managerReachable;
      control.failCommand = "loginctl enable-linger --no-ask-password 501";

      expect(yield* service.install({ allowWithoutLinger: true }).pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: scenario.problem,
      });
      expect(yield* fs.exists(statePath)).toBe(false);
      expect(yield* fs.exists(unitPath)).toBe(false);
      expect(commands).not.toContain("systemctl --user daemon-reload");
    }),
  );

  it.effect.each([1, 4242])("schedules a transient Linux unit to wait for PID %s", (pid) =>
    Effect.gen(function* () {
      const { service, home, invocations, control } = yield* makeHarness();
      const log = `${home}/.t3/userdata/logs/boot-service.log`;
      const invocation = [
        "systemd-run",
        "--user",
        "--collect",
        "--quiet",
        "--property=Type=exec",
        `--property=StandardOutput=append:${log}`,
        `--property=StandardError=append:${log}`,
        "/bin/sh",
        "-c",
        `while kill -0 ${pid} 2>/dev/null; do sleep 0.2; done; exec systemctl --user restart t3code.service`,
      ];
      invocations.length = 0;
      yield* service.startAfterExit(pid);
      expect(commandArgv(invocations)).toEqual([invocation]);

      control.failCommand = invocation.join(" ");
      expect(yield* service.startAfterExit(pid).pipe(Effect.flip)).toMatchObject({
        _tag: "BootServiceCommandError",
        exitCode: 1,
      });
      expect(commandArgv(invocations)).toEqual([invocation, invocation]);
    }),
  );

  it.effect("schedules a detached macOS shell with quoted plist and log paths", () =>
    Effect.gen(function* () {
      const { service, home, invocations, control } = yield* makeHarness(
        "darwin",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "t3's test-",
      );
      const quotedHome = home.replace("t3's test-", "t3'\\''s test-");
      const invocation = [
        "/bin/sh",
        "-c",
        `set -m; exec </dev/null >>'${quotedHome}/.t3/userdata/logs/boot-service.log' 2>&1 || exit 1; ( trap "" HUP; while kill -0 4242 2>/dev/null; do sleep 0.2; done; launchctl bootstrap gui/501 '${quotedHome}/Library/LaunchAgents/com.t3tools.t3code.service.plist' ) &`,
      ];
      yield* service.startAfterExit(4242);
      expect(commandArgv(invocations)).toEqual([invocation]);

      control.failCommand = invocation.join(" ");
      expect(yield* service.startAfterExit(4242).pipe(Effect.flip)).toMatchObject({
        _tag: "BootServiceCommandError",
        exitCode: 1,
      });
      expect(commandArgv(invocations)).toEqual([invocation, invocation]);
    }),
  );

  it.effect("keeps the macOS waiter alive after ProcessRunner closes its scope", () =>
    Effect.gen(function* () {
      const { service, home, invocations, fs } = yield* makeHarness("darwin");
      yield* fs.makeDirectory(`${home}/.t3/userdata/logs`, { recursive: true });
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-launchctl-" });
      const fifo = `${bin}/bootstrapped`;
      yield* fs.writeFileString(`${bin}/launchctl`, `#!/bin/sh\necho "$@" >'${fifo}'\n`, {
        mode: 0o755,
      });
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      const spawnScoped = (command: string, args: ReadonlyArray<string>) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] }),
          ),
          (child) =>
            Effect.sync(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill();
            }),
        );
      const awaited = yield* spawnScoped("sleep", ["30"]);
      const reader = yield* spawnScoped("cat", [fifo]);
      const bootstrapped = Effect.callback<string>((resume) => {
        let output = "";
        reader.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
        reader.once("close", () => resume(Effect.succeed(output)));
      });

      yield* service.startAfterExit(awaited.pid!);
      const [invocation] = invocations.slice(-1);
      const runner = yield* ProcessRunner.ProcessRunner.pipe(Effect.provide(ProcessRunner.layer));
      const hostEnvironment = yield* HostProcess.Environment;
      yield* runner.run({
        command: invocation!.command,
        args: invocation!.args,
        env: { PATH: `${bin}:${hostEnvironment.PATH}` },
      });

      awaited.kill();
      expect(yield* bootstrapped).toBe(
        `bootstrap gui/501 ${home}/Library/LaunchAgents/com.t3tools.t3code.service.plist\n`,
      );
    }),
  );

  it.effect("fails to schedule the macOS start when the service log cannot be opened", () =>
    Effect.gen(function* () {
      const { service, home, invocations, fs } = yield* makeHarness("darwin");
      expect(yield* fs.exists(`${home}/.t3/userdata/logs`)).toBe(false);
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-launchctl-" });
      yield* fs.writeFileString(`${bin}/launchctl`, `#!/bin/sh\necho "$@" >>'${bin}/called'\n`, {
        mode: 0o755,
      });
      const awaited = yield* Effect.acquireRelease(
        Effect.sync(() => NodeChildProcess.spawn("sleep", ["30"], { stdio: "ignore" })),
        (child) => Effect.sync(() => child.kill()),
      );

      yield* service.startAfterExit(awaited.pid!);
      const [invocation] = invocations.slice(-1);
      const runner = yield* ProcessRunner.ProcessRunner.pipe(Effect.provide(ProcessRunner.layer));
      const hostEnvironment = yield* HostProcess.Environment;
      const result = yield* runner.run({
        command: invocation!.command,
        args: invocation!.args,
        env: { PATH: `${bin}:${hostEnvironment.PATH}` },
      });

      expect(result.code).not.toBe(0);
      expect(yield* fs.exists(`${bin}/called`)).toBe(false);
    }),
  );

  it.effect.each([
    {
      platform: "linux",
      enabled: false,
      argv: ["systemctl", "--user", "disable", "t3code.service"],
    },
    { platform: "linux", enabled: true, argv: ["systemctl", "--user", "enable", "t3code.service"] },
    {
      platform: "darwin",
      enabled: false,
      argv: ["launchctl", "disable", "gui/501/com.t3tools.t3code.service"],
    },
    {
      platform: "darwin",
      enabled: true,
      argv: ["launchctl", "enable", "gui/501/com.t3tools.t3code.service"],
    },
  ] as const)(
    "sets startup on $platform to $enabled without stopping the service",
    ({ platform, enabled, argv }) =>
      Effect.gen(function* () {
        const { service, invocations, control } = yield* makeHarness(platform);
        invocations.length = 0;
        expect(yield* service.setStartAtBoot(enabled).pipe(Effect.flip)).toMatchObject({
          _tag: "BootServiceUnsupportedError",
        });
        expect(commandArgv(invocations)).toEqual([]);

        yield* service.install();
        invocations.length = 0;
        yield* service.setStartAtBoot(enabled);
        expect(commandArgv(invocations)).toEqual([argv]);
        expect(control.active).toBe(true);

        control.failCommand = argv.join(" ");
        expect(yield* service.setStartAtBoot(enabled).pipe(Effect.flip)).toMatchObject({
          _tag: "BootServiceCommandError",
          exitCode: 1,
        });
        expect(commandArgv(invocations)).toEqual([argv, argv]);
      }),
  );

  it.effect("refuses enable-only installation, handover, and startup toggling on Windows", () =>
    Effect.gen(function* () {
      const { service, fs, invocations } = yield* makeHarness("win32");
      const { unitPath } = yield* service.status;
      expect(
        yield* service.install({ start: false, enable: true }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "BootServiceUnsupportedError",
      });
      expect(yield* fs.exists(unitPath)).toBe(false);
      expect(commandArgv(invocations)).toEqual([]);

      yield* service.install();
      invocations.length = 0;
      for (const operation of [service.startAfterExit(4242), service.setStartAtBoot(false)]) {
        expect(yield* operation.pipe(Effect.flip)).toMatchObject({
          _tag: "BootServiceUnsupportedError",
        });
      }
      expect(commandArgv(invocations)).toEqual([]);
    }),
  );

  it.effect.each([
    { username: " login-user ", fail: false, expected: "login-user" },
    { username: "", fail: false, expected: "os-user" },
    { username: "login-user", fail: true, expected: "os-user" },
  ])("uses the loginctl username or falls back to the OS user ($username, $fail)", (scenario) =>
    Effect.gen(function* () {
      const { service, invocations, control } = yield* makeHarness();
      control.loginctlUsername = scenario.username;
      if (scenario.fail) control.failCommand = "loginctl show-user 501 --property=Name --value";
      invocations.length = 0;

      const command = yield* service.lingerCommand.pipe(
        Effect.provideService(HostProcess.Username, "os-user"),
      );
      expect(command).toBe(`sudo loginctl enable-linger ${scenario.expected}`);
      expect(commandArgv(invocations)).toEqual([
        ["loginctl", "show-user", "501", "--property=Name", "--value"],
      ]);
    }),
  );

  it.effect.each(["darwin", "win32"] as const)("has no linger command on %s", (platform) =>
    Effect.gen(function* () {
      const { service, invocations } = yield* makeHarness(platform);
      expect(yield* service.lingerCommand).toBeNull();
      expect(commandArgv(invocations)).toEqual([]);
    }),
  );

  it.effect.each(["linux", "darwin", "win32"] as const)(
    "reports whether it runs inside the service on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, makeService } = yield* makeHarness(platform);
        const inside = yield* makeService(undefined, "1.2.3", undefined, true);
        expect(service.runningInsideService).toBe(false);
        expect(inside.runningInsideService).toBe(true);
      }),
  );

  it.effect(
    "marks immediate and deferred service restarts without blocking on a marker error",
    () =>
      Effect.gen(function* () {
        const { service, fs, baseDir, control, markersAtStop, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
        yield* service.install();
        expect(markersAtStop).toEqual([]);
        expect(yield* fs.exists(marker)).toBe(false);

        const newer = yield* makeService(undefined, "1.2.4");
        yield* newer.install();
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);

        const next = yield* makeService(undefined, "1.2.5");
        yield* next.install({ start: false });
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);
        yield* next.restart;
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = "systemctl --user stop t3code.service";
        const error = yield* next.restart.pipe(Effect.flip);
        expect(error._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = undefined;
        yield* fs.makeDirectory(marker);
        expect(yield* next.restart).toBe("restarted");
        expect((yield* fs.stat(marker)).type).toBe("Directory");
      }),
  );

  it.effect(
    "fails before installing files or validating a runtime when lingering needs an administrator",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control, runtime } = yield* makeHarness();
        const before = yield* service.status;
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";
        yield* fs.remove(runtime.sentinelPath);

        const error = yield* service.install().pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "BootServicePrerequisiteError",
          problem: "linger-disabled",
        });
        expect(error.message).toContain('sudo loginctl enable-linger "$(id -un)"');
        expect(error.message).toContain("last login session ends");
        expect(yield* fs.exists(before.unitPath)).toBe(false);
        expect(yield* fs.exists(statePath)).toBe(false);
        expect(commands.some((command) => command.includes("--version"))).toBe(false);
        expect(
          commands.some(
            (command) => command.includes("daemon-reload") || command.includes("restart"),
          ),
        ).toBe(false);
        expect(yield* fs.readFileString(before.logPath)).toContain("[linger-disabled]");
      }),
  );

  it.effect(
    "detects a partial install and preserves the running service when repair lacks permission",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control } = yield* makeHarness();
        const plan = yield* service.install();
        const before = yield* fs.readFileString(statePath);
        const unit = yield* fs.readFileString(plan.unitPath);
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";

        expect(yield* service.status).toMatchObject({
          current: false,
          problems: ["linger-disabled"],
        });
        commands.length = 0;
        expect((yield* service.install().pipe(Effect.flip))._tag).toBe(
          "BootServicePrerequisiteError",
        );
        expect(yield* fs.readFileString(statePath)).toBe(before);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
        expect(commands).not.toContain("systemctl --user stop t3code.service");
      }),
  );

  it.effect("enables lingering before installing and repairs stopped or disabled services", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      control.linger = "no";
      yield* service.install();
      expect(control.linger).toBe("yes");
      expect(commands.indexOf("loginctl enable-linger --no-ask-password 501")).toBeLessThan(
        commands.indexOf("systemctl --user daemon-reload"),
      );

      control.enabled = false;
      control.active = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect.each([
    { logind: "has lingering disabled", linger: "no" },
    { logind: "does not know the user", linger: undefined },
  ])(
    "enables lingering to bring up an unreachable user manager when logind $logind",
    ({ linger }) =>
      Effect.gen(function* () {
        const { service, commands, control } = yield* makeHarness();
        control.linger = linger;
        control.managerReachable = false;

        yield* service.install();

        expect(commands).toContain("loginctl enable-linger --no-ask-password 501");
        expect((yield* service.status).current).toBe(true);
      }),
  );

  it.effect("does not reach a running root user manager under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.busNeedsRuntimeDir = true;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands).not.toContain("systemctl --user enable t3code.service");
    }),
  );

  it.effect("does not enable lingering for root under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.linger = undefined;
      control.managerReachable = false;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands.filter((command) => command.includes("enable-linger"))).toEqual([]);
    }),
  );

  it.effect("installs into the unit directory of the user manager that lingering starts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const shellConfigHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const { makeService, home, control } = yield* makeHarness(
        "linux",
        undefined,
        shellConfigHome,
        "",
      );
      control.linger = "no";
      control.managerReachable = false;
      const service = yield* makeService();

      const plan = yield* service.install();

      const unitPath = path.join(home, ".config", "systemd", "user", "t3code.service");
      expect(plan.unitPath).toBe(unitPath);
      expect(yield* service.status).toMatchObject({ current: true, unitPath });
    }),
  );

  it.effect.each([
    { manager: "starts after three probes", upAfterPauses: 3, pauses: 3 },
    { manager: "never starts", upAfterPauses: undefined, pauses: 10 },
  ])(
    "waits a bounded time for the user manager lingering starts when it $manager",
    ({ upAfterPauses, pauses }) =>
      Effect.gen(function* () {
        const { service, fs, control } = yield* makeHarness();
        const { unitPath } = yield* service.status;
        control.linger = "no";
        control.managerReachable = false;
        control.lingerStartsManager = false;
        const clock = yield* Clock.Clock;
        const waited: number[] = [];

        const result = yield* service.install().pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.sync(() => {
                if (waited.push(Duration.toMillis(duration)) === upAfterPauses) {
                  control.managerReachable = true;
                }
              }),
          }),
          Effect.result,
        );

        expect(waited).toEqual(Array.from({ length: pauses }, () => 500));
        if (upAfterPauses === undefined) {
          expect(result).toMatchObject({
            failure: { _tag: "BootServicePrerequisiteError", problem: "user-manager-unavailable" },
          });
          expect(yield* fs.exists(unitPath)).toBe(false);
        } else {
          expect(result._tag).toBe("Success");
          expect((yield* service.status).current).toBe(true);
        }
      }),
  );

  it.effect("points systemd user commands at the user's runtime directory when none is set", () =>
    Effect.gen(function* () {
      const { service, invocations, makeService } = yield* makeHarness();
      yield* service.install();
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      yield* inside.install({ allowDowngrade: true });

      const systemdCalls = invocations.filter(({ command }) =>
        ["systemctl", "busctl", "systemd-run", "loginctl"].includes(command),
      );
      expect(new Set(systemdCalls.map(({ command }) => command)).size).toBe(4);
      expect(
        systemdCalls
          .filter(({ env }) => env?.XDG_RUNTIME_DIR !== "/run/user/501")
          .map(({ command, args }) => `${command} ${args.join(" ")}`),
      ).toEqual([]);
    }),
  );

  it.effect.each([
    { command: "systemctl --user show-environment", problem: "user-manager-unavailable" },
    { command: "loginctl show-user 501 --property=Linger --value", problem: "linger-unavailable" },
  ])("reports failed prerequisite probes without installing: $command", ({ command, problem }) =>
    Effect.gen(function* () {
      const { service, fs, statePath, control } = yield* makeHarness();
      control.failCommand = command;
      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem,
      });
      expect(yield* fs.exists(statePath)).toBe(false);
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "preserves the custom install bin directory in the installed service on %s",
    (platform) =>
      Effect.gen(function* () {
        const installBinDir = '/custom/T3\t& <100%>/"quoted"\\bin';
        const { service, makeService, fs } = yield* makeHarness(
          platform,
          "",
          undefined,
          undefined,
          installBinDir,
        );
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        expect(unit).toContain(
          platform === "linux"
            ? 'Environment=T3CODE_INSTALL_BIN_DIR="/custom/T3\t& <100%%>/\\"quoted\\"\\\\bin"'
            : '<key>T3CODE_INSTALL_BIN_DIR</key>\n    <string>/custom/T3\t&amp; &lt;100%&gt;/"quoted"\\bin</string>',
        );
        expect((yield* service.status).current).toBe(true);

        const ordinaryCli = yield* makeService(
          "",
          "1.2.3",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* ordinaryCli.status).current).toBe(true);
        expect((yield* ordinaryCli.install()).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);

        const updatedCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* updatedCli.install({ start: false })).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit.replaceAll("1.2.3", "1.2.4"));

        const replacementCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          "/replacement/bin",
        );
        expect((yield* replacementCli.status).current).toBe(false);
        expect((yield* replacementCli.install()).installBinDir).toBe("/replacement/bin");
        const laterCli = yield* makeService("", "1.2.4", undefined, false, undefined, false, "");
        expect((yield* laterCli.status).current).toBe(true);
        expect((yield* laterCli.install()).installBinDir).toBe("/replacement/bin");
      }),
  );

  it.effect.each([
    "unset",
    "empty",
    "relative",
    "relocated",
    "shell-only",
    "manager-only",
    "manager-unavailable",
  ] as const)("installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME %s", (setting) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const configRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const xdgConfigHome = {
        unset: undefined,
        empty: "",
        relative: "relative-config",
        relocated: path.join(configRoot, "config root"),
        "shell-only": path.join(configRoot, "config root"),
        "manager-only": undefined,
        "manager-unavailable": path.join(configRoot, "config root"),
      }[setting];
      const managerXdgConfigHome =
        setting === "shell-only"
          ? ""
          : setting === "manager-only"
            ? path.join(configRoot, "config root")
            : undefined;
      const { service, makeService, home, statePath, timeouts, runtime, control } =
        yield* makeHarness("linux", undefined, xdgConfigHome, managerXdgConfigHome);
      const unitPath = path.join(
        setting === "relocated" || setting === "manager-only" || setting === "manager-unavailable"
          ? path.join(configRoot, "config root")
          : path.join(home, ".config"),
        "systemd",
        "user",
        "t3code.service",
      );
      expect(yield* service.status).toMatchObject({ installed: false, unitPath });
      const plan = yield* service.install();
      expect(plan.unitPath).toBe(unitPath);
      if (setting === "manager-unavailable") {
        control.failCommand =
          "busctl --user --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager UnitPath";
      }
      const discoveredService = yield* makeService();

      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(plan.program).toEqual([runtime.entryPath, "__service-launcher"]);
      const unit = yield* fs.readFileString(plan.unitPath);
      expect(unit).not.toContain("T3CODE_INSTALL_BIN_DIR");
      expect(unit).toContain(`ExecStart=${runtime.entryPath} __service-launcher`);
      expect(unit).not.toContain("ManagedOOMPreference=");
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
      });
      expect(yield* discoveredService.status).toMatchObject({
        installed: true,
        current: true,
        unitPath,
      });
      expect(yield* discoveredService.restart).toBe("restarted");
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "u",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      expect((yield* service.status).current).toBe(false);
      expect(yield* discoveredService.uninstall).toBe(true);
      expect(yield* fs.exists(unitPath)).toBe(false);
      expect((yield* discoveredService.status).installed).toBe(false);
      // systemd can take 90s to stop, exceeding the runner's 60s default.
      expect(timeouts.get("systemctl --user disable --now t3code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "reports the installed version across launcher protocols on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();

        for (const protocol of [SERVICE_LAUNCHER_PROTOCOL - 1, SERVICE_LAUNCHER_PROTOCOL + 1]) {
          yield* fs.writeFileString(
            statePath,
            `{"protocol":${protocol},"activeVersion":"1.2.4-nightly.1","update":{"status":"unknown"}}`,
          );
          expect(yield* service.status).toMatchObject({
            current: false,
            installedVersion: "1.2.4-nightly.1",
          });
          yield* service.install({ allowDowngrade: true });
          expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
          });
        }
      }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "installs an older CLI after the newer service was uninstalled on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();
        yield* fs.writeFileString(
          statePath,
          `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.4"}`,
        );
        expect(yield* service.uninstall).toBe(true);
        expect((yield* service.status).installed).toBe(false);

        yield* service.install();

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
        });
      }),
  );

  it.effect("reports an unknown version for invalid service state", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();

      for (const stateText of [
        "{",
        '{"activeVersion":"latest"}',
        '{"activeVersion":"1.2"}',
        '{"activeVersion":123}',
      ]) {
        yield* fs.writeFileString(statePath, stateText);
        const status = yield* service.status;
        expect(status.current).toBe(false);
        expect(status.installedVersion).toBeUndefined();
      }
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "preserves a newer version that finishes updating during stop on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control } = yield* makeHarness(platform);
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        control.stateAfterStop = `{"protocol":${SERVICE_LAUNCHER_PROTOCOL + 1},"activeVersion":"1.2.4"}`;
        commands.length = 0;

        const error = yield* service.install().pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "BootServiceDowngradeRefusedError",
          installedVersion: "1.2.4",
          targetVersion: "1.2.3",
        });
        expect(yield* fs.readFileString(statePath)).toBe(control.stateAfterStop);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
        expect(
          commands.filter(
            (command) =>
              command.startsWith(platform === "linux" ? "systemctl " : "launchctl ") &&
              !command.includes("show-environment"),
          ),
        ).toEqual(
          platform === "linux"
            ? [
                "systemctl --user stop t3code.service",
                "systemctl --user reset-failed t3code.service",
                "systemctl --user restart t3code.service",
              ]
            : [
                "launchctl bootout --wait gui/501/com.t3tools.t3code.service",
                `launchctl bootstrap gui/501 ${plan.unitPath}`,
              ],
        );
      }),
  );

  it.effect("allows an explicit downgrade", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.4"}`,
      );

      yield* service.install({ allowDowngrade: true });

      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.3");
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("repairs versions with equal SemVer precedence without an override", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.3+previous-build"}`,
      );

      yield* service.install();

      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "install with start=false rewrites files, preserves service.env, and marks a restart pending on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, baseDir, statePath, commands, makeService } =
          yield* makeHarness(platform);
        const path = yield* Path.Path;
        const envPath = path.join(baseDir, SERVICE_ENV_FILE);
        const envBytes = new TextEncoder().encode(
          '# user configuration\r\nT3CODE_TOKEN="literal $HOME # token"',
        );
        yield* fs.writeFile(envPath, envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        commands.length = 0;

        const newer = yield* makeService(undefined, "1.2.4");
        const plan = yield* newer.install({ start: false });
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.4",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.4/t3");
        expect(
          commands.filter(
            (command) =>
              /^(systemctl|launchctl) /.test(command) && !command.includes("show-environment"),
          ),
        ).toEqual([]);
        const status = yield* newer.status;
        expect(status.current).toBe(false);
        expect(status.problems).toContain("restart-pending");

        commands.length = 0;
        expect(yield* newer.restart).toBe("restarted");
        expect((yield* newer.status).problems).not.toContain("restart-pending");
        expect((yield* newer.status).current).toBe(true);

        const latest = yield* makeService(undefined, "1.2.5");
        yield* latest.install({ start: true });
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.5",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.5/t3");
        expect((yield* latest.status).current).toBe(true);
        expect(
          yield* fs.exists(path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE)),
        ).toBe(false);
      }),
  );

  it.effect(
    "serializes a local install with another process reconciling an older unit snapshot",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, makeService, runtime } = yield* makeHarness();
        const path = yield* Path.Path;
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        yield* fs.writeFileString(
          plan.unitPath,
          unit.replace("versions/1.2.3/t3", "versions/1.2.2/t3"),
        );
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            update: {
              id: "committed",
              fromVersion: "1.2.2",
              targetVersion: "1.2.3",
              status: "committed",
            },
          }),
        );
        const rejection = path.join(plan.baseDir, "rejected-update");
        const databasePath = path.join(plan.baseDir, "state.sqlite");
        yield* fs.writeFileString(databasePath, "database");
        yield* fs.writeFileString(
          runtime.entryPath,
          `#!${process.execPath}
import { writeFileSync } from "node:fs";
process.on("message", message => {
  if (message === "request-update") process.send({ type: "request-update", targetVersion: "1.2.5", dbPath: ${JSON.stringify(databasePath)} });
  if (message.type === "update-rejected") {
    writeFileSync(${JSON.stringify(rejection)}, message.reason);
    process.exit(0);
  }
});
`,
        );
        yield* fs.chmod(runtime.entryPath, 0o755);
        const newer = yield* makeService(undefined, "1.2.4");
        yield* makeService(undefined, "1.2.5");
        const snapshot = Promise.withResolvers<void>();
        const milestone = Promise.withResolvers<void>();
        const script = path.join(plan.baseDir, "launcher-contention.mjs");
        yield* fs.writeFileString(
          script,
          `
import fs from "node:fs/promises";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const server = Promise.withResolvers();
const originalSpawn = cp.spawn;
cp.spawn = (...args) => { const child = originalSpawn(...args); server.resolve(child); return child; };
process.on("message", async message => {
  if (message === "installed") (await server.promise).send("request-update");
});
const originalRead = fs.readFile;
fs.readFile = async (...args) => {
  const contents = await originalRead(...args);
  if (args[0] === ${JSON.stringify(plan.unitPath)}) {
    fs.readFile = originalRead;
    syncBuiltinESMExports();
    const resume = new Promise(resolve => process.once("message", resolve));
    process.send("snapshot");
    await resume;
  }
  return contents;
};
syncBuiltinESMExports();
const { Launcher, readServiceState } = await import(${JSON.stringify(import.meta.resolve("../serviceLauncher.ts"))});
const launcher = new Launcher(${JSON.stringify(plan.baseDir)}, await readServiceState(${JSON.stringify(statePath)}), {
  serviceUnit: { path: ${JSON.stringify(plan.unitPath)}, reload: async () => {} },
});
try { await launcher.run(); throw Error("unexpected completion"); }
catch (error) {
  if (!error.message.includes("Active child exited unexpectedly (0)")) throw error;
}
const { acquireServiceSelectionLock } = await import(${JSON.stringify(import.meta.resolve("./serviceSelectionLock.ts"))});
// Exit owning the real lease, as a crashed process would.
await acquireServiceSelectionLock(${JSON.stringify(plan.unitPath)});
process.disconnect();
`,
        );
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.fork(script, [], {
              execArgv: [],
              stdio: ["ignore", "inherit", "inherit", "ipc"],
            }),
          ),
          (child) =>
            Effect.sync(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill();
            }),
        );
        const exited = new Promise<void>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`launcher exited ${code}`)),
          );
        });
        child.on("message", (message) => {
          if (message === "snapshot") snapshot.resolve();
        });
        yield* Effect.promise(() =>
          Promise.race([
            snapshot.promise,
            exited.then(() => {
              throw new Error("launcher exited before snapshot");
            }),
          ]),
        );
        leaseObserver.contended = (destination) => {
          if (destination === plan.unitPath + ".selection-lock") milestone.resolve();
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            leaseObserver.contended = () => {};
          }),
        );
        const installing = yield* newer
          .install({ start: false })
          .pipe(Effect.ensuring(Effect.sync(() => milestone.resolve())), Effect.forkChild);
        // Resume the launcher once the installer contends for the unit lease, or once an
        // uncoordinated installer has finished, which makes the stale snapshot win.
        yield* Effect.promise(() => milestone.promise);
        child.send("resume");
        yield* Fiber.join(installing);
        child.send("installed");
        yield* Effect.promise(() => exited);
        expect(yield* fs.readFileString(rejection)).toContain("Service selection changed");
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.4",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.4/t3");
        expect(
          yield* fs.readFileString(
            path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE),
          ),
        ).toBe("1.2.4\n");
        yield* newer.install({ start: false });
        expect(yield* fs.exists(plan.unitPath + ".selection-lock")).toBe(false);
      }),
  );

  it.effect("install with start=false keeps the marker when a later write fails", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, makeService } = yield* makeHarness();
      const path = yield* Path.Path;
      yield* service.install();
      const newer = yield* makeService(undefined, "1.2.4");
      const unitPath = (yield* service.status).unitPath;
      yield* fs.remove(unitPath);
      yield* fs.makeDirectory(unitPath);
      yield* fs.writeFileString(path.join(unitPath, "occupied"), "");

      const error = yield* newer.install({ start: false }).pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceInstallError");
      expect(
        yield* fs.exists(path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE)),
      ).toBe(true);
    }),
  );

  it.effect("install with start=false refuses while a remote update is pending", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "u",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);

      const error = yield* service.install({ start: false }).pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceUpdatePendingError");
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
      yield* fs.remove((yield* service.status).unitPath);
      expect((yield* service.install({ start: false }).pipe(Effect.flip))._tag).toBe(
        "BootServiceUpdatePendingError",
      );
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
    }),
  );

  it.effect("pauses only this home's running service for maintenance, even when it fails", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService, markersAtStop } = yield* makeHarness();
      yield* service.install();
      const failure = yield* service
        .withStopped(Effect.failSync(() => (control.active ? "running" : "repair failed")))
        .pipe(Effect.flip);
      expect(failure).toBe("repair failed");
      expect(markersAtStop).toEqual([false]);
      expect(control.active).toBe(true);

      control.failCommand = "systemctl --user stop t3code.service";
      let ran = false;
      const stopFailure = yield* service
        .withStopped(
          Effect.sync(() => {
            ran = true;
          }),
        )
        .pipe(Effect.flip);
      expect(stopFailure).toMatchObject({
        _tag: "BootServiceCommandError",
        step: "stopping the installed service",
      });
      expect(ran).toBe(false);
      expect(control.active).toBe(true);
      control.failCommand = undefined;

      control.active = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toEqual([
        "systemctl --user is-enabled t3code.service",
        "systemctl --user is-active t3code.service",
        "systemctl --user stop t3code.service",
        "repair",
        "systemctl --user reset-failed t3code.service",
        "systemctl --user restart t3code.service",
      ]);
      expect(control.active).toBe(true);
      control.enabled = false;
      yield* service.withStopped(Effect.void);
      expect(control).toMatchObject({ active: true, enabled: false });
      control.active = false;
      control.enabled = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toContain("systemctl --user stop t3code.service");
      expect(commands).not.toContain("systemctl --user restart t3code.service");
      expect(control.active).toBe(false);
      control.enabled = true;
      control.active = true;

      const fs = yield* FileSystem.FileSystem;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-other-" });
      const other = yield* makeService(undefined, "1.2.3", otherHome);
      commands.length = 0;
      expect(yield* other.withStopped(Effect.sync(() => control.active))).toBe(true);
      expect(commands).toEqual([]);
    }),
  );

  it.effect("restart and install leave a service that serves another RuCode home alone", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, commands, makeService } = yield* makeHarness();
      const plan = yield* service.install();
      const unit = yield* fs.readFileString(plan.unitPath);
      const path = yield* Path.Path;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-other-home-" });

      const other = yield* makeService(undefined, "1.2.3", path.join(otherHome, ".t3"));
      commands.length = 0;
      expect(yield* other.restart).toBe("skipped");
      const refused = yield* other.install().pipe(Effect.flip);
      expect(refused._tag).toBe("BootServiceOtherBaseDirError");
      // The CLI prints a user message without a stack trace.
      expect(CliError.getUserMessage(refused)).toBe(refused.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).toEqual([]);
      expect((yield* other.status).otherBaseDir).toBe(baseDir);

      const quoted = yield* makeService(undefined, "1.2.3", path.join(otherHome, 'T3 "Data"'));
      commands.length = 0;
      const unloadable = yield* quoted.install().pipe(Effect.flip);
      expect(unloadable._tag).toBe("BootServiceBaseDirUnsupportedError");
      expect(CliError.getUserMessage(unloadable)).toBe(unloadable.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).toEqual([]);
    }),
  );

  it.effect("an install that another home's install overtakes leaves that home's unit alone", () =>
    Effect.gen(function* () {
      const { service, fs, control, makeService } = yield* makeHarness();
      const path = yield* Path.Path;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-other-home-" });
      const otherBaseDir = path.join(otherHome, ".t3");
      const other = yield* makeService(undefined, "1.2.3", otherBaseDir);
      const { unitPath } = yield* service.status;

      control.beforeNextCommand = Effect.asVoid(other.install());
      const refused = yield* service.install().pipe(Effect.flip);

      expect(refused).toMatchObject({
        _tag: "BootServiceOtherBaseDirError",
        installedBaseDir: otherBaseDir,
      });
      expect(BootService.bootServiceBaseDirOf(yield* fs.readFileString(unitPath))).toBe(
        otherBaseDir,
      );
    }),
  );

  it.effect("treats a symlinked RuCode home path as the same home", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, commands, makeService } = yield* makeHarness();
      yield* service.install();
      const path = yield* Path.Path;
      const linkDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-symlink-home-" });
      const aliasDir = path.join(linkDir, "a$$b");
      yield* fs.symlink(baseDir, aliasDir);

      const alias = yield* makeService(undefined, "1.2.3", aliasDir);
      expect(yield* alias.status).toMatchObject({ current: true });
      expect((yield* alias.status).otherBaseDir).toBeUndefined();
      expect(yield* alias.restart).toBe("restarted");
      commands.length = 0;
      yield* alias.withStopped(Effect.void);
      expect(commands).toContain("systemctl --user stop t3code.service");
      expect((yield* alias.install()).baseDir).toBe(aliasDir);
      expect(yield* service.status).toMatchObject({ current: true });
      expect((yield* service.status).otherBaseDir).toBeUndefined();
    }),
  );

  it.effect("hands the whole install to systemd without changing the running service", () =>
    Effect.gen(function* () {
      const { fs, commands, invocations, control, makeService } = yield* makeHarness();
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-" });
      const baseDir = path.join(home, "T3 Data 100%", "${UNSET}", "$literal");
      const outside = yield* makeService(undefined, "1.2.3", baseDir);
      const plan = yield* outside.install();
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const state = yield* fs.readFileString(statePath);
      const unit = yield* fs.readFileString(plan.unitPath);
      const inside = yield* makeService(undefined, "1.2.4", baseDir, true);
      commands.length = 0;
      invocations.length = 0;

      const result = yield* inside.install({ allowDowngrade: true });

      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).not.toContain("systemctl --user stop t3code.service");
      expect(result).toMatchObject({ handedOff: true, logPath: plan.logPath });
      const handoffs = invocations.filter(({ command }) => command === "systemd-run");
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]?.args).toEqual([
        "--user",
        "--collect",
        "--quiet",
        "--property=Type=exec",
        `--property=StandardOutput=append:${plan.logPath}`,
        `--property=StandardError=append:${plan.logPath}`,
        "--setenv=T3_BOOT_SERVICE_UNIT=",
        pinnedRuntimePaths(path, baseDir, "1.2.4", "linux").entryPath,
        "service",
        "install",
        "--base-dir",
        path.join(home, "T3 Data 100%", "$${UNSET}", "$$literal"),
        "--allow-downgrade",
      ]);

      const handoff = handoffs[0]!;
      control.failCommand = `${handoff.command} ${handoff.args.join(" ")}`;
      const error = yield* inside.install({ allowDowngrade: true }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(control.active).toBe(true);
      expect(commands).not.toContain("systemctl --user stop t3code.service");
    }),
  );

  it.effect(
    "queues an in-service restart without stopping the caller, even on handoff failure",
    () =>
      Effect.gen(function* () {
        const {
          service,
          fs,
          statePath,
          commands,
          control,
          makeService,
          markersAtStop,
          markersAtPreparation,
        } = yield* makeHarness();
        const plan = yield* service.install();
        const state = yield* fs.readFileString(statePath);
        const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
        const marker = `${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`;
        yield* fs.writeFileString(marker, "1.2.3\n");
        const inside = yield* makeService(undefined, "1.2.3", undefined, true);
        commands.length = 0;
        control.failCommand = "systemctl --user daemon-reload";

        const error = yield* inside.restart.pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
        expect(commands).toEqual(["systemctl --user daemon-reload"]);
        expect(control.active).toBe(true);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        expect(markersAtPreparation.at(-1)).toBe(false);
        expect(markersAtStop).toEqual([]);

        const queueCommand = "systemctl --user restart --no-block t3code.service";
        control.failCommand = queueCommand;
        expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);

        control.failCommand = undefined;
        control.interruptCommand = queueCommand;
        const interrupted = yield* inside.restart.pipe(Effect.forkScoped);
        expect((yield* Fiber.await(interrupted))._tag).toBe("Failure");
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        delete control.interruptCommand;

        control.failCommand = undefined;
        commands.length = 0;
        const outcome = yield* inside.restart;
        expect(commands).toEqual([
          "systemctl --user daemon-reload",
          `/bin/sh -c ${RESTORE_OOMD_WATCH_SCRIPT}`,
          "systemctl --user enable t3code.service",
          "systemctl --user reset-failed t3code.service",
          "systemctl --user restart --no-block t3code.service",
        ]);
        expect(outcome).toBe("queued");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(markersAtPreparation).not.toContain(true);
        expect(yield* fs.exists(relayMarker)).toBe(true);
        expect(yield* fs.readFileString(statePath)).toBe(state);
        expect(yield* fs.readFileString(marker)).toBe("1.2.3\n");
      }),
  );

  it.effect("starts a service whose systemd start limit tripped after repairing it", () =>
    Effect.gen(function* () {
      const { service, control, makeService } = yield* makeHarness();
      yield* service.install();
      control.active = false;
      control.startLimitHit = true;

      yield* service.install();
      expect(control.active).toBe(true);

      control.active = false;
      control.startLimitHit = true;
      const inside = yield* makeService(undefined, "1.2.3", undefined, true);
      expect(yield* inside.restart).toBe("queued");
      expect(control.active).toBe(true);
    }),
  );

  it.effect("restarts an installed service when repair fails", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      yield* service.install();
      commands.length = 0;
      control.failCommand = "systemctl --user daemon-reload";

      const error = yield* service.install().pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceCommandError");
      expect(
        commands.filter(
          (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
        ),
      ).toEqual([
        "systemctl --user stop t3code.service",
        "systemctl --user daemon-reload",
        "systemctl --user reset-failed t3code.service",
        "systemctl --user restart t3code.service",
      ]);
    }),
  );

  it.effect("restarts without overwriting a pending remote update", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands } = yield* makeHarness();
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL - 1,
        activeVersion: "1.2.3",
        update: {
          id: "remote-update",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      for (const allowDowngrade of [false, true]) {
        commands.length = 0;

        expect((yield* service.install({ allowDowngrade }).pipe(Effect.flip))._tag).toBe(
          "BootServiceUpdatePendingError",
        );
        expect(serviceStateHasPendingUpdate(yield* fs.readFileString(statePath))).toBe(true);
        expect(
          commands.filter(
            (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
          ),
        ).toEqual([
          "systemctl --user stop t3code.service",
          "systemctl --user reset-failed t3code.service",
          "systemctl --user restart t3code.service",
        ]);
      }
    }),
  );

  it.effect("installs, reports current state, and uninstalls on macOS", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, timeouts, runtime, markersAtStop, control } =
        yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();

      expect(
        plan.unitPath.endsWith(
          path.join("Library", "LaunchAgents", "com.t3tools.t3code.service.plist"),
        ),
      ).toBe(true);
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>${macInstallerPath}:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <string>${runtime.entryPath}</string>\n    <string>__service-launcher</string>`,
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
        problems: [],
      });
      control.active = false;
      control.enabled = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      const relayMarker = path.join(plan.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      expect(yield* service.restart).toBe("restarted");
      expect(markersAtStop).toEqual([true]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* service.uninstall).toBe(true);
      expect(markersAtStop).toEqual([true, false]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect((yield* service.status).installed).toBe(false);
      expect(commands.some((command) => command.startsWith("systemctl "))).toBe(false);
      // launchd can take 90s to bootout; the runner's 60s default could let bootstrap race it.
      expect(timeouts.get("launchctl bootout --wait gui/501/com.t3tools.t3code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  it.effect("installs, reports a stopped launcher, and uninstalls on Windows", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control, runtime } = yield* makeHarness("win32");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const task = decodeServiceUnit(yield* fs.readFile(plan.unitPath));

      expect(plan.unitPath).toBe(
        path.join(path.dirname(plan.baseDir), "AppData", "Local", "t3code", "t3code-task.xml"),
      );
      expect(BootService.bootServiceProgramOf(task)).toBe(runtime.entryPath);
      expect(BootService.bootServiceBaseDirOf(task)).toBe(plan.baseDir);
      expect(task).toContain("<UserId>PC\\theo</UserId>");
      expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
      // schtasks decodes undeclared UTF-8 with the ANSI code page; UTF-16LE with a BOM is read as is.
      expect([...(yield* fs.readFile(plan.unitPath)).subarray(0, 2)]).toEqual([0xff, 0xfe]);
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(commands.filter((command) => command.startsWith(`${SCHTASKS} `))).toEqual([
        `${SCHTASKS} /Create /XML ${plan.unitPath} /TN t3code-PC-theo /F`,
        `${SCHTASKS} /Run /TN t3code-PC-theo`,
      ]);
      // No launcher holds the lock here.
      expect(yield* service.status).toMatchObject({
        installed: true,
        current: false,
        problems: ["service-stopped"],
      });

      // A task that Task Scheduler refuses to delete stays installed, so a retry finds it.
      control.failCommand = `${SCHTASKS} /Delete /TN t3code-PC-theo /F`;
      expect((yield* service.uninstall.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect((yield* service.status).installed).toBe(true);
      control.failCommand = undefined;

      commands.length = 0;
      expect(yield* service.uninstall).toBe(true);
      expect(commands).toEqual([
        `${SCHTASKS} /Change /TN t3code-PC-theo /DISABLE`,
        `${SCHTASKS} /End /TN t3code-PC-theo`,
        `${SCHTASKS} /Delete /TN t3code-PC-theo /F`,
      ]);
      expect(control.task).toBeUndefined();
      expect((yield* service.status).installed).toBe(false);

      // One removed by hand leaves nothing to disable or delete.
      yield* service.install();
      delete control.task;
      expect(yield* service.uninstall).toBe(true);
    }),
  );

  it.effect("stops a Windows launcher by ending its task, and restarts one left disabled", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;

      // Task Scheduler runs its own copy of the task, so a deferred restart registers the new one.
      const newer = yield* makeService(undefined, "1.2.4");
      yield* newer.install({ start: false });
      const newerRuntime = pinnedRuntimePaths(yield* Path.Path, plan.baseDir, "1.2.4", "win32");
      expect(BootService.bootServiceProgramOf(control.task?.xml ?? "")).toBe(
        newerRuntime.entryPath,
      );
      expect(control.task?.enabled).toBe(true);

      // An interrupted stop disables the task and leaves its launcher running.
      yield* service.install({ start: false, allowDowngrade: true });
      control.task = { xml: control.task?.xml ?? "", enabled: false };
      yield* newer.install({ start: false });
      expect(control.task).toMatchObject({ enabled: false });
      expect(BootService.bootServiceProgramOf(control.task.xml)).toBe(newerRuntime.entryPath);
      expect((yield* service.status).problems).toEqual(["service-disabled", "restart-pending"]);

      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands.filter((command) => !command.includes("/Query"))).toEqual([
        `${SCHTASKS} /Change /TN t3code-PC-theo /DISABLE`,
        `${SCHTASKS} /End /TN t3code-PC-theo`,
        "repair",
        `${SCHTASKS} /Change /TN t3code-PC-theo /ENABLE`,
        `${SCHTASKS} /Run /TN t3code-PC-theo`,
      ]);
    }),
  );

  it.effect("hands an in-service install and restart to Task Scheduler on Windows", () =>
    Effect.gen(function* () {
      const {
        service,
        fs,
        statePath,
        commands,
        control,
        makeService,
        markersAtStop,
        markersAtPreparation,
      } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
      const handoff = [
        `${SCHTASKS} /Create /XML ${plan.unitPath} /TN t3code-PC-theo /F`,
        `${SCHTASKS} /End /TN t3code-PC-theo`,
        `${SCHTASKS} /Run /TN t3code-PC-theo`,
      ];
      commands.length = 0;

      expect(yield* inside.install()).toMatchObject({ handedOff: true, logPath: plan.logPath });
      expect(commands.filter((command) => command.startsWith(`${SCHTASKS} `))).toEqual(handoff);
      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.4");
      expect(
        yield* fs.readFileString(`${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`),
      ).toBe("1.2.4\n");

      expect(markersAtStop).toEqual([true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      commands.length = 0;
      expect(yield* inside.restart).toBe("queued");
      expect(commands).toEqual(handoff);
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      expect(markersAtPreparation).not.toContain(true);
      control.failCommand = handoff[0];
      expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(markersAtPreparation.at(-1)).toBe(false);
      expect(markersAtStop).toEqual([true, true]);
    }),
  );

  it.effect("reconstructs a launch agent search path when the installer has no PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("adds missing provider directories to a minimal installer PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "/usr/bin:/bin");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("keeps an installed launch agent current when the process PATH changes", () =>
    Effect.gen(function* () {
      const { service, makeService } = yield* makeHarness("darwin");
      yield* service.install();

      const restartedService = yield* makeService("/usr/local/bin:/usr/bin:/bin");
      expect((yield* restartedService.status).current).toBe(true);
    }),
  );

  // regression: #17532
  it.effect("puts the runtime an update installs on the launch agent PATH", () =>
    Effect.gen(function* () {
      const { makeService, fs, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const previous = runtime.versionDir;
      const installed = pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin").versionDir;
      // The 1.2.3 CLI, or the 1.2.3 service's own PATH, installs 1.2.4.
      const updated = yield* makeService(
        `/usr/bin:${previous}:/bin`,
        "1.2.4",
        undefined,
        false,
        runtime.entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("drops PATH directories that cannot be represented in a launch agent plist", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness(
        "darwin",
        "/opt/homebrew/bin:/Users/theo/\u0001invalid:/usr/bin",
      );
      const plan = yield* service.install();
      const plist = yield* fs.readFileString(plan.unitPath);

      expect(plist).toContain(
        "    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect(plist).not.toContain("\u0001");
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("puts the runtime an update installs on PATH through a symlinked RuCode home", () =>
    Effect.gen(function* () {
      const { makeService, fs, home, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const linkedBaseDir = path.join(home, "t3-link");
      yield* fs.symlink(baseDir, linkedBaseDir);
      const installed = pinnedRuntimePaths(path, linkedBaseDir, "1.2.4", "darwin").versionDir;
      // The update runs through the link while PATH still names 1.2.3 by its physical path.
      const updated = yield* makeService(
        `/usr/bin:${runtime.versionDir}:/bin`,
        "1.2.4",
        linkedBaseDir,
        false,
        pinnedRuntimePaths(path, linkedBaseDir, "1.2.3", "darwin").entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("leaves project and package runner directories off the launch agent PATH", () =>
    Effect.gen(function* () {
      const project = yield* HostProcess.WorkingDirectory;
      const { service, fs } = yield* makeHarness(
        "darwin",
        [
          "/opt/homebrew/bin",
          `${project}/node_modules/.bin`,
          "/Users/theo/node_modules/.bin",
          "/Users/theo/.npm/_npx/0123abcd/node_modules/.bin",
          `${project}/bin`,
          "relative/bin",
          "/usr/bin",
        ].join(":"),
      );
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
    }),
  );

  it.effect("leaves the enclosing project off the launch agent PATH from a subdirectory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-project-" });
      const project = path.join(root, "project");
      const linked = path.join(root, "linked");
      yield* fs.makeDirectory(path.join(project, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(project, "packages", "app"), { recursive: true });
      yield* fs.symlink(project, linked);
      const { service } = yield* makeHarness(
        "darwin",
        [
          "/opt/homebrew/bin",
          `${project}/bin`,
          `${project}/..tools`,
          `${linked}/bin`,
          `${root}/tools`,
          "/usr/bin",
        ].join(":"),
        undefined,
        undefined,
        undefined,
        path.join(linked, "packages", "app"),
      ).pipe(
        Effect.provideService(HostProcess.WorkingDirectory, path.join(project, "packages", "app")),
      );
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/opt/homebrew/bin:${root}/tools:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("ignores a bootout for an agent that is not loaded", () =>
    Effect.gen(function* () {
      const { service, control } = yield* makeHarness("darwin");
      yield* service.install();
      control.failCommand = "launchctl bootout --wait gui/501/com.t3tools.t3code.service";

      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("keeps failed launch agent installs pending until activation succeeds", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const markerPath = path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE);
      const bootstrap = `launchctl bootstrap gui/501 ${plan.unitPath}`;
      control.failCommand = bootstrap;

      expect((yield* service.install().pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-stopped", "restart-pending"],
      });
      expect(yield* fs.readFileString(markerPath)).toBe("1.2.3\n");

      control.failCommand = undefined;
      commands.length = 0;
      yield* service.install();

      expect(commands).toContain(bootstrap);
      expect(yield* fs.exists(markerPath)).toBe(false);
      expect((yield* service.status).current).toBe(true);
    }),
  );
});
