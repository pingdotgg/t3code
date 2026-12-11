import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ORCHESTRATION_PROTOCOL_VERSION, SLACK_DEFAULT_COMMAND } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
<<<<<<< HEAD
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
||||||| 163c174803
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
=======
>>>>>>> 48308f146c

import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
<<<<<<< HEAD
import { ServerSettingsService, layerTest as layerTestSettings } from "../serverSettings.ts";
||||||| 163c174803
=======
import * as ServerSettings from "../serverSettings.ts";
>>>>>>> 48308f146c
import * as ServerEnvironment from "./ServerEnvironment.ts";

const layerServerEnvironment = (baseDir: string) =>
  ServerEnvironment.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );

const layerEmptySecretStore = Layer.succeed(
  ServerSecretStore.ServerSecretStore,
  ServerSecretStore.ServerSecretStore.of({
    get: () => Effect.succeedNone,
    set: () => Effect.void,
    create: () => Effect.void,
    getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
    remove: () => Effect.void,
  }),
);

const makeServerConfig = Effect.fn(function* (baseDir: string) {
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);

  return {
    ...derivedPaths,
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 200,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    cwd: process.cwd(),
    baseDir,
    mode: "web",
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    port: 0,
    host: undefined,
    desktopBootstrapToken: undefined,
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: false,
    startupPresentation: "browser",
  } satisfies ServerConfig.ServerConfig["Service"];
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ServerEnvironmentLive", (it) => {
  it.effect("publishes proven install ownership only for manually updated servers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const platform = yield* HostProcess.Platform;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const prefix = `${baseDir}/node`;
      const entry = `${prefix}/lib/node_modules/t3/dist/bin.mjs`;
      yield* fs.makeDirectory(`${prefix}/lib/node_modules/t3/dist`, { recursive: true });
      yield* fs.makeDirectory(`${prefix}/bin`, { recursive: true });
      yield* fs.writeFileString(entry, "");
      yield* fs.writeFileString(
        `${prefix}/lib/node_modules/t3/package.json`,
        '{"name":"t3","version":"0.0.45","bin":{"t3":"./dist/bin.mjs"}}',
      );
      yield* fs.symlink(entry, `${prefix}/bin/t3`);
      const config = yield* makeServerConfig(baseDir);
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      for (const mode of ["web", "desktop"] as const) {
        const descriptor = yield* Effect.gen(function* () {
          const environment = yield* ServerEnvironment.ServerEnvironment;
          return yield* environment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(ServerConfig.layer({ ...config, mode })),
            ),
          ),
          Effect.provideService(HostProcess.Arguments, ["node", entry]),
          Effect.provideService(HostProcess.IsExecutable, false),
          Effect.provideService(HostProcess.Environment, {}),
        );
        expect(descriptor.capabilities.serverInstallation).toEqual(
          mode === "web" && platform !== "win32" ? { kind: "npm-global", prefix } : undefined,
        );
        expect(descriptor.capabilities.serverSelfUpdate).toBe(
          mode === "web" ? undefined : "desktop-managed",
        );
        expect(descriptor.capabilities).toMatchObject({
          settledWorktreeCleanup: true,
          storageCleanupRun: true,
          projectWorktreeCleanup: true,
          worktreesDirectory: true,
          threadAutoSettlementScope: true,
        });
      }
    }),
  );
  it.effect.each([
    { desktopAppUpdate: false, advertised: undefined },
    { desktopAppUpdate: true, advertised: true },
  ])(
    "advertises desktop app updates only when the desktop can install them ($desktopAppUpdate)",
    ({ desktopAppUpdate, advertised }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* makeServerConfig(baseDir);
        yield* fs.makeDirectory(config.stateDir, { recursive: true });
        const descriptor = yield* Effect.gen(function* () {
          const environment = yield* ServerEnvironment.ServerEnvironment;
          return yield* environment.getDescriptor;
        }).pipe(
          Effect.provide(
            ServerEnvironment.layer.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                ServerConfig.layer({
                  ...config,
                  mode: "desktop",
                  desktopTelemetryControlFd: 5,
                  desktopAppUpdate,
                }),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Environment, {}),
        );
        const capabilities = descriptor.capabilities;
        expect({
          serverSelfUpdate: capabilities.serverSelfUpdate,
          desktopAppUpdate: capabilities.desktopAppUpdate,
          desktopAppChannelSwitch: capabilities.desktopAppChannelSwitch,
          serverSelfUpdateProgress: capabilities.serverSelfUpdateProgress,
        }).toEqual({
          serverSelfUpdate: "desktop-managed",
          desktopAppUpdate: advertised,
          desktopAppChannelSwitch: advertised,
          serverSelfUpdateProgress: advertised,
        });
      }),
  );
  it.effect.each([
    { platform: "darwin", architecture: "arm64", supported: true },
    { platform: "linux", architecture: "x64", libc: "musl", supported: false },
    { platform: "win32", architecture: "arm64", supported: false },
  ] as const)("advertises voice transcription on $platform-$architecture: $supported", (host) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-speech-test-",
      });
      const descriptor = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(
        Effect.provide(layerServerEnvironment(baseDir)),
        Effect.provideService(HostProcess.Platform, host.platform),
        Effect.provideService(HostProcess.Architecture, host.architecture),
        Effect.provideService(HostProcess.LinuxLibc, "libc" in host ? host.libc : "gnu"),
      );
      expect(descriptor.capabilities.voiceTranscription).toBe(host.supported);
    }),
  );
  it.effect.each([
    { name: "missing", content: undefined },
    { name: "empty", content: "" },
  ])("concurrent initializers recover a $name environment id file", ({ content }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const random = yield* SecureRandom.SecureRandom;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-concurrent-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      yield* fileSystem.makeDirectory(serverConfig.stateDir, { recursive: true });
      if (content !== undefined) {
        yield* fileSystem.writeFileString(serverConfig.environmentIdPath, content);
      }
      const bothGenerated = yield* Deferred.make<void>();
      const bothReadEmpty = yield* Deferred.make<void>();
      const firstInitialized = yield* Deferred.make<void>();
      let remaining = 2;
      let emptyReads = 0;
      const readIdentity = Effect.gen(function* () {
        const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
        return yield* identity.getEnvironmentId;
      }).pipe(
        Effect.tap(() => Deferred.succeed(firstInitialized, undefined)),
        Effect.provide(Layer.fresh(ServerEnvironment.layerIdentity)),
        Effect.provideService(ServerConfig.ServerConfig, serverConfig),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (path) =>
            fileSystem.readFileString(path).pipe(
              Effect.tap(
                Effect.fn(function* (value) {
                  if (path !== serverConfig.environmentIdPath || remaining > 0 || value.trim()) {
                    return;
                  }
                  if (++emptyReads === 2) {
                    yield* Deferred.succeed(bothReadEmpty, undefined);
                    yield* Deferred.await(firstInitialized);
                  } else {
                    yield* Deferred.await(bothReadEmpty);
                  }
                }),
              ),
            ),
        }),
        Effect.provideService(SecureRandom.SecureRandom, {
          ...random,
          uuidV4: (() =>
            Effect.gen(function* () {
              const id = yield* random.uuidV4();
              if (--remaining === 0) {
                yield* Deferred.succeed(bothGenerated, undefined);
              }
              yield* Deferred.await(bothGenerated);
              return id;
            })) as SecureRandom.SecureRandom["Service"]["uuidV4"],
        }),
      );

      const [first, second] = yield* Effect.all([readIdentity, readIdentity], {
        concurrency: "unbounded",
      });
      const persisted = yield* fileSystem.readFileString(serverConfig.environmentIdPath);

      expect(first).toBe(second);
      expect(persisted.trim()).toBe(first);
    }),
  );

  it.effect("persists the environment id across service restarts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-test-",
      });

      const first = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(Effect.provide(layerServerEnvironment(baseDir)));
      const second = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(Effect.provide(layerServerEnvironment(baseDir)));

      expect(first.environmentId).toBe(second.environmentId);
      expect(first.orchestrationProtocolVersion).toBe(ORCHESTRATION_PROTOCOL_VERSION);
      expect(second.capabilities.repositoryIdentity).toBe(true);
      expect(second.capabilities.connectionProbe).toBe(true);
      expect(second.capabilities.attachmentUploads).toBe(true);
      expect(second.capabilities.fileAttachments).toEqual({ maxUploadBytes: 50 * 1024 * 1024 });
      expect(second.capabilities.pullRequests).toBe(true);
      expect(second.capabilities.requiredWorktreeBootstrap).toBe(true);
      expect(second.capabilities.usagePriceOverrides).toBe(true);
      expect(second.capabilities.threadActiveReorder).toBe(true);
      expect(second.capabilities.threadTitleRegeneration).toBe(true);
      expect(second.capabilities.threadPullRequests).toBe(true);
      expect(second.capabilities.threadPullRequestLinking).toBe(true);
      expect(second.capabilities.serverResolvedCommandContext).toBe(true);
      expect(second.capabilities.projectProviderInstanceOverrides).toBe(true);
      expect(second.capabilities.wsAckWindow).toBe(4);
      expect(second.capabilities.agentActivityPublishing).toBe(false);
    }),
  );

  it.effect("names itself from settings and falls back to the machine name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-name-test-",
      });
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const machineName = (yield* serverEnvironment.getDescriptor).label;

        yield* settings.updateSettings({ environmentName: "Big Box" });
        expect((yield* serverEnvironment.getDescriptor).label).toBe("Big Box");

        yield* settings.updateSettings({ environmentName: "" });
        expect((yield* serverEnvironment.getDescriptor).label).toBe(machineName);
      }).pipe(
        Effect.provide(
          ServerEnvironment.layer.pipe(
            Layer.provideMerge(ServerSettings.layerTest()),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
      );
    }),
  );

  it.effect("reports agent activity publishing from the current secret state", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-publish-test-",
      });
      const layerTest = Layer.mergeAll(
        ServerEnvironment.layer.pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerSettings.layerTest()),
        ),
        ServerSecretStore.layer,
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)));

      yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const encode = (value: string) => new TextEncoder().encode(value);

        const unlinked = yield* serverEnvironment.getDescriptor;
        expect(unlinked.capabilities.agentActivityPublishing).toBe(false);

        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("true"));
        const withoutLink = yield* serverEnvironment.getDescriptor;
        expect(withoutLink.capabilities.agentActivityPublishing).toBe(false);

        yield* secrets.set(RELAY_URL_SECRET, encode(""));
        yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential"));
        const emptyUrl = yield* serverEnvironment.getDescriptor;
        expect(emptyUrl.capabilities.agentActivityPublishing).toBe(false);

        yield* secrets.set(RELAY_URL_SECRET, encode("https://relay.example"));
        const linked = yield* serverEnvironment.getDescriptor;
        expect(linked.capabilities.agentActivityPublishing).toBe(true);

        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("false"));
        const disabled = yield* serverEnvironment.getDescriptor;
        expect(disabled.capabilities.agentActivityPublishing).toBe(false);
      }).pipe(Effect.provide(layerTest));
    }),
  );
