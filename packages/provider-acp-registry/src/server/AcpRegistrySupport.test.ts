import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { AcpRegistrySettings } from "../settings.ts";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

const registryUrl = "https://registry.test/registry.json";
const archiveUrl = "https://registry.test/example-agent.bin";
const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function makeAgent(
  distribution: AcpRegistrySupport.AcpRegistryAgent["distribution"],
): AcpRegistrySupport.AcpRegistryAgent {
  return {
    id: "example-agent",
    name: "Example Agent",
    version: "1.2.3",
    description: "ACP Registry test agent",
    distribution,
  };
}

function makeRegistry(agent: AcpRegistrySupport.AcpRegistryAgent): string {
  return JSON.stringify({ version: "1.0.0", agents: [agent] });
}

function settings(input: Partial<AcpRegistrySettings> = {}): AcpRegistrySettings {
  return decodeAcpRegistrySettings({
    agentId: "example-agent",
    ...input,
  });
}

function layerResolver(
  execute: Parameters<typeof HttpClient.make>[0],
  environment: NodeJS.ProcessEnv = process.env,
) {
  return Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    TestProviderHost.layer().pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Architecture, "x64"),
    Layer.succeed(HostProcess.LinuxLibc, "gnu"),
    Layer.succeed(HostProcess.Environment, environment),
    Layer.succeed(HttpClient.HttpClient, HttpClient.make(execute)),
  );
}

const makeFakeNpmToolchain = Effect.fn("AcpRegistrySupport.test.makeFakeNpmToolchain")(function* (
  rootDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const toolchainBin = path.join(rootDirectory, "fake-node", "bin");
  const globalPrefix = path.join(rootDirectory, "tools", "example-agent", "1.2.3", "npm");
  const globalBin = path.join(globalPrefix, "bin");
  const executablePath = path.join(globalBin, "example-agent");
  const npmPath = path.join(toolchainBin, "npm");
  const logPath = path.join(rootDirectory, "npm.log");
  yield* fileSystem.makeDirectory(toolchainBin, { recursive: true });
  yield* fileSystem.makeDirectory(globalPrefix, { recursive: true });
  yield* fileSystem.writeFileString(logPath, "");
  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL("./testing/AcpRegistrySupport.npm.fixture.sh", import.meta.url),
    ),
    npmPath,
  );
  yield* fileSystem.chmod(npmPath, 0o755);
  // The fake toolchain runs on the real host, not the simulated provider environment.
  const hostEnv = HostProcess.Environment.defaultValue();
  return {
    environment: {
      ...hostEnv,
      PATH: `${toolchainBin}:${hostEnv.PATH ?? ""}`,
      FAKE_NPM_LOG: logPath,
      FAKE_NPM_PREFIX: path.join(rootDirectory, "external-npm-global"),
      FAKE_NPM_MANIFEST: encodeUnknownJson({
        name: "@example/acp",
        version: "1.2.3",
        bin: { "example-agent": "dist/cli.js" },
      }),
    } satisfies NodeJS.ProcessEnv,
    executablePath,
    globalBin,
    logPath,
    npmPath,
  };
});

const makeFakeUvToolchain = Effect.fn("AcpRegistrySupport.test.makeFakeUvToolchain")(function* (
  rootDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const toolchainBin = path.join(rootDirectory, "fake-uv", "bin");
  const globalBin = path.join(rootDirectory, "tools", "example-agent", "1.2.3", "python", "bin");
  const executablePath = path.join(globalBin, "fast-agent");
  const uvPath = path.join(toolchainBin, "uv");
  const logPath = path.join(rootDirectory, "uv.log");
  yield* fileSystem.makeDirectory(toolchainBin, { recursive: true });
  yield* fileSystem.writeFileString(logPath, "");
  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(new URL("./testing/AcpRegistrySupport.uv.fixture.sh", import.meta.url)),
    uvPath,
  );
  yield* fileSystem.chmod(uvPath, 0o755);
  // The fake toolchain runs on the real host, not the simulated provider environment.
  const hostEnv = HostProcess.Environment.defaultValue();
  return {
    environment: {
      ...hostEnv,
      PATH: `${toolchainBin}:${hostEnv.PATH ?? ""}`,
      FAKE_UV_LOG: logPath,
      FAKE_UV_BIN: path.join(rootDirectory, "external-uv-bin"),
      FAKE_UV_EXECUTABLE: executablePath,
    } satisfies NodeJS.ProcessEnv,
    executablePath,
    globalBin,
    logPath,
    uvPath,
  };
});

