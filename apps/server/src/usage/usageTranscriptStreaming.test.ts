// oxlint-disable effecttsgo/node-builtin-import -- exercise the real byte reader.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import { TEST_FORMATS } from "./usageTestFormats.ts";
import {
  readTranscriptRecords as readWithDefaultThreshold,
  selectUsageFields,
  type TranscriptParsePosition,
} from "./usageTranscriptReader.ts";
import { createTranscriptJsonReader } from "../project/AgentSessionJson.ts";

const readTranscriptRecords = (
  path: string,
  provider: keyof typeof TEST_FORMATS,
  position?: TranscriptParsePosition,
) =>
  readWithDefaultThreshold(path, TEST_FORMATS[provider], position, {
    streamingThresholdBytes: 256 * 1024,
  });

let dir: string;
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-stream-"));
});
afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

const timestamp = "2026-08-01T10:00:00Z";
const content = '工具 output \\" usage token_count '.repeat(40_000);
const claude = (id = "m1", output = 99) => ({
  type: "assistant",
  timestamp,
  sessionId: "s1",
  requestId: `r-${id}`,
  costUSD: 0.25,
  message: {
    content: [{ type: "tool_use", input: { text: content } }],
    id,
    model: "claude-fable-5",
    usage: {
      input_tokens: 100,
      output_tokens: output,
      output_tokens_details: { thinking_tokens: 31 },
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 5,
      speed: "fast",
    },
  },
});
const codex = [
  { type: "session_meta", timestamp, payload: { id: "s1", model_provider: "openai" } },
  { type: "turn_context", timestamp, payload: { model: "gpt-5.6-sol", turn_id: "initial-turn" } },
  {
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 100,
          output_tokens: 99,
          cached_input_tokens: 20,
          cache_write_input_tokens: 5,
          reasoning_output_tokens: 10,
        },
      },
    },
  },
];
const grok = {
  timestamp: 1785578400,
  params: {
    sessionId: "s1",
    _meta: { agentTimestampMs: 1785578400123 },
    update: {
      sessionUpdate: "turn_completed",
      prompt_id: "p1",
      usage: {
        inputTokens: 100,
        outputTokens: 99,
        costUsdTicks: 2500000000,
        modelUsage: {
          "grok-4.5-build": {
            inputTokens: 100,
            outputTokens: 99,
            cachedReadTokens: 20,
            cacheCreationTokens: 5,
            reasoningTokens: 10,
          },
        },
      },
    },
  },
};

async function scan(
  lines: readonly unknown[],
  provider: keyof typeof TEST_FORMATS,
  name = "history",
) {
  const path = NodePath.join(dir, `${name}.jsonl`);
  await NodeFSP.writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const result = await readTranscriptRecords(path, provider);
  expect(result).not.toBeNull();
  return result!;
}

