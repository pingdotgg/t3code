import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  type BootServiceStatus,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as CliService from "../cli/service.ts";
import * as BootService from "../cloud/bootService.ts";
import { PinnedRuntimeInstallError } from "../cloud/pinnedRuntime.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import * as BootServiceControl from "./BootServiceControl.ts";

const LOG_PATH = "/home/someone/.t3/userdata/logs/boot-service.log";

const notInstalled: BootService.BootServiceStatus = {
  supported: true,
  installed: false,
  current: false,
  unitPath: "/home/someone/.config/systemd/user/t3code.service",
  logPath: LOG_PATH,
};
const installedAndEnabled: Partial<BootService.BootServiceStatus> = {
  installed: true,
  current: true,
  installedVersion: "9.8.7",
};

type Call =
  | {
      readonly op: "install";
      readonly options: Parameters<BootService.BootService["Service"]["install"]>[0];
    }
  | { readonly op: "startAfterExit"; readonly pid: number }
  | { readonly op: "setStartAtBoot"; readonly enabled: boolean };

interface Scenario {
  readonly service?: Partial<BootService.BootServiceStatus>;
  readonly statusFails?: boolean;
  readonly beforeStatus?: Effect.Effect<void>;
  readonly serviceAfterSwitch?: (enabled: boolean) => Partial<BootService.BootServiceStatus>;
  readonly install?: Effect.Effect<void, BootService.BootServiceError>;
  readonly startAfterExit?: Effect.Effect<void, BootService.BootServiceError>;
  readonly underService?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly config?: Partial<ServerConfig.ServerConfig["Service"]>;
  readonly lingerCommand?: string | null;
}

interface Harness {
  readonly control: BootServiceControl.BootServiceControl["Service"];
  readonly calls: ReadonlyArray<Call>;
  readonly exits: Effect.Effect<number>;
  readonly installCalled: Deferred.Deferred<void>;
  readonly startScheduled: Deferred.Deferred<void>;
  readonly serviceEnv: Effect.Effect<Readonly<Record<string, string>>>;
  readonly seedServiceEnv: (entries: Readonly<Record<string, string>>) => Effect.Effect<void>;
}

const configLayer = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return ServerConfig.ServerConfig.of({ ...config, ...overrides });
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "boot-service-control-" })),
    Layer.provide(NodeServices.layer),
  );

const withControl = <A, E>(scenario: Scenario, body: (harness: Harness) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const calls: Array<Call> = [];
    const exits = yield* Ref.make(0);
    const installCalled = yield* Deferred.make<void>();
    const startScheduled = yield* Deferred.make<void>();
    const underService = scenario.underService ?? false;
    let service = scenario.service;
    const bootService = BootService.BootService.of({
      status:
        scenario.statusFails === true
          ? Effect.fail(new BootService.BootServiceCommandError({ step: "reading the service" }))
          : (scenario.beforeStatus ?? Effect.void).pipe(
              Effect.andThen(Effect.sync(() => ({ ...notInstalled, ...service }))),
            ),
      install: (options) =>
        Effect.sync(() => calls.push({ op: "install", options })).pipe(
          Effect.andThen(Deferred.succeed(installCalled, undefined)),
          Effect.andThen(scenario.install ?? Effect.void),
          Effect.as({
            program: ["/home/someone/.t3/runtime/t3"],
            baseDir: "/home/someone/.t3",
            logPath: LOG_PATH,
            unitPath: notInstalled.unitPath,
          }),
        ),
      startAfterExit: (pid) =>
        Effect.sync(() => calls.push({ op: "startAfterExit", pid })).pipe(
          Effect.andThen(Deferred.succeed(startScheduled, undefined)),
          Effect.andThen(scenario.startAfterExit ?? Effect.void),
        ),
      setStartAtBoot: (enabled) =>
        Effect.sync(() => {
          calls.push({ op: "setStartAtBoot", enabled });
          service = scenario.serviceAfterSwitch?.(enabled) ?? service;
        }),
      lingerCommand: Effect.succeed(scenario.lingerCommand ?? null),
      runningInsideService: underService,
      restart: Effect.die("unexpected restart"),
      withStopped: (operation) => operation,
      uninstall: Effect.die("unexpected uninstall"),
    });
    const launcher = ServiceLauncherClient.ServiceLauncherClient.of({
      managed: underService,
      protocol: undefined,
      requestUpdate: () => Effect.die("unexpected requestUpdate"),
      prepareTrial: () => Effect.undefined,
    });
    const layer = BootServiceControl.layer.pipe(
      Layer.provide(Layer.succeed(BootService.BootService, bootService)),
      Layer.provide(Layer.succeed(ServiceLauncherClient.ServiceLauncherClient, launcher)),
      Layer.provide(Layer.succeed(HostProcess.Platform, scenario.platform ?? "linux")),
      Layer.provide(
        Layer.succeed(
          BootServiceControl.ServerExit,
          Ref.update(exits, (count) => count + 1),
        ),
      ),
      Layer.provideMerge(configLayer(scenario.config ?? {})),
      Layer.provideMerge(NodeServices.layer),
    );
    return yield* Effect.gen(function* () {
      const control = yield* BootServiceControl.BootServiceControl;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      return yield* body({
        control,
        calls,
        exits: Ref.get(exits),
        installCalled,
        startScheduled,
        serviceEnv: CliService.readServiceEnv(baseDir).pipe(
          Effect.map(({ entries }) => entries),
          Effect.provide(files),
          Effect.orDie,
        ),
        seedServiceEnv: (entries) =>
          CliService.writeServiceEnv(baseDir, entries).pipe(Effect.provide(files), Effect.orDie),
      });
    }).pipe(Effect.provide(layer));
  });

