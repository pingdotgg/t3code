// oxlint-disable effecttsgo/node-builtin-import -- fixture paths and mock HTTP server use Node built-ins.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  ProviderDriverKind,
  type ProviderInstallState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelManifest from "../ModelManifest.ts";
import {
  createProviderVersionAdvisory,
  resolveLatestProviderVersion,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import { CodexDriver, CodexHomeParentWatcher } from "./CodexDriver.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-driver-maintenance-",
}).pipe(
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.succeed(
      CodexAdapterSupport.CodexAppServerClientFactory,
      CodexAdapterSupport.CodexAppServerClientFactory.of({
        open: () => Effect.die("Maintenance resolution must not open a Codex session"),
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      CodexManagedTokenBroker.CodexManagedTokenBroker,
      CodexManagedTokenBroker.CodexManagedTokenBroker.of({
        endpoint: Effect.succeed("unused-private-pipe"),
        awaitIdle: Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Codex must not make an HTTP request")),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(
    CodexInstallation.CodexInstallation.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    ),
  ),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

// The `#!/bin/sh` stub below cannot be resolved as an executable on Windows.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const pathDelimiter = windowsHost ? ";" : ":";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("Disabled Codex must not spawn a process"),
);
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// An adjust waits for the work its timers wake, so an event sent from a timer reaches the
// debounce within the same adjust, however many fibers the watch pipeline hands it through.
const fromTimer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.delay("1 millis"), Effect.forkChild);

const silentParentWatcher = (_path: string, ready: Deferred.Deferred<void>) =>
  Stream.unwrap(Deferred.succeed(ready, undefined).pipe(Effect.as(Stream.never)));

it.layer(layerTest)("CodexDriver", (it) => {
  const checkManagedAccount = (replacementTiming: "unchanged" | "during-probe") =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("restored-managed-account");
      const catalogTokens: Array<string | undefined> = [];
      const probeEntered = yield* Deferred.make<void>();
      const resumeProbe = yield* Deferred.make<void>();
      const installedVersion = yield* Ref.make("0.156.1");
      const installState = yield* SubscriptionRef.make<ProviderInstallState>({
        driver: ProviderDriverKind.make("codex"),
        phase: "idle",
        operationId: null,
        downloadedBytes: 0,
        totalBytes: null,
        version: "0.156.2",
        installedVersion: "0.156.1",
        canRemove: true,
        message: null,
      });
      yield* Effect.gen(function* () {
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const json = yield* encodeCredentials({
          clientId: "oaiapp_test",
          accessToken: "dummy-owned-access",
          refreshToken: "dummy-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "test-user",
          email: "account@example.test",
        });
        yield* store.set(new TextEncoder().encode(json));
        const replacement = yield* encodeCredentials({
          clientId: "oaiapp_replacement",
          subject: "replacement-user",
          email: "replacement@example.test",
          accessToken: "replacement-access",
          refreshToken: "replacement-refresh",
          expiresAt: Number.MAX_SAFE_INTEGER,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
        });
        const replaceAccount = store.set(new TextEncoder().encode(replacement)).pipe(Effect.orDie);
        const executable = {
          executablePath: "/user/bin/codex",
          managedVersionDirectory: null,
          source: "local" as const,
          version: "0.156.1",
        };
        const path = yield* Path.Path;
        const installation = yield* CodexInstallation.CodexInstallation;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const sharedHome = path.join(serverConfig.stateDir, "shared-codex-home");
        const launches: Array<
          Parameters<CodexAdapterSupport.CodexAppServerClientFactoryShape["open"]>[0]
        > = [];

        let interruptedChecks = 0;
        let failAcquire = false;
        const startupChecksInterrupted = yield* Deferred.make<void>();
        // Interrupt the initial probe and both startup auth emissions (initial idle + methods load).
        const expectedStartupChecks = 3;
        const acquire = () =>
          Effect.suspend(() => {
            if (failAcquire)
              return Effect.fail(
                new CodexInstallation.CodexInstallationError({
                  operation: "acquire",
                  detail: "The fixture runtime is unavailable",
                }),
              );
            if (interruptedChecks === expectedStartupChecks) return Effect.succeed(executable);
            interruptedChecks += 1;
            return (
              interruptedChecks === expectedStartupChecks
                ? Deferred.succeed(startupChecksInterrupted, undefined)
                : Effect.void
            ).pipe(Effect.andThen(Effect.interrupt));
          });
        const instance = yield* CodexDriver.create({
          instanceId,
          displayName: "Restored account",
          enabled: true,
          environment: [
            { name: "OPENAI_API_KEY", value: "ambient-key", sensitive: true },
            { name: "T3_CODEX_API_KEY", value: "inactive-byok-key", sensitive: true },
          ],
          config: { ...CodexDriver.defaultConfig(), setupMode: "managed", homePath: sharedHome },
        }).pipe(
          Effect.provideService(
            CodexAdapterSupport.CodexAppServerClientFactory,
            CodexAdapterSupport.CodexAppServerClientFactory.of({
              open: (launch) =>
                Effect.sync(() => launches.push(launch)).pipe(
                  Effect.andThen(Effect.die("The fixture stops after recording the launch")),
                ),
            }),
          ),
          Effect.provideService(
            CodexInstallation.CodexInstallation,
            CodexInstallation.CodexInstallation.of({
              ...installation,
              managedDirectory: "unused-managed-installation",
              startManaged: Effect.die("Unexpected managed installation"),
              resolve: () =>
                Ref.get(installedVersion).pipe(
                  Effect.map((version) => ({ ...executable, version })),
                ),
              changes: SubscriptionRef.changes(installState),
              acquire,
            }),
          ),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.gen(function* () {
                if (replacementTiming === "during-probe") {
                  yield* Deferred.succeed(probeEntered, undefined);
                  yield* Deferred.await(resumeProbe);
                }
                return yield* PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture app-server is unavailable",
                });
              }),
            ),
          ),
        );
        const observedAccount = yield* Deferred.make<void>();
        const disconnected = yield* instance.snapshot.streamChanges.pipe(
          Stream.tap((provider) =>
            provider.auth.status === "authenticated"
              ? Deferred.succeed(observedAccount, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.filter((provider) => provider.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(startupChecksInterrupted);
        const refresh = yield* instance.snapshot.refresh.pipe(Effect.forkChild);
        if (replacementTiming === "during-probe") {
          yield* Deferred.await(probeEntered);
          yield* replaceAccount;
          yield* Deferred.succeed(resumeProbe, undefined);
        }
        const restored = yield* Fiber.join(refresh);
        if (replacementTiming === "during-probe") {
          expect(catalogTokens).toEqual([]);
          expect(restored.models).toEqual([]);
          expect(restored.auth.email).toBe("replacement@example.test");
          expect(restored.auth.profileId).toBe("oaiapp_replacement");
          return;
        }
        expect(catalogTokens).toEqual(["Bearer dummy-owned-access"]);
        expect(restored.auth.email).toBe("account@example.test");
        expect(restored.runtimePaths?.homePath).toBe(sharedHome);
        expect(restored.runtimePaths?.shadowHomePath).toContain(
          path.join("providers", "codex", instanceId, "shadow"),
        );
        const updated = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((provider) => provider.version === "0.156.2"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Ref.set(installedVersion, "0.156.2");
        yield* SubscriptionRef.update(installState, (current) => ({
          ...current,
          phase: "succeeded" as const,
          installedVersion: "0.156.2",
        }));
        expect(Option.isSome(yield* Fiber.join(updated))).toBe(true);
        expect(catalogTokens).toEqual(["Bearer dummy-owned-access", "Bearer dummy-owned-access"]);
        const scan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(Effect.exit);
        expect(Exit.isFailure(scan)).toBe(true);
        failAcquire = true;
        const runtimeScan = yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(
          Effect.exit,
        );
        failAcquire = false;
        expect(Exit.isFailure(runtimeScan)).toBe(true);
        yield* Deferred.await(observedAccount);

        const threadId = ThreadId.make("managed-account-thread");
        yield* instance.orchestrationAdapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("managed-account-session"),
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: serverConfig.stateDir,
            }),
          })
          .pipe(Effect.scoped, Effect.exit);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!;
        expect(launch.settings.binaryPath).toBe(executable.executablePath);
        expect(launch.settings.launchArgs).toContain("openai_token_sharing");
        expect(launch.environment.ACCESS_TOKEN).toBeUndefined();
        expect(launch.settings.launchArgs).toContain("__managed-chatgpt-token");
        expect(launch.settings.launchArgs).not.toContain("dummy-owned-access");
        expect(launch.environment.OPENAI_API_KEY).toBeUndefined();
        expect(launch.environment.T3_CODEX_API_KEY).toBeUndefined();
        expect(launch.environment.CODEX_HOME).toBe(launch.settings.homePath);
        const before = yield* instance.auth!.subscribe("test-owner").pipe(Stream.runHead);
        expect(Option.getOrThrow(before).phase).toBe("idle");
        yield* instance.auth!.logout(Effect.void);
        const after = Option.getOrThrow(yield* Fiber.join(disconnected));
        expect(after.auth.status).toBe("unauthenticated");
        expect(after.auth.email).toBeUndefined();
        expect(after.installed).toBe(true);
        expect(after.models).toEqual([]);
        expect(Option.isNone(yield* store.get)).toBe(true);
        const signedOutScan = yield* instance.snapshotForCwd!(serverConfig.stateDir);
        expect(signedOutScan.skills).toEqual([]);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-driver-secrets-" }),
            ),
          ),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              expect([
                "https://auth.openai.com/.well-known/openid-configuration",
                "https://auth.openai.com/revoke",
                "https://api.openai.com/v1/models",
              ]).toContain(request.url);
              if (request.url.endsWith("/models")) {
                catalogTokens.push(request.headers.authorization);
                return HttpClientResponse.fromWeb(request, Response.json({ models: [] }));
              }
              return HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/revoke")
                  ? new Response(null, { status: 200 })
                  : Response.json({
                      issuer: "https://auth.openai.com",
                      authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                      token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                      jwks_uri: "https://auth.openai.com/jwks",
                      revocation_endpoint: "https://auth.openai.com/revoke",
                    }),
              );
            }),
          ),
        ),
      );
    }).pipe(Effect.scoped);
  // regression: a sign-in that replaces the account mid-probe must not label the old
  // account's catalog with the new identity.
  it.effect.each(["unchanged", "during-probe"] as const)(
    "managed catalog keeps its account label and token together: %s",
    checkManagedAccount,
  );

  // regression: the sidebar Update button and "Check for updates" read versionAdvisory.
  it.effect("an outdated managed Codex reports the offered release as an update", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const installation = yield* CodexInstallation.CodexInstallation;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const executable = {
        executablePath: "/managed/tools/codex/0.166.0/bin/codex",
        managedVersionDirectory: "/managed/tools/codex/0.166.0",
        source: "managed" as const,
        version: "0.166.0",
      };
      const installState = {
        driver: CodexDriver.driverKind,
        operationId: null,
        phase: "succeeded" as const,
        downloadedBytes: 0,
        totalBytes: null,
        version: "0.177.3",
        installedVersion: "0.166.0",
        executablePath: executable.executablePath,
        source: "managed" as const,
        canRemove: true,
        message: null,
      };
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("outdated-managed"),
        displayName: "Codex (managed)",
        enabled: true,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          setupMode: "managed",
          homePath: path.join(serverConfig.stateDir, "outdated-managed-home"),
        },
      }).pipe(
        Effect.provideService(
          CodexInstallation.CodexInstallation,
          CodexInstallation.CodexInstallation.of({
            ...installation,
            managedDirectory: "/managed/tools/codex",
            resolve: () => Effect.succeed(executable),
            acquire: () => Effect.succeed(executable),
            state: Effect.succeed(installState),
            changes: Stream.make(installState),
            checkForUpdate: Effect.void,
          }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      );

      const snapshot = yield* instance.snapshot.refresh;
      expect(snapshot.version).toBe("0.166.0");
      expect(snapshot.versionAdvisory).toMatchObject({
        status: "behind_latest",
        currentVersion: "0.166.0",
        latestVersion: "0.177.3",
        canUpdate: true,
        updateCommand: null,
      });
    }).pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-driver-outdated-secrets-" }),
          ),
        ),
      ),
      Effect.scoped,
    ),
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the shared home, not the shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const sharedHome = path.join(tempDir, "codex-home");
        const shadowHome = path.join(tempDir, "codex-shadow");
        const binaryPath = path.join(sharedHome, "packages", "standalone", "bin", "codex");
        yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-shadow"),
          displayName: "Codex test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          },
        });

        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("points a shadow home's bundled marketplace at the shadow CODEX_HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      const sharedHome = path.join(tempDir, "codex home");
      const shadowHome = path.join(tempDir, "codex shadow");
      const launches: Array<
        Parameters<CodexAdapterSupport.CodexAppServerClientFactoryShape["open"]>[0]
      > = [];
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-shadow"),
        displayName: "Codex test",
        enabled: false,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          homePath: sharedHome,
          shadowHomePath: shadowHome,
          launchArgs: "-c model_auto_compact_token_limit=250000",
        },
      }).pipe(
        Effect.provideService(
          CodexAdapterSupport.CodexAppServerClientFactory,
          CodexAdapterSupport.CodexAppServerClientFactory.of({
            open: (launch) =>
              Effect.sync(() => launches.push(launch)).pipe(
                Effect.andThen(Effect.die("The fixture stops after recording the launch")),
              ),
          }),
        ),
      );

      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("shadow-home-thread"),
          providerSessionId: ProviderSessionId.make("shadow-home-session"),
          modelSelection: { instanceId: instance.instanceId, model: "gpt-5.4" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: tempDir,
          }),
        })
        .pipe(Effect.scoped, Effect.exit);

      expect(launches).toHaveLength(1);
      const settings = launches[0]!.settings;
      expect(settings.homePath).toBe(shadowHome);
      const bundledSource = path.join(shadowHome, ".tmp", "bundled-marketplaces", "openai-bundled");
      expect(codexAppServerArgs(settings.launchArgs)).toEqual([
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        `marketplaces.openai-bundled.source=${JSON.stringify(bundledSource)}`,
        "-c",
        "model_auto_compact_token_limit=250000",
      ]);
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn), Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the home that holds a shared install",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        // One standalone install, linked onto PATH and used by two account homes.
        // `İ` gets longer when lowercased, so the home must not be sliced from a
        // lowercased copy of the path.
        const installHome = NodePath.join(tempDir, "codex-İnstall");
        const realBinaryPath = NodePath.join(
          installHome,
          "packages",
          "standalone",
          "releases",
          "0.162.1-x86_64-unknown-linux-musl",
          "bin",
          "codex",
        );
        const binaryPath = NodePath.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const updates = yield* Effect.forEach(["codex-p", "codex-vm"], (account) =>
          Effect.gen(function* () {
            const homePath = NodePath.join(tempDir, `home-${account}`);
            yield* fs.makeDirectory(homePath, { recursive: true });
            const instance = yield* CodexDriver.create({
              instanceId: ProviderInstanceId.make(account),
              displayName: account,
              enabled: false,
              environment: [],
              config: { ...CodexDriver.defaultConfig(), binaryPath, homePath },
            });
            return (yield* instance.snapshot.resolveMaintenance()).update;
          }),
        );

        for (const update of updates) {
          expect(update).toMatchObject({
            command: `${binaryPath} update`,
            args: ["update"],
            lockKey: "codex-native",
            env: { CODEX_HOME: installHome },
          });
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)("derives the standalone update home from either command path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-update-home-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const linkedInstallHome = NodePath.join(tempDir, "install");
      const fixtures = [
        { binary: "codex", realPath: "/packages/standalone/bin/codex", home: "/" },
        { binary: "codex", realPath: "C:\\Packages\\Standalone\\bin\\codex.exe", home: "C:\\" },
        // The standalone tree itself is a symlink, so only the resolved path names its home.
        {
          binary: NodePath.join("install", "packages", "standalone", "bin", "codex"),
          realPath: "/disk/codex/releases/0.163.0/bin/codex",
          home: linkedInstallHome,
        },
      ];

      for (const fixture of fixtures) {
        const binaryPath = NodePath.join(tempDir, fixture.binary);
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-update-home"),
          displayName: "Codex update home",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: tempDir },
        }).pipe(
          // Virtualize only the executable target: these trees do not belong to this test.
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            realPath: (path) =>
              path === binaryPath ? Effect.succeed(fixture.realPath) : fs.realPath(path),
          }),
        );
        expect((yield* instance.snapshot.resolveMaintenance()).update?.env).toEqual({
          CODEX_HOME: fixture.home,
        });
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  // regression: #23937 `codex update` installs the native channel's release, which can lag npm.
  it.effect.skipIf(windowsHost)(
    "does not advertise npm's latest Codex to a standalone install",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const home = NodePath.join(tempDir, "codex-home");
        const binaryPath = NodePath.join(home, "packages", "standalone", "current", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);
        // npm's latest tag is ahead of the native channel, as during a staggered release.
        const npmView = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "view") {
            return Effect.die("Version lookup must not run a provider or updater");
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make('"0.164.0"')),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-standalone-latest"),
          displayName: "Codex standalone",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: home },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, npmView),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  request.url === "https://releases.openai.com/codex/channels/latest"
                    ? Response.json({ tag_name: "rust-v0.163.0", assets: [] })
                    : new Response(null, { status: 404 }),
                ),
              ),
            ),
          ),
        );
        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update?.lockKey).toBe("codex-native");

        const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make(),
          ),
        );
        expect(latestVersion).toBe("0.163.0");
        expect(
          createProviderVersionAdvisory({
            driver: CodexDriver.driverKind,
            currentVersion: "0.163.0",
            latestVersion,
            maintenanceCapabilities: capabilities,
          }).status,
        ).not.toBe("behind_latest");
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect(
    "publishes a recoverable setup status when a BYOK key or managed runtime is missing",
    () =>
      Effect.gen(function* () {
        for (const key of ["", "configured-key"]) {
          const installation = yield* CodexInstallation.CodexInstallation;
          const instance = yield* CodexDriver.create({
            instanceId: ProviderInstanceId.make("byok-setup"),
            displayName: "BYOK",
            enabled: true,
            environment: [
              { name: "T3_CODEX_BASE_URL", value: "https://api.test/v1", sensitive: false },
              { name: "T3_CODEX_API_KEY", value: key, sensitive: true },
            ],
            config: {
              ...CodexDriver.defaultConfig(),
              connectionMode: "byok",
              runtimeSource: "managed",
            },
          }).pipe(
            Effect.provideService(CodexInstallation.CodexInstallation, {
              ...installation,
              acquire: () =>
                Effect.fail(
                  new CodexInstallation.CodexInstallationError({
                    operation: "resolve",
                    detail: "Fixture runtime missing",
                  }),
                ),
            }),
          );
          const snapshot = yield* instance.snapshot.refresh;
          expect(snapshot.installed).toBe(false);
          expect(snapshot.message).toBe(key ? "Fixture runtime missing" : "Enter an API key.");
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("releases a managed skills helper before releasing its runtime lease", () =>
    Effect.gen(function* () {
      let helpers = 0;
      const unleasedHelpers: number[] = [];
      const installation = yield* CodexInstallation.CodexInstallation;
      const decodeRequest = Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({ id: Schema.optionalKey(Schema.Number), method: Schema.String }),
        ),
      );
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const output = yield* Effect.acquireRelease(
            Queue.unbounded<Uint8Array>(),
            Queue.shutdown,
          );
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              helpers += 1;
            }),
            () =>
              Effect.sync(() => {
                helpers -= 1;
              }),
          );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach((chunk: Uint8Array) =>
              Effect.gen(function* () {
                const { id, method } = yield* decodeRequest(new TextDecoder().decode(chunk)).pipe(
                  Effect.orDie,
                );
                if (id === undefined) return Effect.void;
                const result =
                  method === "initialize"
                    ? {
                        userAgent: "codex/1.0.0",
                        codexHome: "/home",
                        platformFamily: "unix",
                        platformOs: "linux",
                      }
                    : { data: [] };
                return yield* Queue.offer(
                  output,
                  new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`),
                );
              }),
            ),
            stdout: Stream.fromQueue(output),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("managed-skills-lease"),
        displayName: undefined,
        enabled: true,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          connectionMode: "existing",
          runtimeSource: "managed",
        },
      }).pipe(
        Effect.updateService(ProviderHost.ProviderHost, (host) => ({
          ...host,
          awaitServerReady: Effect.never,
        })),
        Effect.provideService(CodexInstallation.CodexInstallation, {
          ...installation,
          acquire: () =>
            Effect.acquireRelease(
              Effect.succeed({
                executablePath: "/managed/codex",
                managedVersionDirectory: "/managed",
                source: "managed" as const,
                version: "1.0.0",
              }),
              () =>
                Effect.sync(() => {
                  unleasedHelpers.push(helpers);
                }),
            ),
        }),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const snapshot = yield* instance.snapshotForCwd!(process.cwd()).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      expect(snapshot.skills).toEqual([]);
      expect(unleasedHelpers.length).toBeGreaterThan(0);
      expect(unleasedHelpers.every((count) => count === 0)).toBe(true);
    }),
  );

  it.effect("isolates BYOK credentials, home and endpoint continuation from native Codex", () =>
    Effect.gen(function* () {
      const launches: Array<
        Parameters<CodexAdapterSupport.CodexAppServerClientFactoryShape["open"]>[0]
      > = [];
      const instanceId = ProviderInstanceId.make("isolated-byok");
      const identities: Array<string> = [];
      for (const endpoint of ["https://one.test/v1", "https://two.test/custom/v1"]) {
        const instance = yield* CodexDriver.create({
          instanceId,
          displayName: "BYOK",
          enabled: false,
          environment: [
            { name: "T3_CODEX_BASE_URL", value: endpoint, sensitive: false },
            { name: "T3_CODEX_API_KEY", value: "owned-key", sensitive: true },
            { name: "OPENAI_API_KEY", value: "wrong-key", sensitive: true },
            { name: "CODEX_HOME", value: "/unrelated/home", sensitive: false },
          ],
          config: {
            ...CodexDriver.defaultConfig(),
            connectionMode: "byok",
            runtimeSource: "local",
            binaryPath: "/selected/codex",
            homePath: "/unrelated/config",
          },
        }).pipe(
          Effect.provideService(
            CodexAdapterSupport.CodexAppServerClientFactory,
            CodexAdapterSupport.CodexAppServerClientFactory.of({
              open: (launch) =>
                Effect.sync(() => launches.push(launch)).pipe(
                  Effect.andThen(Effect.die("Stop after launch capture")),
                ),
            }),
          ),
        );
        identities.push(instance.continuationIdentity.continuationKey);
        expect(instance.auth).toBeUndefined();
        expect((yield* instance.snapshot.getSnapshot).setup).toEqual({
          canAuthenticate: false,
          canInstall: false,
        });
        expect(instance.consumeResetCredit).toBeUndefined();
        const native = yield* instance.resolveNativeCli!;
        expect(native.command).toBe("/selected/codex");
        expect(native.environment.CODEX_HOME).toContain(
          NodePath.join("providers", "codex", instanceId, "byok"),
        );
        expect(native.environment.T3_CODEX_API_KEY).toBe("owned-key");
        expect(native.environment.OPENAI_API_KEY).toBeUndefined();
        expect(native.args.join(" ")).toContain(endpoint);
        expect(native.args.join(" ")).not.toContain("owned-key");
        yield* instance.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("byok-thread"),
            providerSessionId: ProviderSessionId.make("byok-session"),
            modelSelection: { instanceId, model: "CaseSensitive" },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: (yield* ServerConfig.ServerConfig).stateDir,
            }),
          })
          .pipe(Effect.scoped, Effect.exit);
      }
      expect(identities[0]).not.toBe(identities[1]);
      expect(launches).toHaveLength(2);
      for (const launch of launches) {
        expect(launch.settings.binaryPath).toBe("/selected/codex");
        expect(launch.settings.homePath).toContain(
          NodePath.join("providers", "codex", instanceId, "byok"),
        );
        expect(launch.environment.CODEX_HOME).toBe(launch.settings.homePath);
        expect(launch.environment.T3_CODEX_API_KEY).toBe("owned-key");
        expect(launch.environment.OPENAI_API_KEY).toBeUndefined();
        expect(launch.environment.ACCESS_TOKEN).toBeUndefined();
        expect(launch.settings.launchArgs).toContain("t3_byok");
        expect(launch.settings.launchArgs).not.toContain("owned-key");
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("synchronizes saved BYOK model edits into the catalog used by Codex", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = (yield* ServerConfig.ServerConfig).stateDir;
      const instanceId = ProviderInstanceId.make("byok-model-edits");
      const home = NodePath.join(stateDir, "providers", "codex", instanceId, "byok");
      const catalogPath = NodePath.join(home, "context-models.json");
      const manual = { slug: "manual-model", context_window: 75_000 };
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.writeFileString(catalogPath, JSON.stringify({ models: [manual] }));

      const run = (slug: string, tier: string) =>
        Effect.gen(function* () {
          const driver = yield* CodexDriver.create({
            instanceId,
            displayName: "BYOK catalog",
            enabled: false,
            environment: [
              { name: "T3_CODEX_BASE_URL", value: "https://api.test/v1", sensitive: false },
              { name: "T3_CODEX_API_KEY", value: "fixture-key", sensitive: true },
            ],
            config: {
              ...CodexDriver.defaultConfig(),
              connectionMode: "byok",
              runtimeSource: "local",
              binaryPath: "/selected/codex",
              customModels: [
                {
                  slug,
                  name: "Custom model",
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "serviceTier",
                        label: "Speed",
                        type: "select",
                        options: [
                          { id: "default", label: "Standard" },
                          { id: tier, label: "Fast" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          });
          const launch = yield* driver.resolveNativeCli!;
          expect(launch.args).toContain(`model_catalog_json=${JSON.stringify(catalogPath)}`);
          const catalog = yield* fs.readFileString(catalogPath);
          expect(JSON.parse(catalog).models).toEqual([
            manual,
            expect.objectContaining({ slug: "bundled-model", context_window: 120_000 }),
            expect.objectContaining({
              slug,
              display_name: "Custom model",
              service_tiers: [
                { id: tier === "fast" ? "priority" : tier, name: "Fast", description: "" },
              ],
            }),
          ]);
        }).pipe(Effect.scoped);
      yield* run("custom-model", "priority");
      yield* run("custom-model", "ultrafast");
      yield* run("renamed-model", "fast");
      yield* run("renamed-model", "ultrafast").pipe(
        Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) => ({
          ...spawner,
          string: () => Effect.succeed("unknown command: models"),
        })),
      );
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(
                new TextEncoder().encode(
                  JSON.stringify({
                    models: [
                      {
                        slug: "bundled-model",
                        supported_in_api: true,
                        base_instructions: "Fixture instructions",
                        context_window: 120_000,
                      },
                      { slug: "manual-model", context_window: 100_000 },
                    ],
                  }),
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("uses each instance's environment CODEX_HOME for continuation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      for (const [index, account] of ["work", "personal", "work "].entries()) {
        const codexHome = path.join(tempDir, account);
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make(`account-${index}`),
          displayName: account,
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          config: CodexDriver.defaultConfig(),
        });
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  for (const fixture of [
    {
      name: "leaves mise npm-backend installations manual-only",
      installSegments: ["mise", "installs", "npm-openai-codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "keeps npm updates for globals in a mise Node installation",
      installSegments: ["mise", "installs", "node", "24.0.0"],
      npmOwned: true,
    },
    {
      name: "keeps npm updates for ordinary global installations",
      installSegments: ["npm-global"],
      npmOwned: true,
    },
  ] as const) {
    it.effect.skipIf(windowsHost)(fixture.name, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-installer-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const installPath = path.join(tempDir, ...fixture.installSegments);
        const realBinaryPath = path.join(
          installPath,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        const binaryPath = path.join(tempDir, "bin", "codex");
        yield* fs.makeDirectory(path.dirname(realBinaryPath), { recursive: true });
        yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-installer"),
          displayName: "Codex installer test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: path.join(tempDir, "codex-home"),
          },
        });

        const update = (yield* instance.snapshot.resolveMaintenance()).update;
        if (fixture.npmOwned) {
          expect(update).toMatchObject({
            executable: "npm",
            args: [
              "install",
              "-g",
              "--prefix",
              installPath,
              "--allow-scripts=@openai/codex",
              "@openai/codex@latest",
              "--registry=https://registry.npmjs.org/",
              "--@openai:registry=https://registry.npmjs.org/",
            ],
          });
        } else {
          expect(update).toBeNull();
        }
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
    );
  }

  it.effect.skipIf(windowsHost)("does not mistake Homebrew mise for Codex's installer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-mise-shim-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const brewPrefix = path.join(tempDir, "homebrew");
      const brewPath = path.join(brewPrefix, "bin", "brew");
      const misePath = path.join(brewPrefix, "Cellar", "mise", "2026.9.1", "bin", "mise");
      const shimDir = path.join(tempDir, "mise", "shims");
      const npmPrefix = path.join(tempDir, "mise", "installs", "node", "24.13.0");
      const npmBin = path.join(npmPrefix, "bin");
      const npmPath = path.join(npmBin, "npm");
      const npmEntry = path.join(
        npmPrefix,
        "lib",
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      );
      for (const file of [brewPath, misePath, npmPath, npmEntry]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "#!/bin/sh\n");
        yield* fs.chmod(file, 0o755);
      }
      yield* fs.makeDirectory(shimDir, { recursive: true });
      yield* fs.makeDirectory(npmBin, { recursive: true });
      yield* fs.symlink(misePath, path.join(shimDir, "codex"));
      yield* fs.symlink(npmEntry, path.join(npmBin, "codex"));
      const lookupPath = [shimDir, npmBin, path.dirname(brewPath)].join(pathDelimiter);
      const probes: Array<ReadonlyArray<string>> = [];
      const metadataSpawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || command.command !== brewPath) {
          return Effect.die("Provider resolution must not execute a provider or updater");
        }
        probes.push(command.args.map(String));
        const stdout =
          command.args[0] === "--prefix"
            ? brewPrefix
            : JSON.stringify({ formulae: [{ versions: { stable: "2026.9.1" } }] });
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-mise-shim"),
        displayName: "Codex shim test",
        enabled: false,
        environment: [{ name: "PATH", value: lookupPath, sensitive: false }],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath: "codex",
          homePath: path.join(tempDir, "codex-home"),
        },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, metadataSpawner));
      const capabilities = yield* instance.snapshot
        .resolveMaintenance()
        .pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));
      const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
        Effect.provideServiceEffect(
          ProviderLatestVersions.ProviderLatestVersions,
          ProviderLatestVersions.make([["@openai/codex", "0.153.4"]]),
        ),
      );
      expect(probes).toEqual([]);
      expect(latestVersion).toBe("0.153.4");
      expect(
        createProviderVersionAdvisory({
          driver: CodexDriver.driverKind,
          currentVersion: "0.153.4",
          latestVersion,
          maintenanceCapabilities: capabilities,
        }),
      ).toMatchObject({
        status: "current",
        currentVersion: "0.153.4",
        latestVersion: "0.153.4",
        canUpdate: false,
      });
      expect(capabilities.update).toBeNull();
    }),
  );

  it.effect("ends idle retention and probes again when auth.json in the Codex home changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-auth-watch-" });
      const watchedPath = yield* Deferred.make<string>();
      const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const probes = yield* Queue.unbounded<void>();
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-auth-watch"),
        displayName: "Codex auth watch",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        // OS watchers can miss events written right after they start, so the test supplies them.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (path) =>
            Stream.unwrap(
              Deferred.succeed(watchedPath, path).pipe(Effect.as(Stream.fromQueue(homeEvents))),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
              ? Queue.offer(probes, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      expect(instance.auth).toBeDefined();
      expect((yield* instance.snapshot.getSnapshot).setup).toEqual({
        canAuthenticate: true,
        canInstall: false,
      });
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* Queue.take(probes);
      const policy = instance.orchestrationAdapter.viewedIdlePolicy!();
      const invalidated = yield* Effect.forkScoped(policy.invalidated);

      yield* fromTimer(Queue.offer(homeEvents, { _tag: "Update", path: "auth.json" }));
      yield* TestClock.adjust("251 millis");

      yield* Queue.take(probes);
      expect(invalidated.pollUnsafe()).toEqual(Exit.void);
    }),
  );

  it.effect("does not rewatch the Codex home when files inside it change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-home-change-" });
      const codexHome = path.join(parent, "home");
      yield* fs.makeDirectory(codexHome, { mode: 0o700 });
      let homeWatches = 0;
      const firstWatch = yield* Deferred.make<void>();
      const probes = yield* Queue.unbounded<void>();
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-home-change"),
        displayName: "Codex home change",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (_path, options) =>
            Stream.unwrap(
              Effect.sync(() => {
                homeWatches += 1;
                options?.onReady?.();
                return Stream.never;
              }).pipe(Effect.tap(() => Deferred.succeed(firstWatch, undefined))),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
              ? Queue.offer(probes, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      yield* Queue.take(probes);
      yield* Deferred.await(firstWatch);
      expect(homeWatches).toBe(1);

      // Writing inside the home or changing its metadata without replacing the directory
      // must not trigger a parent-watch replacement rebuild.
      yield* fs.writeFileString(path.join(codexHome, "note.txt"), "hello");
      if (!windowsHost) {
        yield* fs.chmod(codexHome, 0o700);
      }
      yield* TestClock.adjust("2 seconds");

      // A rewatch rechecks sign-in status, which starts another Codex app-server.
      expect(homeWatches).toBe(1);
    }),
  );

  it.effect("probes again once a missing Codex home is created and watched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-missing-home-" });
      const codexHome = path.join(parent, "fresh");
      const homeChecks = yield* Queue.unbounded<boolean>();
      const watchedPath = yield* Deferred.make<string>();
      const watchRegistered = yield* Deferred.make<void>();
      let registered = false;
      const probes = yield* Queue.unbounded<boolean>();
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-missing-home"),
        displayName: "Codex missing home",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        Effect.provideService(CodexHomeParentWatcher, silentParentWatcher),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: (path) =>
            path === codexHome
              ? fs.exists(path).pipe(Effect.tap((exists) => Queue.offer(homeChecks, exists)))
              : fs.exists(path),
          // The test controls when the watch is ready; a login written before then has no event.
          watch: (path, options) =>
            Stream.unwrap(
              fs.exists(path).pipe(
                Effect.flatMap((exists) =>
                  exists
                    ? Deferred.await(watchRegistered).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            registered = true;
                            options?.onReady?.();
                          }),
                        ),
                        Effect.forkDetach,
                        Effect.andThen(Deferred.succeed(watchedPath, path)),
                        Effect.as(Stream.never),
                      )
                    : Effect.succeed(
                        Stream.fail(
                          PlatformError.systemError({
                            _tag: "NotFound",
                            module: "FileSystem",
                            method: "watch",
                            pathOrDescriptor: path,
                          }),
                        ),
                      ),
                ),
              ),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
              ? Queue.offer(probes, registered)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      expect(yield* Queue.take(probes)).toBe(false);
      expect(yield* Queue.take(homeChecks)).toBe(false);

      yield* fs.makeDirectory(codexHome);
      yield* TestClock.adjust("1 second");
      expect(yield* Queue.take(homeChecks)).toBe(true);
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* TestClock.adjust("250 millis");

      yield* Deferred.succeed(watchRegistered, undefined);
      yield* TestClock.adjust("250 millis");
      expect(yield* Queue.take(probes)).toBe(true);
    }),
  );

  it.effect("routes Chat Completions BYOK traffic and validation through a local proxy", () =>
    Effect.gen(function* () {
      const chatRequests: Array<Record<string, unknown>> = [];
      const upstream = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeHttp.createServer(async (request, response) => {
            expect(request.headers.authorization).toBe("Bearer upstream-secret");
            if (request.url === "/v1/openai/native/models") {
              response.setHeader("content-type", "application/json");
              response.end(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }));
              return;
            }
            expect(request.url).toBe("/v1/openai/native/chat/completions");
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
            chatRequests.push(body);
            response.setHeader("content-type", "application/json");
            response.end(
              JSON.stringify({
                id: `chat_${chatRequests.length}`,
                choices: [
                  chatRequests.length === 1
                    ? {
                        finish_reason: "tool_calls",
                        message: {
                          content: null,
                          tool_calls: [
                            {
                              id: "call_1",
                              type: "function",
                              function: {
                                name: "t3_check",
                                arguments: '{"value":"t3-byok"}',
                              },
                            },
                          ],
                        },
                      }
                    : {
                        finish_reason: "stop",
                        message: { content: "ok" },
                      },
                ],
              }),
            );
          });
          server.listen(0, "127.0.0.1");
          await NodeEvents.EventEmitter.once(server, "listening");
          return server;
        }),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
              }),
          ),
      );
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("Missing upstream port");
      const upstreamBase = `http://127.0.0.1:${address.port}/v1/openai/native/`;
      const instanceId = ProviderInstanceId.make("codex-chat-byok");
      const launches: Array<
        Parameters<CodexAdapterSupport.CodexAppServerClientFactoryShape["open"]>[0]
      > = [];
      const driver = yield* CodexDriver.create({
        instanceId,
        displayName: "Codex Chat BYOK",
        enabled: false,
        environment: [
          { name: "T3_CODEX_API_FORMAT", value: "chatCompletions", sensitive: false },
          { name: "T3_CODEX_BASE_URL", value: upstreamBase, sensitive: false },
          { name: "T3_CODEX_API_KEY", value: "upstream-secret", sensitive: true },
        ],
        config: {
          ...CodexDriver.defaultConfig(),
          connectionMode: "byok",
          runtimeSource: "local",
          binaryPath: "/selected/codex",
          customModels: ["deepseek-v4.1-flash"],
        },
      }).pipe(
        Effect.provideService(
          CodexAdapterSupport.CodexAppServerClientFactory,
          CodexAdapterSupport.CodexAppServerClientFactory.of({
            open: (launch) =>
              Effect.sync(() => launches.push(launch)).pipe(
                Effect.andThen(Effect.die("Stop after launch capture")),
              ),
          }),
        ),
      );

      expect(driver.continuationIdentity.continuationKey).toContain(":chatCompletions");
      const native = yield* driver.resolveNativeCli!;
      expect(native.environment.T3_CODEX_API_KEY).toBeTruthy();
      expect(native.environment.T3_CODEX_API_KEY).not.toBe("upstream-secret");
      expect(native.args.join(" ")).toContain("http://127.0.0.1:");
      expect(native.args.join(" ")).not.toContain("/v1/openai/native");
      expect(native.args.join(" ")).not.toContain("upstream-secret");

      yield* driver.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("chat-byok-thread"),
          providerSessionId: ProviderSessionId.make("chat-byok-session"),
          modelSelection: { instanceId, model: "deepseek-v4.1-flash" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: (yield* ServerConfig.ServerConfig).stateDir,
          }),
        })
        .pipe(Effect.scoped, Effect.exit);
      expect(launches).toHaveLength(1);
      expect(launches[0]!.environment.T3_CODEX_API_KEY).not.toBe("upstream-secret");
      expect(launches[0]!.settings.launchArgs).toContain("http://127.0.0.1:");

      const conn = yield* driver.validateEndpoint!({ instanceId, check: "connection" });
      expect(conn.authenticated).toBe(true);
      const modelCheck = yield* driver.validateEndpoint!({
        instanceId,
        check: "model",
        model: "deepseek-v4.1-flash",
      });
      expect(modelCheck.authenticated).toBe(true);
      expect(modelCheck.message).toBe("The model completed a Chat Completions tool round trip.");
      expect(chatRequests).toHaveLength(2);
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(
                new TextEncoder().encode(
                  JSON.stringify({
                    models: [
                      {
                        slug: "bundled-model",
                        supported_in_api: true,
                        base_instructions: "Fixture instructions",
                        context_window: 120_000,
                      },
                    ],
                  }),
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "reports the upstream origin instead of the local proxy port in Chat Completions snapshots",
    () =>
      Effect.gen(function* () {
        const upstreamOrigin = "https://gateway.example";
        const decodeRequest = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({ id: Schema.optionalKey(Schema.Number), method: Schema.String }),
          ),
        );
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")) {
            const proxyBase = command.options.env?.T3_CODEX_BASE_URL ?? "";
            expect(proxyBase).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
            return Effect.gen(function* () {
              const output = yield* Effect.acquireRelease(
                Queue.unbounded<Uint8Array>(),
                Queue.shutdown,
              );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(2),
                exitCode: Effect.never,
                exitStatus: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.forEach((chunk: Uint8Array) =>
                  Effect.gen(function* () {
                    const { id, method } = yield* decodeRequest(
                      new TextDecoder().decode(chunk),
                    ).pipe(Effect.orDie);
                    if (id === undefined) return Effect.void;
                    const result =
                      method === "initialize"
                        ? {
                            userAgent: "codex/0.179.0",
                            codexHome: "/home",
                            platformFamily: "unix",
                            platformOs: "linux",
                          }
                        : method === "account/read"
                          ? { account: null, requiresOpenaiAuth: false }
                          : method === "config/read"
                            ? {
                                config: {
                                  model_provider: "t3_byok",
                                  model_providers: {
                                    t3_byok: {
                                      base_url: proxyBase,
                                      env_key: "T3_CODEX_API_KEY",
                                      model_catalog_url: null,
                                      http_headers: null,
                                      env_http_headers: null,
                                      experimental_bearer_token: null,
                                    },
                                  },
                                },
                                origins: {},
                              }
                            : { data: [] };
                    return yield* Queue.offer(
                      output,
                      new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`),
                    );
                  }),
                ),
                stdout: Stream.fromQueue(output),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            });
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(
                new TextEncoder().encode(
                  JSON.stringify({
                    models: [
                      {
                        slug: "bundled-model",
                        supported_in_api: true,
                        base_instructions: "Fixture instructions",
                        context_window: 120_000,
                      },
                    ],
                  }),
                ),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-chat-origin"),
          displayName: "Codex Chat Origin",
          enabled: true,
          environment: [
            { name: "T3_CODEX_API_FORMAT", value: "chatCompletions", sensitive: false },
            {
              name: "T3_CODEX_BASE_URL",
              value: `${upstreamOrigin}/v1/openai/native/`,
              sensitive: false,
            },
            { name: "T3_CODEX_API_KEY", value: "upstream-secret", sensitive: true },
          ],
          config: {
            ...CodexDriver.defaultConfig(),
            connectionMode: "byok",
            runtimeSource: "local",
            binaryPath: "/selected/codex",
            customModels: ["deepseek-v4.1-flash"],
          },
        }).pipe(
          Effect.updateService(ProviderHost.ProviderHost, (host) => ({
            ...host,
            awaitServerReady: Effect.never,
          })),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ data: [{ id: "deepseek-v4.1-flash" }] }),
                ),
              ),
            ),
          ),
        );
        const snapshot = yield* instance.snapshot.refresh;
        expect(snapshot.auth.endpoint).toBe(upstreamOrigin);
        expect(snapshot.models.some((model) => model.slug === "deepseek-v4.1-flash")).toBe(true);
      }),
  );
});
