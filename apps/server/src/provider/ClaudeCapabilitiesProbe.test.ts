// oxlint-disable-next-line effecttsgo/node-builtin-import -- local loopback HTTP server used as a deterministic child-process gate
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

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
  readonly usage?: unknown;
  readonly getSettings?: unknown;
  readonly getSettingsError?: string;
  readonly capturePath?: string;
  readonly optionalGateUrl?: string;
  readonly exitNotifyUrl?: string;
}): string {
  return [
    "#!/usr/bin/env node",
    'import * as fs from "node:fs";',
    'import * as readline from "node:readline";',
    `const config = ${JSON.stringify(options)};`,
    "const waitOptionalGate = async (kind) => {",
    "  if (!config.optionalGateUrl) return;",
    "  await fetch(`${config.optionalGateUrl}?kind=${encodeURIComponent(kind)}`).catch(() => {});",
    "};",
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
    '    void waitOptionalGate("usage").then(() => {',
    "      if (config.usage !== undefined) {",
    '        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: config.usage } }) + "\\n");',
    "        return;",
    "      }",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "synthetic" } }) + "\\n");',
    "    });",
    "    return;",
    "  }",
    '  if (subtype === "get_settings") {',
    '    void waitOptionalGate("settings").then(() => {',
    "      if (config.getSettingsError) {",
    '        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: config.getSettingsError } }) + "\\n");',
    "        return;",
    "      }",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: config.getSettings ?? { effective: {}, sources: [] } } }) + "\\n");',
    "    });",
    "    return;",
    "  }",
    "});",
    "const keepAlive = setInterval(() => {}, 1_000);",
    "let exiting = false;",
    "const shutdown = () => {",
    "  if (exiting) return;",
    "  exiting = true;",
    "  clearInterval(keepAlive);",
    "  if (!config.exitNotifyUrl) { process.exit(0); return; }",
    "  void fetch(config.exitNotifyUrl).catch(() => {}).finally(() => process.exit(0));",
    "};",
    'lines.on("close", shutdown);',
    'process.on("SIGTERM", shutdown);',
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
    };
    const launchArgs = `--settings '${JSON.stringify({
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
    assert.notInclude(JSON.stringify(captured.argv), "synthetic-secret");
    assert.notInclude(JSON.stringify(captured.argv), "/evil");
    assert.notInclude(JSON.stringify(captured.env), "synthetic-secret");
    assert.notInclude(JSON.stringify(captured.env), "/evil");
    assert.isDefined(captured.settingsPath);
    assert.isFalse(yield* fileSystem.exists(captured.settingsPath!));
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

const makeHttpGate = Effect.fn("ClaudeCapabilitiesProbe.test.makeHttpGate")(function* () {
  const pending: Array<NodeHttp.ServerResponse> = [];
  const requestedKinds = new Set<string>();
  const bothOptionalWaiting = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<void>();
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve, reject) => {
          const instance = NodeHttp.createServer((request, response) => {
            const url = new URL(request.url ?? "/", "http://127.0.0.1");
            if (url.pathname === "/exit") {
              Deferred.doneUnsafe(exited, Exit.void);
              response.end("ok");
              return;
            }
            pending.push(response);
            const kind = url.searchParams.get("kind");
            if (kind) requestedKinds.add(kind);
            if (requestedKinds.has("usage") && requestedKinds.has("settings")) {
              Deferred.doneUnsafe(bothOptionalWaiting, Exit.void);
            }
          });
          instance.once("error", reject);
          instance.listen(0, "127.0.0.1", () => resolve(instance));
        }),
    ),
    (instance) =>
      Effect.sync(() => {
        for (const response of pending.splice(0)) {
          if (!response.writableEnded) response.end("closed");
        }
        instance.close();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") {
    return yield* Effect.die("Expected TCP address for HTTP gate");
  }
  return {
    gateUrl: `http://127.0.0.1:${address.port}/gate`,
    exitUrl: `http://127.0.0.1:${address.port}/exit`,
    bothOptionalWaiting,
    exited,
    release: Effect.sync(() => {
      for (const response of pending.splice(0)) {
        if (!response.writableEnded) response.end("go");
      }
    }),
  };
});