const unavailableHosts = [
  {
    name: "the desktop app launched it",
    scenario: { config: { mode: "desktop", desktopBootstrapToken: "bootstrap" } },
    reason: "desktop-app-hosted",
  },
  {
    name: "it is a dev server",
    scenario: { config: { devUrl: new URL("http://localhost:5733") } },
    reason: "dev-server",
  },
  { name: "it runs on Windows", scenario: { platform: "win32" }, reason: "unsupported-platform" },
  {
    name: "the desktop app launched a dev server on Windows",
    scenario: {
      platform: "win32",
      config: {
        mode: "desktop",
        desktopBootstrapToken: "bootstrap",
        devUrl: new URL("http://localhost:5733"),
      },
    },
    reason: "desktop-app-hosted",
  },
  {
    name: "it is a dev server on Windows",
    scenario: { platform: "win32", config: { devUrl: new URL("http://localhost:5733") } },
    reason: "dev-server",
  },
  {
    name: "it runs on Windows without a service manager",
    scenario: { platform: "win32", service: { supported: false } },
    reason: "unsupported-platform",
  },
] as const satisfies ReadonlyArray<{
  readonly name: string;
  readonly scenario: Scenario;
  readonly reason: string;
}>;

it.effect.each(unavailableHosts)(
  "offers no switch and runs no service command when $name",
  (host) =>
    withControl(host.scenario, ({ control, calls }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* control.status, {
          _tag: "unavailable",
          reason: host.reason,
        });
        for (const enabled of [true, false]) {
          const refused = yield* Effect.flip(control.setEnabled({ enabled }));
          assert.strictEqual(refused._tag, "BootServiceControlError");
          assert.strictEqual(refused.reason, host.reason);
        }
        assert.deepStrictEqual(calls, []);
      }),
    ),
);

it.effect("a desktop-mode server started by hand, without the app's token, can turn it on", () =>
  withControl({ config: { mode: "desktop", desktopBootstrapToken: undefined } }, ({ control }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* control.status, {
        _tag: "off",
        startsAt: "boot",
        turnOnRestartsServer: true,
      });
    }),
  ),
);

it.effect("a machine without a service manager refuses to turn on", () =>
  withControl({ service: { supported: false } }, ({ control, calls }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* control.status, {
        _tag: "unavailable",
        reason: "no-service-manager",
      });
      const refused = yield* Effect.flip(control.setEnabled({ enabled: true }));
      assert.strictEqual(refused.reason, "no-service-manager");
      assert.deepStrictEqual(calls, []);
    }),
  ),
);

