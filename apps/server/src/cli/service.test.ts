import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { cli } from "../binCli.ts";
import * as BootService from "../cloud/bootService.ts";
import { pinnedRuntimePaths } from "../cloud/pinnedRuntime.ts";
import { parseServiceState } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { serviceCommand } from "./service.ts";

afterEach(() => vi.restoreAllMocks());

const status = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/t3code.service",
  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
} as const;

const newerServiceStatus = { ...status, current: false, installedVersion: "999.0.0" };
const refuseStatusConnection = () =>
  Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }));

function makeTestService(
  serviceStatus: BootService.BootServiceStatus,
  restartOutcome: "restarted" | "queued" | "skipped" = "restarted",
) {
  const installOptions: Array<Parameters<BootService.BootService["Service"]["install"]>[0]> = [];
  const restarts: Array<true> = [];
  const uninstalls: Array<true> = [];
  const service = BootService.BootService.of({
    status: Effect.succeed(serviceStatus),
    withStopped: (operation) => operation,
    startAfterExit: () => Effect.die("unexpected startAfterExit"),
    setStartAtBoot: () => Effect.die("unexpected setStartAtBoot"),
    lingerCommand: Effect.succeed(null),
    runningInsideService: false,
    restart: Effect.sync(() => {
      restarts.push(true);
      return serviceStatus.installed ? restartOutcome : "skipped";
    }),
    install: (options) =>
      Effect.sync(() => {
        installOptions.push(options);
        return {
          program: ["/test/t3/runtime/versions/1.0.0/t3", "__service-launcher"],
          baseDir: "/test/t3",
          unitPath: serviceStatus.unitPath,
          logPath: serviceStatus.logPath,
        };
      }),
    uninstall: Effect.sync(() => {
      uninstalls.push(true);
      return serviceStatus.installed;
    }),
  });
  return { service, installOptions, restarts, uninstalls };
}

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer))("service commands", (it) => {
  it.effect.each([
    ...(["install", "update"] as const).flatMap((command) => [
      { command, reason: "open", fence: null },
      { command, reason: "stale", fence: "1970-01-01T00:00:00Z" },
      { command, reason: "unreadable", fence: "malformed" },
      { command, reason: "server-not-ready", fence: "2099-01-01T00:00:00Z", status: "busy" },
      { command, reason: "status-unavailable", fence: "2099-01-01T00:00:00Z", status: "malformed" },
      {
        command,
        reason: "status-unavailable",
        fence: "2099-01-01T00:00:00Z",
        status: "unreachable",
      },
      { command, reason: null, fence: "2099-01-01T00:00:00Z", status: "quiet" },
    ]),
    { command: "restart", reason: "open", fence: null, status: undefined },
    { command: "up", reason: "open", fence: null, status: undefined },
  ])(
    "$command on an installed service with refusal $reason and server status $status",
    ({ command, reason, fence, status }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-fence-" });
        const useHome = Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } })),
        );
        const baseDir = path.join(home, "profile");
        const logsDir = path.join(baseDir, "userdata", "logs");
        const oldVersion = "0.0.1";
        const commands: string[] = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: ({ command, args }) =>
            Effect.sync(() => {
              commands.push([command, ...args].join(" "));
              return {
                stdout: args.includes("--version")
                  ? `t3 v${path.basename(path.dirname(command))}`
                  : "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });
        for (const version of [oldVersion, packageJson.version]) {
          const runtime = pinnedRuntimePaths(path, baseDir, version, "darwin");
          yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
          yield* fs.writeFileString(runtime.entryPath, "");
          yield* fs.writeFileString(runtime.sentinelPath, `${version}\n`);
        }
        const makeLayer = BootService.layer;
        vi.spyOn(BootService, "layer").mockImplementation((input) =>
          makeLayer(input).pipe(Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, runner))),
        );
        const { unitPath } = yield* BootService.BootService.pipe(
          Effect.flatMap((service) => service.install()),
          Effect.provide(BootService.layer({ baseDir, logsDir, cliVersion: oldVersion })),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected release lookup")),
          ),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          useHome,
        );
        const statePath = path.join(baseDir, "runtime", "service-state.json");
        const previousUnit = yield* fs.readFileString(unitPath);
        const previousState = yield* fs.readFileString(statePath);
        yield* fs.writeFileString(
          path.join(baseDir, "service.env"),
          `T3CODE_LAUNCH_FENCE_ENFORCE=true\nDP_FENCE_DIR=${home}\nDP_FENCE_ACCOUNT=operator\n`,
        );
        if (fence !== null) {
          yield* fs.writeFileString(
            path.join(home, "operator.json"),
            fence === "malformed"
              ? "{"
              : JSON.stringify({
                  v: 1,
                  account: "operator",
                  id: "hold",
                  operator: "operator",
                  reason: "update",
                  closed_at: "1970-01-01T00:00:00Z",
                  expires_at: fence,
                  token_sha256: "digest",
                }),
          );
        }
        commands.length = 0;
        const origin = "http://127.0.0.1:3748";
        if (status !== undefined) {
          yield* Effect.void.pipe(
            Effect.provide(
              EnvironmentAuth.layerRuntime.pipe(
                Layer.provide(ServerConfig.layerTest(home, baseDir)),
              ),
            ),
          );
          yield* fs.writeFileString(
            path.join(baseDir, "userdata", "server-runtime.json"),
            JSON.stringify({
              version: 1,
              pid: process.pid,
              port: 3748,
              origin,
              startedAt: "2026-01-01T00:00:00Z",
            }),
          );
        }
        const requests: string[] = [];
        const args = command === "up" ? ["up", "--lan", "--yes"] : ["service", command];
        const invoke = Command.runWith(cli, { version: packageJson.version })([
          ...args,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
            requests.push(String(input));
            expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer /);
            if (status === "unreachable") return refuseStatusConnection();
            if (status === "malformed") return Response.json({ okToUpdate: true });
            const quiet = status === "quiet";
            return Response.json({
              okToUpdate: quiet,
              readAt: "2026-01-01T00:00:00Z",
              enforced: true,
              location: { dir: home, account: "operator" },
              hold: { state: "closed" },
              protectedWork: {
                workingThreads: 0,
                runningParts: 0,
                queuedRuns: quiet ? 0 : 1,
                owedWakes: 0,
                scheduledTasksDue: 0,
                pullRequestWatches: 0,
                heldRuns: 0,
                unreadable: false,
                quiet,
              },
            });
          }),
        );

        if (reason === null) {
          yield* invoke.pipe(useHome);
          expect(requests).toEqual([`${origin}/api/launch-fence`, `${origin}/api/launch-fence`]);
          expect(commands).toContain(`launchctl bootstrap gui/501 ${unitPath}`);
          expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe(
            packageJson.version,
          );
          return;
        }
        expect(yield* invoke.pipe(useHome, Effect.flip)).toMatchObject({
          _tag: "ActivationRefusedError",
          reason,
        });
        expect(requests).toEqual(status === undefined ? [] : [`${origin}/api/launch-fence`]);
        expect(
          commands.filter((value) => /bootout|bootstrap|launchctl enable/.test(value)),
        ).toEqual([]);
        expect(yield* fs.readFileString(unitPath)).toBe(previousUnit);
        expect(yield* fs.readFileString(statePath)).toBe(previousState);
      }).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.UserId, 501),
        Effect.provideService(HostProcess.Environment, {}),
      ),
  );

  it.effect.each(
    (["install", "update"] as const).flatMap((command) => [
      {
        command,
        label: "a downgrade",
        status: newerServiceStatus,
        error: {
          _tag: "BootServiceDowngradeRefusedError",
          installedVersion: "999.0.0",
          targetVersion: packageJson.version,
        },
      },
      // This home's newer state must not ask for --allow-downgrade first.
      {
        command,
        label: "another home's service",
        status: { ...newerServiceStatus, otherBaseDir: "/srv/t3" },
        error: { _tag: "BootServiceOtherBaseDirError", installedBaseDir: "/srv/t3" },
      },
    ]),
  )(
    "$command refuses $label before changing the service",
    ({ command, status: serviceStatus, error: expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
        const { service, installOptions } = makeTestService(serviceStatus);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, service),
        );

        const error = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          command,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
          Effect.flip,
        );

        expect(error).toMatchObject(expected);
        expect(installOptions).toEqual([]);
      }),
  );

  it.effect.each([
    { label: "a new service", installed: false, env: "", expected: "T3CODE_LAN=false\n" },
    // Services installed before T3CODE_LAN existed keep listening on the local network.
    { label: "an older service", installed: true, env: "", expected: "" },
    {
      label: "a set host",
      installed: false,
      env: "T3CODE_HOST=::\n",
      expected: "T3CODE_HOST=::\n",
    },
  ])("install keeps $label off the local network only when it is new", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      const { service } = makeTestService({
        ...status,
        installed: input.installed,
        current: false,
      });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, service),
      );

      const [lines, up] = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "install",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(
          Effect.all([TestConsole.logLines, resolveHostCliCommand("up", ["--base-dir", baseDir])]),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.expected);
      expect(lines.map(String).filter((line) => line.includes("other devices"))).toEqual(
        input.installed ? [] : [`Run \`${up.command}\` to choose how your other devices reach it.`],
      );
    }),
  );