describe("AcpRegistrySupport", () => {
  it("selects the preferred compatible distribution", () => {
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "./bin/example-agent",
          args: ["acp"],
        },
      },
      npx: {
        package: "@example/acp@1.2.3",
        args: ["--stdio"],
      },
    });

    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent,
        preference: "auto",
        platformTarget: "linux-x86_64",
      }),
    ).toMatchObject({ kind: "binary", args: ["acp"] });
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent,
        preference: "npx",
        platformTarget: "linux-x86_64",
      }),
    ).toEqual({
      kind: "npx",
      packageName: "@example/acp@1.2.3",
      args: ["--stdio"],
      env: {},
    });
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent,
        preference: "binary",
        platformTarget: "darwin-aarch64",
      }),
    ).toBeUndefined();
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent: makeAgent({
          binary: {
            "windows-x86_64": {
              archive: archiveUrl,
              cmd: "./bin/example-agent-x64.exe",
              args: ["acp"],
            },
          },
        }),
        preference: "auto",
        platformTarget: "windows-aarch64",
      }),
    ).toMatchObject({
      kind: "binary",
      binaryTarget: { cmd: "./bin/example-agent-x64.exe" },
    });
    expect(
      AcpRegistrySupport.resolveAcpRegistryDistribution({
        agent: makeAgent({
          binary: {
            "windows-aarch64": {
              archive: archiveUrl,
              cmd: "./bin/example-agent-arm64.exe",
              args: ["acp"],
            },
            "windows-x86_64": {
              archive: archiveUrl,
              cmd: "./bin/example-agent-x64.exe",
              args: ["acp"],
            },
          },
        }),
        preference: "auto",
        platformTarget: "windows-aarch64",
      }),
    ).toMatchObject({
      kind: "binary",
      binaryTarget: { cmd: "./bin/example-agent-arm64.exe" },
    });
  });

  it.effect("resolves a local command on the selected environment without the registry", () => {
    const requests: Array<string> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-local-" });
      const commandPath = `${cacheDir}/dsh`;
      yield* fileSystem.writeFileString(commandPath, "#!/bin/sh\n");
      yield* fileSystem.chmod(commandPath, 0o755);
      const hostEnvironment = { PATH: "/missing-host-bin", INHERITED: "host", OVERRIDE: "host" };
      const environment = { ...hostEnvironment, PATH: cacheDir, OVERRIDE: "provider" };
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Environment, hostEnvironment),
        Effect.provideService(HostProcess.HomeDirectory, cacheDir),
      );
      const localSettings = decodeAcpRegistrySettings({
        source: "local",
        commandPath: "dsh",
        commandArgs: ["--profile", "acp", "", " spaced ", "$(touch injected); $VALUE"],
      });

      expect(yield* resolver.inspect(localSettings)).toMatchObject({ status: "missing_runner" });
      expect(yield* resolver.inspect(localSettings, environment)).toEqual({
        status: "ready",
        agentId: "dsh",
        version: null,
        distribution: "local",
      });
      const resolved = yield* resolver.resolve(localSettings, "/workspace", environment);
      expect(resolved).toEqual({
        distribution: "local",
        spawn: {
          command: commandPath,
          args: ["--profile", "acp", "", " spaced ", "$(touch injected); $VALUE"],
          cwd: "/workspace",
          env: environment,
          shell: false,
        },
      });
      const homeSettings = decodeAcpRegistrySettings({ source: "local", commandPath: "~/dsh" });
      expect((yield* resolver.resolve(homeSettings, "/workspace")).spawn.command).toBe(commandPath);
      expect(requests).toEqual([]);
      expect(yield* fileSystem.exists(`${cacheDir}/tools`)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests.push(request.url);
          return Effect.die("unexpected registry request for a local provider");
        }),
      ),
    );
  });

  it.effect("reports missing or non-executable local commands without registry fallback", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-local-missing-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const environment = { PATH: cacheDir };
      const unconfigured = decodeAcpRegistrySettings({ source: "local" });
      expect(yield* resolver.inspect(unconfigured, environment)).toEqual({
        status: "unconfigured",
      });
      expect(
        yield* resolver.resolve(unconfigured, "/workspace", environment).pipe(Effect.flip),
      ).toMatchObject({ reason: "agent_not_configured" });

      const nonExecutable = `${cacheDir}/non-executable`;
      yield* fileSystem.writeFileString(nonExecutable, "#!/bin/sh\n");
      yield* fileSystem.chmod(nonExecutable, 0o644);
      for (const commandPath of ["dsh", `${cacheDir}/missing`, cacheDir, nonExecutable]) {
        const localSettings = decodeAcpRegistrySettings({ source: "local", commandPath });
        expect(yield* resolver.inspect(localSettings, environment)).toEqual({
          status: "missing_runner",
          version: null,
          distribution: "local",
        });
        expect(
          yield* resolver.resolve(localSettings, "/workspace", environment).pipe(Effect.flip),
        ).toMatchObject({
          reason: "runner_unavailable",
          detail: "Local ACP executable is not available on this environment's PATH.",
        });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(layerResolver(() => Effect.die("unexpected registry request"))),
    ),
  );

  it.effect("resolves command overrides while preserving registry args and environment", () => {
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "./bin/example-agent",
          args: ["acp", "--stdio"],
          env: { REGISTRY_VALUE: "registry", OVERRIDE_ME: "registry" },
        },
      },
    });
    const requests: Array<string> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-override-",
      });
      const commandPath = `${cacheDir}/example-agent`;
      yield* fileSystem.writeFileString(commandPath, "#!/bin/sh\n");
      yield* fileSystem.chmod(commandPath, 0o755);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const resolved = yield* resolver.resolve(settings({ commandPath }), "/workspace", {
        HOST_VALUE: "host",
        OVERRIDE_ME: "host",
      });

      expect(resolved.distribution).toBe("binary");
      expect(resolved.spawn).toEqual({
        command: commandPath,
        args: ["acp", "--stdio"],
        cwd: "/workspace",
        env: {
          HOST_VALUE: "host",
          OVERRIDE_ME: "registry",
          REGISTRY_VALUE: "registry",
        },
      });
      expect(requests).toEqual([registryUrl]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent))),
          );
        }),
      ),
    );
  });

  describe("on a musl Linux host", () => {
    const release = "https://github.com/vinhnx/VTCode/releases/download/0.96.14/vtcode-0.96.14";
    const gnu = { archive: `${release}-x86_64-unknown-linux-gnu.tar.gz`, cmd: "./vtcode" };
    const musl = { ...gnu, archive: `${release}-x86_64-unknown-linux-musl.tar.gz` };
    const muslLayer = (agent: AcpRegistrySupport.AcpRegistryAgent, requests: Array<string>) =>
      Layer.mergeAll(
        layerResolver((request) => {
          requests.push(request.url);
          const response =
            request.url === registryUrl
              ? new Response(makeRegistry(agent))
              : new Response("stopped by fixture", { status: 404 });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
        Layer.succeed(HostProcess.LinuxLibc, "musl"),
      );
    const makeCatalog = Effect.gen(function* () {
      const cacheDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const toolsDir = `${cacheDir}/tools`;
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      });
      return { cacheDir, toolsDir, catalog };
    });

    it.effect("downloads the musl build instead of the glibc build", () => {
      const requests: Array<string> = [];
      return Effect.gen(function* () {
        const { catalog } = yield* makeCatalog;
        yield* Effect.flip(catalog.resolve(settings(), "/workspace"));
        expect(requests.filter((url) => url !== registryUrl)).toEqual([musl.archive]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          muslLayer(
            makeAgent({ binary: { "linux-x86_64": gnu, "linux-x86_64-musl": musl } }),
            requests,
          ),
        ),
      );
    });
  });

  it.effect("installs into T3 home a package and launches its exposed command", () => {
    const agent = makeAgent({
      npx: { package: "@example/acp@V1.2.3", args: ["--stdio"] },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-global-package-",
      });
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(Effect.provideService(HostProcess.Environment, toolchain.environment));

      const first = yield* resolver.resolve(settings(), "/workspace", toolchain.environment);
      const second = yield* resolver.resolve(settings(), "/workspace", toolchain.environment);

      expect(first.spawn).toMatchObject({
        command: toolchain.executablePath,
        args: ["--stdio"],
        env: { PATH: expect.stringMatching(new RegExp(`^${toolchain.globalBin}:`, "u")) },
      });
      expect(second.spawn.command).toBe(toolchain.executablePath);
      const npmCommands = yield* fileSystem.readFileString(toolchain.logPath);
      expect(npmCommands.match(/^install --global /gmu)).toHaveLength(1);
      expect(npmCommands).toContain("install --global @example/acp@V1.2.3");

      // A missing npm bin link must not select an unrelated command from the user's PATH.
      const userBin = `${cacheDir}/user-bin`;
      yield* fileSystem.makeDirectory(userBin);
      yield* fileSystem.writeFileString(`${userBin}/example-agent`, "#!/bin/sh\n");
      yield* fileSystem.chmod(`${userBin}/example-agent`, 0o755);
      yield* fileSystem.remove(toolchain.executablePath);
      const userEnvironment = {
        ...toolchain.environment,
        PATH: `${userBin}:${toolchain.environment.PATH}`,
      };
      const repaired = yield* resolver.resolve(settings(), "/workspace", userEnvironment);
      expect(repaired.spawn.command).toBe(toolchain.executablePath);
      const repairCommands = yield* fileSystem.readFileString(toolchain.logPath);
      expect(repairCommands.match(/^install --global /gmu)).toHaveLength(2);

      yield* fileSystem.remove(toolchain.executablePath);
      const failedRepair = yield* resolver
        .resolve(settings(), "/workspace", { ...userEnvironment, npm_config_bin_links: "false" })
        .pipe(Effect.flip);
      expect(failedRepair.reason).toBe("install_failed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect("prunes superseded npm installs that no session, terminal or other server uses", () => {
    let current = makeAgent({ npx: { package: "@example/acp@1.0.0" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-prune-npm-",
      });
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      yield* fileSystem.remove(`${cacheDir}/tools/example-agent`, { recursive: true });
      const makeCatalog = (isToolsDirShared: Effect.Effect<boolean>) =>
        AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
          isToolsDirShared,
        }).pipe(Effect.provideService(HostProcess.Environment, toolchain.environment));
      const installedVersions = fileSystem
        .readDirectory(`${cacheDir}/tools/example-agent`)
        .pipe(Effect.map((entries) => entries.toSorted()));
      const resolveVersion = (
        catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"],
        version: string,
        installableVersion = version,
      ) =>
        Effect.suspend(() => {
          current = { ...makeAgent({ npx: { package: `@example/acp@${version}` } }), version };
          return catalog.refreshIndex({ maxAgeMs: 0 });
        }).pipe(
          Effect.andThen(
            catalog.resolve(settings(), "/workspace", {
              ...toolchain.environment,
              FAKE_NPM_MANIFEST: encodeUnknownJson({
                name: "@example/acp",
                version: installableVersion,
                bin: { "example-agent": "dist/cli.js" },
              }),
            }),
          ),
        );

      const running = yield* makeCatalog(Effect.succeed(false));
      const session = yield* Scope.make();
      yield* resolveVersion(running, "1.0.0").pipe(Scope.provide(session));
      yield* resolveVersion(running, "2.0.0").pipe(Effect.scoped);
      expect(yield* installedVersions).toEqual(["1.0.0", "2.0.0"]);

      yield* Scope.close(session, Exit.void);
      yield* resolveVersion(running, "3.0.0").pipe(Effect.scoped);
      expect(yield* installedVersions).toEqual(["3.0.0"]);

      yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        platform: "linux",
        architecture: "x64",
      });
      yield* resolveVersion(running, "4.0.0").pipe(Effect.scoped);
      expect(yield* installedVersions).toEqual(["3.0.0", "4.0.0"]);

      const other = yield* makeCatalog(Effect.succeed(true));
      yield* resolveVersion(other, "5.0.0").pipe(Effect.scoped);
      expect(yield* installedVersions).toEqual(["3.0.0", "4.0.0", "5.0.0"]);

      // The other server installs 6.0.0 and exits after this start read the 5.0.0 receipt.
      let otherServerRunning = true;
      const starting = yield* makeCatalog(
        Effect.suspend(() => {
          if (!otherServerRunning) return Effect.succeed(false);
          otherServerRunning = false;
          return resolveVersion(other, "6.0.0").pipe(Effect.scoped, Effect.orDie, Effect.as(false));
        }),
      );
      // A reinstall would fail, so this resolves only if the 6.0.0 install survived the prune.
      yield* resolveVersion(starting, "6.0.0", "0.0.0").pipe(Effect.scoped);
      expect(yield* installedVersions).toEqual(["3.0.0", "6.0.0"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(current)))),
        ),
      ),
    );
  });

  it.effect("launches the managed uv command over a PATH command named after the agent", () => {
    const agent = makeAgent({
      uvx: { package: "fast-agent-acp==0.10.1", args: ["--acp"] },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-uv-path-collision-",
      });
      const toolchain = yield* makeFakeUvToolchain(cacheDir);
      const userBin = path.join(cacheDir, "user-bin");
      const userCommand = path.join(userBin, "example-agent");
      yield* fileSystem.makeDirectory(userBin, { recursive: true });
      yield* fileSystem.writeFileString(userCommand, "#!/bin/sh\n");
      yield* fileSystem.chmod(userCommand, 0o755);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });

      const resolved = yield* resolver.resolve(settings(), "/workspace", {
        ...toolchain.environment,
        PATH: `${userBin}:${toolchain.environment.PATH}`,
      });

      expect(resolved.spawn.command).toBe(toolchain.executablePath);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect("installs and reuses a registry binary in the managed cache", () => {
    const binaryBytes = new TextEncoder().encode("#!/bin/sh\necho example\n");
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "./bin/example-agent",
          args: ["acp"],
          sha256: "97b29a636d7ddf7bf3567ae4d48c0f2a9b03943fd808b6efbf74f1dd3db131b7",
        },
      },
    });
    const requests: Array<string> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-install-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const first = yield* resolver.resolve(settings(), "/workspace");
      const second = yield* resolver.resolve(settings(), "/workspace");

      expect(first.spawn.command).toBe(second.spawn.command);
      expect(first.spawn.command).toContain(
        "/tools/example-agent/1.2.3/linux-x86_64/bin/example-agent",
      );
      expect(yield* fileSystem.readFileString(first.spawn.command)).toBe(
        "#!/bin/sh\necho example\n",
      );
      expect(requests).toEqual([registryUrl, archiveUrl]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests.push(request.url);
          const response =
            request.url === registryUrl
              ? new Response(makeRegistry(agent))
              : new Response(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(binaryBytes.slice(0, 8));
                      controller.enqueue(binaryBytes.slice(8));
                      controller.close();
                    },
                  }),
                );
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
      ),
    );
  });

  it.effect("keeps a prepared binary ready after the registry advances its version", () => {
    const makeBinaryAgent = (version: string) => ({
      ...makeAgent({
        binary: {
          "linux-x86_64": {
            archive: `https://registry.test/example-agent-${version}.bin`,
            cmd: "./bin/example-agent",
          },
        },
      }),
      version,
    });
    let agent = makeBinaryAgent("1.2.3");
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-advance-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      yield* resolver.prepare({ agentId: agent.id });

      agent = makeBinaryAgent("1.2.4");
      yield* TestClock.adjust("6 minutes");
      yield* resolver.search({ query: "example" });

      expect(yield* resolver.inspect(settings())).toMatchObject({
        status: "ready",
        distribution: "binary",
      });
      const resolved = yield* resolver.resolve(settings(), "/workspace", {});
      expect(resolved.spawn.command).toContain(
        "/tools/example-agent/1.2.4/linux-x86_64/bin/example-agent",
      );
      expect(yield* fileSystem.readFileString(resolved.spawn.command)).toBe(
        "#!/bin/sh\necho 1.2.4\n",
      );

      expect(yield* resolver.uninstallManagedBinary({ agentId: agent.id })).toMatchObject({
        removed: true,
      });
      expect(yield* resolver.inspect(settings())).toMatchObject({ status: "unprepared" });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                request.url === registryUrl
                  ? makeRegistry(agent)
                  : `#!/bin/sh\necho ${agent.version}\n`,
              ),
            ),
          ),
        ),
      ),
    );
  });

  it.effect(
    "prepares the registry version despite an older PATH binary and permits explicit overrides",
    () => {
      const binaryBytes = new TextEncoder().encode("#!/bin/sh\necho managed\n");
      const agent = makeAgent({
        binary: {
          "linux-x86_64": {
            archive: archiveUrl,
            cmd: "./bin/example-agent",
            args: ["acp"],
            sha256: "e1eb7c905b91c400af2ec858628aec22866bfda1383b93ceb73ae01d9769fb31",
          },
        },
      });
      const requests: Array<string> = [];
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-registry-system-",
        });
        const systemBinDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-registry-system-bin-",
        });
        const systemBinary = path.join(systemBinDir, "example-agent");
        yield* fileSystem.writeFileString(systemBinary, "#!/bin/sh\necho system\n");
        yield* fileSystem.chmod(systemBinary, 0o755);
        const environment = { PATH: systemBinDir };

        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        }).pipe(Effect.provideService(HostProcess.Environment, environment));
        yield* resolver.search({ query: "example" });
        expect(yield* resolver.inspect(settings(), environment)).toMatchObject({
          status: "unprepared",
        });

        const overridden = settings({ commandPath: systemBinary });
        expect(yield* resolver.inspect(overridden, environment)).toMatchObject({
          status: "ready",
          version: null,
        });
        const custom = yield* resolver.resolve(overridden, "/workspace", environment);
        expect(custom.spawn.command).toBe(systemBinary);
        expect(custom.spawn.args).toEqual(["acp"]);
        expect(requests).toEqual([registryUrl]);

        yield* resolver.prepare({ agentId: "example-agent" });
        const resolved = yield* resolver.resolve(settings(), "/workspace", environment);
        expect(resolved.spawn.command).not.toBe(systemBinary);
        expect(yield* fileSystem.readFileString(resolved.spawn.command)).toBe(
          "#!/bin/sh\necho managed\n",
        );
        expect(yield* fileSystem.readFileString(systemBinary)).toBe("#!/bin/sh\necho system\n");

        const inspection = yield* resolver.inspect(settings(), environment);
        expect(inspection).toMatchObject({
          status: "ready",
          distribution: "binary",
          version: "1.2.3",
        });

        expect(requests).toEqual([registryUrl, registryUrl, archiveUrl]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((request) => {
            requests.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url === registryUrl
                  ? new Response(makeRegistry(agent))
                  : new Response(binaryBytes.buffer as ArrayBuffer),
              ),
            );
          }),
        ),
      );
    },
  );

  it.effect("installs a tar archive with a root entry and a listing larger than 1 MiB", () => {
    const downloadUrl = "https://registry.test/agent.tar.gz";
    const agent = makeAgent({
      binary: { "linux-x86_64": { archive: downloadUrl, cmd: "./agent" } },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-root-entry-" });
      const source = `${cacheDir}/source`;
      yield* fileSystem.makeDirectory(source);
      yield* fileSystem.writeFileString(`${source}/agent`, "#!/bin/sh\necho managed\n");
      // 5,000 long names list past the generic 1 MiB command output cap.
      const entries = `${source}/entries`;
      yield* fileSystem.makeDirectory(entries);
      yield* Effect.forEach(
        Array.from({ length: 5_000 }, (_, index) => index),
        (index) => fileSystem.writeFileString(`${entries}/${index}-${"e".repeat(240)}`, ""),
        { concurrency: 16 },
      );
      const archivePath = `${cacheDir}/agent.tar.gz`;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const tar = yield* spawner.spawn(
        ChildProcess.make("tar", ["-czf", archivePath, "-C", source, "."]),
      );
      expect(yield* tar.exitCode).toBe(0);
      const archive = yield* fileSystem.readFile(archivePath);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url === registryUrl
                  ? new Response(makeRegistry(agent))
                  : new Response(archive),
              ),
            ),
          ),
        ),
      );
      yield* resolver.prepare({ agentId: agent.id });
      const resolved = yield* resolver.resolve(settings(), "/workspace", {});
      expect(resolved.spawn.command).toBe(
        yield* fileSystem.realPath(`${cacheDir}/tools/example-agent/1.2.3/linux-x86_64/agent`),
      );
      expect(yield* fileSystem.readFileString(resolved.spawn.command)).toBe(
        "#!/bin/sh\necho managed\n",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          TestProviderHost.layer().pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.LinuxLibc, "gnu"),
    );
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "leaves the mode of a file outside the install root when the command links to it",
    () => {
      const downloadUrl = "https://registry.test/agent.tar.gz";
      const agent = makeAgent({
        binary: { "linux-x86_64": { archive: downloadUrl, cmd: "./agent" } },
      });
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-outside-link-",
        });
        const outsideFile = `${cacheDir}/outside`;
        yield* fileSystem.writeFileString(outsideFile, "private\n");
        yield* fileSystem.chmod(outsideFile, 0o600);
        const source = `${cacheDir}/source`;
        yield* fileSystem.makeDirectory(source);
        yield* fileSystem.symlink(outsideFile, `${source}/agent`);
        const archivePath = `${cacheDir}/agent.tar.gz`;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tar = yield* spawner.spawn(
          ChildProcess.make("tar", ["-czf", archivePath, "-C", source, "agent"]),
        );
        expect(yield* tar.exitCode).toBe(0);
        const archive = yield* fileSystem.readFile(archivePath);
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  request.url === registryUrl
                    ? new Response(makeRegistry(agent))
                    : new Response(archive),
                ),
              ),
            ),
          ),
        );

        const error = yield* resolver.prepare({ agentId: agent.id }).pipe(Effect.flip);

        expect(error.reason).toBe("archive_invalid");
        expect((yield* fileSystem.stat(outsideFile)).mode & 0o777).toBe(0o600);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            TestProviderHost.layer().pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.LinuxLibc, "gnu"),
      );
    },
  );

  it.effect("searches compatible agents with deterministic ranking and bounded metadata", () => {
    const exact = {
      ...makeAgent({ npx: { package: "@example/acp@1.2.3" } }),
      id: "codex-acp",
      name: "Codex",
      authors: ["OpenAI", "Zed Industries"],
      license: "Apache-2.0",
      website: "https://example.test/codex",
      repository: "https://example.test/codex/source",
      icon: "https://example.test/codex.svg",
    } satisfies AcpRegistrySupport.AcpRegistryAgent;
    const descriptionMatch = {
      ...makeAgent({ npx: { package: "other-agent@1.2.3" } }),
      id: "other-agent",
      name: "Other Agent",
      description: "An adapter for Codex workflows",
    } satisfies AcpRegistrySupport.AcpRegistryAgent;
    const incompatible = {
      ...makeAgent({
        binary: {
          "darwin-aarch64": { archive: archiveUrl, cmd: "agent" },
        },
      }),
      id: "darwin-only",
      name: "Codex Darwin",
    } satisfies AcpRegistrySupport.AcpRegistryAgent;

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-search-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(
        // npm is not on PATH; its agents must still be listed.
        Effect.provideService(SpawnExecutableResolution, async () => undefined),
      );
      const result = yield* resolver.search({ query: "codex" });

      expect(result.agents.map((agent) => agent.id)).toEqual(["codex-acp", "other-agent"]);
      expect(result.agents[0]).toMatchObject({
        authors: ["OpenAI", "Zed Industries"],
        distribution: "npx",
        integrity: "registry",
        license: "Apache-2.0",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  version: "1.0.0",
                  agents: [descriptionMatch, incompatible, exact],
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("discards registry agents with blank names or unsafe versions", () => {
    const distribution = {
      binary: {
        "linux-x86_64": { archive: archiveUrl, cmd: "example-agent" },
      },
    } satisfies AcpRegistrySupport.AcpRegistryAgent["distribution"];
    const valid = makeAgent(distribution);
    const blankName = { ...valid, id: "blank-name", name: "   " };
    const blankVersion = { ...valid, id: "blank-version", version: "\t" };
    const parentVersion = { ...valid, id: "parent-version", version: ".." };
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-blank-fields-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const result = yield* resolver.search({ query: "" });

      expect(result.agents.map((agent) => agent.id)).toEqual([valid.id]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  version: "1.0.0",
                  agents: [blankName, blankVersion, parentVersion, valid],
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("ignores unpinned runner recipes from the registry", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@latest" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-unpinned-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const result = yield* resolver.search({ query: "" });

      expect(result.agents).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect("verifies declared SHA-256 before installing a binary", () => {
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "example-agent",
          sha256: "0".repeat(64),
        },
      },
    });
    const binaryBytes = new TextEncoder().encode("not the declared binary");

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-checksum-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const error = yield* resolver.prepare({ agentId: agent.id }).pipe(Effect.flip);

      expect(error.reason).toBe("checksum_mismatch");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              request.url === registryUrl
                ? new Response(makeRegistry(agent))
                : new Response(binaryBytes.buffer as ArrayBuffer),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("falls back to a valid cached registry index when refresh fails", () => {
    const agent = makeAgent({
      npx: {
        package: "@example/acp@1.2.3",
        args: ["--stdio"],
      },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-cache-",
      });
      const registryDirectory = `${cacheDir}/acp-registry`;
      yield* fileSystem.makeDirectory(registryDirectory, { recursive: true });
      yield* fileSystem.writeFileString(`${registryDirectory}/registry.json`, makeRegistry(agent));
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const resolved = yield* resolver.resolve(settings(), "/workspace", toolchain.environment);

      expect(resolved.spawn).toMatchObject({
        command: toolchain.executablePath,
        args: ["--stdio"],
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("unavailable", { status: 503 })),
          ),
        ),
      ),
    );
  });

  it.effect("rejects unsafe command paths before downloading an archive", () => {
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "../outside",
        },
      },
    });
    const requests: Array<string> = [];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-invalid-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const error = yield* resolver.resolve(settings(), "/workspace").pipe(Effect.flip);

      expect(error.reason).toBe("archive_invalid");
      expect(requests).toEqual([registryUrl]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent))),
          );
        }),
      ),
    );
  });

  it.effect("uses the effective provider environment for inspection and resolution", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-effective-env-",
      });
      const registryDirectory = `${cacheDir}/acp-registry`;
      yield* fileSystem.makeDirectory(registryDirectory, { recursive: true });
      yield* fileSystem.writeFileString(`${registryDirectory}/registry.json`, makeRegistry(agent));
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);

      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const hostInspection = yield* resolver.inspect(settings());
      const providerEnvironment = toolchain.environment;
      const instanceInspection = yield* resolver.inspect(settings(), providerEnvironment);
      const resolved = yield* resolver.resolve(settings(), "/workspace", providerEnvironment);

      expect(hostInspection).toMatchObject({ status: "missing_runner", runner: "npm" });
      expect(instanceInspection).toMatchObject({ status: "ready", distribution: "npx" });
      expect(resolved.spawn).toMatchObject({
        command: toolchain.executablePath,
        env: { PATH: expect.stringMatching(new RegExp(`^${toolchain.globalBin}:`, "u")) },
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver(
          (request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
          { PATH: "" },
        ),
      ),
    );
  });

  it.effect.each([
    { name: "registry", source: "registry", agentId: "example-agent", referenced: true },
    { name: "local command", source: "local", agentId: "example-agent", referenced: false },
  ] as const)(
    "checks $name references before uninstalling only managed binaries",
    ({ source, agentId, referenced }) => {
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-registry-uninstall-",
        });
        const agentRoot = `${cacheDir}/tools/example-agent`;
        const runnerCache = `${cacheDir}/external-npx-cache/example-agent/package.json`;
        yield* fileSystem.makeDirectory(`${agentRoot}/1.2.3/linux-x86_64`, { recursive: true });
        yield* fileSystem.writeFileString(`${agentRoot}/1.2.3/linux-x86_64/agent`, "binary");
        yield* fileSystem.makeDirectory(`${cacheDir}/external-npx-cache/example-agent`, {
          recursive: true,
        });
        yield* fileSystem.writeFileString(runnerCache, "{}");

        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        });
        const hostSettings = yield* TestProviderHost.TestProviderHostSettings;
        const instanceId = ProviderInstanceId.make("uninstall-reference");
        yield* hostSettings.set({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Uninstall reference",
              enabled: true,
              config: {
                agentId,
                commandPath: "/local/agent",
                ...(source ? { source } : {}),
              },
            },
          },
        });
        const first = yield* resolver.uninstallManagedBinary({ agentId: "example-agent" });
        expect(first).toEqual({ agentId: "example-agent", removed: !referenced });
        expect(yield* fileSystem.exists(agentRoot)).toBe(referenced);
        yield* hostSettings.set(DEFAULT_SERVER_SETTINGS);
        const second = yield* resolver.uninstallManagedBinary({ agentId: "example-agent" });

        expect(second).toEqual({ agentId: "example-agent", removed: referenced });
        expect(yield* resolver.uninstallManagedBinary({ agentId: "example-agent" })).toEqual({
          agentId: "example-agent",
          removed: false,
        });
        expect(yield* fileSystem.exists(agentRoot)).toBe(false);
        expect(yield* fileSystem.exists(runnerCache)).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response("unused"))),
          ),
        ),
      );
    },
  );

  it.effect("resolves an installed agent while another agent's download is still running", () => {
    const slowArchiveUrl = "https://registry.test/slow-agent.bin";
    const agent = makeAgent({
      binary: { "linux-x86_64": { archive: archiveUrl, cmd: "./bin/example-agent" } },
    });
    const slowAgent = {
      ...agent,
      distribution: {
        binary: { "linux-x86_64": { archive: slowArchiveUrl, cmd: "./bin/slow-agent" } },
      },
      id: "slow-agent",
      name: "Slow Agent",
    };
    const binaryBytes = new TextEncoder().encode("#!/bin/sh\necho example\n");
    return Effect.gen(function* () {
      const downloadStarted = yield* Deferred.make<void>();
      const releaseDownload = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-registry-parallel-install-",
        });
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        });

        yield* resolver.resolve(settings(), "/workspace");

        const prepareFiber = yield* resolver
          .prepare({ agentId: slowAgent.id })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(downloadStarted);

        const resolved = yield* resolver.resolve(settings(), "/workspace");
        expect(resolved.spawn.command).toContain(
          "/tools/example-agent/1.2.3/linux-x86_64/bin/example-agent",
        );
        expect(prepareFiber.pollUnsafe()).toBeUndefined();

        yield* Deferred.succeed(releaseDownload, undefined);
        expect(yield* Fiber.join(prepareFiber)).toMatchObject({ prepared: true });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((request) => {
            if (request.url === registryUrl) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ version: "1.0.0", agents: [slowAgent, agent] })),
                ),
              );
            }
            const response = HttpClientResponse.fromWeb(
              request,
              new Response(binaryBytes.buffer as ArrayBuffer),
            );
            if (request.url !== slowArchiveUrl) return Effect.succeed(response);
            return Deferred.succeed(downloadStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDownload)),
              Effect.as(response),
            );
          }),
        ),
      );
    });
  });

  it.effect("refreshes stale disk indexes with max-age, offline backoff, and invalidation", () => {
    const v1 = makeAgent({ npx: { package: "example-agent@1.0.0" } });
    const v2 = {
      ...makeAgent({ npx: { package: "example-agent@2.0.0" } }),
      version: "2.0.0",
    };
    let currentAgent = v2;
    let failNetwork = false;
    let requests = 0;

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-refresh-index-",
      });
      yield* fileSystem.makeDirectory(`${cacheDir}/acp-registry`, { recursive: true });
      yield* fileSystem.writeFileString(`${cacheDir}/acp-registry/registry.json`, makeRegistry(v1));

      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });

      expect(yield* resolver.inspect(settings())).toMatchObject({
        status: "ready",
        version: "1.2.3",
      });
      expect(requests).toBe(0);

      // Cold disk cache has no network timestamp, so refreshIndex fetches v2.
      expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
        true,
      );
      expect(requests).toBe(1);
      expect(yield* resolver.inspect(settings())).toMatchObject({
        status: "ready",
        version: "2.0.0",
      });

      // Within maxAgeMs, no network call happens.
      expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
        false,
      );
      expect(requests).toBe(1);

      // After invalidateIndex, an offline failure preserves in-memory v2 and backs off.
      yield* resolver.invalidateIndex();
      failNetwork = true;
      expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
        false,
      );
      expect(requests).toBe(2);
      expect(yield* resolver.inspect(settings())).toMatchObject({
        status: "ready",
        version: "2.0.0",
      });

      // Within failureBackoffMs, repeated background refreshes do not hammer the network.
      expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
        false,
      );
      expect(requests).toBe(2);

      // Explicit invalidateIndex clears backoff so the next refresh retries immediately.
      failNetwork = false;
      currentAgent = {
        ...makeAgent({ npx: { package: "example-agent@2.0.0", args: ["--flag"] } }),
        version: "2.0.0",
      };
      yield* resolver.invalidateIndex();
      expect(yield* resolver.refreshIndex({ maxAgeMs: 60_000, failureBackoffMs: 10_000 })).toBe(
        true,
      );
      expect(requests).toBe(3);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests += 1;
          if (failNetwork) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(makeRegistry(currentAgent))),
          );
        }),
      ),
    );
  });
});