<<<<<<< HEAD

  // The descriptor is the clients' liveness probe; a stalled secrets read must not hang it.
  it.effect("answers the descriptor while secret file reads are stalled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-stalled-secrets-test-",
      });
      let stalled = false;
      let stalledReads = 0;
      const layerStallableSecretStore = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.map(ServerSecretStore.ServerSecretStore, (secrets) =>
          ServerSecretStore.ServerSecretStore.of({
            ...secrets,
            get: (name) =>
              stalled
                ? Effect.sync(() => {
                    stalledReads++;
                  }).pipe(Effect.andThen(Effect.never))
                : secrets.get(name),
          }),
        ),
      ).pipe(Layer.provide(ServerSecretStore.layer));

      const descriptor = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        yield* serverEnvironment.getDescriptor;
        stalled = true;
        const probe = Effect.gen(function* () {
          const pending = yield* serverEnvironment.getDescriptor.pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("10 seconds");
          return yield* Fiber.join(pending);
        });
        yield* probe;
        return yield* probe;
      }).pipe(
        Effect.provide(
          ServerEnvironment.layer.pipe(
            Layer.provide(layerStallableSecretStore),
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
      );

      expect(Option.isSome(descriptor)).toBe(true);
      // Both probes wait on the one stalled read instead of each starting another.
      expect(stalledReads).toBe(1);
    }),
  );

  const writeExecutable = Effect.fn(function* (directory: string, name: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const file = path.join(directory, platform === "win32" ? `${name}.cmd` : name);
    yield* fileSystem.writeFileString(file, "");
    yield* fileSystem.chmod(file, 0o755);
    return file;
  });

  it.effect.each([
    { onPath: true, expected: true },
    { onPath: false, expected: false },
  ])(
    "reports slackGateway $expected when the default command on PATH is $onPath",
    ({ onPath, expected }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const binDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-server-environment-slack-bin-",
        });
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-server-environment-slack-",
        });
        if (onPath) yield* writeExecutable(binDir, SLACK_DEFAULT_COMMAND);
        const descriptor = yield* Effect.gen(function* () {
          const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
          return yield* serverEnvironment.getDescriptor;
        }).pipe(
          Effect.provide(layerServerEnvironment(baseDir)),
          Effect.provideService(HostProcess.Environment, { PATH: binDir }),
        );
        expect(descriptor.capabilities.slackGateway).toBe(expected);
      }),
  );

  it.effect("picks up a changed Slack command once the cached answer expires", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const binDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-slack-bin-",
      });
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-slack-",
      });
      const nextGateway = yield* writeExecutable(binDir, "next-gateway");
      const probedNext = yield* Deferred.make<void>();
      const watchedFileSystem = {
        ...fileSystem,
        stat: (path: string) =>
          fileSystem
            .stat(path)
            .pipe(
              Effect.tap(() =>
                path === nextGateway ? Deferred.succeed(probedNext, undefined) : Effect.void,
              ),
            ),
      } satisfies FileSystem.FileSystem;

      yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const settings = yield* ServerSettingsService;
        const slackGateway = serverEnvironment.getDescriptor.pipe(
          Effect.map((descriptor) => descriptor.capabilities.slackGateway),
        );

        yield* settings.updateSettings({ slack: { command: "first-gateway" } });
        expect(yield* slackGateway).toBe(false);

        yield* settings.updateSettings({ slack: { command: "next-gateway" } });
        expect(yield* slackGateway).toBe(false);

        yield* TestClock.adjust("1 minute");
        expect(yield* slackGateway).toBe(false);
        yield* Deferred.await(probedNext);
        expect(yield* slackGateway).toBe(true);
      }).pipe(
        Effect.provide(Layer.merge(layerServerEnvironment(baseDir), layerTestSettings())),
        Effect.provideService(FileSystem.FileSystem, watchedFileSystem),
        Effect.provideService(HostProcess.Environment, { PATH: binDir }),
      );
    }),
  );

  it.effect(
    "answers the descriptor without the Slack gateway when the first PATH check stalls",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const binDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-server-environment-slack-bin-",
        });
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-server-environment-slack-",
        });
        const gateway = yield* writeExecutable(binDir, SLACK_DEFAULT_COMMAND);
        const probeStarted = yield* Deferred.make<void>();
        const stalledFileSystem = {
          ...fileSystem,
          stat: (path: string) =>
            path === gateway
              ? Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never))
              : fileSystem.stat(path),
        } satisfies FileSystem.FileSystem;

        const descriptor = yield* Effect.gen(function* () {
          const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
          const pending = yield* serverEnvironment.getDescriptor.pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.forkChild,
          );
          yield* Deferred.await(probeStarted);
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(pending);
        }).pipe(
          Effect.provide(layerServerEnvironment(baseDir)),
          Effect.provideService(FileSystem.FileSystem, stalledFileSystem),
          Effect.provideService(HostProcess.Environment, { PATH: binDir }),
        );

        expect(Option.map(descriptor, (value) => value.capabilities.slackGateway)).toEqual(
          Option.some(false),
        );
      }),
  );