it.effect(
  "reports init.models before slow usage and settings complete, preserves failure, and aborts on cancel",
  () =>
    Effect.gen(function* () {
      const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const gate = yield* makeHttpGate();
      const bedrockModels = [
        {
          value: "haiku",
          displayName: "Haiku",
          description: "Bedrock Haiku",
          resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        },
      ];
      const slowBinary = yield* writeFakeClaudeCli(
        workspace,
        "claude-slow-optional",
        makeFakeClaudeCliSource({
          initialize: {
            models: bedrockModels,
            account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          },
          usage: {
            rate_limits_available: true,
            rate_limits: { five_hour: { utilization: 25, resets_at: null } },
          },
          getSettings: {
            effective: {
              maxEffortLevel: "high",
              env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8080" },
            },
            sources: [{ settings: { maxEffortLevel: "high" } }],
          },
          optionalGateUrl: gate.gateUrl,
          exitNotifyUrl: gate.exitUrl,
        }),
      );
      const slowSettings = yield* decodeClaudeSettings({ binaryPath: slowBinary });
      const modelsDelivered = yield* Deferred.make<ReadonlyArray<{ readonly value: string }>>();

      const probeFiber = yield* probeClaudeCapabilities(
        slowSettings,
        { PATH: hostPath, HOME: workspace },
        workspace,
        true,
        (models) => Deferred.succeed(modelsDelivered, models).pipe(Effect.asVoid),
      ).pipe(Effect.forkChild({ startImmediately: true }));

      // Both optional requests are held open, yet init.models is already published.
      yield* Deferred.await(gate.bothOptionalWaiting);
      const earlyModels = yield* Deferred.await(modelsDelivered);
      assert.deepEqual(
        earlyModels.map((model) => model.value),
        ["haiku"],
      );
      assert.isUndefined(probeFiber.pollUnsafe());

      // Releasing optional work still publishes usage, effort caps, and settingsBaseUrl.
      yield* gate.release;
      const result = yield* Fiber.join(probeFiber);
      assert.equal(result.usage?.rate_limits_available, true);
      assert.equal(result.settingsBaseUrl, "http://127.0.0.1:8080");
      assert.equal(result.effortCapSources?.[0]?.maxEffortLevel, "high");
      assert.deepEqual(
        result.models?.map((model) => model.value),
        ["haiku"],
      );

      // Failed initialization never invokes onModels.
      let failedCalls = 0;
      const failingBinary = yield* writeFakeClaudeCli(
        workspace,
        "claude-init-fail",
        makeFakeClaudeCliSource({ initializeError: "boom" }),
      );
      const failed = yield* probeClaudeCapabilities(
        yield* decodeClaudeSettings({ binaryPath: failingBinary }),
        { PATH: hostPath, HOME: workspace },
        workspace,
        true,
        () =>
          Effect.sync(() => {
            failedCalls++;
          }),
      ).pipe(Effect.result);
      assert.equal(failed._tag, "Failure");
      assert.equal(failedCalls, 0);

      // Cancelling while optional work is blocked aborts the child process cleanly.
      const cancelGate = yield* makeHttpGate();
      const cancelBinary = yield* writeFakeClaudeCli(
        workspace,
        "claude-cancel-optional",
        makeFakeClaudeCliSource({
          initialize: { models: bedrockModels },
          optionalGateUrl: cancelGate.gateUrl,
          exitNotifyUrl: cancelGate.exitUrl,
        }),
      );
      const cancelModels = yield* Deferred.make<void>();
      const cancelFiber = yield* probeClaudeCapabilities(
        yield* decodeClaudeSettings({ binaryPath: cancelBinary }),
        { PATH: hostPath, HOME: workspace },
        workspace,
        true,
        () => Deferred.succeed(cancelModels, undefined).pipe(Effect.asVoid),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(cancelModels);
      yield* Deferred.await(cancelGate.bothOptionalWaiting);
      yield* Fiber.interrupt(cancelFiber);
      yield* Deferred.await(cancelGate.exited);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