<<<<<<< HEAD
  it.effect("restart says a service whose home it cannot determine was not restarted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          makeTestService({ ...status, current: false }, "skipped").service,
        ),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "restart",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(output).toContain("RuCode home could not be determined, so it was not restarted");
      expect(output).toContain(status.unitPath);
    }),
  );

  it.effect("protect refuses root before creating any T3 directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      const baseDir = `${parent}/t3`;
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, makeTestService(status).service),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "protect",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.UserId, 0),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(output).toContain("without sudo");
      expect(yield* fs.exists(baseDir)).toBe(false);
    }),
  );

  // regression: #13239 a stale nvm-installed CLI reported "already using" its own version
  it.effect.each(["install", "update"] as const)(
    "%s names the CLI that found nothing to change",
    (command) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
        const { service, installOptions } = makeTestService(status);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, service),
        );
        const node = "/home/me/.nvm/versions/node/v26.8.2/bin/node";
        const script = "/home/me/.nvm/versions/node/v26.8.2/lib/node_modules/t3/dist/bin.mjs";

        const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          command,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.ExecutablePath, node),
          Effect.provideService(HostProcess.Arguments, [node, script, "service", command]),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(output).toContain(`t3@${packageJson.version}`);
        expect(output).toContain(script);
        expect(installOptions).toEqual([]);
      }),
  );

  it.effect.each([
    {
      label: "a missing service",
      status: { ...status, installed: false },
      hint: "service install",
      args: [],
    },
    { label: "a newer service", status: newerServiceStatus, hint: "update", args: ["999.0.0"] },
    {
      label: "a stopped service",
      status: { ...status, problems: ["service-stopped"] as const },
      hint: "service install",
      args: [],
    },
    {
      label: "a restart-pending service",
      status: { ...status, problems: ["restart-pending"] as const },
      hint: "service restart",
      args: [],
    },
  ])("status of $label names its next step with --base-dir", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, makeTestService(input.status).service),
      );

      const [lines, next] = yield* Command.runWith(serviceCommand, {
        version: packageJson.version,
      })(["status", "--base-dir", baseDir]).pipe(
        Effect.andThen(
          Effect.all([
            TestConsole.logLines,
            resolveHostCliCommand(input.hint, ["--base-dir", baseDir, ...input.args]),
          ]),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(lines.join("\n")).toContain(`\`${next.command}\``);
    }),
  );

