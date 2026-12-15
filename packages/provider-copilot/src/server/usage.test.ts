import { assert, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { gitHubCopilotUsageFormat, resolveCopilotSessionStateDir } from "./usage.ts";

const parseLines = (lines: ReadonlyArray<unknown>) => {
  const state = gitHubCopilotUsageFormat.state!.initial();
  return lines.flatMap((entry) => gitHubCopilotUsageFormat.parseLine(JSON.stringify(entry), state));
};

it.effect("reads usage from the Copilot home the CLI uses", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const dir = (environment: NodeJS.ProcessEnv) =>
      resolveCopilotSessionStateDir(environment, "/home/me", "linux", path);
    const stateIn = (home: string) => path.resolve(home, "session-state");
    assert.strictEqual(dir({ COPILOT_HOME: "/cp", XDG_STATE_HOME: "/x" }), stateIn("/cp"));
    assert.strictEqual(dir({ COPILOT_HOME: "~/cp" }), stateIn("~/cp"));
    assert.strictEqual(dir({}), stateIn("/home/me/.copilot"));
  }).pipe(Effect.provide(Path.layer)),
);

it("parses per-call session.usage_record without double counting shutdown totals", () => {
  const records = parseLines([
    {
      type: "session.start",
      timestamp: "2026-12-01T08:00:00.000Z",
      data: { sessionId: "sess-1" },
    },
    {
      type: "session.usage_record",
      id: "u1",
      timestamp: "2026-12-01T08:01:00.000Z",
      data: {
        usage: {
          model: "gpt-6.1-sol",
          responseModel: "gpt-6.1-sol",
          inputTokens: 1000,
          cacheReadTokens: 600,
          cacheWriteTokens: 150,
          outputTokens: 80,
          reasoningTokens: 20,
        },
      },
    },
    {
      type: "session.shutdown",
      id: "s1",
      timestamp: "2026-12-01T08:02:00.000Z",
      data: {
        modelMetrics: {
          "gpt-6.1-sol": {
            requests: { count: 1 },
            usage: {
              inputTokens: 1000,
              cacheReadTokens: 600,
              cacheWriteTokens: 150,
              outputTokens: 80,
            },
          },
        },
      },
    },
  ]);

  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0]?.sessionId, "sess-1");
  assert.strictEqual(records[0]?.model, "gpt-6.1-sol");
  assert.deepEqual(records[0]?.totals, {
    uncachedInputTokens: 250,
    cachedInputTokens: 600,
    cacheCreationTokens: 150,
    outputTokens: 80,
    reasoningTokens: 20,
  });
});

it("emits deltas across cumulative session.shutdown entries when no per-call records exist", () => {
  const records = parseLines([
    {
      type: "session.start",
      timestamp: "2026-12-01T09:00:00.000Z",
      data: { sessionId: "sess-2" },
    },
    {
      type: "session.shutdown",
      id: "s1",
      timestamp: "2026-12-01T09:05:00.000Z",
      data: {
        modelMetrics: {
          "claude-sonnet-4.6": {
            requests: { count: 2 },
            usage: {
              inputTokens: 500,
              cacheReadTokens: 200,
              cacheWriteTokens: 100,
              outputTokens: 50,
              reasoningTokens: 10,
            },
          },
        },
      },
    },
    {
      type: "session.shutdown",
      id: "s2",
      timestamp: "2026-12-01T09:10:00.000Z",
      data: {
        modelMetrics: {
          "claude-sonnet-4.6": {
            requests: { count: 5 },
            usage: {
              inputTokens: 1200,
              cacheReadTokens: 700,
              cacheWriteTokens: 100,
              outputTokens: 140,
              reasoningTokens: 30,
            },
          },
        },
      },
    },
  ]);

  assert.strictEqual(records.length, 2);
  assert.deepEqual(records[0]?.totals, {
    uncachedInputTokens: 200,
    cachedInputTokens: 200,
    cacheCreationTokens: 100,
    outputTokens: 50,
    reasoningTokens: 10,
  });
  assert.strictEqual(records[0]?.modelCalls, 2);
  assert.deepEqual(records[1]?.totals, {
    uncachedInputTokens: 200,
    cachedInputTokens: 500,
    cacheCreationTokens: 0,
    outputTokens: 90,
    reasoningTokens: 20,
  });
  assert.strictEqual(records[1]?.modelCalls, 3);
});