it.effect("reports off, starting at boot on Linux and at login on macOS", () =>
  Effect.gen(function* () {
    for (const [platform, startsAt] of [
      ["linux", "boot"],
      ["darwin", "login"],
    ] as const) {
      yield* withControl({ platform }, ({ control }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* control.status, {
            _tag: "off",
            startsAt,
            turnOnRestartsServer: true,
          });
        }),
      );
    }
  }),
);

it.effect(
  "turning on from a foreground server installs without starting, schedules the service, then stops after 500 ms",
  () =>
    withControl({}, ({ control, calls, exits, startScheduled }) =>
      Effect.gen(function* () {
        const reply = yield* control.setEnabled({ enabled: true });
        assert.deepStrictEqual(reply, { _tag: "installing", startsAt: "boot" });
        yield* Deferred.await(startScheduled);
        assert.deepStrictEqual(calls, [
          { op: "install", options: { start: false, enable: true, allowWithoutLinger: true } },
          { op: "startAfterExit", pid: process.pid },
        ]);
        assert.deepStrictEqual(yield* control.status, { _tag: "installing", startsAt: "boot" });
        yield* TestClock.adjust(499);
        assert.strictEqual(yield* exits, 0, "the reply must go out before the server stops");
        yield* TestClock.adjust(1);
        assert.strictEqual(yield* exits, 1);
        yield* TestClock.adjust(10_000);
        assert.strictEqual(yield* exits, 1);
      }),
    ),
);

it.effect("a unit that is already installed and current is handed over without reinstalling", () =>
  withControl(
    { service: { ...installedAndEnabled, problems: [] } },
    ({ control, calls, exits, startScheduled }) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* control.setEnabled({ enabled: true }))._tag, "installing");
        yield* Deferred.await(startScheduled);
        assert.deepStrictEqual(calls, [{ op: "startAfterExit", pid: process.pid }]);
        yield* TestClock.adjust(500);
        assert.strictEqual(yield* exits, 1);
      }),
  ),
);

it.effect("an installed but outdated unit is installed again before the hand-over", () =>
  withControl(
    { service: { ...installedAndEnabled, current: false, problems: [] } },
    ({ control, calls, startScheduled }) =>
      Effect.gen(function* () {
        yield* control.setEnabled({ enabled: true });
        yield* Deferred.await(startScheduled);
        assert.deepStrictEqual(
          calls.map((call) => call.op),
          ["install", "startAfterExit"],
        );
      }),
  ),
);

const servedAddresses = [
  {
    name: "listens on this machine only",
    config: { port: ServerConfig.DEFAULT_PORT },
    serviceEnv: { T3CODE_LAN: "false" },
  },
  {
    name: "listens on this machine only at 127.0.0.1",
    config: { host: "127.0.0.1", port: ServerConfig.DEFAULT_PORT },
    serviceEnv: { T3CODE_LAN: "false" },
  },
  {
    name: "listens on the local network on a custom port",
    config: { host: "0.0.0.0", privateNetworkOnly: true, port: 4123 },
    serviceEnv: { T3CODE_LAN: "true", T3CODE_PORT: "4123" },
  },
  {
    name: "listens on a chosen host and port",
    config: { host: "100.101.102.103", port: 4123 },
    serviceEnv: { T3CODE_HOST: "100.101.102.103", T3CODE_PORT: "4123" },
  },
] as const satisfies ReadonlyArray<{
  readonly name: string;
  readonly config: Partial<ServerConfig.ServerConfig["Service"]>;
  readonly serviceEnv: Readonly<Record<string, string>>;
}>;

it.effect.each(servedAddresses)(
  "the service takes over where a server that $name was listening",
  ({ config, serviceEnv: expected }) =>
    withControl({ config }, ({ control, calls, serviceEnv, startScheduled }) =>
      Effect.gen(function* () {
        yield* control.setEnabled({ enabled: true });
        yield* Deferred.await(startScheduled);
        assert.deepStrictEqual(yield* serviceEnv, expected);
        assert.deepStrictEqual(
          calls.map((call) => call.op),
          ["install", "startAfterExit"],
        );
      }),
    ),
);

