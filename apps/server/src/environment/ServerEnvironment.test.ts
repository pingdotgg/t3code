import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t2code/contracts/environment";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { DEFAULT_SIGNAL_EXPORT } from "@t2code/shared/observability";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as OtelEnvironment from "@t2code/shared/otelEnvironment";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Fiber from "effect/Fiber";
import * as Settings from "../serverSettings.ts";
import * as SpacesService from "../spaces/SpacesService.ts";

const isServerEnvironmentIdPersistenceError = Schema.is(
  ServerEnvironment.ServerEnvironmentIdPersistenceError,
);

const layerSpaces = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return SpacesService.layerFromPath(config.spacesDbPath);
  }),
).pipe(Layer.provide(ServerEnvironment.layerIdentity));
const layerSettings = Settings.layerTest();
const layerWithSpaces = ServerEnvironment.layer.pipe(
  Layer.provideMerge(layerSpaces),
  Layer.provideMerge(layerSettings),
);

const layerServerEnvironment = (baseDir: string) =>
  layerWithSpaces.pipe(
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

const testNodeServices = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(HostProcess.Environment, {
    ...process.env,
    [SERVICE_LAUNCHER_CONTEXT_ENV]: undefined,
  }),
);

it.layer(testNodeServices)("ServerEnvironmentLive", (it) => {
  it.effect("publishes proven install ownership only for manually updated servers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const platform = yield* HostProcess.Platform;
      const baseDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const prefix = `${baseDir}/node`;
      const entry = `${prefix}/lib/node_modules/@t2code/cli/dist/bin.mjs`;
      yield* fs.makeDirectory(`${prefix}/lib/node_modules/@t2code/cli/dist`, { recursive: true });
      yield* fs.makeDirectory(`${prefix}/bin`, { recursive: true });
      yield* fs.writeFileString(entry, "");
      yield* fs.writeFileString(
        `${prefix}/lib/node_modules/@t2code/cli/package.json`,
        '{"name":"@t2code/cli","version":"0.0.45","bin":{"t2code":"./dist/bin.mjs"}}',
      );
      yield* fs.symlink(entry, `${prefix}/bin/t2code`);
      const config = yield* makeServerConfig(baseDir);
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      for (const mode of ["web", "desktop"] as const) {
        const descriptor = yield* Effect.gen(function* () {
          const environment = yield* ServerEnvironment.ServerEnvironment;
          return yield* environment.getDescriptor;
        }).pipe(
          Effect.provide(
            layerWithSpaces.pipe(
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
  it.effect("names the environment and its machine from the overrides", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-server-environment-override-test-",
      });
      const descriptor = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        return yield* serverEnvironment.getDescriptor;
      }).pipe(
        Effect.provide(
          layerServerEnvironment(baseDir).pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    T2CODE_ENVIRONMENT_LABEL: " MacBook ",
                    T2CODE_ENVIRONMENT_MACHINE_KIND: "laptop",
                  },
                }),
              ),
            ),
          ),
        ),
      );
      expect(descriptor.label).toBe("MacBook");
      expect(descriptor.platform.machine).toBe("laptop");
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
        prefix: "t2-server-environment-speech-test-",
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
    { name: "whitespace-only", content: " \t\n" },
  ])("concurrent initializers recover a $name environment id file", ({ content }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const random = yield* SecureRandom.SecureRandom;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-server-environment-concurrent-test-",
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
        prefix: "t2-server-environment-test-",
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
        prefix: "t2-server-environment-name-test-",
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
        prefix: "t2-server-environment-publish-test-",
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

  // The descriptor is the clients' liveness probe; a stalled secrets read must not hang it.
  it.effect("answers the descriptor while secret file reads are stalled", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-server-environment-stalled-secrets-test-",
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
          layerWithSpaces.pipe(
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

  it.effect("uses a custom label until it is cleared", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-server-environment-label-test-",
      });

      const labels = yield* Effect.gen(function* () {
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const reported = (yield* serverEnvironment.getDescriptor).label;
        yield* serverEnvironment.setEnvironmentLabel("Build server");
        const custom = (yield* serverEnvironment.getDescriptor).label;
        yield* serverEnvironment.setEnvironmentLabel("");
        const reset = (yield* serverEnvironment.getDescriptor).label;
        return { reported, custom, reset };
      }).pipe(Effect.provide(layerServerEnvironment(baseDir)));

      expect(labels.custom).toBe("Build server");
      expect(labels.reset).toBe(labels.reported);
    }),
  );

  it.effect("structures persisted environment id filesystem failures", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t2-server-environment-error-test-",
      });
      const serverConfig = yield* makeServerConfig(baseDir);
      const environmentIdPath = serverConfig.environmentIdPath;
      const tempPath = `${environmentIdPath}.tmp`;
      const methodByOperation = {
        check: "exists",
        read: "readFileString",
        write: "writeFileString",
      } as const;

      for (const operation of ["check", "read", "write"] as const) {
        const writeAttempts: string[] = [];
        const cause = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: methodByOperation[operation],
          description: "permission denied",
          pathOrDescriptor: environmentIdPath,
        });
        const layerFailingFileSystem = FileSystem.layerNoop({
          exists: () =>
            operation === "check" ? Effect.fail(cause) : Effect.succeed(operation === "read"),
          readFileString: () => Effect.fail(cause),
          makeTempFileScoped: () => Effect.succeed(tempPath),
          writeFileString: (path) => {
            writeAttempts.push(path);
            return Effect.fail(cause);
          },
        });

        const error = yield* Effect.gen(function* () {
          const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
          return yield* serverEnvironment.getDescriptor;
        }).pipe(
          Effect.provide(
            layerWithSpaces.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(Layer.merge(ServerConfig.layer(serverConfig), layerFailingFileSystem)),
            ),
          ),
          Effect.flip,
        );

        expect(isServerEnvironmentIdPersistenceError(error)).toBe(true);
        if (!isServerEnvironmentIdPersistenceError(error)) {
          throw error;
        }
        expect(error.operation).toBe(operation);
        expect(error.environmentIdPath).toBe(environmentIdPath);
        expect(error.cause).toBe(cause);
        expect(error.message).toBe(
          `Server environment ID ${operation} failed at '${environmentIdPath}'.`,
        );
        expect(writeAttempts).toEqual(operation === "write" ? [tempPath] : []);
      }
    }),
  );
  it.effect.each(["ready", "blocked"] as const)(
    "publishes current Spaces readiness and fails closed for %s storage",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "spaces-descriptor-" });
        const config = yield* makeServerConfig(baseDir);
        yield* fs.makeDirectory(config.stateDir, { recursive: true });
        if (kind === "blocked") yield* fs.makeDirectory(config.spacesDbPath);
        yield* Effect.gen(function* () {
          const environment = yield* ServerEnvironment.ServerEnvironment;
          const settings = yield* Settings.ServerSettingsService;
          const spaces = yield* SpacesService.SpacesService;
          const id = yield* environment.getEnvironmentId;
          const disabled = yield* environment.getDescriptor;
          expect(disabled.capabilities.spaces).toBeUndefined();
          expect(disabled.capabilities.spacesSettings).toBe(true);
          if (kind === "ready") expect(yield* fs.exists(config.spacesDbPath)).toBe(false);
          yield* settings.updateSettings({ spacesEnabled: true });
          const enabled = yield* environment.getDescriptor;
          expect(enabled.capabilities.spacesSettings).toBe(true);
          if (kind === "ready") {
            expect(enabled.capabilities.spaces).toEqual(yield* spaces.getCapability(id));
            expect((yield* spaces.listSpaces({ environmentId: id })).items).toHaveLength(1);
          } else expect(enabled.capabilities.spaces).toBeUndefined();
          expect(enabled.environmentId).toBe(id);
          yield* settings.updateSettings({ spacesEnabled: false });
          expect(Object.hasOwn((yield* environment.getDescriptor).capabilities, "spaces")).toBe(
            false,
          );
          yield* settings.updateSettings({ spacesEnabled: true });
          expect((yield* environment.getDescriptor).capabilities.spaces?.version).toBe(
            kind === "ready" ? 2 : undefined,
          );
        }).pipe(
          Effect.provide(
            layerWithSpaces.pipe(
              Layer.provide(layerEmptySecretStore),
              Layer.provide(ServerConfig.layer(config)),
            ),
          ),
        );
      }),
  );
});
