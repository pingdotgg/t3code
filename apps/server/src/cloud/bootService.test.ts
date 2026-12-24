import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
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
import * as CliError from "effect/cli/CliError";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { restoreMarkerPath, serviceLauncherLockPath } from "../serviceLauncher.ts";
import * as BootService from "./bootService.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import { runServicePreflight } from "./servicePreflight.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";
import {
  decodeServiceUnit,
  disabledServiceTask,
  parseServiceState,
  serviceTaskIsDisabled,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_RESTART_INTENT_FILE,
  serviceStateHasPendingUpdate,
} from "./serviceProtocol.ts";

const SCHTASKS = "D:\\WinNT\\System32\\schtasks.exe";
const TASKKILL = "D:\\WinNT\\System32\\taskkill.exe";
const POWERSHELL = "D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const windowsTaskOptions = {
  userId: "PC\\theo",
  homeDir: "C:\\Users\\theo",
  conhostPath: "C:\\Windows\\System32\\conhost.exe",
};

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

const macInstallerPath =
  "/opt/homebrew/bin:/Users/theo/.npm-global/bin:/Users/theo/.nvm/versions/node/v22.16.0/bin:/usr/bin:/bin";

const makeHarness = Effect.fn("test.make_boot_service_harness")(function* (
  platform: NodeJS.Platform = "linux",
  installerPath = macInstallerPath,
  xdgConfigHome?: string,
  managerXdgConfigHome = xdgConfigHome,
  installerPwd?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-test-" });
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
  yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n", { mode: 0o755 });
  yield* fs.writeFileString(runtime.sentinelPath, "1.2.3\n");

  const markersAtStop: boolean[] = [];
  const markersAtPreparation: boolean[] = [];
  const commands: string[] = [];
  const realRunner = yield* ProcessRunner.make();
  const invocations: ProcessRunner.ProcessRunInput[] = [];
  const timeouts = new Map<string, unknown>();
  const control: {
    failCommand: string | undefined;
    interruptCommand?: string;
    stateAfterStop?: string;
    /** `undefined` makes `loginctl show-user` fail, as when logind does not know the user. */
    linger: string | undefined;
    managerReachable: boolean;
    lingerStartsManager: boolean;
    enabled: boolean;
    active: boolean;
    /** A Windows launcher: it holds its lock until its task ends. */
    launcher?: { readonly close: () => void };
    /** Task Scheduler's own copy of the task. */
    task?: { xml: string; enabled: boolean };
    /** What Win32_Process lists for the launcher query. */
    processes?: ReadonlyArray<object>;
    executeLauncher?: boolean;
    onStop?: Effect.Effect<void>;
  } = {
    failCommand: undefined,
    linger: "yes",
    managerReachable: true,
    lingerStartsManager: true,
    enabled: true,
    active: true,
  };
  const runner = ProcessRunner.ProcessRunner.of({
    run: Effect.fn("test.run_boot_service_command")(function* (
      input: ProcessRunner.ProcessRunInput,
    ) {
      const command = `${input.command} ${input.args.join(" ")}`;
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
      if (control.executeLauncher && input.command === desktopLauncherPath) {
        return yield* realRunner.run(input);
      }
      const failed = command === control.failCommand;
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
        // Ending a task that is not registered does not reach a launcher it started.
        if (input.args[0] === "/End" && !taskMissing) control.launcher?.close();
      }
      if (command === `${TASKKILL} /PID 4242 /F`) control.launcher?.close();
      if (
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
      }
      if (command === "systemctl --user stop t3code.service" && control.onStop) {
        yield* control.onStop;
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
          input.args.at(-1) === "--version"
            ? `t3 v${/versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1] ?? "1.2.3"}\n`
            : input.command === POWERSHELL
              ? JSON.stringify(control.processes ?? [])
              : input.command === "busctl"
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
                : input.args[0] === "__service-preflight"
                  ? JSON.stringify(
                      runServicePreflight({
                        version: /versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1] ?? "1.2.3",
                        databasePath: input.args[2]!,
                        launcherProtocol: Number(input.args[4]),
                      }),
                    )
                  : input.command === SCHTASKS && input.args.includes("/XML")
                    ? control.task?.enabled === false
                      ? disabledServiceTask(control.task.xml)
                      : (control.task?.xml ?? "")
                    : input.command === "loginctl" && input.args[0] === "show-user"
                      ? `${control.linger ?? ""}\n`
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
                  !control.managerReachable) ||
                (input.command === "loginctl" &&
                  input.args[0] === "show-user" &&
                  control.linger === undefined) ||
                (input.args[1] === "is-active" && !control.active) ||
                (input.args[1] === "is-enabled" && !control.enabled)
              ? 1
              : input.command === "launchctl" && input.args[0] === "print" && !control.active
                ? 113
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
  const desktopExecPath = path.join(home, "T3 Code", "t3code");
  const defaultDesktopEntryPath = path.join(
    home,
    "T3 Code",
    "resources",
    "app.asar",
    "dist",
    "bin.mjs",
  );
  const desktopLauncherPath = path.join(baseDir, "bin", "t3");
  const makeService = (
    environmentPath: string | undefined = installerPath,
    cliVersion = "1.2.3",
    serviceBaseDir = baseDir,
    bundledCli = false,
    desktopEntryPath = defaultDesktopEntryPath,
    insideService = false,
    hostExecPath = "/usr/bin/t3",
    underSudo = false,
  ) =>
    Effect.gen(function* () {
      const paths = pinnedRuntimePaths(path, serviceBaseDir, cliVersion, platform);
      if (!bundledCli) {
        yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
        yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n", { mode: 0o755 });
        yield* fs.writeFileString(paths.sentinelPath, `${cliVersion}\n`);
      }
      const execPath = bundledCli ? desktopExecPath : "/usr/bin/t3";
      if (bundledCli) {
        yield* fs.makeDirectory(path.dirname(execPath), { recursive: true });
        yield* fs.makeDirectory(path.dirname(desktopEntryPath), { recursive: true });
        yield* fs.writeFileString(execPath, "");
        yield* fs.writeFileString(desktopEntryPath, "");
        yield* fs.makeDirectory(path.dirname(desktopLauncherPath), { recursive: true });
        yield* fs.writeFileString(desktopLauncherPath, "#!/bin/sh\n");
      }
      return yield* BootService.make({
        baseDir: serviceBaseDir,
        logsDir: path.join(serviceBaseDir, "userdata", "logs"),
        cliVersion,
        preferBundledCli: true,
        host: { execPath: bundledCli ? execPath : hostExecPath },
      });
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.UserId, underSudo ? 0 : 501),
          Layer.succeed(HostProcess.ExecutablePath, hostExecPath),
          Layer.succeed(
            HostProcess.Arguments,
            bundledCli ? [desktopExecPath, desktopEntryPath] : ["/usr/bin/t3"],
          ),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no release download expected")),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: home,
                ELECTRON_RUN_AS_NODE: "1",
                T3CODE_CLI_PATH: desktopLauncherPath,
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
                        platform === "win32"
                          ? "t3code-task.xml"
                          : platform === "darwin"
                            ? "com.t3tools.t3code.service.plist"
                            : "t3code.service",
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
    desktopLauncherPath,
  };
});

it.layer(NodeServices.layer)("boot service install", (it) => {
  it.effect("refuses an incompatible runtime before stopping or replacing the service", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath, markersAtStop } = yield* makeHarness();
      yield* service.install();
      const state = yield* fs.readFileString(statePath);
      const path = yield* Path.Path;
      const db = new NodeSqlite.DatabaseSync(path.join(baseDir, "userdata", "statev2.sqlite"));
      db.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT); INSERT INTO effect_sql_migrations VALUES (9999, 'FutureLayout')",
      );
      db.close();

      const failure = yield* Effect.flip(service.install({ allowDowngrade: true }));
      expect(failure.message).toContain("FutureLayout");
      expect(markersAtStop).toEqual([]);
      expect(yield* fs.readFileString(statePath)).toBe(state);
    }),
  );

  it.effect("keeps a restart intent visible during service repair and restart only", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, control } = yield* makeHarness();
      yield* service.install();
      const intentPath = `${baseDir}/runtime/${SERVICE_RESTART_INTENT_FILE}`;
      let stops = 0;
      control.onStop = Effect.gen(function* () {
        expect(yield* fs.exists(intentPath).pipe(Effect.orDie)).toBe(true);
        stops += 1;
      });
      yield* service.install();
      expect(yield* fs.exists(intentPath)).toBe(false);
      yield* service.restart;
      expect(yield* fs.exists(intentPath)).toBe(false);
      expect(stops).toBe(2);
      control.onStop = Effect.gen(function* () {
        expect(yield* fs.exists(intentPath).pipe(Effect.orDie)).toBe(false);
      });
      yield* service.uninstall;
    }),
  );

  it.effect("runs the installed launcher and follows its replacement on restart", () =>
    Effect.gen(function* () {
      const { makeService, fs, runtime, desktopLauncherPath, control } = yield* makeHarness();
      const desktop = yield* makeService(undefined, "1.2.3", undefined, true);
      yield* fs.remove(runtime.versionDir, { recursive: true });
      const launcher = (build: string) =>
        `#!/bin/sh\nif [ "$1" = --version ]; then printf 't3 v1.2.3\\n'; exit 0; fi\nprintf '%s\\n' '${build}' "$T3CODE_HOME" "$@"\n`;
      yield* fs.writeFileString(desktopLauncherPath, launcher("installed-fork"));
      yield* fs.chmod(desktopLauncherPath, 0o755);
      control.executeLauncher = true;
      const plan = yield* desktop.install();
      const runner = yield* ProcessRunner.make();
      const run = runner.run({
        command: plan.program[0]!,
        args: plan.program.slice(1),
        env: { T3CODE_HOME: plan.baseDir },
      });
      expect((yield* run).stdout).toBe(`installed-fork\n${plan.baseDir}\nserve\n`);
      yield* fs.writeFileString(desktopLauncherPath, launcher("updated-fork"));
      yield* desktop.restart;
      expect((yield* run).stdout).toBe(`updated-fork\n${plan.baseDir}\nserve\n`);
      expect(yield* fs.exists(runtime.versionDir)).toBe(false);
    }),
  );

  it.effect("keeps temporary AppImage mount paths out of the installed service", () =>
    Effect.gen(function* () {
      const { makeService, fs, desktopLauncherPath } = yield* makeHarness();
      const mount = yield* fs.makeTempDirectoryScoped({ prefix: ".mount-T3-test-" });
      const entry = `${mount}/resources/app.asar/apps/server/dist/bin.mjs`;
      const desktop = yield* makeService(undefined, "1.2.3", undefined, true, entry);
      const plan = yield* desktop.install();
      yield* fs.remove(`${mount}/resources`, { recursive: true });
      expect(plan.program).toEqual([desktopLauncherPath, "serve"]);
      expect(yield* fs.readFileString(plan.unitPath)).not.toContain(mount);
      expect((yield* desktop.status).current).toBe(true);
    }),
  );

  it.effect("preserves connection overrides and user settings during desktop service repair", () =>
    Effect.gen(function* () {
      const { service, makeService, fs } = yield* makeHarness();
      const plan = yield* service.install();
      const overridePath = `${plan.unitPath}.d/connection.conf`;
      const override =
        "[Service]\nEnvironment=T3CODE_PORT=5733\nEnvironment=T3CODE_HOST=127.0.0.1\n";
      const settingsPath = `${plan.baseDir}/userdata/settings.json`;
      const settings = '{"saved":"connection configuration"}\n';
      yield* fs.makeDirectory(`${plan.unitPath}.d`, { recursive: true });
      yield* fs.makeDirectory(`${plan.baseDir}/userdata`, { recursive: true });
      yield* fs.writeFileString(overridePath, override);
      yield* fs.writeFileString(settingsPath, settings);
      const desktop = yield* makeService(undefined, "1.2.3", undefined, true);
      yield* desktop.install();
      yield* desktop.restart;
      expect(yield* fs.readFileString(overridePath)).toBe(override);
      expect(yield* fs.readFileString(settingsPath)).toBe(settings);
    }),
  );

  it.effect.each(["linux", "darwin", "win32"] as const)(
    "keeps the required service entry point when repairing a desktop install on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, makeService, fs, runtime, desktopLauncherPath } =
          yield* makeHarness(platform);
        const original = yield* service.install();
        expect(original.program[1]).toBe("__service-launcher");
        const desktop = yield* makeService(undefined, "1.2.3", undefined, true);
        expect((yield* desktop.status).current).toBe(false);
        const repaired = yield* desktop.install();
        expect(repaired.program).toEqual(
          platform === "win32"
            ? [runtime.entryPath, "__service-launcher"]
            : [desktopLauncherPath, "serve"],
        );
        const unit = decodeServiceUnit(yield* fs.readFile(repaired.unitPath));
        expect(unit.includes(runtime.entryPath)).toBe(platform === "win32");
        expect((yield* desktop.status).current).toBe(platform !== "win32");
        yield* desktop.restart;
        expect((yield* desktop.status).current).toBe(platform !== "win32");
      }),
  );

  it.effect(
    "follows desktop updates without requiring a downloaded runtime or stale version state",
    () =>
      Effect.gen(function* () {
        const { makeService, fs, runtime, desktopLauncherPath } = yield* makeHarness();
        const desktop = yield* makeService(undefined, "1.2.3", undefined, true);
        const plan = yield* desktop.install();
        yield* fs.remove(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(desktopLauncherPath, "#!/bin/sh\n# updated app\n");
        const updated = yield* makeService(undefined, "1.2.4", undefined, true);
        expect(yield* updated.status).toMatchObject({ current: true, installedVersion: "1.2.4" });
        yield* updated.restart;
        expect((yield* updated.status).current).toBe(true);
        expect(yield* fs.readFileString(plan.unitPath)).not.toContain("app.asar");
      }),
  );

  it.effect("does not replace a broken desktop launcher with a downloaded release", () =>
    Effect.gen(function* () {
      const { makeService, fs, commands, desktopLauncherPath } = yield* makeHarness();
      const desktop = yield* makeService(undefined, "1.2.3", undefined, true);
      yield* desktop.install();
      yield* fs.remove(desktopLauncherPath);
      expect((yield* desktop.status).current).toBe(false);
      commands.length = 0;
      const error = yield* desktop.install().pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceCommandError");
      expect(error.message).toContain("desktop CLI launcher");
      expect(commands).not.toContain("systemctl --user stop t3code.service");
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "keeps the desktop CLI's bundled runtime on %s",
    (platform) =>
      Effect.gen(function* () {
        const { makeService, fs, runtime, invocations, desktopLauncherPath } =
          yield* makeHarness(platform);
        const service = yield* makeService(undefined, "1.2.3", undefined, true);
        yield* fs.remove(runtime.versionDir, { recursive: true });

        const plan = yield* service.install();

        expect(plan.program).toEqual([desktopLauncherPath, "serve"]);
        expect(yield* fs.exists(runtime.versionDir)).toBe(false);
        expect(invocations.find((input) => input.args.at(-1) === "--version")).toMatchObject({
          command: plan.program[0],
          args: ["--version"],
        });
        const unit = yield* fs.readFileString(plan.unitPath);
        expect(unit).not.toContain("app.asar");
        if (platform === "linux") expect(unit).toContain("KillMode=control-group");
        expect((yield* service.status).current).toBe(true);
        yield* service.restart;
        expect((yield* service.status).current).toBe(true);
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
        expect(commands.some((command) => command.includes("__service-preflight"))).toBe(false);
        expect(
          commands.some(
            (command) => command.includes("daemon-reload") || command.includes("restart"),
          ),
        ).toBe(false);
        expect(yield* fs.readFileString(before.logPath)).toContain("[linger-disabled]");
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

  // regression: #29881
  it.effect(
    "enables lingering to bring up an unreachable user manager when logind does not know the user",
    () =>
      Effect.gen(function* () {
        const { service, commands, control } = yield* makeHarness();
        control.linger = undefined;
        control.managerReachable = false;

        yield* service.install();

        expect(commands).toContain("loginctl enable-linger --no-ask-password 501");
        expect((yield* service.status).current).toBe(true);
      }),
  );

  it.effect("does not enable lingering for root under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.linger = undefined;
      control.managerReachable = false;
      const service = yield* makeService(
        undefined,
        "1.2.3",
        undefined,
        false,
        undefined,
        false,
        undefined,
        true,
      );

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands.filter((command) => command.includes("enable-linger"))).toEqual([]);
    }),
  );

  // regression: #29881
  it.effect(
    "waits a bounded time for the user manager lingering starts when it starts after three probes",
    () =>
      Effect.gen(function* () {
        const { service, control } = yield* makeHarness();
        control.linger = "no";
        control.managerReachable = false;
        control.lingerStartsManager = false;
        const clock = yield* Clock.Clock;
        const waited: number[] = [];

        yield* service.install().pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.sync(() => {
                if (waited.push(Duration.toMillis(duration)) === 3) {
                  control.managerReachable = true;
                }
              }),
          }),
        );

        expect(waited).toEqual([500, 500, 500]);
        expect((yield* service.status).current).toBe(true);
      }),
  );

  it.effect(
    "reports failed prerequisite probes without installing: systemctl --user show-environment",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, control } = yield* makeHarness();
        control.failCommand = "systemctl --user show-environment";
        expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
          _tag: "BootServicePrerequisiteError",
          problem: "user-manager-unavailable",
        });
        expect(yield* fs.exists(statePath)).toBe(false);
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

  it.effect("reports the installed version across launcher protocols on linux", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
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

  it.effect.each(["linux", "darwin"] as const)(
    "installs again after the service was uninstalled during a pending update on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            update: {
              id: "interrupted-update",
              fromVersion: "1.2.3",
              targetVersion: "1.2.4",
              dbPath: "/state.sqlite",
              status: "pending",
            },
          }),
        );
        expect(yield* service.uninstall).toBe(true);

        yield* service.install();

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
        });
        expect((yield* service.status).installed).toBe(true);
      }),
  );

  it.effect("keeps an interrupted rollback for the old launcher after uninstall on linux", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath } = yield* makeHarness();
      const path = yield* Path.Path;
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "interrupted-rollback",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      const marker = restoreMarkerPath(baseDir, "interrupted-rollback");
      yield* fs.makeDirectory(path.dirname(marker), { recursive: true });
      yield* fs.writeFileString(marker, "");
      expect(yield* service.uninstall).toBe(true);

      const error = yield* service.install().pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "BootServiceUpdatePendingError",
        recoveryCommand: expect.stringContaining("/runtime/versions/1.2.3/t3' __service-launcher"),
      });
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
    }),
  );

  it.effect("preserves a newer version that finishes updating during stop on linux", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control } = yield* makeHarness();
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
          (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
        ),
      ).toEqual([
        "systemctl --user stop t3code.service",
        "systemctl --user reset-failed t3code.service",
        "systemctl --user restart t3code.service",
      ]);
    }),
  );

  it.effect(
    "install with start=false rewrites files, preserves service.env, and marks a restart pending on linux",
    () =>
      Effect.gen(function* () {
        const { service, fs, baseDir, statePath, commands, makeService } = yield* makeHarness();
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
            (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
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

  it.effect("restart and install leave a service that serves another T3 home alone", () =>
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

  it.effect("restart brings the service back when activation fails", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      yield* service.install();
      commands.length = 0;
      control.failCommand = "systemctl --user daemon-reload";

      const error = yield* service.restart.pipe(Effect.flip);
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

  it.effect("repairs a desktop service from inside it without a downloaded runtime", () =>
    Effect.gen(function* () {
      const { service, makeService, fs, runtime, invocations, desktopLauncherPath } =
        yield* makeHarness();
      const plan = yield* service.install();
      const originalUnit = yield* fs.readFileString(plan.unitPath);
      yield* fs.remove(runtime.versionDir, { recursive: true });
      const inside = yield* makeService(undefined, "1.2.3", undefined, true, undefined, true);
      invocations.length = 0;
      expect((yield* inside.install()).handedOff).toBe(true);
      const handoff = invocations.find(({ command }) => command === "systemd-run");
      expect(handoff?.args).toContain(desktopLauncherPath);
      expect(handoff?.args).not.toContain(runtime.entryPath);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(originalUnit);
      expect(yield* fs.exists(runtime.versionDir)).toBe(false);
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
      const inside = yield* makeService(undefined, "1.2.4", baseDir, false, undefined, true);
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
        const intent = `${plan.baseDir}/runtime/${SERVICE_RESTART_INTENT_FILE}`;
        yield* fs.writeFileString(marker, "1.2.3\n");
        const inside = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);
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
        expect(yield* fs.exists(intent)).toBe(false);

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
        expect(yield* fs.exists(intent)).toBe(true);
        expect(yield* fs.readFileString(statePath)).toBe(state);
        expect(yield* fs.readFileString(marker)).toBe("1.2.3\n");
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
      const { service, fs, baseDir, statePath, commands, timeouts, markersAtStop, control } =
        yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const launcherDir = path.join(baseDir, "runtime", "launcher");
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
        `    <string>${path.join(launcherDir, "t3")}</string>\n    <string>__service-launcher</string>`,
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
        problems: [],
      });
      yield* fs.writeFileString(path.join(launcherDir, ".install-complete"), "1.2.2\n");
      expect((yield* service.status).current).toBe(false);
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
      control.active = false;
      control.enabled = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      const relayMarker = path.join(plan.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      expect(yield* service.restart).toBe("restarted");
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* service.uninstall).toBe(true);
      expect(markersAtStop).toEqual([true, true, false]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* fs.exists(launcherDir)).toBe(false);
      expect((yield* service.status).installed).toBe(false);
      expect(commands.some((command) => command.startsWith("systemctl "))).toBe(false);
      // launchd can take 90s to bootout; the runner's 60s default could let bootstrap race it.
      expect(timeouts.get("launchctl bootout --wait gui/501/com.t3tools.t3code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  // regression: #17225 macOS privacy grants are keyed to the launch agent's program path
  it.effect("keeps the launch agent program at one path across version updates", () =>
    Effect.gen(function* () {
      const { service, makeService, fs } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const program = BootService.bootServiceProgramOf(yield* fs.readFileString(plan.unitPath));
      const running = yield* fs.open(program ?? "", { flag: "r" });

      const newer = yield* makeService(undefined, "1.2.4");
      const newerEntry = path.join(plan.baseDir, "runtime", "versions", "1.2.4", "t3");
      yield* fs.writeFileString(newerEntry, "#!/bin/sh\n# 1.2.4\n");
      yield* newer.install();

      expect(BootService.bootServiceProgramOf(yield* fs.readFileString(plan.unitPath))).toBe(
        program,
      );
      expect(yield* fs.readFileString(program ?? "")).toBe("#!/bin/sh\n# 1.2.4\n");
      expect((yield* fs.stat(program ?? "")).mode & 0o111).toBe(0o111);
      // A running launcher keeps its own copy instead of being written into.
      const buffer = new Uint8Array(64);
      const read = yield* running.read(buffer);
      expect(new TextDecoder().decode(buffer.subarray(0, Number(read)))).toBe("#!/bin/sh\n");
      expect((yield* newer.status).current).toBe(true);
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

  it.effect("install stops a Windows launcher whose task was deleted while it ran", () =>
    Effect.gen(function* () {
      const { service, control, commands } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;
      // As Win32_Process reports them: conhost quotes only the launcher arguments that need it.
      const host = (baseDir: string) =>
        `C:\\Windows\\System32\\conhost.exe --headless "C:\\t3\\t3.exe" "__service-launcher" "--base-dir" "${baseDir}" "--log-file" "C:\\t3\\x.log"`;
      const launcherOf = (baseDir: string) =>
        `C:\\t3\\t3.exe __service-launcher --base-dir ${baseDir} --log-file C:\\t3\\x.log`;
      control.processes = [
        {
          ProcessId: 4242,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: host(plan.baseDir),
        },
        {
          ProcessId: 4243,
          ParentProcessId: 4242,
          Name: "t3.exe",
          CommandLine: launcherOf(plan.baseDir),
        },
        // Another home's launcher keeps running.
        {
          ProcessId: 5252,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: host(`${plan.baseDir}2`),
        },
        {
          ProcessId: 5253,
          ParentProcessId: 5252,
          Name: "t3.exe",
          CommandLine: launcherOf(`${plan.baseDir}2`),
        },
      ];
      delete control.task;

      const exit = yield* service.install().pipe(Effect.exit);
      if (launcher.isOpen) launcher.close();

      expect(exit).toMatchObject({ _tag: "Success" });
      expect(commands.filter((command) => command.startsWith(TASKKILL))).toEqual([
        `${TASKKILL} /PID 4242 /F`,
      ]);
    }),
  );

  it.effect("repair starts again a Windows launcher whose task was deleted while it ran", () =>
    Effect.gen(function* () {
      const { service, control, commands } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;
      control.processes = [
        {
          ProcessId: 4242,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: `C:\\Windows\\System32\\conhost.exe --headless "C:\\t3\\t3.exe" "__service-launcher" "--base-dir" "${plan.baseDir}"`,
        },
        { ProcessId: 4243, ParentProcessId: 4242, Name: "t3.exe", CommandLine: null },
      ];
      delete control.task;
      commands.length = 0;

      const repaired = yield* service.withStopped(Effect.succeed("repaired")).pipe(Effect.exit);
      if (launcher.isOpen) launcher.close();

      expect(repaired).toMatchObject({ _tag: "Success", value: "repaired" });
      expect(commands).toContain(`${TASKKILL} /PID 4242 /F`);
      expect(control.task).toMatchObject({ enabled: true });
      expect(commands.at(-1)).toBe(`${SCHTASKS} /Run /TN t3code-PC-theo`);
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
      const inside = yield* makeService(undefined, "1.2.4", undefined, false, undefined, true);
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

  it.effect("hands an in-service install and restart to launchd on macOS", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath, commands, invocations, control, makeService } =
        yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const state = yield* fs.readFileString(statePath);
      const inside = yield* makeService(undefined, "1.2.4", undefined, false, undefined, true);
      const target = `gui/501/${BootService.BOOT_SERVICE_LAUNCHD_LABEL}`;
      const bootout = `launchctl bootout --wait ${target}`;
      const relayMarker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      const readHandoff = Effect.gen(function* () {
        expect(commands).not.toContain(bootout);
        const plistPath = invocations.findLast(({ args }) => args[0] === "bootstrap")!.args[2]!;
        expect(plistPath).not.toBe(plan.unitPath);
        const plist = yield* fs.readFileString(plistPath);
        return Array.from(plist.matchAll(/<string>([^<]*)<\/string>/g), (match) => match[1]);
      });

      commands.length = 0;
      expect(yield* inside.install({ allowDowngrade: true })).toMatchObject({
        handedOff: true,
        logPath: plan.logPath,
      });
      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect((yield* readHandoff).join(" ")).toContain(
        `${pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin").entryPath} service install --base-dir ${baseDir} --allow-downgrade`,
      );

      // A probe that fails without saying "not loaded" must not stop the job from inside it.
      control.failCommand = `launchctl print ${target}`;
      commands.length = 0;
      expect(yield* inside.restart).toBe("queued");
      expect((yield* readHandoff).join(" ")).toContain(`${target} gui/501 ${plan.unitPath}`);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      control.failCommand = undefined;

      // A shell that outlived the service still carries its marker; nothing is left to protect.
      control.active = false;
      commands.length = 0;
      expect(yield* inside.restart).toBe("restarted");
      expect(commands).toContain(bootout);
      expect(control.active).toBe(true);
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

  it.effect("puts the runtime an update installs on PATH through a symlinked T3 home", () =>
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
        undefined,
        false,
        pinnedRuntimePaths(path, linkedBaseDir, "1.2.3", "darwin").entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("puts the custom home's runtime on PATH when the npm launcher installs it", () =>
    Effect.gen(function* () {
      const { makeService, fs, home, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const serviceBaseDir = path.join(home, "service-home");
      const installed = pinnedRuntimePaths(path, serviceBaseDir, "1.2.4", "darwin").versionDir;
      // npx runs the default home's pinned runtime, whatever base directory it installs for.
      const updated = yield* makeService(
        "/usr/bin:/bin",
        "1.2.4",
        serviceBaseDir,
        false,
        undefined,
        false,
        runtime.entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:/bin:${installed}:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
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
});