describe("large usage records", () => {
  it("keeps Pi model, cost, and fork identity after large assistant content", async () => {
    const entry = {
      type: "message",
      id: "a123abcd",
      timestamp,
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "requested",
        responseModel: "actual",
        content: [{ type: "text", text: content }],
        usage: {
          input: 100,
          output: 99,
          cacheRead: 20,
          cacheWrite: 5,
          reasoning: 10,
          cost: { total: 0.25 },
        },
      },
    };
    const result = await scan([{ type: "session", id: "pi-session" }, entry], "pi");
    expect(result.records).toEqual([
      {
        provider: "pi",
        model: "anthropic/actual",
        rateModel: "actual",
        sessionId: "pi-session",
        timestampMs: Date.parse(timestamp),
        totals: {
          uncachedInputTokens: 100,
          outputTokens: 99,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          reasoningTokens: 10,
        },
        reportedCostUsd: 0.25,
        speed: "standard",
        dedupeKey: JSON.stringify(["pi", entry.id, timestamp, "anthropic/actual"]),
      },
    ]);
  });

  it("keeps DSH usage and session after large assistant content and stream", async () => {
    const time = 1_785_578_400_123;
    const entry = {
      type: "assistant/message",
      seq: 7,
      time,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          id: "message-dsh",
          content: [{ type: "reasoning", text: content }],
          source: {
            kind: "model",
            provider: "boundless",
            model: "deepseek/deepseek-v4.1-flash-1214",
            replayState: { response: { padding: content } },
          },
        },
        usage: {
          inputTokens: 120,
          outputTokens: 769,
          totalTokens: 919,
          cacheReadTokens: 0,
          cacheWriteTokens: 30,
        },
        stream: [{ type: "chunk", time, chunk: { type: "reasoning-chunks", texts: [content] } }],
      },
    };
    const result = await scan([{ type: "session", version: 4, id: "dsh-session" }, entry], "dsh");
    expect(result.records).toEqual([
      {
        provider: "dsh",
        model: "boundless/deepseek/deepseek-v4.1-flash-1214",
        rateModel: "deepseek/deepseek-v4.1-flash-1214",
        sessionId: "dsh-session",
        timestampMs: time,
        totals: {
          uncachedInputTokens: 120,
          outputTokens: 769,
          cachedInputTokens: 0,
          cacheCreationTokens: 30,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: JSON.stringify([
          "dsh",
          "message-dsh",
          time,
          "boundless/deepseek/deepseek-v4.1-flash-1214",
        ]),
      },
    ]);
    expect(result.position.state).toEqual({
      sessionId: "dsh-session",
      routeProvider: "boundless",
      routeModel: "deepseek/deepseek-v4.1-flash-1214",
    });
  });

  it("projects only DSH usage fields from large stream-only assistant chunks", async () => {
    const time = 1_785_578_400_123;
    const entry = {
      type: "assistant/message",
      seq: 8,
      time,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          id: "message-dsh-stream",
          content: [{ type: "reasoning", text: content }],
          source: {
            kind: "model",
            provider: "boundless",
            model: "deepseek/deepseek-v4.1-flash-1214",
          },
        },
        stream: [
          { type: "text-chunks", time0: time, index: 0, dt: [], texts: [content] },
          {
            type: "chunk",
            time,
            chunk: {
              type: "usage",
              usage: {
                inputTokens: 120,
                outputTokens: 769,
                totalTokens: 889,
                cacheReadTokens: 10,
                cacheWriteTokens: 0,
              },
            },
          },
        ],
      },
    };
    const result = await scan([{ type: "session", version: 4, id: "dsh-session" }, entry], "dsh");
    expect(result.records).toEqual([
      {
        provider: "dsh",
        model: "boundless/deepseek/deepseek-v4.1-flash-1214",
        rateModel: "deepseek/deepseek-v4.1-flash-1214",
        sessionId: "dsh-session",
        timestampMs: time,
        totals: {
          uncachedInputTokens: 120,
          outputTokens: 769,
          cachedInputTokens: 10,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: JSON.stringify([
          "dsh",
          "message-dsh-stream",
          time,
          "boundless/deepseek/deepseek-v4.1-flash-1214",
        ]),
      },
    ]);
    expect(result.position.state).toEqual({
      sessionId: "dsh-session",
      routeProvider: "boundless",
      routeModel: "deepseek/deepseek-v4.1-flash-1214",
    });

    const projectedReader = createTranscriptJsonReader(
      () => {},
      selectUsageFields(TEST_FORMATS.dsh.selectFields),
      { maxDepth: Infinity },
    );
    projectedReader.write(JSON.stringify(entry));
    const projected = JSON.stringify(projectedReader.finish());
    expect(projected).not.toContain(content.slice(0, 1_000));
    expect(projected).toContain('"outputTokens":769');
  });

  it("keeps usage after large Claude tool input, including fast-mode cost and dedupe metadata", async () => {
    const result = await scan([claude()], "claude");
    expect(result.records).toEqual([
      {
        provider: "claude",
        timestampMs: Date.parse(timestamp),
        sessionId: "s1",
        model: "claude-fable-5",
        totals: {
          uncachedInputTokens: 100,
          outputTokens: 99,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          reasoningTokens: 31,
        },
        reportedCostUsd: 0.25,
        speed: "fast",
        dedupeKey: "m1:r-m1",
      },
    ]);
  });

  it.each(["codex", "grok"] as const)(
    "matches ordinary %s records with large irrelevant fields in either order",
    async (provider) => {
      const small =
        provider === "codex"
          ? codex
          : provider === "grok"
            ? [grok]
            : [{ ...claude(), message: { ...claude().message, content: [] } }];
      const expected = await scan(small, provider, "small");
      for (const first of [true, false]) {
        const large = small.map((record) =>
          first ? { padding: content, ...record } : { ...record, padding: content },
        );
        const actual = await scan(large, provider);
        expect(actual.records).toEqual(expected.records);
        expect(actual.position.state).toEqual(expected.position.state);
      }
    },
  );

  it("does not count usage-looking text or nested objects inside tool output", async () => {
    const result = await scan(
      [
        { type: "user", padding: content, toolOutput: claude() },
        { padding: content, message: { content: JSON.stringify(claude()) } },
        { type: "assistant", timestamp, message: { model: "claude-fable-5", content: [claude()] } },
      ],
      "claude",
    );
    expect(result.records).toEqual([]);
  });
});
