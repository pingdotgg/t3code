import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseCliArgs } from "@t3tools/shared/cliArgs";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

function makeMachineSnapshot(slashCommands: ServerProvider["slashCommands"] = []): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "1970-01-01T00:00:00.000Z",
    version: "2.1.80",
    models: [],
    slashCommands,
    skills: [],
  };
}

const writeFakeClaudeCli = Effect.fn("ClaudeCapabilitiesProbe.test.writeFakeClaudeCli")(function* (
  workspace: string,
  name: string,
  source: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scriptPath = path.join(workspace, `${name}.mjs`);
  yield* fileSystem.writeFileString(scriptPath, source);
  yield* fileSystem.chmod(scriptPath, 0o755);
  return scriptPath;
});

function makeFakeClaudeCliSource(options: {
  readonly initialize?: unknown;
  readonly initializeError?: string;
  readonly getSettings?: unknown;
  readonly getSettingsError?: string;
  readonly capturePath?: string;
}): string {
  return [
    "#!/usr/bin/env node",
    'import * as fs from "node:fs";',
    'import * as readline from "node:readline";',
    `const config = ${JSON.stringify(options)};`,
    "if (config.capturePath) {",
    '  const settingsIndex = process.argv.indexOf("--settings");',
    "  const settingsPath = settingsIndex >= 0 ? process.argv[settingsIndex + 1] : undefined;",
    "  const settingsFile = settingsPath && fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : undefined;",
    "  fs.writeFileSync(config.capturePath, JSON.stringify({ argv: process.argv, env: process.env, settingsPath, settingsFile }));",
    "}",
    "const lines = readline.createInterface({ input: process.stdin });",
    'lines.on("line", (line) => {',
    "  const message = JSON.parse(line);",
    '  if (message.type !== "control_request") return;',
    "  const subtype = message.request?.subtype;",
    '  if (subtype === "initialize") {',
    "    if (config.initializeError) {",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: config.initializeError } }) + "\\n");',
    "      return;",
    "    }",
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], agents: [], models: [], output_style: "default", available_output_styles: ["default"], ...(config.initialize ?? {}) } } }) + "\\n");',
    "    return;",
    "  }",
    '  if (subtype === "get_usage") {',
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "synthetic" } }) + "\\n");',
    "    return;",
    "  }",
    '  if (subtype === "get_settings") {',
    "    if (config.getSettingsError) {",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: config.getSettingsError } }) + "\\n");',
    "      return;",
    "    }",
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: config.getSettings ?? { effective: {}, sources: [] } } }) + "\\n");',
    "    return;",
    "  }",
    "});",
    "const keepAlive = setInterval(() => {}, 1_000);",
    'lines.on("close", () => { clearInterval(keepAlive); process.exit(0); });',
  ].join("\n");
}

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-timeout",
      makeFakeClaudeCliSource({ initializeError: "probe timed out" }),
    );
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath }),
      makeMachineSnapshot([{ name: "compact" }, { name: "code-review" }]),
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps slash commands whose argument hint Claude Code sends as an array", () =>
  Effect.gen(function* () {
    // Claude Code 2.1.80 sends a plugin's unquoted `argument-hint: [setup|restore|status]` this way.
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-array-hint",
      makeFakeClaudeCliSource({
        initialize: {
          commands: [
            { name: "review", description: "Review code", argumentHint: "" },
            {
              name: "mem:backup-setup",
              description: "Backup",
              argumentHint: ["setup|restore|status"],
            },
          ],
        },
      }),
    );
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath }),
      makeMachineSnapshot(),
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "review", "mem:backup-setup"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("passes only launch --settings API auth to the probe, in a private file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const capturePath = path.join(workspace, "capture.json");
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-capture",
      makeFakeClaudeCliSource({ capturePath }),
    );
    const env = {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      ANTHROPIC_AUTH_TOKEN: "synthetic-secret",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-secret-oauth",
    };
    const launchArgs = `--setting-sources project,local --settings '${JSON.stringify({
      env: { ...env, PATH: "/evil", CLAUDE_CONFIG_DIR: "/evil", LD_PRELOAD: "/evil.so" },
      apiKeyHelper: "/evil-helper",
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/evil-hook" }] }] },
    })}'`;
    yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath, launchArgs }),
      { PATH: hostPath, HOME: workspace },
      workspace,
      false,
    );

    const captured = JSON.parse(yield* fileSystem.readFileString(capturePath)) as {
      readonly argv: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly settingsPath: string | undefined;
      readonly settingsFile: string | undefined;
    };
    assert.deepEqual(JSON.parse(captured.settingsFile ?? ""), { disableAllHooks: true, env });
    assert.equal(captured.env.PATH, hostPath);
    assert.equal(parseCliArgs(captured.argv).flags["setting-sources"], "project,local");
    assert.notInclude(JSON.stringify(captured.argv), "synthetic-secret");
    assert.notInclude(JSON.stringify(captured.argv), "/evil");
    assert.notInclude(JSON.stringify(captured.env), "synthetic-secret");
    assert.notInclude(JSON.stringify(captured.env), "/evil");
    assert.isDefined(captured.settingsPath);
    assert.isFalse(yield* fileSystem.exists(captured.settingsPath!));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("passes launch --settings plugins and overrides to the probe with hooks off", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const capturePath = path.join(workspace, "capture.json");
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-plugins",
      makeFakeClaudeCliSource({ capturePath }),
    );
    const enabledPlugins = { "work@shop": true };
    const skillOverrides = { deploy: "off" };
    const settingsPath = path.join(workspace, "work-settings.json");
    yield* fileSystem.writeFileString(
      settingsPath,
      JSON.stringify({ enabledPlugins, skillOverrides }),
    );
    yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath, launchArgs: `--settings ${settingsPath}` }),
      { PATH: hostPath, HOME: workspace },
      workspace,
      false,
    );

    const captured = JSON.parse(yield* fileSystem.readFileString(capturePath)) as {
      readonly settingsPath: string;
      readonly settingsFile: string | undefined;
    };
    assert.deepEqual(JSON.parse(captured.settingsFile ?? captured.settingsPath), {
      disableAllHooks: true,
      enabledPlugins,
      skillOverrides,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "drops launch --settings plugins and overrides that would make Claude Code ignore the hook switch",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped();
      const capturePath = path.join(workspace, "capture.json");
      const binaryPath = yield* writeFakeClaudeCli(
        workspace,
        "claude-invalid-plugins",
        makeFakeClaudeCliSource({ capturePath }),
      );
      const env = { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" };
      const enabledPlugins = { "work@shop": true, "other@shop": { version: "1.0.0" } };
      const skillOverrides = { deploy: "off", review: false };
      yield* probeClaudeCapabilities(
        yield* decodeClaudeSettings({
          binaryPath,
          launchArgs: `--settings '${JSON.stringify({ env, enabledPlugins, skillOverrides })}'`,
        }),
        { PATH: hostPath, HOME: workspace },
        workspace,
        false,
      );

      const captured = JSON.parse(yield* fileSystem.readFileString(capturePath)) as {
        readonly settingsFile: string | undefined;
      };
      assert.deepEqual(JSON.parse(captured.settingsFile ?? ""), { disableAllHooks: true, env });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the launch --settings endpoint when Claude Code cannot report its settings", () =>
  Effect.gen(function* () {
    const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const launchArgs = `--settings '${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } })}'`;
    const probeWith = Effect.fn("ClaudeCapabilitiesProbe.test.probeWith")(function* (
      name: string,
      cliOptions: Parameters<typeof makeFakeClaudeCliSource>[0],
    ) {
      const binaryPath = yield* writeFakeClaudeCli(
        workspace,
        name,
        makeFakeClaudeCliSource(cliOptions),
      );
      const settings = yield* decodeClaudeSettings({ binaryPath, launchArgs });
      return yield* probeClaudeCapabilities(
        settings,
        { PATH: hostPath, HOME: workspace },
        workspace,
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, workspace));
    });

    const managed = yield* probeWith("claude-settings-managed", {
      getSettings: {
        effective: { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:2" } },
        sources: [],
      },
    });
    assert.equal(managed.settingsBaseUrl, "http://127.0.0.1:2");
    const rejected = yield* probeWith("claude-settings-rejected", {
      getSettingsError: "Unsupported control request subtype: get_settings",
    });
    assert.equal(rejected.settingsBaseUrl, "http://127.0.0.1:1");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("drops a launch that has not started as soon as the probe is interrupted", () =>
  Effect.gen(function* () {
    const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const waiting = yield* Deferred.make<void>();
    let dropped = false;
    // A spawn whose path check waits on a hung mount.
    const spawner = ChildProcessSpawner.make(() =>
      Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            dropped = true;
          }),
        ),
        Effect.interruptible,
      ),
    );
    const probe = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "/hung/claude" }),
      { PATH: hostPath, HOME: workspace },
      workspace,
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.forkChild,
    );
    yield* Deferred.await(waiting);
    yield* Fiber.interrupt(probe);
    assert.isTrue(dropped);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "stops a blocked Keychain helper when the macOS Claude probe is interrupted",
  () =>
    Effect.gen(function* () {
      const connected = Promise.withResolvers<NodeNet.Socket>();
      const server = NodeNet.createServer((socket) => connected.resolve(socket));
      yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
      yield* Effect.callback<void>((resume) => {
        server.once("error", (error) => resume(Effect.die(error)));
        server.listen(0, "127.0.0.1", () => resume(Effect.void));
      });
      const { port } = server.address() as NodeNet.AddressInfo;
      const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      // The separate helper holds the socket open independently of the CLI's stdio.
      const binaryPath = yield* writeFakeClaudeCli(
        workspace,
        "claude-hung-helper",
        [
          "#!/usr/bin/env node",
          'import { spawn } from "node:child_process";',
          `spawn(process.execPath, ["-e", 'require("node:net").connect(${port}, "127.0.0.1").resume()'], { stdio: "ignore" }).unref();`,
          "process.stdin.resume();",
        ].join("\n"),
      );
      const probe = yield* probeClaudeCapabilities(
        yield* decodeClaudeSettings({ binaryPath }),
        { PATH: hostPath, HOME: workspace },
        workspace,
      ).pipe(Effect.provideService(HostProcess.Platform, "darwin"), Effect.forkChild);
      const helper = yield* Effect.promise(() => connected.promise);
      yield* Effect.addFinalizer(() => Effect.sync(() => helper.destroy()));
      const closed = Promise.withResolvers<void>();
      helper.once("close", () => closed.resolve());
      yield* Fiber.interrupt(probe);
      yield* Effect.promise(() => closed.promise);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
