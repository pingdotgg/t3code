/* oxlint-disable effecttsgo/node-builtin-import -- test lays out fake Codex binaries and symlinks in temp directories */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CodexAdapterSupport from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { CodexDriver } from "./CodexDriver.ts";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-driver-fork-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.mock(CodexAdapterSupport.CodexAppServerClientFactory)({
      open: () => Effect.die("Maintenance resolution must not open a Codex session"),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "unused-managed-installation",
    }),
  ),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(
    Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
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
      HttpClient.make(() => Effect.die("Resolving maintenance must not make an HTTP request")),
    ),
  ),
);
const layerTest = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("Resolving maintenance must not spawn a process"),
);
const installScript = vendorCliInstallCommand(
  "codex",
  HostProcess.Platform.defaultValue() === "darwin" ? "darwin" : "linux",
);

const tempRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .makeTempDirectoryScoped({ prefix: "t3-codex-fork-" })
    .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
});

// A Codex package unpacked as `<data home>/codex/<version>/`, as the release tarball lays it out.
const unpackPackage = Effect.fn(function* (dataHome: string, version: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = NodePath.join(dataHome, "codex", version);
  const executable = NodePath.join(root, "bin", "codex");
  yield* fs.makeDirectory(NodePath.dirname(executable), { recursive: true });
  yield* fs.writeFileString(executable, "#!/bin/sh\n");
  yield* fs.chmod(executable, 0o755);
  yield* fs.writeFileString(
    NodePath.join(root, "codex-package.json"),
    JSON.stringify({ layoutVersion: 1, version, entrypoint: "bin/codex" }),
  );
  return executable;
});

const linkInto = Effect.fn(function* (binDir: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(binDir, { recursive: true });
  const link = NodePath.join(binDir, "codex");
  yield* fs.symlink(target, link);
  return link;
});

const resolveMaintenance = Effect.fn(function* (input: {
  readonly binaryPath: string;
  readonly sharedHome: string;
  readonly environment: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}) {
  const instance = yield* CodexDriver.create({
    instanceId: ProviderInstanceId.make("codex-fork"),
    displayName: "Codex test",
    enabled: false,
    environment: input.environment.map((variable) => ({ ...variable, sensitive: false })),
    config: {
      ...CodexDriver.defaultConfig(),
      binaryPath: input.binaryPath,
      homePath: input.sharedHome,
    },
  });
  return yield* instance.snapshot.resolveMaintenance();
});