describe("acpRegistryManagedBinaryDirectories", () => {
  it.effect("lists managed package and binary command directories", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-bins-",
      });
      const install = (agent: string, version: string, target: string, commandDirectory = "") =>
        fileSystem.makeDirectory(
          path.join(cacheDir, "tools", agent, version, target, commandDirectory),
          { recursive: true },
        );
      yield* install("kimi", "1.49.0", "linux-x86_64", "bin");
      yield* install("kimi", "1.50.0", "linux-x86_64", "cmd");
      yield* install("kimi", "1.50.0", "darwin-aarch64");
      yield* install("other-agent", "0.2.0", "darwin-aarch64");
      const globalBin = path.join(cacheDir, "tools", "gemini", "0.56.0", "npm", "bin");
      const geminiCommand = path.join(globalBin, "gemini");
      const receiptsDirectory = path.join(cacheDir, "acp-registry", "package-installs");
      yield* fileSystem.makeDirectory(globalBin, { recursive: true });
      yield* fileSystem.makeDirectory(receiptsDirectory, { recursive: true });
      yield* fileSystem.writeFileString(geminiCommand, "#!/bin/sh\n");
      yield* fileSystem.chmod(geminiCommand, 0o755);
      yield* fileSystem.writeFileString(
        path.join(receiptsDirectory, "gemini.json"),
        encodeUnknownJson({
          agentId: "gemini",
          agentVersion: "0.56.0",
          distribution: "npx",
          packageSpec: "@google/gemini-cli@0.56.0",
          managerPath: "/usr/bin/npm",
          binDirectory: globalBin,
          executablePath: geminiCommand,
          packageRoot: path.join(
            cacheDir,
            "tools",
            "gemini",
            "0.56.0",
            "npm",
            "lib",
            "node_modules",
            "@google",
            "gemini-cli",
          ),
          packageVersion: "0.56.0",
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(cacheDir, "acp-registry", "registry.json"),
        encodeUnknownJson({
          version: "1.0.0",
          agents: [
            {
              ...makeAgent({
                binary: {
                  "linux-x86_64": { archive: archiveUrl, cmd: "bin/kimi" },
                },
              }),
              id: "kimi",
              name: "Kimi",
              version: "1.49.0",
            },
            {
              ...makeAgent({
                binary: {
                  "linux-x86_64": { archive: archiveUrl, cmd: "cmd/kimi" },
                },
              }),
              id: "kimi",
              name: "Kimi",
              version: "1.50.0",
            },
          ],
        }),
      );

      const directories = yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
        cacheDir,
        toolsDir: path.join(cacheDir, "tools"),
        platform: "linux",
        architecture: "x64",
      });
      expect(directories).toEqual([
        globalBin,
        path.join(cacheDir, "tools", "kimi", "1.50.0", "linux-x86_64", "cmd"),
        path.join(cacheDir, "tools", "kimi", "1.49.0", "linux-x86_64", "bin"),
      ]);

      const missing = yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
        cacheDir: path.join(cacheDir, "does-not-exist"),
        toolsDir: path.join(cacheDir, "does-not-exist", "tools"),
        platform: "linux",
        architecture: "x64",
      });
      expect(missing).toEqual([]);
    }).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(HostProcess.LinuxLibc, "gnu"),
    ),
  );
});