it.effect("a network address already set for the service is kept on hand-over", () =>
  withControl(
    { config: { host: "0.0.0.0", privateNetworkOnly: true, port: 4123 } },
    ({ control, serviceEnv, seedServiceEnv, startScheduled }) =>
      Effect.gen(function* () {
        const configured = { T3CODE_HOST: "127.0.0.1", T3CODE_PORT: "5000" };
        yield* seedServiceEnv(configured);
        yield* control.setEnabled({ enabled: true });
        yield* Deferred.await(startScheduled);
        assert.deepStrictEqual(yield* serviceEnv, configured);
      }),
  ),
);

const brokenHandOvers = [
  { name: "the install dies", step: "install", broken: Effect.die(new Error("boom")) },
  { name: "the install is interrupted", step: "install", broken: Effect.interrupt },
  { name: "scheduling the start dies", step: "startAfterExit", broken: Effect.die("boom") },
  {
    name: "scheduling the start fails",
    step: "startAfterExit",
    broken: Effect.fail(
      new BootService.BootServiceCommandError({ step: "scheduling the start", exitCode: 1 }),
    ),
  },
] as const;

it.effect.each(brokenHandOvers)(
  "when $name, this server keeps running and the switch can be tried again",
  ({ step, broken }) =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const retried = yield* Deferred.make<void>();
      const brokenOnce = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
        Effect.flatMap((attempt) =>
          attempt === 0 ? broken : Deferred.succeed(retried, undefined),
        ),
      );
      yield* withControl({ [step]: brokenOnce }, ({ control, exits, installCalled }) =>
        Effect.gen(function* () {
          yield* control.setEnabled({ enabled: true });
          yield* Deferred.await(installCalled);
          yield* TestClock.adjust(500);
          const status = yield* control.status;
          assert.strictEqual(status._tag, "failed");
          if (status._tag !== "failed") return;
          assert.strictEqual(status.reason, "command-failed");
          assert.isTrue(status.turnOnRestartsServer);
          assert.include(status.detail ?? "", LOG_PATH);
          assert.notInclude(status.detail ?? "", "\n");
          assert.strictEqual(yield* exits, 0);
          assert.strictEqual((yield* control.setEnabled({ enabled: true }))._tag, "installing");
          yield* Deferred.await(retried);
          yield* TestClock.adjust(500);
          assert.strictEqual(yield* exits, 1);
        }),
      );
    }),
);

it.effect("two turn-ons that arrive together start one install and the other is busy", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    yield* withControl(
      { beforeStatus: Deferred.await(release) },
      ({ control, calls, startScheduled }) =>
        Effect.gen(function* () {
          const turnOn = control
            .setEnabled({ enabled: true })
            .pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
          const first = yield* turnOn;
          const second = yield* turnOn;
          yield* Deferred.succeed(release, undefined);
          const replies = [yield* Fiber.join(first), yield* Fiber.join(second)];
          assert.deepStrictEqual(
            replies.map((reply) =>
              reply._tag === "Success" ? reply.success._tag : reply.failure.reason,
            ),
            ["installing", "busy"],
          );
          yield* Deferred.await(startScheduled);
          assert.deepStrictEqual(
            calls.map((call) => call.op),
            ["install", "startAfterExit"],
          );
        }),
    );
  }),
);

it.effect("turning off after a failed turn-on clears the failure", () =>
  withControl(
    {
      install: Effect.fail(new BootService.BootServiceCommandError({ step: "enabling" })),
    },
    ({ control, installCalled }) =>
      Effect.gen(function* () {
        yield* control.setEnabled({ enabled: true });
        yield* Deferred.await(installCalled);
        yield* TestClock.adjust(500);
        assert.strictEqual((yield* control.status)._tag, "failed");
        assert.strictEqual((yield* control.setEnabled({ enabled: false }))._tag, "off");
        assert.strictEqual((yield* control.status)._tag, "off");
      }),
  ),
);

const installFailures = [
  {
    error: new BootService.BootServicePrerequisiteError({ problem: "user-manager-unavailable" }),
    reason: "user-manager-unavailable",
  },
  {
    error: new BootService.BootServiceCommandError({
      step: "downloading the t3 release archive",
      cause: new PinnedRuntimeInstallError({ step: "downloading the t3 release archive" }),
    }),
    reason: "runtime-download-failed",
  },
  {
    error: new BootService.BootServiceCommandError({ step: "enabling the service", exitCode: 1 }),
    reason: "command-failed",
  },
  {
    error: new BootService.BootServiceOtherBaseDirError({
      installedBaseDir: "/srv/other",
      baseDir: "/home/someone/.t3",
    }),
    reason: "other-home-installed",
  },
  { error: new BootService.BootServiceUpdatePendingError({}), reason: "update-pending" },
] as const;