it.layer(layerTest)("CodexDriver (fork): a Codex package unpacked under the data home", (it) => {
  it.effect.skipIf(windowsHost)(
    "updates through OpenAI's installer into the folder of the link it was reached by",
    () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const dataHome = NodePath.join(root, "data");
        const sharedHome = NodePath.join(root, "codex-home");
        const binDir = NodePath.join(root, "bin");
        const link = yield* linkInto(binDir, yield* unpackPackage(dataHome, "0.166.0"));

        const capabilities = yield* resolveMaintenance({
          binaryPath: link,
          sharedHome,
          environment: [
            { name: "XDG_DATA_HOME", value: dataHome },
            { name: "PATH", value: "/usr/bin:/bin" },
          ],
        });

        expect(capabilities.update).toMatchObject({
          executable: "/bin/sh",
          args: ["-c", installScript],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome, CODEX_INSTALL_DIR: binDir },
        });
        // On PATH, so the installer leaves the user's shell profile alone.
        expect(capabilities.update?.env?.PATH?.split(":")).toContain(binDir);
        // The installer installs the release channel's version, so that is the one advertised.
        expect(capabilities.latestVersionCacheKey).toBe(
          "https://releases.openai.com/codex/channels/latest",
        );
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)("finds the data home in HOME when XDG_DATA_HOME is unset", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const home = NodePath.join(root, "home");
      const binDir = NodePath.join(home, ".local", "bin");
      const link = yield* linkInto(
        binDir,
        yield* unpackPackage(NodePath.join(home, ".local", "share"), "0.166.0"),
      );

      const capabilities = yield* resolveMaintenance({
        binaryPath: link,
        sharedHome: NodePath.join(home, ".codex"),
        environment: [
          { name: "HOME", value: home },
          { name: "XDG_DATA_HOME", value: "" },
        ],
      });

      expect(capabilities.update).toMatchObject({
        executable: "/bin/sh",
        lockKey: "codex-native",
        env: { CODEX_INSTALL_DIR: binDir },
      });
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)(
    "offers the installer only as a command when reached without a link of its own",
    () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const dataHome = NodePath.join(root, "data");
        const executable = yield* unpackPackage(dataHome, "0.166.0");

        const capabilities = yield* resolveMaintenance({
          binaryPath: executable,
          sharedHome: NodePath.join(root, "codex-home"),
          environment: [{ name: "XDG_DATA_HOME", value: dataHome }],
        });

        // The installer would write its link into the package's own bin folder.
        expect(capabilities.update).toBeNull();
        expect(capabilities.manualCommand).toBe(installScript);
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)("leaves a versioned codex folder outside the data home alone", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot;
      const elsewhere = NodePath.join(root, "elsewhere");
      const link = yield* linkInto(
        NodePath.join(root, "bin"),
        yield* unpackPackage(elsewhere, "0.166.0"),
      );

      const capabilities = yield* resolveMaintenance({
        binaryPath: link,
        sharedHome: NodePath.join(root, "codex-home"),
        environment: [{ name: "XDG_DATA_HOME", value: NodePath.join(root, "data") }],
      });

      expect(capabilities.update).toBeNull();
      expect(capabilities.manualCommand).toBeUndefined();
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)(
    "keeps the standalone installer's own layout on `codex update`, reached by its link",
    () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const fs = yield* FileSystem.FileSystem;
        const sharedHome = NodePath.join(root, "codex-home");
        const release = NodePath.join(
          sharedHome,
          "packages",
          "standalone",
          "releases",
          "0.177.4-aarch64-apple-darwin",
        );
        yield* fs.makeDirectory(NodePath.join(release, "bin"), { recursive: true });
        yield* fs.writeFileString(NodePath.join(release, "bin", "codex"), "#!/bin/sh\n");
        yield* fs.chmod(NodePath.join(release, "bin", "codex"), 0o755);
        const current = NodePath.join(sharedHome, "packages", "standalone", "current");
        yield* fs.symlink(release, current);
        const link = yield* linkInto(
          NodePath.join(root, "bin"),
          NodePath.join(current, "bin", "codex"),
        );

        const capabilities = yield* resolveMaintenance({
          binaryPath: link,
          sharedHome,
          environment: [{ name: "XDG_DATA_HOME", value: NodePath.join(root, "data") }],
        });

        expect(capabilities.update).toMatchObject({
          executable: link,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect.skipIf(windowsHost)(
    "passes over a dangling standalone link on PATH to the next codex, and claims no update for it",
    () =>
      Effect.gen(function* () {
        const root = yield* tempRoot;
        const fs = yield* FileSystem.FileSystem;
        const sharedHome = NodePath.join(root, "codex-home");
        const danglingDir = NodePath.join(root, "local-bin");
        // The standalone release it pointed at is gone.
        yield* linkInto(
          danglingDir,
          NodePath.join(sharedHome, "packages", "standalone", "current", "bin", "codex"),
        );
        const otherDir = NodePath.join(root, "other-bin");
        yield* fs.makeDirectory(otherDir, { recursive: true });
        const other = NodePath.join(otherDir, "codex");
        yield* fs.writeFileString(other, "#!/bin/sh\n");
        yield* fs.chmod(other, 0o755);

        const capabilities = yield* resolveMaintenance({
          binaryPath: "codex",
          sharedHome,
          environment: [
            { name: "PATH", value: `${danglingDir}:${otherDir}` },
            { name: "XDG_DATA_HOME", value: NodePath.join(root, "data") },
          ],
        });

        expect(capabilities.update).toBeNull();
        expect(capabilities.installPath).toBe(other);
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );
});