||||||| 163c174803
  it.effect("restart says a service whose home it cannot determine was not restarted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          makeTestService({ ...status, current: false }, "skipped").service,
        ),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "restart",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(output).toContain("RuCode home could not be determined, so it was not restarted");
      expect(output).toContain(status.unitPath);
    }),
  );

  it.effect("protect refuses root before creating any T3 directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      const baseDir = `${parent}/t3`;
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, makeTestService(status).service),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "protect",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.UserId, 0),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(output).toContain("without sudo");
      expect(yield* fs.exists(baseDir)).toBe(false);
    }),
  );

  // regression: #13239 a stale nvm-installed CLI reported "already using" its own version
  it.effect.each(["install", "update"] as const)(
    "%s names the CLI that found nothing to change",
    (command) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
        const { service, installOptions } = makeTestService(status);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, service),
        );
        const node = "/home/me/.nvm/versions/node/v26.8.2/bin/node";
        const script = "/home/me/.nvm/versions/node/v26.8.2/lib/node_modules/t3/dist/bin.mjs";

        const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          command,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.ExecutablePath, node),
          Effect.provideService(HostProcess.Arguments, [node, script, "service", command]),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );
        expect(output).toContain(`t3@${packageJson.version}`);
        expect(output).toContain(script);
        expect(installOptions).toEqual([]);
      }),
  );

  it.effect.each([
    {
      label: "a missing service",
      status: { ...status, installed: false },
      hint: "service install",
      args: [],
    },
    { label: "a newer service", status: newerServiceStatus, hint: "update", args: ["999.0.0"] },
    {
      label: "a stopped service",
      status: { ...status, problems: ["service-stopped"] as const },
      hint: "service install",
      args: [],
    },
    {
      label: "a restart-pending service",
      status: { ...status, problems: ["restart-pending"] as const },
      hint: "service restart",
      args: [],
    },
  ])("status of $label names its next step with --base-dir", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, makeTestService(input.status).service),
      );

      const [lines, next] = yield* Command.runWith(serviceCommand, {
        version: packageJson.version,
      })(["status", "--base-dir", baseDir]).pipe(
        Effect.andThen(
          Effect.all([
            TestConsole.logLines,
            resolveHostCliCommand(input.hint, ["--base-dir", baseDir, ...input.args]),
          ]),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(lines.join("\n")).toContain(`\`${next.command}\``);
    }),
  );

=======
>>>>>>> 48308f146c
  it.effect.each([
    { label: "this home's service", otherHome: false, unreadable: false, removed: [true] },
    { label: "another home's service", otherHome: true, unreadable: false, removed: [] },
  ])("uninstall removes only $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-cli-test-" });
      const { service, uninstalls } = makeTestService({
        ...status,
        installedBaseDir: input.otherHome ? "/home/me/.t3" : baseDir,
        ...(input.otherHome ? { otherBaseDir: "/home/me/.t3" } : {}),
      });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          input.unreadable
            ? {
                ...service,
                status: Effect.fail(new BootService.BootServiceInstallError({ cause: "EACCES" })),
              }
            : service,
        ),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "uninstall",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(uninstalls).toEqual(input.removed);
      expect(output).toContain(input.otherHome ? "--base-dir '/home/me/.t3'" : "Removed");
    }),
  );
});
