import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "@effect/platform-node/NodePath";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { AcpRegistrySettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Supervisor from "effect/Supervisor";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { prefersHttpMcpTransport } from "./mcpTransport.ts";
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
      }).pipe(Effect.provideService(HostProcess.Environment, hostEnvironment));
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

  it.effect("resolves a local executable path and inherits the host environment", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-local-path-" });
      const commandPath = `${cacheDir}/dsh wrapper`;
      yield* fileSystem.writeFileString(commandPath, "#!/bin/sh\n");
      yield* fileSystem.chmod(commandPath, 0o755);
      const environment = { PATH: "/unused", INHERITED: "host" };
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(Effect.provideService(HostProcess.Environment, environment));
      const resolved = yield* resolver.resolve(
        decodeAcpRegistrySettings({
          source: "local",
          commandPath: (yield* Path.Path).relative(process.cwd(), commandPath),
        }),
        "/workspace",
      );

      expect(resolved.spawn).toMatchObject({
        args: [],
        cwd: "/workspace",
        env: environment,
        shell: false,
      });
      expect((yield* Path.Path).isAbsolute(resolved.spawn.command)).toBe(true);
      expect(yield* fileSystem.realPath(resolved.spawn.command)).toBe(
        yield* fileSystem.realPath(commandPath),
      );
      expect(resolved.agent).toBeUndefined();

      yield* fileSystem.makeDirectory(`${cacheDir}/target/nested`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${cacheDir}/target/dsh wrapper`,
        "#!/bin/sh\necho target\n",
      );
      yield* fileSystem.chmod(`${cacheDir}/target/dsh wrapper`, 0o755);
      yield* fileSystem.symlink(`${cacheDir}/target/nested`, `${cacheDir}/link`);
      const symlinkCommand = `${cacheDir}/link/../dsh wrapper`;
      for (const command of [
        symlinkCommand,
        `${(yield* Path.Path).relative(process.cwd(), cacheDir)}/link/../dsh wrapper`,
      ]) {
        const throughSymlink = yield* resolver.resolve(
          decodeAcpRegistrySettings({ source: "local", commandPath: command }),
          "/workspace",
        );
        expect((yield* Path.Path).isAbsolute(throughSymlink.spawn.command)).toBe(true);
        expect(yield* fileSystem.readFileString(throughSymlink.spawn.command)).toBe(
          "#!/bin/sh\necho target\n",
        );
      }

      for (const extension of [".cmd", ".BAT"]) {
        const windowsResolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, async () => `C:\\bin\\dsh${extension}`),
        );
        const localSettings = decodeAcpRegistrySettings({ source: "local", commandPath: "dsh" });
        for (const failure of [
          yield* windowsResolver.inspect(localSettings).pipe(Effect.flip),
          yield* windowsResolver.resolve(localSettings, "/workspace").pipe(Effect.flip),
        ]) {
          expect(failure).toMatchObject({
            reason: "runner_unavailable",
            detail: expect.stringContaining("node.exe"),
          });
        }
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(layerResolver(() => Effect.die("unexpected registry request"))),
    ),
  );

  it.effect("resolves the local Command Code configurations the HTTP selector matches", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-command-code-",
      });
      const catalog = (executable: string) =>
        AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, () => executable),
          Effect.provide(NodePath.layerWin32),
        );

      const bare = decodeAcpRegistrySettings({ source: "local", commandPath: "cmdc" });
      expect(prefersHttpMcpTransport(bare)).toBe(true);
      expect(
        yield* (yield* catalog("C:\\bin\\cmdc.exe")).resolve(bare, "/workspace"),
      ).toMatchObject({ spawn: { command: "C:\\bin\\cmdc.exe", shell: false } });
      const windowsPath = yield* Path.Path.pipe(Effect.provide(NodePath.layerWin32));
      for (const drive of ["C:", "D:"]) {
        const command = `${drive}tools\\link\\..\\cmdc.exe`;
        expect(yield* (yield* catalog(command)).resolve(bare, "/workspace")).toMatchObject({
          spawn: {
            command: `${windowsPath.resolve(drive)}\\tools\\link\\..\\cmdc.exe`,
            shell: false,
          },
        });
      }
      // A bare name that PATHEXT resolves to a batch shim never launches, so the transport it
      // selects cannot matter: there is no session to attach MCP servers to.
      expect(
        yield* (yield* catalog("C:\\bin\\cmdc.cmd")).resolve(bare, "/workspace").pipe(Effect.flip),
      ).toMatchObject({ reason: "runner_unavailable" });

      const vendored = decodeAcpRegistrySettings({
        source: "local",
        commandPath: "node.exe",
        commandArgs: [
          "C:\\Users\\me\\.t3\\bin\\cmdcode\\node_modules\\command-code\\dist\\index.mjs",
          "acp",
        ],
      });
      expect(prefersHttpMcpTransport(vendored)).toBe(true);
      expect(
        yield* (yield* catalog("C:\\Program Files\\nodejs\\node.exe")).resolve(
          vendored,
          "/workspace",
        ),
      ).toMatchObject({ spawn: { command: "C:\\Program Files\\nodejs\\node.exe" } });
    }).pipe(
      Effect.scoped,
      Effect.provide(layerResolver(() => Effect.die("unexpected registry request"))),
    ),
  );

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

    it.effect("keeps glibc-only binaries for executable overrides and lists musl installs", () => {
      const requests: Array<string> = [];
      const glibcOnly = { "linux-x86_64": { ...gnu, args: ["acp"] } };
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { cacheDir, toolsDir, catalog } = yield* makeCatalog;
        const commandPath = `${cacheDir}/vtcode`;
        yield* fileSystem.writeFileString(commandPath, "#!/bin/sh\n");
        yield* fileSystem.chmod(commandPath, 0o755);
        const muslInstall = `${toolsDir}/example-agent/1.2.3/linux-x86_64-musl`;
        yield* fileSystem.makeDirectory(muslInstall, { recursive: true });
        yield* fileSystem.makeDirectory(`${toolsDir}/example-agent/1.2.3/linux-x86_64`);
        const overridden = settings({ commandPath });

        expect(yield* catalog.inspect(overridden)).toMatchObject({ status: "ready" });
        expect((yield* catalog.resolve(overridden, "/workspace", {})).spawn).toMatchObject({
          command: commandPath,
          args: ["acp"],
        });
        const managed = yield* Effect.flip(catalog.resolve(settings(), "/"));
        expect(managed.reason).toBe("unsupported_distribution");
        expect(requests).toEqual([registryUrl]);
        expect(
          yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
            cacheDir,
            toolsDir,
            platform: "linux",
            architecture: "x64",
          }),
        ).toEqual([muslInstall]);
        expect(
          AcpRegistrySupport.resolveAcpRegistryDistribution({
            agent: makeAgent({ binary: glibcOnly, npx: { package: "@example/acp@1.2.3" } }),
            preference: "auto",
            platformTarget: "linux-x86_64-musl",
          }),
        ).toMatchObject({ kind: "npx" });
      }).pipe(Effect.scoped, Effect.provide(muslLayer(makeAgent({ binary: glibcOnly }), requests)));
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

  it.effect("prunes unused managed npm versions after a successful upgrade", () => {
    const npmAgent = (version: string) => ({
      ...makeAgent({ npx: { package: `@example/acp@${version}` } }),
      version,
    });
    let agent = npmAgent("1.2.3");
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-npm-retention-" });
      const toolsDir = path.join(cacheDir, "tools");
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      });
      const install = (version: string, fail = false) =>
        Effect.gen(function* () {
          agent = npmAgent(version);
          yield* catalog.refreshIndex();
          return yield* catalog.resolve(settings(), cacheDir, {
            ...toolchain.environment,
            FAKE_NPM_MANIFEST: encodeUnknownJson({
              name: "@example/acp",
              version,
              bin: { "example-agent": "dist/cli.js" },
            }),
            ...(fail ? { FAKE_NPM_INSTALL_FAILURE_LINES: "1" } : {}),
          });
        });
      const prefix = (version: string) => path.join(toolsDir, "example-agent", version, "npm");
      const packageAt = (version: string) => path.join(prefix(version), "lib");
      yield* install("1.2.3").pipe(Effect.scoped);
      const [terminalPath] = yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
        cacheDir,
        toolsDir,
        platform: "linux",
        architecture: "x64",
      });
      expect(terminalPath).toBe(path.join(toolsDir, "example-agent", ".npm-terminal-bin"));
      const terminalCommand = path.join(terminalPath!, "example-agent");
      expect(yield* fs.realPath(terminalCommand)).toBe(
        yield* fs.realPath(path.join(prefix("1.2.3"), "bin", "example-agent")),
      );
      const lock = path.join(toolsDir, "example-agent", ".npm-install-lock");
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const deadPid = yield* Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make("/usr/bin/true"));
        yield* child.exitCode;
        return child.pid;
      }).pipe(Effect.scoped);
      yield* fs.makeDirectory(lock);
      yield* fs.writeFileString(path.join(lock, `${deadPid}-dead`), "");
      yield* install("1.2.4").pipe(Effect.scoped);
      expect(yield* fs.exists(lock)).toBe(false);
      // Simulate an exited owner whose PID now belongs to this test process.
      yield* fs.makeDirectory(lock);
      yield* fs.writeFileString(path.join(lock, `${process.pid}-${"0".repeat(48)}-dead`), "");
      yield* install("1.2.4").pipe(Effect.scoped);
      expect(yield* fs.exists(lock)).toBe(false);

      let retrySleepFiber: Fiber.Fiber<unknown, unknown> | undefined;
      let retrySleepBlocked = false;
      let resumeRetrySleepWaiter: (() => void) | undefined;
      const awaitRetrySleep = Effect.callback<void>((resume) => {
        if (retrySleepBlocked) {
          resume(Effect.void);
          return;
        }
        resumeRetrySleepWaiter = () => {
          resumeRetrySleepWaiter = undefined;
          resume(Effect.void);
        };
        return Effect.sync(() => {
          resumeRetrySleepWaiter = undefined;
        });
      });
      const testClock = yield* Clock.Clock;
      const retrySleepClock: Clock.Clock = {
        ...testClock,
        sleep: (duration) =>
          Duration.toMillis(duration) === 500
            ? Effect.withFiber((fiber) => {
                retrySleepFiber = fiber;
                return testClock.sleep(duration).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (retrySleepFiber === fiber) {
                        retrySleepFiber = undefined;
                        retrySleepBlocked = false;
                      }
                    }),
                  ),
                );
              })
            : testClock.sleep(duration),
      };
      const retrySleepSupervisor: Supervisor.Supervisor = {
        onStart: () => {},
        onEnd: (fiber) => {
          if (fiber === retrySleepFiber) {
            retrySleepFiber = undefined;
            retrySleepBlocked = false;
          }
        },
        onBlock: (fiber, blockedOn) => {
          if (fiber === retrySleepFiber && Latch.isLatch(blockedOn)) {
            retrySleepBlocked = true;
            const resume = resumeRetrySleepWaiter;
            if (resume !== undefined) queueMicrotask(resume);
          }
        },
        onUnblock: (fiber) => {
          if (fiber === retrySleepFiber) {
            retrySleepBlocked = false;
          }
        },
      };
      const liveOwner = path.join(lock, `${process.pid}-feed`);
      yield* fs.makeDirectory(lock);
      yield* fs.writeFileString(liveOwner, "");
      const waitingCatalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      });
      agent = npmAgent("1.2.3");
      yield* waitingCatalog.refreshIndex();
      const waiting = yield* waitingCatalog
        .resolve(settings(), cacheDir, toolchain.environment)
        .pipe(
          Effect.scoped,
          Effect.provideService(Clock.Clock, retrySleepClock),
          Effect.provide(Supervisor.layer(retrySleepSupervisor)),
          Effect.forkChild,
        );
      yield* awaitRetrySleep;
      yield* TestClock.adjust("31 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      expect(yield* fs.exists(liveOwner)).toBe(true);
      yield* awaitRetrySleep;
      yield* fs.remove(lock, { recursive: true });
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(waiting)).agent?.version).toBe("1.2.3");

      const failed = yield* install("1.2.5", true).pipe(Effect.flip);
      expect(failed.reason).toBe("install_failed");
      expect(yield* fs.exists(packageAt("1.2.3"))).toBe(true);
      expect(yield* fs.exists(packageAt("1.2.4"))).toBe(true);

      const selected = yield* install("1.2.5");
      expect(selected.spawn.command).toBe(path.join(prefix("1.2.5"), "bin", "example-agent"));
      expect(yield* fs.exists(packageAt("1.2.4"))).toBe(true);
      expect(yield* fs.exists(packageAt("1.2.3"))).toBe(false);
      // A shell from an older T3 build has the pruned version's bin directory on PATH.
      const legacyCommand = path.join(prefix("1.2.3"), "bin", "example-agent");
      expect(yield* fs.realPath(legacyCommand)).toBe(yield* fs.realPath(selected.spawn.command));
      const legacyTerminal = yield* spawner.spawn(
        ChildProcess.make("/bin/sh", ["-c", "example-agent"], {
          env: { PATH: `${path.join(prefix("1.2.3"), "bin")}:/usr/bin:/bin` },
        }),
      );
      expect(Number(yield* legacyTerminal.exitCode)).toBe(0);
      expect(yield* fs.realPath(terminalCommand)).toBe(yield* fs.realPath(selected.spawn.command));
      const otherCatalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      });
      agent = npmAgent("1.2.4");
      const sibling = path.join(path.dirname(prefix("1.2.4")), "linux-x86_64");
      yield* fs.makeDirectory(sibling);
      yield* Effect.gen(function* () {
        // A separate catalog can resolve an old version before the child has started.
        yield* otherCatalog.refreshIndex();
        const older = yield* otherCatalog.resolve(settings(), cacheDir, toolchain.environment);
        expect(older.agent?.version).toBe("1.2.4");
        // Resolving an older cached version must not move the active terminal link backwards.
        expect(yield* fs.realPath(terminalCommand)).toBe(
          yield* fs.realPath(selected.spawn.command),
        );
        yield* install("1.2.6").pipe(Effect.scoped);
        expect(yield* fs.exists(packageAt("1.2.4"))).toBe(true);
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        // An older T3 can launch a CLI without publishing a lease.
        yield* Effect.acquireRelease(
          spawner.spawn(
            ChildProcess.make(process.execPath, [
              "-e",
              "setInterval(() => {}, 10000)",
              "--",
              path.join(prefix("1.2.4"), "bin", "example-agent"),
            ]),
          ),
          (child) => child.kill().pipe(Effect.ignore),
        );
        yield* install("1.2.7").pipe(Effect.scoped);
        expect(yield* fs.exists(packageAt("1.2.4"))).toBe(true);
      }).pipe(Effect.scoped);

      yield* install("1.2.8").pipe(Effect.scoped);
      expect(yield* fs.exists(packageAt("1.2.4"))).toBe(false);
      expect(yield* fs.exists(packageAt("1.2.5"))).toBe(true); // Still leased by selected.
      expect(yield* fs.exists(packageAt("1.2.7"))).toBe(true); // Rollback.
      expect(yield* fs.exists(sibling)).toBe(true); // Binary distribution is separate.
      yield* Effect.gen(function* () {
        // A terminal launch runs through the stable link, which may point at any version.
        yield* Effect.acquireRelease(
          spawner.spawn(
            ChildProcess.make(process.execPath, [
              "-e",
              "setInterval(() => {}, 10000)",
              "--",
              terminalCommand,
            ]),
          ),
          (child) => child.kill().pipe(Effect.ignore),
        );
        // A partial install with a valid manifest but unusable bin cannot displace the rollback.
        yield* install("1.2.9").pipe(Effect.scoped);
        expect(yield* fs.exists(packageAt("1.2.7"))).toBe(true);
      }).pipe(Effect.scoped);
      yield* fs.chmod(path.join(prefix("1.2.9"), "bin", "example-agent"), 0o644);
      // A process launched through a pruned version's forwarding bin protects the active install.
      yield* Effect.gen(function* () {
        yield* Effect.acquireRelease(
          spawner.spawn(
            ChildProcess.make(process.execPath, [
              "-e",
              "setInterval(() => {}, 10000)",
              "--",
              path.join(prefix("1.2.4"), "bin", "example-agent"),
            ]),
          ),
          (child) => child.kill().pipe(Effect.ignore),
        );
        yield* install("1.2.10").pipe(Effect.scoped);
        expect(yield* fs.exists(packageAt("1.2.7"))).toBe(true);
      }).pipe(Effect.scoped);
      expect(yield* fs.exists(packageAt("1.2.8"))).toBe(true);
      // A failed reinstall of a pruned version restores its forwarding links.
      const failedReinstall = yield* install("1.2.3", true).pipe(Effect.scoped, Effect.flip);
      expect(failedReinstall.reason).toBe("install_failed");
      const reinstalled = path.join(prefix("1.2.3"), "bin", "example-agent");
      expect(yield* fs.realPath(reinstalled)).toBe(
        yield* fs.realPath(path.join(prefix("1.2.10"), "bin", "example-agent")),
      );
      // Reinstalling a pruned version replaces its forwarding links instead of writing through them.
      yield* install("1.2.3").pipe(Effect.scoped);
      expect((yield* fs.stat(reinstalled)).type).toBe("File");
      yield* fs.readLink(reinstalled).pipe(Effect.flip); // Not a forwarding link.

      // A transient terminal-link failure skips pruning, then retries on validated reuse and discovery.
      let failTerminalLink = true;
      const flakyCatalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          symlink: (from, to) => {
            if (failTerminalLink && to.startsWith(`${terminalPath!}.`)) {
              failTerminalLink = false;
              return fs.remove(to, { force: true }).pipe(
                Effect.andThen(
                  Effect.fail(
                    Object.assign(new Error("simulated symlink failure"), {
                      _tag: "PlatformError",
                      reason: { _tag: "Unknown", cause: new Error("simulated symlink failure") },
                    }) as never,
                  ),
                ),
              );
            }
            return fs.symlink(from, to);
          },
        }),
      );
      agent = npmAgent("1.2.11");
      yield* flakyCatalog.refreshIndex();
      const resolve11 = () =>
        flakyCatalog.resolve(settings(), cacheDir, {
          ...toolchain.environment,
          FAKE_NPM_MANIFEST: encodeUnknownJson({
            name: "@example/acp",
            version: "1.2.11",
            bin: { "example-agent": "dist/cli.js" },
          }),
        });
      yield* resolve11().pipe(Effect.scoped);
      expect(yield* fs.realPath(terminalCommand)).toBe(
        yield* fs.realPath(path.join(prefix("1.2.10"), "bin", "example-agent")),
      );
      expect(yield* fs.exists(packageAt("1.2.8"))).toBe(true);

      // A stale lease whose PID was reused does not prevent pruning, and an unforwardable extra command keeps the old prefix.
      yield* fs.writeFileString(
        path.join(path.dirname(prefix("1.2.8")), `.npm-use-${process.pid}-${"0".repeat(48)}-dead`),
        "",
      );
      yield* fs.writeFileString(path.join(prefix("1.2.7"), "bin", "extra-helper"), "#!/bin/sh\n");
      yield* resolve11().pipe(Effect.scoped);
      expect(yield* fs.realPath(terminalCommand)).toBe(
        yield* fs.realPath(path.join(prefix("1.2.11"), "bin", "example-agent")),
      );
      expect(yield* fs.exists(packageAt("1.2.8"))).toBe(false);
      expect(yield* fs.exists(packageAt("1.2.7"))).toBe(true);

      // Resolving a cached older prerelease must not move the active terminal link backwards.
      agent = npmAgent("1.2.10-rc.1");
      yield* flakyCatalog.refreshIndex();
      yield* flakyCatalog
        .resolve(settings(), cacheDir, {
          ...toolchain.environment,
          FAKE_NPM_MANIFEST: encodeUnknownJson({
            name: "@example/acp",
            version: "1.2.10-rc.1",
            bin: { "example-agent": "dist/cli.js" },
          }),
        })
        .pipe(Effect.scoped);
      expect(yield* fs.realPath(terminalCommand)).toBe(
        yield* fs.realPath(path.join(prefix("1.2.11"), "bin", "example-agent")),
      );
      agent = npmAgent("1.2.11");
      yield* flakyCatalog.refreshIndex();

      // Discovery fast path also reconciles an out-of-date terminal link.
      const receiptsDir = path.join(cacheDir, "acp-registry", "package-installs");
      for (const receiptFile of yield* fs.readDirectory(receiptsDir)) {
        yield* fs.remove(path.join(receiptsDir, receiptFile), { force: true });
      }
      yield* fs.remove(terminalPath!, { force: true });
      yield* fs.symlink("1.2.10/npm/bin", terminalPath!);
      yield* resolve11().pipe(Effect.scoped);
      expect(yield* fs.realPath(terminalCommand)).toBe(
        yield* fs.realPath(path.join(prefix("1.2.11"), "bin", "example-agent")),
      );

      // Linux reads /proc/<pid>/stat without spawning ps; unavailable start times never write an unknown lock.
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const noPsSpawner = ChildProcessSpawner.make((command) =>
        command._tag === "StandardCommand" && command.command === "/bin/ps"
          ? realSpawner.spawn(ChildProcess.make("/usr/bin/false"))
          : realSpawner.spawn(command),
      );
      const linuxCatalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.LinuxLibc, "gnu"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noPsSpawner),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (filePath, encoding) => {
            if (filePath === `/proc/${process.pid}/stat`) {
              return Effect.succeed(
                "123 (node) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0",
              );
            }
            if (filePath === "/proc/sys/kernel/random/boot_id") {
              return Effect.succeed("boot-id-1\n");
            }
            return fs.readFileString(filePath, encoding);
          },
        }),
      );
      yield* fs.makeDirectory(lock);
      yield* fs.writeFileString(path.join(lock, `${process.pid}-${"0".repeat(64)}-dead`), "");
      yield* linuxCatalog.refreshIndex();
      yield* linuxCatalog.resolve(settings(), cacheDir, toolchain.environment).pipe(Effect.scoped);
      expect(yield* fs.exists(lock)).toBe(false);

      const darwinNoPsCatalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noPsSpawner),
      );
      yield* darwinNoPsCatalog.refreshIndex();
      const missingStart = yield* darwinNoPsCatalog
        .resolve(settings(), cacheDir, toolchain.environment)
        .pipe(Effect.scoped, Effect.flip);
      expect(missingStart.reason).toBe("install_failed");
      expect(yield* fs.exists(lock)).toBe(false);

      // An unreadable boot_id on a waiter must not mismatch and reclaim a live /proc lock owner.
      const linuxNoBootIdCatalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.LinuxLibc, "gnu"),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (filePath, encoding) => {
            if (filePath === `/proc/${process.pid}/stat`) {
              return Effect.succeed(
                "123 (node) S 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0",
              );
            }
            if (filePath === "/proc/sys/kernel/random/boot_id") {
              return Effect.fail(
                Object.assign(new Error("unreadable"), {
                  _tag: "PlatformError",
                  reason: { _tag: "PermissionDenied", cause: new Error("unreadable") },
                }) as never,
              );
            }
            return fs.readFileString(filePath, encoding);
          },
        }),
      );
      const procLockOwner = path.join(lock, `${process.pid}-${"f".repeat(64)}-feed`);
      yield* fs.makeDirectory(lock);
      yield* fs.writeFileString(procLockOwner, "");
      yield* linuxNoBootIdCatalog.refreshIndex();
      const waitingProc = yield* linuxNoBootIdCatalog
        .resolve(settings(), cacheDir, toolchain.environment)
        .pipe(
          Effect.scoped,
          Effect.provideService(Clock.Clock, retrySleepClock),
          Effect.provide(Supervisor.layer(retrySleepSupervisor)),
          Effect.forkChild,
        );
      yield* awaitRetrySleep;
      expect(yield* fs.exists(procLockOwner)).toBe(true);
      yield* fs.remove(lock, { recursive: true });
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(waitingProc);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect("uses its managed prefix despite a system-owned npm prefix", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-user-global-package-",
      });
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const systemPrefix = path.join(cacheDir, "system-global");
      yield* fileSystem.makeDirectory(systemPrefix);
      yield* fileSystem.chmod(systemPrefix, 0o555);
      const userHome = path.join(cacheDir, "home");
      const environment = {
        ...toolchain.environment,
        HOME: userHome,
        FAKE_NPM_PREFIX: systemPrefix,
      };
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(Effect.provideService(HostProcess.Environment, environment));

      const resolved = yield* resolver.resolve(settings(), "/workspace", environment);
      const userGlobalBin = toolchain.globalBin;
      expect(resolved.spawn).toMatchObject({
        command: path.join(userGlobalBin, "example-agent"),
        env: { PATH: expect.stringMatching(new RegExp(`^${userGlobalBin}:`, "u")) },
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect("installs into its managed prefix with an npm that ignores npm_config_prefix", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-npm-shim-prefix-",
      });
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const environment = { ...toolchain.environment, FAKE_NPM_IGNORE_PREFIX_ENV: "1" };
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(Effect.provideService(HostProcess.Environment, environment));

      const resolved = yield* resolver.resolve(settings(), "/workspace", environment);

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

  it.effect("names the npm shim when npm cannot install into the managed prefix", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-npm-shim-no-prefix-",
      });
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const environment = { ...toolchain.environment, FAKE_NPM_IGNORE_PREFIX: "1" };
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(Effect.provideService(HostProcess.Environment, environment));

      const error = yield* resolver
        .resolve(settings(), "/workspace", environment)
        .pipe(Effect.flip);

      expect(error.message).toContain("shim");
      const npmCommands = yield* fileSystem.readFileString(toolchain.logPath);
      expect(npmCommands).not.toMatch(/^install /mu);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect("gives Windows npm commands only the managed prefix spelling", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-windows-npm-prefix-",
      });
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const environment = { ...toolchain.environment, NPM_CONFIG_PREFIX: "C:\\inherited-npm" };
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const npmEnvironments: Array<Record<string, unknown>> = [];
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Environment, environment),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(SpawnExecutableResolution, (command) =>
          command === "npm" ? toolchain.npmPath : undefined,
        ),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand" && command.command === toolchain.npmPath) {
              npmEnvironments.push({ ...command.options.env });
            }
            return realSpawner.spawn(command);
          }),
        ),
      );

      yield* resolver.resolve(settings(), "C:\\workspace", environment).pipe(Effect.ignore);

      expect(npmEnvironments.length).toBeGreaterThan(0);
      for (const env of npmEnvironments) {
        expect(Object.keys(env).filter((key) => key.toLowerCase() === "npm_config_prefix")).toEqual(
          ["npm_config_prefix"],
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect("keeps only the end of a failed install's output in its error", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-failed-install-",
      });
      const toolchain = yield* makeFakeNpmToolchain(cacheDir);
      const environment = { ...toolchain.environment, FAKE_NPM_INSTALL_FAILURE_LINES: "40000" };
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(Effect.provideService(HostProcess.Environment, environment));

      const error = yield* resolver
        .resolve(settings(), "/workspace", environment)
        .pipe(Effect.flip);

      expect(error.reason).toBe("install_failed");
      expect(error.detail).toContain("exited with code 1");
      expect(error.detail).toMatch(/npm error see the complete log for details$/u);
      expect(error.detail.split("exited with code 1: ")[1]?.length).toBeLessThanOrEqual(1_000);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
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

  it.effect("honors an exact Windows PATH override when launching a global package", () => {
    const agent = makeAgent({
      uvx: { package: "fast-agent-acp==0.10.1", args: ["--acp"] },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-windows-package-path-",
      });
      const toolchain = yield* makeFakeUvToolchain(cacheDir);
      const linuxResolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      yield* linuxResolver.resolve(settings(), "/workspace", toolchain.environment);

      const windowsEnvironment = {
        ...toolchain.environment,
        Path: "C:\\host\\bin",
        PATH: "C:\\provider\\bin",
      };
      const windowsResolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(SpawnExecutableResolution, (command) => {
          if (command === "uv") return toolchain.uvPath;
          if (command === "fast-agent") return toolchain.executablePath;
          return undefined;
        }),
      );
      const resolved = yield* windowsResolver.resolve(
        settings(),
        "C:\\workspace",
        windowsEnvironment,
      );

      expect(resolved.spawn).toMatchObject({
        env: { PATH: `${toolchain.globalBin};C:\\provider\\bin` },
      });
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

  it.effect(
    "removes the install lock when an update is interrupted right after creating it",
    () => {
      let agent = makeAgent({
        binary: { "linux-x86_64": { archive: archiveUrl, cmd: "./example-agent" } },
      });
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-registry-lock-" });
        const lockCreated = yield* Deferred.make<void>();
        const finishWrite = yield* Deferred.make<void>();
        const updateLock = path.join("1.2.4", "linux-x86_64.lock");
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            writeFileString: (file, data, options) => {
              const write = fs.writeFileString(file, data, options);
              return options?.flag === "wx" && file.endsWith(updateLock)
                ? write.pipe(
                    Effect.andThen(Deferred.succeed(lockCreated, undefined)),
                    Effect.andThen(Deferred.await(finishWrite)),
                  )
                : write;
            },
          }),
        );
        yield* resolver.prepare({ agentId: agent.id });
        agent = { ...agent, version: "1.2.4" };
        yield* resolver.refreshIndex();

        const first = yield* resolver.resolve(settings(), cacheDir).pipe(Effect.forkChild);
        yield* Deferred.await(lockCreated);
        const interruptor = yield* Effect.fiberId;
        first.interruptUnsafe(interruptor);
        yield* Deferred.succeed(finishWrite, undefined);
        expect(Exit.hasInterrupts(yield* Fiber.await(first))).toBe(true);
        expect(yield* fs.exists(path.join(cacheDir, "tools", "example-agent", updateLock))).toBe(
          false,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(request.url === registryUrl ? makeRegistry(agent) : "#!/bin/sh\n"),
              ),
            ),
          ),
        ),
      );
    },
  );

  it.effect("gives Antigravity a T3-owned temp directory that is removed with the process", () => {
    const agent = {
      ...makeAgent({ binary: { "linux-x86_64": { archive: archiveUrl, cmd: "./agy" } } }),
      id: "antigravity-acp",
    };
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-runtime-temp-",
      });
      const runtimeTempDir = `${cacheDir}/antigravity-tmp/acp-registry`;
      yield* fileSystem.makeDirectory(`${runtimeTempDir}/run-killed/_MEI123`, { recursive: true });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        runtimeTempDir,
        registryUrl,
      });
      expect(yield* fileSystem.exists(`${runtimeTempDir}/run-killed`)).toBe(false);

      const temp = yield* Effect.scoped(
        Effect.gen(function* () {
          const resolved = yield* resolver.resolve(
            settings({ agentId: "antigravity-acp" }),
            "/workspace",
            { TMPDIR: "/tmp" },
          );
          const directory = resolved.spawn.env?.TMPDIR ?? "";
          expect(directory.startsWith(`${runtimeTempDir}/run-`)).toBe(true);
          expect(yield* fileSystem.exists(directory)).toBe(true);
          return directory;
        }),
      );
      expect(yield* fileSystem.exists(temp)).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(request.url === registryUrl ? makeRegistry(agent) : "#!/bin/sh\n"),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("installs a contained binary whose name starts with two dots", () => {
    const agent = makeAgent({
      binary: { "linux-x86_64": { archive: archiveUrl, cmd: "..example-agent" } },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-dot-name-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const resolved = yield* resolver.resolve(settings(), "/workspace");

      expect(resolved.spawn.command).toContain(
        "/tools/example-agent/1.2.3/linux-x86_64/..example-agent",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(request.url === registryUrl ? makeRegistry(agent) : "#!/bin/sh\n"),
            ),
          ),
        ),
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

    const lookups: string[] = [];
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
        Effect.provideService(SpawnExecutableResolution, async (command) => {
          lookups.push(command);
          return "/bin/npm";
        }),
      );
      const result = yield* resolver.search({ query: "codex" });

      expect(lookups).toEqual(["npm"]);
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

  it.effect("searches reuse an index fetched in the last five minutes", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    let requests = 0;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-refresh-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      yield* Effect.all(
        [resolver.search({ query: "example" }), resolver.search({ query: "example" })],
        { concurrency: "unbounded" },
      );
      expect(requests).toBe(1);

      yield* TestClock.adjust("4 minutes");
      yield* resolver.search({ query: "other" });
      expect(requests).toBe(1);

      yield* TestClock.adjust("1 minute");
      yield* resolver.search({ query: "example" });
      expect(requests).toBe(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests += 1;
          return Effect.yieldNow.pipe(
            Effect.as(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
          );
        }),
      ),
    );
  });

  it.effect("searches retry the network after falling back to the cached index", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    let requests = 0;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-retry-",
      });
      yield* fileSystem.makeDirectory(`${cacheDir}/acp-registry`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${cacheDir}/acp-registry/registry.json`,
        makeRegistry(agent),
      );
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const offline = yield* resolver.search({ query: "example" });
      expect(offline.agents.map((result) => result.id)).toEqual([agent.id]);
      expect(requests).toBe(1);

      yield* resolver.search({ query: "example" });
      expect(requests).toBe(2);
      yield* resolver.search({ query: "example" });
      expect(requests).toBe(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              requests === 1
                ? new Response("unavailable", { status: 503 })
                : new Response(makeRegistry(agent)),
            ),
          );
        }),
      ),
    );
  });

  it.effect("searches retry the network after a refresh falls back within the reuse window", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    let requests = 0;
    let online = true;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-refresh-fallback-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      yield* resolver.search({ query: "example" });
      expect(requests).toBe(1);

      // Prepare always refreshes; an unknown agent stops it right after the refresh.
      online = false;
      const missing = yield* resolver.prepare({ agentId: "missing-agent" }).pipe(Effect.flip);
      expect(missing.reason).toBe("agent_not_found");
      expect(requests).toBe(2);

      online = true;
      yield* resolver.search({ query: "example" });
      expect(requests).toBe(3);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              online
                ? new Response(makeRegistry(agent))
                : new Response("unavailable", { status: 503 }),
            ),
          );
        }),
      ),
    );
  });

  it.effect("filters runner recipes that the environment cannot prepare", () => {
    const runnerAgent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    const binaryAgent = {
      ...makeAgent({
        binary: {
          "linux-x86_64": { archive: archiveUrl, cmd: "example-agent" },
        },
      }),
      id: "binary-agent",
      name: "Binary Agent",
    } satisfies AcpRegistrySupport.AcpRegistryAgent;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-runner-filter-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const result = yield* resolver.search({ query: "" });

      expect(result.agents.map((agent) => agent.id)).toEqual(["binary-agent"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver(
          (request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ version: "1.0.0", agents: [runnerAgent, binaryAgent] }),
                ),
              ),
            ),
          { PATH: "" },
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

  it.effect("rejects package syntax for the wrong runner", () => {
    const invalidAgents = [
      { ...makeAgent({ npx: { package: "example-agent==1.2.3" } }), id: "bad-npx" },
    ];
    const validAgents = [
      { ...makeAgent({ uvx: { package: "minion-code@0.1.44" } }), id: "valid-at" },
      { ...makeAgent({ uvx: { package: "fast-agent-acp==0.9.30" } }), id: "valid-equals" },
    ];
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-runner-syntax-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const invalid = yield* resolver.prepare({ agentId: "bad-npx" }).pipe(Effect.flip);
      const validAt = yield* resolver.prepare({ agentId: "valid-at" }).pipe(Effect.flip);
      const validEquals = yield* resolver.prepare({ agentId: "valid-equals" }).pipe(Effect.flip);

      expect(invalid.reason).toBe("agent_not_found");
      expect(validAt.reason).toBe("runner_unavailable");
      expect(validEquals.reason).toBe("runner_unavailable");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver(
          (request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ version: "1.0.0", agents: [...invalidAgents, ...validAgents] }),
                ),
              ),
            ),
          { PATH: "" },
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

  it.effect(
    "installs the registry's current version when a cached index pins a removed build",
    () => {
      const binaryAgent = (version: string) => ({
        ...makeAgent({
          binary: {
            "linux-x86_64": {
              archive: `https://registry.test/example-agent-${version}.bin`,
              cmd: "./bin/example-agent",
              args: ["acp"],
            },
          },
        }),
        version,
      });
      const requests: Array<string> = [];
      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-registry-stale-",
        });
        yield* fileSystem.makeDirectory(`${cacheDir}/acp-registry`, { recursive: true });
        yield* fileSystem.writeFileString(
          `${cacheDir}/acp-registry/registry.json`,
          makeRegistry(binaryAgent("1.2.3")),
        );
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        });
        const resolved = yield* resolver.resolve(settings(), "/workspace");

        expect(resolved.agent?.version).toBe("1.2.4");
        expect(resolved.spawn.command).toContain("/tools/example-agent/1.2.4/");
        expect(requests).toContain(registryUrl);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((request) => {
            requests.push(request.url);
            const response =
              request.url === registryUrl
                ? new Response(makeRegistry(binaryAgent("1.2.4")))
                : request.url.endsWith("-1.2.4.bin")
                  ? new Response("#!/bin/sh\necho example\n")
                  : new Response("forbidden", { status: 403 });
            return Effect.succeed(HttpClientResponse.fromWeb(request, response));
          }),
        ),
      );
    },
  );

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

  it.effect("inspects from disk without waiting for a registry refresh", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    let requests = 0;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-cold-inspect-",
      });
      const registryDirectory = `${cacheDir}/acp-registry`;
      yield* fileSystem.makeDirectory(registryDirectory, { recursive: true });
      yield* fileSystem.writeFileString(`${registryDirectory}/registry.json`, makeRegistry(agent));

      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const inspection = yield* resolver.inspect(settings());

      expect(inspection).toMatchObject({ status: "ready", agentId: agent.id });
      expect(requests).toBe(0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent))),
          );
        }),
      ),
    );
  });

  it.effect("recovers inspection from a corrupt cache once the registry is reachable", () => {
    const agent = makeAgent({ npx: { package: "@example/acp@1.2.3" } });
    let online = false;
    let requests = 0;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-offline-",
      });
      yield* fileSystem.makeDirectory(`${cacheDir}/acp-registry`, { recursive: true });
      yield* fileSystem.writeFileString(`${cacheDir}/acp-registry/registry.json`, "{not json");
      const options = { cacheDir, toolsDir: `${cacheDir}/tools`, registryUrl };
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog(options);

      const offline = yield* resolver.inspect(settings()).pipe(Effect.flip);
      expect(offline.reason).toBe("registry_unavailable");

      online = true;
      const concurrent = yield* Effect.all(
        [resolver.inspect(settings()), resolver.inspect(settings())],
        { concurrency: "unbounded" },
      );
      expect(concurrent).toMatchObject([{ status: "ready" }, { status: "ready" }]);
      expect(requests).toBe(2);

      const restarted = yield* AcpRegistrySupport.makeAcpRegistryCatalog(options);
      expect(yield* restarted.inspect(settings())).toMatchObject({ status: "ready" });
      expect(requests).toBe(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) => {
          requests += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              online
                ? new Response(makeRegistry(agent))
                : new Response("unavailable", { status: 503 }),
            ),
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

  it.effect("requires a regular executable file in the managed binary cache", () => {
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "bin/example-agent",
        },
      },
    });
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-non-file-",
      });
      const registryDirectory = `${cacheDir}/acp-registry`;
      const fakeExecutable = `${cacheDir}/tools/example-agent/1.2.3/linux-x86_64/bin/example-agent`;
      yield* fileSystem.makeDirectory(fakeExecutable, { recursive: true });
      yield* fileSystem.makeDirectory(registryDirectory, { recursive: true });
      yield* fileSystem.writeFileString(`${registryDirectory}/registry.json`, makeRegistry(agent));

      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      const directoryError = yield* resolver.inspect(settings()).pipe(Effect.flip);

      expect(directoryError.reason).toBe("archive_invalid");

      yield* fileSystem.remove(fakeExecutable, { recursive: true });
      yield* fileSystem.writeFileString(fakeExecutable, "#!/bin/sh\n");
      yield* fileSystem.chmod(fakeExecutable, 0o644);
      const modeError = yield* resolver.inspect(settings()).pipe(Effect.flip);

      expect(modeError.reason).toBe("archive_invalid");

      yield* fileSystem.chmod(fakeExecutable, 0o755);
      expect(yield* resolver.inspect(settings())).toMatchObject({ status: "ready" });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerResolver((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent)))),
        ),
      ),
    );
  });

  it.effect.each([
    { name: "legacy registry", source: undefined, agentId: "example-agent", referenced: true },
    { name: "registry", source: "registry", agentId: "example-agent", referenced: true },
    { name: "padded registry", source: "registry", agentId: " example-agent ", referenced: true },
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

  it.effect("keeps managed package installs when removing the same agent's binaries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-uninstall-packages-",
      });
      const versionRoot = `${cacheDir}/tools/example-agent/1.2.3`;
      yield* fileSystem.makeDirectory(`${versionRoot}/linux-x86_64`, { recursive: true });
      yield* fileSystem.writeFileString(`${versionRoot}/linux-x86_64/agent`, "binary");
      yield* fileSystem.makeDirectory(`${versionRoot}/linux-x86_64-musl`);
      yield* fileSystem.makeDirectory(`${versionRoot}/npm/bin`, { recursive: true });
      yield* fileSystem.writeFileString(`${versionRoot}/npm/bin/agent`, "package command");
      yield* fileSystem.writeFileString(`${versionRoot}/npm/bin/linux-x86_64`, "lookalike command");
      yield* fileSystem.symlink(
        "1.2.3/npm/bin",
        `${cacheDir}/tools/example-agent/.npm-terminal-bin`,
      );
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });
      expect(yield* resolver.uninstallManagedBinary({ agentId: "example-agent" })).toEqual({
        agentId: "example-agent",
        removed: true,
      });
      expect(yield* fileSystem.exists(`${versionRoot}/linux-x86_64`)).toBe(false);
      expect(yield* fileSystem.exists(`${versionRoot}/linux-x86_64-musl`)).toBe(false);
      expect(yield* fileSystem.readFileString(`${versionRoot}/npm/bin/agent`)).toBe(
        "package command",
      );
      expect(yield* fileSystem.readFileString(`${versionRoot}/npm/bin/linux-x86_64`)).toBe(
        "lookalike command",
      );
      expect(yield* fileSystem.readLink(`${cacheDir}/tools/example-agent/.npm-terminal-bin`)).toBe(
        "1.2.3/npm/bin",
      );
      expect(yield* resolver.uninstallManagedBinary({ agentId: "example-agent" })).toEqual({
        agentId: "example-agent",
        removed: false,
      });
      expect(yield* fileSystem.readFileString(`${versionRoot}/npm/bin/linux-x86_64`)).toBe(
        "lookalike command",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(layerResolver(() => Effect.die("unexpected HTTP request"))),
    ),
  );

  it.effect("keeps a binary prepared by another client while an uninstall is waiting", () => {
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "./bin/example-agent",
        },
      },
    });
    const binaryBytes = new TextEncoder().encode("#!/bin/sh\necho example\n");
    return Effect.gen(function* () {
      const downloadStarted = yield* Deferred.make<void>();
      const releaseDownload = yield* Deferred.make<void>();
      return yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-registry-uninstall-race-",
        });
        const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir,
          toolsDir: `${cacheDir}/tools`,
          registryUrl,
        });

        const prepareFiber = yield* resolver
          .prepare({ agentId: agent.id })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(downloadStarted);
        const uninstallFiber = yield* resolver
          .uninstallManagedBinary({ agentId: agent.id })
          .pipe(Effect.forkChild({ startImmediately: true }));

        expect(uninstallFiber.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(releaseDownload, undefined);

        expect(yield* Fiber.join(prepareFiber)).toMatchObject({ prepared: true });
        expect(yield* Fiber.join(uninstallFiber)).toEqual({
          agentId: agent.id,
          removed: false,
        });
        const agentRoot = `${cacheDir}/tools/${agent.id}`;
        expect(yield* fileSystem.exists(agentRoot)).toBe(true);

        const hostSettings = yield* TestProviderHost.TestProviderHostSettings;
        const instanceId = ProviderInstanceId.make("registry-reference");
        yield* hostSettings.set({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Registry reference",
              enabled: true,
              config: { agentId: agent.id },
            },
          },
        });
        expect(yield* resolver.uninstallManagedBinary({ agentId: agent.id })).toEqual({
          agentId: agent.id,
          removed: false,
        });
        yield* hostSettings.set(DEFAULT_SERVER_SETTINGS);
        expect(yield* resolver.uninstallManagedBinary({ agentId: agent.id })).toEqual({
          agentId: agent.id,
          removed: true,
        });
        expect(yield* resolver.uninstallManagedBinary({ agentId: agent.id })).toEqual({
          agentId: agent.id,
          removed: false,
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerResolver((request) => {
            if (request.url === registryUrl) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(makeRegistry(agent))),
              );
            }
            return Deferred.succeed(downloadStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDownload)),
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(binaryBytes.buffer as ArrayBuffer),
                ),
              ),
            );
          }),
        ),
      );
    });
  });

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

  it.effect("reserves a prepared binary until a configured instance inspects it", () => {
    const agent = makeAgent({
      binary: {
        "linux-x86_64": {
          archive: archiveUrl,
          cmd: "./bin/example-agent",
        },
      },
    });
    const binaryBytes = new TextEncoder().encode("#!/bin/sh\necho example\n");
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-acp-registry-uninstall-reservation-",
      });
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl,
      });

      yield* resolver.prepare({ agentId: agent.id });
      expect(yield* resolver.uninstallManagedBinary({ agentId: agent.id })).toEqual({
        agentId: agent.id,
        removed: false,
      });
      expect(yield* resolver.inspect(settings())).toMatchObject({ status: "ready" });
      expect(yield* resolver.uninstallManagedBinary({ agentId: agent.id })).toEqual({
        agentId: agent.id,
        removed: true,
      });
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
        path.join(cacheDir, "tools", "gemini", ".npm-terminal-bin"),
        path.join(cacheDir, "tools", "kimi", "1.50.0", "linux-x86_64", "cmd"),
        path.join(cacheDir, "tools", "kimi", "1.49.0", "linux-x86_64", "bin"),
      ]);

      // Falls back to the validated receipt bin directory when the terminal link is dangling or lacks the command.
      yield* fileSystem.remove(path.join(cacheDir, "tools", "gemini", ".npm-terminal-bin"), {
        force: true,
      });
      yield* fileSystem.symlink(
        "0.55.0/npm/bin",
        path.join(cacheDir, "tools", "gemini", ".npm-terminal-bin"),
      );
      expect(
        yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
          cacheDir,
          toolsDir: path.join(cacheDir, "tools"),
          platform: "linux",
          architecture: "x64",
        }),
      ).toEqual([
        globalBin,
        path.join(cacheDir, "tools", "kimi", "1.50.0", "linux-x86_64", "cmd"),
        path.join(cacheDir, "tools", "kimi", "1.49.0", "linux-x86_64", "bin"),
      ]);
      yield* fileSystem.makeDirectory(
        path.join(cacheDir, "tools", "gemini", "0.55.0", "npm", "bin"),
        {
          recursive: true,
        },
      );
      expect(
        yield* AcpRegistrySupport.acpRegistryManagedBinaryDirectories({
          cacheDir,
          toolsDir: path.join(cacheDir, "tools"),
          platform: "linux",
          architecture: "x64",
        }),
      ).toEqual([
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
