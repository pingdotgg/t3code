import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSettingsService from "../serverSettings.ts";
import {
  evaluateForumDecision,
  FORUM_DECISION_TIMEOUT,
  type ForumDecisionInput,
  GEMINI_DECISION_MCP_SERVER,
  isForumDecisionError,
} from "./ForumDecision.ts";

const sampleInput: ForumDecisionInput = {
  findings: 3,
  challenges: 0,
  replies: 2,
  remaining: 4,
  participants: 3,
  previous: "continue",
};

const settingsWithServer = (
  entry: ServerSettings["mcpServers"][McpServerName] | undefined,
): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers:
    entry === undefined
      ? {}
      : {
          [McpServerName.make(GEMINI_DECISION_MCP_SERVER)]: entry,
        },
});

const settingsLayer = (settings: ServerSettings) =>
  ServerSettingsService.ServerSettingsService.layerTest(settings).pipe(Layer.orDie);

// Minimal newline-delimited JSON-RPC MCP stdio fixture (no network, no live API calls).
const fixtureScript = (mode: "ok" | "tool-error" | "malformed" | "exit-early" | "hang") => `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.method === "notifications/initialized") return;
  if (req.method === "initialize") {
    if (${JSON.stringify(mode)} === "exit-early") process.exit(0);
    if (${JSON.stringify(mode)} === "hang") return;
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "gemini-decision", version: "0.1.0" },
      },
    });
    return;
  }
  if (req.method === "tools/call") {
    const mode = ${JSON.stringify(mode)};
    const args = req.params && req.params.arguments;
    const input = args && args.input;
    const keys = input && typeof input === "object" ? Object.keys(input).sort() : [];
    const expected = ["challenges", "findings", "participants", "previous", "remaining", "replies"];
    if (
      req.params.name !== "decide" ||
      JSON.stringify(keys) !== JSON.stringify(expected) ||
      !args.questions ||
      !args.questions.action ||
      args.questions.action.type !== "choice"
    ) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "unexpected payload" } });
      return;
    }
    if (mode === "tool-error") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "secret-should-not-leak" }], isError: true },
      });
      return;
    }
    if (mode === "malformed") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: JSON.stringify({ answers: { action: { type: "choice", choice: "invented" } } }) }] },
      });
      return;
    }
    const choice = input.remaining === 0 ? "conclude" : input.challenges === 0 ? "challenge" : "continue";
    const envEcho = process.env.FORUM_DECISION_FIXTURE_ENV || "";
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            provider: "google",
            model: envEcho === "ok" ? "gemini-decision-2" : "wrong-env",
            answers: {
              action: {
                type: "choice",
                choice,
                confidence: 0.91,
                probabilities: { [choice]: 0.91, continue: 0.09 },
              },
            },
          }),
        }],
      },
    });
  }
});
`;

const nodeFixtureSettings = (
  mode: "ok" | "tool-error" | "malformed" | "exit-early" | "hang",
): ServerSettings =>
  settingsWithServer({
    enabled: true,
    transport: {
      type: "stdio",
      command: process.execPath,
      args: ["-e", fixtureScript(mode)],
      env: [{ name: "FORUM_DECISION_FIXTURE_ENV", value: "ok", sensitive: false }],
    },
  });

const liveNodeEnv = (settings: ServerSettings) =>
  Layer.mergeAll(
    settingsLayer(settings),
    NodeChildProcessSpawner.layer.pipe(
      Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
    ),
  );