it.effect.each(installFailures)(
  "a failed install keeps this server running and reports $reason",
  ({ error, reason }) =>
    withControl({ install: Effect.fail(error) }, ({ control, calls, exits, installCalled }) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* control.setEnabled({ enabled: true }))._tag, "installing");
        yield* Deferred.await(installCalled);
        yield* TestClock.adjust(500);
        const status = yield* control.status;
        assert.strictEqual(status._tag, "failed");
        if (status._tag !== "failed") return;
        assert.strictEqual(status.reason, reason);
        assert.isTrue(status.turnOnRestartsServer);
        assert.include(status.detail ?? "", LOG_PATH);
        assert.notInclude(status.detail ?? "", "\n");
        assert.strictEqual(yield* exits, 0);
        assert.deepStrictEqual(
          calls.map((call) => call.op),
          ["install"],
        );
      }),
    ),
);

it.effect("turning on again after a failure retries the install", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const install = Ref.getAndUpdate(attempts, (count) => count + 1).pipe(
      Effect.flatMap((attempt) =>
        attempt === 0
          ? Effect.fail(new BootService.BootServiceCommandError({ step: "enabling the service" }))
          : Effect.void,
      ),
    );
    yield* withControl({ install }, ({ control, exits, installCalled, startScheduled }) =>
      Effect.gen(function* () {
        yield* control.setEnabled({ enabled: true });
        yield* Deferred.await(installCalled);
        yield* TestClock.adjust(500);
        assert.strictEqual((yield* control.status)._tag, "failed");
        assert.strictEqual(yield* exits, 0);
        assert.deepStrictEqual(yield* control.setEnabled({ enabled: true }), {
          _tag: "installing",
          startsAt: "boot",
        });
        yield* Deferred.await(startScheduled);
        yield* TestClock.adjust(500);
        assert.strictEqual(yield* exits, 1);
      }),
    );
  }),
);

it.effect("under the service, the switch only changes start at boot and never stops it", () =>
  withControl({ underService: true, service: installedAndEnabled }, ({ control, calls, exits }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* control.setEnabled({ enabled: true }), {
        _tag: "on",
        startsAt: "boot",
        version: "9.8.7",
      });
      yield* control.setEnabled({ enabled: false });
      yield* TestClock.adjust(10_000);
      assert.deepStrictEqual(calls, [
        { op: "setStartAtBoot", enabled: true },
        { op: "setStartAtBoot", enabled: false },
      ]);
      assert.strictEqual(yield* exits, 0);
    }),
  ),
);

it.effect("under the service, each reply reports the status after the change", () =>
  withControl(
    {
      underService: true,
      service: { ...installedAndEnabled, current: false, problems: ["service-disabled"] },
      serviceAfterSwitch: (enabled) => ({
        ...installedAndEnabled,
        problems: enabled ? [] : ["service-disabled"],
      }),
    },
    ({ control }) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* control.setEnabled({ enabled: true }))._tag, "on");
        assert.deepStrictEqual(yield* control.setEnabled({ enabled: false }), {
          _tag: "off",
          startsAt: "boot",
          turnOnRestartsServer: false,
        });
      }),
  ),
);

it.effect("a unit serving another RuCode home reports other-home-installed", () =>
  withControl(
    { service: { ...installedAndEnabled, current: false, otherBaseDir: "/srv/other" } },
    ({ control }) =>
      Effect.gen(function* () {
        const status = yield* control.status;
        assert.strictEqual(status._tag, "failed");
        if (status._tag !== "failed") return;
        assert.strictEqual(status.reason, "other-home-installed");
        assert.isTrue(status.turnOnRestartsServer);
      }),
  ),
);