||||||| 163c174803

  // The descriptor is the clients' liveness probe; a stalled secrets read must not hang it.
  it.effect("answers the descriptor while secret file reads are stalled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-server-environment-stalled-secrets-test-",
      });
      let stalled = false;
      let stalledReads = 0;
      const layerStallableSecretStore = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.map(ServerSecretStore.ServerSecretStore, (secrets) =>
          ServerSecretStore.ServerSecretStore.of({
            ...secrets,
            get: (name) =>
              stalled
                ? Effect.sync(() => {
                    stalledReads++;
                  }).pipe(Effect.andThen(Effect.never))
                : secrets.get(name),
          }),
        ),
      ).pipe(Layer.provide(ServerSecretStore.layer));

      const descriptor = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        yield* serverEnvironment.getDescriptor;
        stalled = true;
        const probe = Effect.gen(function* () {
          const pending = yield* serverEnvironment.getDescriptor.pipe(
            Effect.timeoutOption("10 seconds"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("10 seconds");
          return yield* Fiber.join(pending);
        });
        yield* probe;
        return yield* probe;
      }).pipe(
        Effect.provide(
          ServerEnvironment.layer.pipe(
            Layer.provide(layerStallableSecretStore),
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
      );

      expect(Option.isSome(descriptor)).toBe(true);
      // Both probes wait on the one stalled read instead of each starting another.
      expect(stalledReads).toBe(1);
    }),
  );
=======
>>>>>>> 48308f146c
});