describe("ForumDecision", () => {
  it.live("round-trips anonymous counters over local stdio MCP and parses choice response", () =>
    Effect.gen(function* () {
      const result = yield* evaluateForumDecision(sampleInput);
      assert.strictEqual(result.action, "challenge");
      assert.include(result.reason, "gemini-decision-2");
      assert.include(result.reason, "confidence 91%");
      assert.include(result.reason, "findings=3");
    }).pipe(Effect.provide(liveNodeEnv(nodeFixtureSettings("ok")))),
  );

  it.effect("rejects unexpected fields so user text or secrets never reach stdio transport", () =>
    Effect.gen(function* () {
      let spawned = false;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          spawned = true;
        }).pipe(
          Effect.andThen(
            Effect.die("spawner must not be invoked when input contains extra fields"),
          ),
        ),
      );
      const error = yield* evaluateForumDecision({
        ...sampleInput,
        topic: "confidential source code",
      } as unknown as ForumDecisionInput).pipe(
        Effect.provide(
          Layer.mergeAll(
            settingsLayer(nodeFixtureSettings("ok")),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ),
        Effect.flip,
      );
      assert.isTrue(isForumDecisionError(error));
      assert.strictEqual(error.reason, "invalid-input");
      assert.isFalse(spawned);
    }),
  );

  it.effect("rejects negative or non-integer counters without spawning", () =>
    Effect.gen(function* () {
      const error = yield* evaluateForumDecision({
        ...sampleInput,
        remaining: -1,
      }).pipe(Effect.flip);
      assert.isTrue(isForumDecisionError(error));
      assert.strictEqual(error.reason, "invalid-input");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          settingsLayer(settingsWithServer(undefined)),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("spawner must not be invoked")),
          ),
        ),
      ),
    ),
  );

  it.effect("fails with actionable error when gemini-decision is absent, disabled, or HTTP", () =>
    Effect.gen(function* () {
      const noSpawn = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("spawner must not be invoked")),
      );

      const missing = yield* evaluateForumDecision(sampleInput).pipe(
        Effect.provide(Layer.mergeAll(settingsLayer(settingsWithServer(undefined)), noSpawn)),
        Effect.flip,
      );
      assert.strictEqual(missing.reason, "not-configured");
      assert.include(missing.message, GEMINI_DECISION_MCP_SERVER);

      const disabled = yield* evaluateForumDecision(sampleInput).pipe(
        Effect.provide(
          Layer.mergeAll(
            settingsLayer(
              settingsWithServer({
                enabled: false,
                transport: { type: "stdio", command: process.execPath, args: [], env: [] },
              }),
            ),
            noSpawn,
          ),
        ),
        Effect.flip,
      );
      assert.strictEqual(disabled.reason, "disabled");

      const http = yield* evaluateForumDecision(sampleInput).pipe(
        Effect.provide(
          Layer.mergeAll(
            settingsLayer(
              settingsWithServer({
                enabled: true,
                transport: { type: "http", url: "https://example.invalid/mcp", headers: [] },
              }),
            ),
            noSpawn,
          ),
        ),
        Effect.flip,
      );
      assert.strictEqual(http.reason, "unsupported-transport");
    }),
  );

  it.live("surfaces tool errors safely without leaking raw response text or falling back", () =>
    Effect.gen(function* () {
      const error = yield* evaluateForumDecision(sampleInput).pipe(Effect.flip);
      assert.isTrue(isForumDecisionError(error));
      assert.strictEqual(error.reason, "tool-error");
      assert.notInclude(error.message, "secret-should-not-leak");
    }).pipe(Effect.provide(liveNodeEnv(nodeFixtureSettings("tool-error")))),
  );

  it.live("rejects invalid action choices and premature stdio EOF", () =>
    Effect.gen(function* () {
      const malformed = yield* evaluateForumDecision(sampleInput).pipe(
        Effect.provide(liveNodeEnv(nodeFixtureSettings("malformed"))),
        Effect.flip,
      );
      assert.strictEqual(malformed.reason, "invalid-response");

      const exited = yield* evaluateForumDecision(sampleInput).pipe(
        Effect.provide(liveNodeEnv(nodeFixtureSettings("exit-early"))),
        Effect.flip,
      );
      assert.strictEqual(exited.reason, "protocol-error");
    }),
  );

  it.effect("times out and kills the child process when the server stops responding", () =>
    Effect.gen(function* () {
      let killed = false;
      const hangingSpawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(12345),
            stdin: Sink.drain,
            stdout: Stream.never,
            stderr: Stream.empty,
            all: Stream.empty,
            isRunning: Effect.succeed(true),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            kill: () =>
              Effect.sync(() => {
                killed = true;
              }),
            unref: Effect.succeed(Effect.void),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const fiber = yield* evaluateForumDecision(sampleInput).pipe(
        Effect.provide(
          Layer.mergeAll(
            settingsLayer(
              settingsWithServer({
                enabled: true,
                transport: { type: "stdio", command: "fixture-hang", args: [], env: [] },
              }),
            ),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, hangingSpawner),
          ),
        ),
        Effect.flip,
        Effect.forkScoped,
      );
      yield* TestClock.adjust(FORUM_DECISION_TIMEOUT);
      const error = yield* Fiber.join(fiber);
      assert.isTrue(isForumDecisionError(error));
      assert.strictEqual(error.reason, "timeout");
      assert.isTrue(killed);
    }),
  );
});