it.effect("under the service, an unreachable user manager is reported ahead of lingering", () =>
  withControl(
    {
      underService: true,
      service: {
        ...installedAndEnabled,
        current: false,
        problems: ["user-manager-unavailable", "linger-unavailable"],
      },
      lingerCommand: "sudo loginctl enable-linger someone",
    },
    ({ control }) =>
      Effect.gen(function* () {
        const status = yield* control.status;
        assert.strictEqual(status._tag, "failed");
        if (status._tag !== "failed") return;
        assert.strictEqual(status.reason, "user-manager-unavailable");
        assert.isFalse(status.turnOnRestartsServer);
      }),
  ),
);

it.effect("under the service, a disabled unit is off and turning it on needs no restart", () =>
  withControl(
    { underService: true, service: { ...installedAndEnabled, problems: ["service-disabled"] } },
    ({ control }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* control.status, {
          _tag: "off",
          startsAt: "boot",
          turnOnRestartsServer: false,
        });
      }),
  ),
);

it.effect("turning off from a foreground server disables an installed unit without stopping", () =>
  Effect.gen(function* () {
    yield* withControl(
      { service: { ...installedAndEnabled, problems: ["service-disabled"] } },
      ({ control, calls, exits }) =>
        Effect.gen(function* () {
          yield* control.setEnabled({ enabled: false });
          yield* TestClock.adjust(500);
          assert.deepStrictEqual(calls, [{ op: "setStartAtBoot", enabled: false }]);
          assert.strictEqual(yield* exits, 0);
        }),
    );
    yield* withControl({}, ({ control, calls }) =>
      Effect.gen(function* () {
        assert.strictEqual((yield* control.setEnabled({ enabled: false }))._tag, "off");
        assert.deepStrictEqual(calls, []);
      }),
    );
  }),
);

it.effect("an enabled unit with this server outside it reports another-server-running", () =>
  withControl({ service: installedAndEnabled }, ({ control }) =>
    Effect.gen(function* () {
      const status = yield* control.status;
      assert.strictEqual(status._tag, "failed");
      if (status._tag !== "failed") return;
      assert.strictEqual(status.reason, "another-server-running");
      assert.isTrue(status.turnOnRestartsServer);
      assert.include(status.detail ?? "", LOG_PATH);
    }),
  ),
);

it.effect("lingering off under the service reports needs-lingering with the exact command", () =>
  Effect.gen(function* () {
    for (const problem of ["linger-disabled", "linger-unavailable"] as const) {
      yield* withControl(
        {
          underService: true,
          service: { ...installedAndEnabled, problems: [problem] },
          lingerCommand: "sudo loginctl enable-linger someone",
        },
        ({ control }) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* control.status, {
              _tag: "needs-lingering",
              startsAt: "boot",
              lingerCommand: "sudo loginctl enable-linger someone",
            } satisfies BootServiceStatus);
          }),
      );
    }
  }),
);

it.effect("a status read that fails reports command-failed instead of failing", () =>
  withControl({ statusFails: true }, ({ control }) =>
    Effect.gen(function* () {
      const status = yield* control.status;
      assert.strictEqual(status._tag, "failed");
      if (status._tag !== "failed") return;
      assert.strictEqual(status.reason, "command-failed");
    }),
  ),
);

it.effect("while a turn-on runs, every read says installing and a second turn-on is busy", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    yield* withControl({ install: Deferred.await(release) }, ({ control, calls, installCalled }) =>
      Effect.gen(function* () {
        yield* control.setEnabled({ enabled: true });
        yield* Deferred.await(installCalled);
        for (const enabled of [true, false]) {
          const refused = yield* Effect.flip(control.setEnabled({ enabled }));
          assert.strictEqual(refused.reason, "busy");
        }
        assert.deepStrictEqual(yield* control.status, { _tag: "installing", startsAt: "boot" });
        assert.deepStrictEqual(
          calls.map((call) => call.op),
          ["install"],
        );
      }),
    );
  }),
);

it("only a client with the maintain scope may flip the switch, while any reader may see it", () => {
  assert.strictEqual(
    requiredScopeForRpcMethod(WS_METHODS.bootServiceSetEnabled),
    AuthEnvironmentMaintainScope,
  );
  assert.strictEqual(
    requiredScopeForRpcMethod(WS_METHODS.bootServiceGetStatus),
    AuthOrchestrationReadScope,
  );
});
