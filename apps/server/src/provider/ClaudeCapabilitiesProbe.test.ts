import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { makeClaudeHostProbe } from "./Drivers/claudeHostProbe.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import { parseCliArgs } from "@t3tools/shared/cliArgs";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  checkClaudeProviderStatus,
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
  /** Gets a line per started process. */
  readonly startsPath?: string;
  /** Requests wait unread until this file exists. */
  readonly holdUntilPath?: string;
  /** Written when the process is told to stop. */
  readonly closedPath?: string;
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
    "if (config.startsPath) fs.appendFileSync(config.startsPath, process.pid + '\\n');",
    "const stop = () => { if (config.closedPath) fs.writeFileSync(config.closedPath, ''); process.exit(0); };",
    'process.on("SIGTERM", stop);',
    "const serve = () => {",
    "  const lines = readline.createInterface({ input: process.stdin });",
    '  lines.on("line", (line) => {',
    "    const message = JSON.parse(line);",
    '    if (message.type === "user") return stop();',
    '    if (message.type !== "control_request") return;',
    "    const subtype = message.request?.subtype;",
    '    if (subtype === "initialize") {',
    "      if (config.initializeError) {",
    '        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: config.initializeError } }) + "\\n");',
    "        return;",
    "      }",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], agents: [], models: [], output_style: "default", available_output_styles: ["default"], ...(config.initialize ?? {}) } } }) + "\\n");',
    "      return;",
    "    }",
    '    if (subtype === "get_usage") {',
    "      if (config.usage) {",
    '        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: config.usage } }) + "\\n");',
    "        return;",
    "      }",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "synthetic" } }) + "\\n");',
    "      return;",
    "    }",
    '    if (subtype === "get_settings") {',
    "      if (config.getSettingsError) {",
    '        process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: config.getSettingsError } }) + "\\n");',
    "        return;",
    "      }",
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: config.getSettings ?? { effective: {}, sources: [] } } }) + "\\n");',
    "      return;",
    "    }",
    "  });",
    '  lines.on("close", stop);',
    "};",
    "const keepAlive = setInterval(() => {}, 1_000);",
    "if (config.holdUntilPath) {",
    "  setTimeout(stop, 60_000).unref();",
    "  const hold = setInterval(() => { if (fs.existsSync(config.holdUntilPath)) { clearInterval(hold); serve(); } }, 20);",
    "} else serve();",
    "void keepAlive;",
  ].join("\n");
}

const countLines = (filePath: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readFileString(filePath)).pipe(
    Effect.map((content) => content.split("\n").filter(Boolean).length),
    Effect.orElseSucceed(() => 0),
  );

/** Waits until `read` satisfies `until`, reading it again on each change inside `directory`. */
const awaitInDirectory = <A, E, R>(
  directory: string,
  read: Effect.Effect<A, E, R>,
  until: (value: A) => boolean,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.watch(directory).pipe(
      Stream.map(() => undefined),
      Stream.merge(Stream.make(undefined)),
      Stream.mapEffect(() => read),
      Stream.takeUntil(until),
      Stream.runDrain,
    );
  });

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

it.effect("keeps the probe subprocess alive while gateway model discovery can finish", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const closedPath = path.join(workspace, "closed");
    const binaryPath = yield* writeFakeClaudeCli(
      workspace,
      "claude-gateway",
      makeFakeClaudeCliSource({
        initialize: {
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
          models: [{ value: "gateway/claude-relay", displayName: "Relay", description: "" }],
        },
        closedPath,
      }),
    );
    // Claude Code also reads these from settings.json, which is where gateway users set them.
    yield* fileSystem.writeFileString(
      path.join(workspace, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.example",
          CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        },
      }),
    );
    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath }),
      { PATH: hostPath, HOME: workspace, CLAUDE_CONFIG_DIR: workspace },
    );
    assert.deepEqual(
      capabilities.models?.map((model) => model.value),
      ["gateway/claude-relay"],
    );
    const closed = yield* awaitInDirectory(workspace, fileSystem.exists(closedPath), Boolean).pipe(
      Effect.forkChild,
    );
    assert.isFalse(yield* fileSystem.exists(closedPath));
    yield* TestClock.adjust("3 seconds");
    yield* Fiber.join(closed);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** A fake Claude CLI that logs each process start and holds every request until released. */
const makeHeldClaudeCli = Effect.fn("ClaudeCapabilitiesProbe.test.makeHeldClaudeCli")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* fileSystem.makeTempDirectoryScoped();
  const startsPath = path.join(workspace, "starts.log");
  const releasePath = path.join(workspace, "release");
  const binaryPath = yield* writeFakeClaudeCli(
    workspace,
    "claude-held",
    makeFakeClaudeCliSource({
      initialize: { account: {} },
      usage: { rate_limits_available: false, rate_limits: null },
      startsPath,
      holdUntilPath: releasePath,
    }),
  );
  const started = countLines(startsPath);
  return {
    settings: yield* decodeClaudeSettings({ binaryPath }),
    environment: { PATH: hostPath, HOME: workspace },
    started,
    fourStarted: awaitInDirectory(workspace, started, (count) => count >= 4),
    release: fileSystem.writeFileString(releasePath, ""),
  };
});