describe("on a Windows host", () => {
  // Node's report walks worker threads and can corrupt the heap on Windows (nodejs/node#67133).
  it.effect("never builds a Node diagnostic report to detect Linux libc", () => {
    const getReport = vi.spyOn(process.report, "getReport");
    return Effect.gen(function* () {
      const cacheDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        platform: "win32",
        architecture: "x64",
      });
      expect(getReport).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          TestProviderHost.layer().pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Architecture, "x64"),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no network")),
          ),
        ),
      ),
      Effect.ensuring(Effect.sync(() => getReport.mockRestore())),
    );
  });
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoreZip(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly content: string;
    readonly unixMode: number;
    readonly createSystem?: number;
  }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localChunks: Array<Uint8Array> = [];
  const centralChunks: Array<Uint8Array> = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = encoder.encode(entry.content);
    const checksum = crc32(dataBytes);
    const createSystem = entry.createSystem ?? 3;
    const externalAttr = ((entry.unixMode & 0xffff) << 16) >>> 0;

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, dataBytes.length, true);
    localView.setUint32(22, dataBytes.length, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localChunks.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, (createSystem << 8) | 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, dataBytes.length, true);
    centralView.setUint32(24, dataBytes.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(38, externalAttr, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralChunks.push(central);

    offset += local.length;
  }

  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);

  const totalSize = offset + centralSize + eocd.length;
  const result = new Uint8Array(totalSize);
  let cursor = 0;
  for (const chunk of [...localChunks, ...centralChunks, eocd]) {
    result.set(chunk, cursor);
    cursor += chunk.length;
  }
  return result;
}

