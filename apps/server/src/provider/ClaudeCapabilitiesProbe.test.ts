// @effect-diagnostics nodeBuiltinImport:off - cleanup uses Node's retrying rm, which the FileSystem service does not expose.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";

import { makeClaudeHostProbe } from "./Drivers/claudeHostProbe.ts";
import {
  buildClaudeCapabilitiesProbeQueryOptions,
  checkClaudeProviderStatus,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  spawnClaudeProbeThroughLauncher,
} from "./ClaudeProvider.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import * as NonBlockingSpawner from "../process/NonBlockingSpawner.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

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

// A shell trampoline would not do: dash drops the exported function, and the launcher exits 127.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "starts a Bash launcher that calls an exported function in the probe's workspace",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      yield* fileSystem.writeFileString(`${workspace}/claude`, '#!/bin/bash\nt3_launch "$@"\n');
      yield* fileSystem.chmod(`${workspace}/claude`, 0o755);
      const launch = LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner);
      const child = spawnClaudeProbeThroughLauncher(launch)({
        command: "claude",
        args: ["--probe"],
        cwd: workspace,
        env: { PATH: `.:${hostPath}`, "BASH_FUNC_t3_launch%%": '() { echo "$PWD $@"; }' },
        // @effect-diagnostics-next-line abortControllerInEffect:off - The launcher exits on its own.
        signal: new AbortController().signal,
      });
      const output = yield* Effect.promise(() => child.stdout.setEncoding("utf8").toArray());
      assert.equal(output.join(""), `${workspace} --probe\n`);
    }).pipe(
      Effect.scoped,
      Effect.provide(NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.effect("reports a deleted worktree's scan as finished, not pending", () =>
  Effect.gen(function* () {
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({}),
      { skills: [], slashCommands: [{ name: "code-review" }] } as unknown as ServerProvider,
      "/nonexistent/t3-deleted-worktree",
      { HOME: "/nonexistent/t3-home" },
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
    // Nothing will ever rescan this cwd, so the machine's commands are all it gets.
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () => Promise.reject(new Error("probe timed out")),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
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
    let abortSignal: AbortSignal | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      abortSignal = options?.abortController?.signal;
      return {
        initializationResult: async () => ({
          account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
          commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
          models: [{ value: "gateway/claude-relay", displayName: "Relay", description: "" }],
        }),
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
          new Promise((_, reject) => reject(new Error("usage unavailable"))),
      } as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped();
    // Claude Code also reads these from settings.json, which is where gateway users set them.
    yield* fileSystem.writeFileString(
      `${configDir}/settings.json`,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://gateway.example",
          CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        },
      }),
    );
    const capabilities = yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { PATH: (yield* HostProcess.Environment).PATH, CLAUDE_CONFIG_DIR: configDir },
    );
    assert.deepEqual(
      capabilities.models?.map((model) => model.value),
      ["gateway/claude-relay"],
    );
    assert.equal(abortSignal?.aborted, false);
    yield* TestClock.adjust("3 seconds");
    assert.equal(abortSignal?.aborted, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("runs at most four Claude probes at a time", () =>
  Effect.gen(function* () {
    const releases: Array<() => void> = [];
    let released = false;
    let fourStarted: (() => void) | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
      const initialized = new Promise((resolve) => {
        const release = () => resolve({ account: {}, commands: [] });
        if (released) release();
        else releases.push(release);
      });
      if (releases.length === 4) fourStarted?.();
      return {
        initializationResult: () => initialized,
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
          rate_limits_available: false,
        }),
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const settings = yield* decodeClaudeSettings({ binaryPath: "claude" });
    const environment = { PATH: (yield* HostProcess.Environment).PATH };
    const four = Effect.promise(() => new Promise<void>((resolve) => (fourStarted = resolve)));
    const probes = yield* Effect.forEach(Array.from({ length: 12 }), () =>
      probeClaudeCapabilities(settings, environment, undefined, "usageOnly").pipe(Effect.forkChild),
    );
    yield* four;
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proves no fifth probe starts; probes do real file and process I/O first
    yield* Effect.sleep("300 millis");
    assert.equal(query.mock.calls.length, 4);
    released = true;
    for (const release of releases) release();
    yield* Fiber.joinAll(probes);
    assert.equal(query.mock.calls.length, 12);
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
    const held = heldStarts();
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(() => {
      held.start();
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => held.released.then(() => ({ done: true as const, value: undefined })),
        }),
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const settings = yield* decodeClaudeSettings({ binaryPath: "claude" });
    const environment = { PATH: (yield* HostProcess.Environment).PATH };
    const turns = yield* Effect.forEach(Array.from({ length: 12 }), () =>
      // One host probe per account: each keeps its own usage-turn TTL.
      makeClaudeHostProbe(settings, environment, undefined).pipe(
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
    yield* held.four;
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proves no fifth turn starts; each does real file I/O first
    yield* Effect.sleep("300 millis");
    assert.equal(held.started(), 4);
    held.release();
    yield* Fiber.joinAll(turns);
    assert.equal(held.started(), 12);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