it.live("runs at most four Claude probes at a time", () =>
  Effect.gen(function* () {
    const cli = yield* makeHeldClaudeCli();
    const four = yield* Effect.forkChild(cli.fourStarted);
    const probes = yield* Effect.forEach(Array.from({ length: 12 }), () =>
      probeClaudeCapabilities(cli.settings, cli.environment, undefined, "usageOnly").pipe(
        Effect.forkChild,
      ),
    );
    yield* Fiber.join(four);
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proves no fifth probe starts; probes do real file and process I/O first
    yield* Effect.sleep("300 millis");
    assert.equal(yield* cli.started, 4);
    yield* cli.release;
    yield* Fiber.joinAll(probes);
    assert.equal(yield* cli.started, 12);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** Work that blocks where a Claude process would run, counting how many started. */
const heldStarts = () => {
  let started = 0;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let fourStarted = () => {};
  const four = new Promise<void>((resolve) => (fourStarted = resolve));
  return {
    started: () => started,
    start: () => {
      started += 1;
      if (started === 4) fourStarted();
    },
    released,
    release,
    four: Effect.promise(() => four),
  };
};

const heldClaudeCli = (held: ReturnType<typeof heldStarts>, stdout: string) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => {
      held.start();
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.promise(() => held.released).pipe(
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
          exitStatus: Effect.promise(() => held.released).pipe(
            Effect.as({ _tag: "Exited" as const, code: ChildProcessSpawner.ExitCode(0) }),
          ),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );

it.live("runs at most four `claude --version` checks at a time", () =>
  Effect.gen(function* () {
    const held = heldStarts();
    const settings = yield* decodeClaudeSettings({ binaryPath: "claude" });
    const environment = { PATH: (yield* HostProcess.Environment).PATH };
    const checks = yield* Effect.forEach(Array.from({ length: 12 }), () =>
      checkClaudeProviderStatus(settings, () => Effect.undefined, environment).pipe(
        Effect.provide(heldClaudeCli(held, "2.1.200\n")),
        Effect.forkChild,
      ),
    );
    yield* held.four;
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proves no fifth process starts; each check does real file I/O first
    yield* Effect.sleep("300 millis");
    assert.equal(held.started(), 4);
    held.release();
    yield* Fiber.joinAll(checks);
    assert.equal(held.started(), 12);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("runs at most four `claude auth status` fallbacks at a time", () =>
  Effect.gen(function* () {
    const held = heldStarts();
    const settings = yield* decodeClaudeSettings({ binaryPath: "claude" });
    const environment = { PATH: (yield* HostProcess.Environment).PATH };
    const reads = yield* Effect.forEach(Array.from({ length: 12 }), () =>
      makeClaudeHostProbe(settings, environment, undefined).pipe(
        Effect.flatMap((hostProbe) =>
          hostProbe.readCapabilities(Effect.fail(new Cause.TimeoutError())),
        ),
        Effect.provide(heldClaudeCli(held, '{"loggedIn":true,"email":"a@example.com"}')),
        Effect.forkChild,
      ),
    );
    yield* held.four;
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proves no fifth process starts; each read does real file I/O first
    yield* Effect.sleep("300 millis");
    assert.equal(held.started(), 4);
    held.release();
    yield* Fiber.joinAll(reads);
    assert.equal(held.started(), 12);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("runs at most four setup-token usage turns at a time", () =>
  Effect.gen(function* () {
    const cli = yield* makeHeldClaudeCli();
    const four = yield* Effect.forkChild(cli.fourStarted);
    const turns = yield* Effect.forEach(Array.from({ length: 12 }), () =>
      // One host probe per account: each keeps its own usage-turn TTL.
      makeClaudeHostProbe(cli.settings, cli.environment, undefined).pipe(
        Effect.flatMap((hostProbe) =>
          hostProbe.withSetupTokenUsage({
            email: undefined,
            subscriptionType: undefined,
            apiKeySource: undefined,
            apiProvider: undefined,
            slashCommands: [],
            tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
            usage: { rate_limits_available: false, rate_limits: null },
          }),
        ),
        Effect.forkChild,
      ),
    );
    yield* Fiber.join(four);
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proves no fifth turn starts; each does real file I/O first
    yield* Effect.sleep("300 millis");
    assert.equal(yield* cli.started, 4);
    yield* cli.release;
    yield* Fiber.joinAll(turns);
    assert.equal(yield* cli.started, 12);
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