describe("archive listing validation", () => {
  it("validates tar entry paths and types across GNU, BSD, and Windows tar output", () => {
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "./\n./bin/\n./bin/my agent\n./plain -> file\n./how to link to agent\n",
        [
          "drwxr-xr-x  0 root root   0 Jan  1 00:00 ./",
          "drwxr-xr-x+ 0 root root   0 Jan  1 00:00 ./bin/",
          "-rwxr-xr-x@ 0 root root  18 Jan  1 00:00 ./bin/my agent",
          "-rw-r--r--. 0 root root   5 Jan  1 00:00 ./plain -> file",
          "-rw-r--r--  0 root root   5 Jan  1 00:00 ./how to link to agent",
        ].join("\n"),
      ),
    ).toBe(true);

    expect(AcpRegistrySupport.validateTarArchiveListing("", "")).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "agent\nlink\n",
        "-rwxr-xr-x 0 0 0 10 Jan 1 00:00 agent\nlrwxrwxrwx 0 0 0 0 Jan 1 00:00 link -> ../outside\n",
      ),
    ).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "agent\nhard\n",
        "-rwxr-xr-x 0 0 0 10 Jan 1 00:00 agent\nhrw-r--r-- 0 0 0 0 Jan 1 00:00 hard link to agent\n",
      ),
    ).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "agent\nhard\n",
        "-rwxr-xr-x 0 0 0 10 Jan 1 00:00 agent\n-rw-r--r-- 0 0 0 10 Jan 1 00:00 hard link to agent\n",
      ),
    ).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "hard\n",
        "-rw-r--r-- 0 0 0 10 Jan 1 00:00 hard link to dir/a hard\n",
      ),
    ).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "pipe\n",
        "prw-r--r-- 0 0 0 0 Jan 1 00:00 pipe\n",
      ),
    ).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing("dev\n", "crw-r--r-- 0 0 0 0 Jan 1 00:00 dev\n"),
    ).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "agent\n",
        "-rwxr-xr-x 0 0 0 10 Jan 1 00:00 agent\n-rw-r--r-- 0 0 0 10 Jan 1 00:00 extra\n",
      ),
    ).toBe(false);
    expect(
      AcpRegistrySupport.validateTarArchiveListing(
        "../escape\n",
        "-rwxr-xr-x 0 0 0 10 Jan 1 00:00 ../escape\n",
      ),
    ).toBe(false);
  });

  it("validates zipinfo listings and rejects symlinks, special files, and line injection", () => {
    expect(
      AcpRegistrySupport.validateZipArchiveListing(
        "dir/\nagent\nwin.exe\nzero\n",
        [
          "Archive:  /tmp/agent.zip",
          "Zip file size: 420 bytes, number of entries: 4",
          "drwxr-xr-x  2.0 unx        0 b- stor 80-Jan-01 00:00 dir/",
          "-rwxr-xr-x  2.0 unx       18 bx stor 80-Jan-01 00:00 agent",
          "-rw-a--     2.0 fat        2 b- stor 80-Jan-01 00:00 win.exe",
          "?rw-------  2.0 unx        1 b- stor 80-Jan-01 00:00 zero",
          "4 files, 21 bytes uncompressed, 21 bytes compressed:  0.0%",
        ].join("\n"),
      ),
    ).toBe(true);

    expect(
      AcpRegistrySupport.validateZipArchiveListing(
        "asi-link\n",
        [
          "Archive:  /tmp/agent.zip",
          "Zip file size: 120 bytes, number of entries: 1",
          "?---------  2.0 unx       10 bx stor 80-Jan-01 00:00 asi-link",
          "1 file, 10 bytes uncompressed, 10 bytes compressed:  0.0%",
        ].join("\n"),
      ),
    ).toBe(false);

    expect(
      AcpRegistrySupport.validateZipArchiveListing(
        "asi-link-dd\n",
        [
          "Archive:  /tmp/agent.zip",
          "Zip file size: 120 bytes, number of entries: 1",
          "?---------  2.0 unx       10 bX stor 80-Jan-01 00:00 asi-link-dd",
          "1 file, 10 bytes uncompressed, 10 bytes compressed:  0.0%",
        ].join("\n"),
      ),
    ).toBe(false);

    expect(
      AcpRegistrySupport.validateZipArchiveListing(
        "Empty zipfile.\n",
        [
          "Archive:  /tmp/empty.zip",
          "Zip file size: 22 bytes, number of entries: 0",
          "Empty zipfile.",
        ].join("\n"),
      ),
    ).toBe(false);

    expect(
      AcpRegistrySupport.validateZipArchiveListing(
        "agent\nescape\n",
        [
          "Archive:  /tmp/agent.zip",
          "Zip file size: 200 bytes, number of entries: 2",
          "-rwxr-xr-x  2.0 unx       18 b- stor 80-Jan-01 00:00 agent",
          "lrwxrwxrwx  2.0 unx       10 b- stor 80-Jan-01 00:00 escape",
          "2 files, 28 bytes uncompressed, 28 bytes compressed:  0.0%",
        ].join("\n"),
      ),
    ).toBe(false);

    expect(
      AcpRegistrySupport.validateZipArchiveListing(
        "fifo\n",
        [
          "Archive:  /tmp/agent.zip",
          "Zip file size: 120 bytes, number of entries: 1",
          "prw-r--r--  2.0 unx        0 b- stor 80-Jan-01 00:00 fifo",
          "1 file, 0 bytes uncompressed, 0 bytes compressed:  0.0%",
        ].join("\n"),
      ),
    ).toBe(false);

    expect(
      AcpRegistrySupport.validateZipArchiveListing(
        "dir/file\nfake\n",
        [
          "Archive:  /tmp/agent.zip",
          "Zip file size: 180 bytes, number of entries: 1",
          "-rwxr-xr-x  2.0 unx        2 b- stor 80-Jan-01 00:00 dir/file",
          "fake",
          "1 file, 2 bytes uncompressed, 2 bytes compressed:  0.0%",
        ].join("\n"),
      ),
    ).toBe(false);
  });

  it.effect("rejects a zip archive with a symlink directory before extraction", () => {
    const hostPlatform = HostProcess.Platform.defaultValue();
    const targetPlatform =
      hostPlatform === "win32"
        ? "windows-x86_64"
        : hostPlatform === "darwin"
          ? "darwin-aarch64"
          : "linux-x86_64";
    const arch = hostPlatform === "darwin" ? "arm64" : "x64";
    const cmdName = hostPlatform === "win32" ? "agent.exe" : "agent";
    const downloadUrl = "https://registry.test/agent.zip";
    const agent = makeAgent({
      binary: { [targetPlatform]: { archive: downloadUrl, cmd: `./${cmdName}` } },
    });

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-zip-symlink-",
      });
      const outsideDir = path.join(cacheDir, "outside");
      yield* fileSystem.makeDirectory(outsideDir);
      const archive = buildStoreZip([
        { name: cmdName, content: "#!/bin/sh\necho ok\n", unixMode: 0o100755 },
        { name: "escape", content: outsideDir, unixMode: 0o120777 },
        { name: "escape/pwned.txt", content: "escaped\n", unixMode: 0o100644 },
      ]);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: path.join(cacheDir, "tools"),
        registryUrl,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url === registryUrl
                  ? new Response(makeRegistry(agent))
                  : new Response(archive),
              ),
            ),
          ),
        ),
      );

      const error = yield* resolver.prepare({ agentId: agent.id }).pipe(Effect.flip);

      expect(error.reason).toBe("archive_invalid");
      expect(yield* fileSystem.exists(path.join(outsideDir, "pwned.txt"))).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          TestProviderHost.layer().pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Platform, hostPlatform),
      Effect.provideService(HostProcess.Architecture, arch),
      Effect.provideService(HostProcess.LinuxLibc, "gnu"),
    );
  });

  it.effect(
    "installs a zip archive with regular Unix and FAT entries despite archive tool env overrides",
    () => {
      const hostPlatform = HostProcess.Platform.defaultValue();
      const targetPlatform =
        hostPlatform === "win32"
          ? "windows-x86_64"
          : hostPlatform === "darwin"
            ? "darwin-aarch64"
            : "linux-x86_64";
      const arch = hostPlatform === "darwin" ? "arm64" : "x64";
      const cmdName = hostPlatform === "win32" ? "agent.exe" : "agent";
      const downloadUrl = "https://registry.test/agent-clean.zip";
      const agent = makeAgent({
        binary: { [targetPlatform]: { archive: downloadUrl, cmd: `./${cmdName}` } },
      });

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-zip-valid-",
        });
        const archive = buildStoreZip([
          { name: cmdName, content: "#!/bin/sh\necho ok\n", unixMode: 0o100755 },
          { name: "README.txt", content: "hello\n", unixMode: 0 },
          { name: "win.txt", content: "fat\n", unixMode: 0, createSystem: 0 },
        ]);
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: path.join(cacheDir, "tools"),
          registryUrl,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  request.url === registryUrl
                    ? new Response(makeRegistry(agent))
                    : new Response(archive),
                ),
              ),
            ),
          ),
        );

        yield* resolver.prepare({ agentId: agent.id });
        const installed = path.join(
          cacheDir,
          "tools",
          "example-agent",
          "1.2.3",
          targetPlatform,
          cmdName,
        );
        expect(yield* fileSystem.readFileString(installed)).toBe("#!/bin/sh\necho ok\n");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            TestProviderHost.layer().pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
        Effect.provideService(HostProcess.Platform, hostPlatform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(HostProcess.LinuxLibc, "gnu"),
        Effect.provideService(HostProcess.Environment, {
          ...HostProcess.Environment.defaultValue(),
          TAR_OPTIONS: "--verbose",
          UNZIP: "-l",
          UNZIPOPT: "-l",
          ZIPINFO: "--t",
          ZIPINFOOPT: "--t",
        }),
      );
    },
  );

  it.effect("rejects a tar archive containing a hardlink entry alongside a valid command", () => {
    const hostPlatform = HostProcess.Platform.defaultValue();
    const targetPlatform =
      hostPlatform === "win32"
        ? "windows-x86_64"
        : hostPlatform === "darwin"
          ? "darwin-aarch64"
          : "linux-x86_64";
    const arch = hostPlatform === "darwin" ? "arm64" : "x64";
    const cmdName = hostPlatform === "win32" ? "agent.exe" : "agent";
    const tarCommand = cliArchiveTarCommand(hostPlatform, HostProcess.Environment.defaultValue());
    const downloadUrl = "https://registry.test/agent-hardlink.tar.gz";
    const agent = makeAgent({
      binary: { [targetPlatform]: { archive: downloadUrl, cmd: `./${cmdName}` } },
    });

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-tar-hardlink-",
      });
      const source = path.join(cacheDir, "source");
      yield* fileSystem.makeDirectory(source);
      const commandFile = path.join(source, cmdName);
      yield* fileSystem.writeFileString(commandFile, "#!/bin/sh\necho ok\n");
      yield* fileSystem.link(commandFile, path.join(source, "hardlink-copy"));
      const archivePath = path.join(cacheDir, "agent.tar.gz");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const tar = yield* spawner.spawn(
        ChildProcess.make(tarCommand, [
          "-czf",
          archivePath,
          "-C",
          source,
          cmdName,
          "hardlink-copy",
        ]),
      );
      expect(yield* tar.exitCode).toBe(0);
      const archive = yield* fileSystem.readFile(archivePath);
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: path.join(cacheDir, "tools"),
        registryUrl,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url === registryUrl
                  ? new Response(makeRegistry(agent))
                  : new Response(archive),
              ),
            ),
          ),
        ),
      );

      const error = yield* resolver.prepare({ agentId: agent.id }).pipe(Effect.flip);

      expect(error.reason).toBe("archive_invalid");
      expect(
        yield* fileSystem.exists(
          path.join(cacheDir, "tools", "example-agent", "1.2.3", targetPlatform),
        ),
      ).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          TestProviderHost.layer().pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Platform, hostPlatform),
      Effect.provideService(HostProcess.Architecture, arch),
      Effect.provideService(HostProcess.LinuxLibc, "gnu"),
    );
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rejects a tar archive with a non-command symlink before extraction",
    () => {
      const downloadUrl = "https://registry.test/agent-non-cmd-symlink.tar.gz";
      const agent = makeAgent({
        binary: { "linux-x86_64": { archive: downloadUrl, cmd: "./agent" } },
      });
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-tar-symlink-",
        });
        const outsideFile = `${cacheDir}/outside.txt`;
        yield* fileSystem.writeFileString(outsideFile, "secret\n");
        const source = `${cacheDir}/source`;
        yield* fileSystem.makeDirectory(source);
        yield* fileSystem.writeFileString(`${source}/agent`, "#!/bin/sh\necho ok\n");
        yield* fileSystem.chmod(`${source}/agent`, 0o755);
        yield* fileSystem.symlink(outsideFile, `${source}/leaked-link`);
        const archivePath = `${cacheDir}/agent.tar.gz`;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tar = yield* spawner.spawn(
          ChildProcess.make("tar", ["-czf", archivePath, "-C", source, "agent", "leaked-link"]),
        );
        expect(yield* tar.exitCode).toBe(0);
        const archive = yield* fileSystem.readFile(archivePath);
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  request.url === registryUrl
                    ? new Response(makeRegistry(agent))
                    : new Response(archive),
                ),
              ),
            ),
          ),
        );

        const error = yield* resolver.prepare({ agentId: agent.id }).pipe(Effect.flip);

        expect(error.reason).toBe("archive_invalid");
        expect(yield* fileSystem.exists(`${cacheDir}/tools/example-agent/1.2.3/linux-x86_64`)).toBe(
          false,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            TestProviderHost.layer().pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Architecture, "x64"),
        Effect.provideService(HostProcess.LinuxLibc, "gnu"),
      );
    },
  );
});
