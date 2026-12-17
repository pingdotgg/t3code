import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";
import { claudeUsageFormat, claudeUsageReader, parseClaudeLine } from "./claudeUsage.ts";

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it.effect("reads each Claude account's usage from its own transcript directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const homes = [
      path.join(stateDir, "one"),
      path.join(stateDir, "two"),
      path.join(stateDir, "from-environment"),
    ];
    for (const [index, home] of homes.entries()) {
      yield* fs.makeDirectory(path.join(home, "projects"), { recursive: true });
      yield* fs.writeFileString(
        path.join(home, "projects", "usage.jsonl"),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-01-01T00:00:00Z",
          sessionId: `session-${index}`,
          message: { model: "claude-sonnet-4-6", usage: { output_tokens: index + 1 } },
        }),
      );
    }
    const records = [];
    for (const [index, home] of homes.entries()) {
      const config = yield* decodeClaudeSettings({
        homePath: index === 2 ? "" : home,
      });
      if (claudeUsageReader.kind !== "transcripts") throw new Error("Expected transcript usage");
      const directories = yield* claudeUsageReader.directories(
        {
          instanceId: ProviderInstanceId.make(`account-${index}`),
          config,
          environment: { CLAUDE_CONFIG_DIR: homes[2] },
          configured: true,
        },
        { awaitRefresh: false },
      );
      const raw = yield* fs.readFileString(path.join(directories[0]!.dir, "usage.jsonl"));
      records.push(
        claudeUsageReader.format
          .parseLine(raw, undefined)
          .map((record) => ({ session: record.sessionId, output: record.totals.outputTokens })),
      );
    }
    expect(records).toEqual([
      [{ session: "session-0", output: 1 }],
      [{ session: "session-1", output: 2 }],
      [{ session: "session-2", output: 3 }],
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-private-usage-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

function claudeLine(overrides: {
  messageId: string;
  contentType: string;
  model?: string;
  outputTokens?: number;
  speed?: string;
}): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-07T04:05:13.944Z",
    sessionId: "5a128faa-8253-489e-b935-6c08e8e670c0",
    cwd: "/home/theo/project",
    message: {
      id: overrides.messageId,
      role: "assistant",
      model: overrides.model ?? "claude-fable-5",
      content: [{ type: overrides.contentType }],
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 66818,
        cache_read_input_tokens: 1000,
        output_tokens: overrides.outputTokens ?? 286,
        ...(overrides.speed === undefined ? {} : { speed: overrides.speed }),
      },
    },
  });
}

describe("parseClaudeLine", () => {
  it("extracts token totals and a dedupe key", () => {
    const [record] = parseClaudeLine(claudeLine({ messageId: "msg_1", contentType: "text" }));

    expect(record).toBeDefined();
    expect(record?.provider).toBe("claude");
    expect(record?.model).toBe("claude-fable-5");
    expect(record?.totals).toEqual({
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 66818,
      outputTokens: 286,
      reasoningTokens: 0,
    });
    expect(record?.dedupeKey).toBe("msg_1:");
    expect(record?.speed).toBe("standard");
  });

  it("gives every content block of one message the same dedupe key", () => {
    // Content-block records repeat full parent usage; summing them overcounts.
    const [text] = parseClaudeLine(claudeLine({ messageId: "msg_2", contentType: "text" }));
    const [toolUse] = parseClaudeLine(claudeLine({ messageId: "msg_2", contentType: "tool_use" }));

    expect(text?.dedupeKey).toBe(toolUse?.dedupeKey);
    expect(text?.totals).toEqual(toolUse?.totals);
  });
});

describe("Claude advisor iterations", () => {
  const advisorTurn = {
    type: "assistant",
    timestamp: "2026-10-22T01:31:11.984Z",
    sessionId: "5a128faa-8253-489e-b935-6c08e8e670c0",
    requestId: "req_1",
    message: {
      id: "msg_1",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 4,
        cache_read_input_tokens: 118320,
        cache_creation_input_tokens: 2676,
        output_tokens: 4506,
        output_tokens_details: { thinking_tokens: 1700 },
        speed: "standard",
        iterations: [
          {
            type: "message",
            input_tokens: 2,
            cache_read_input_tokens: 58352,
            cache_creation_input_tokens: 1616,
            output_tokens: 141,
          },
          {
            type: "advisor_message",
            model: "claude-fable-5-1",
            input_tokens: 54204,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 300 },
            output_tokens: 4229,
            output_tokens_details: { thinking_tokens: 5000 },
          },
          {
            type: "message",
            input_tokens: 2,
            cache_read_input_tokens: 59968,
            cache_creation_input_tokens: 1060,
            output_tokens: 4365,
          },
        ],
      },
    },
  };
  const parse = (turn: unknown) => claudeUsageFormat.parseLine(JSON.stringify(turn), undefined);

  it("reports the advisor model's tokens as their own record beside the unchanged executor record", () => {
    const executor = {
      provider: "claude",
      timestampMs: Date.parse("2026-10-22T01:31:11.984Z"),
      model: "claude-opus-5-5",
      sessionId: "5a128faa-8253-489e-b935-6c08e8e670c0",
      totals: {
        uncachedInputTokens: 4,
        cachedInputTokens: 118320,
        cacheCreationTokens: 2676,
        outputTokens: 4506,
        reasoningTokens: 1700,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: "msg_1:req_1",
    };
    const expected = [
      executor,
      {
        ...executor,
        model: "claude-fable-5-1",
        totals: {
          uncachedInputTokens: 54204,
          cachedInputTokens: 0,
          cacheCreationTokens: 500,
          outputTokens: 4229,
          reasoningTokens: 4229,
        },
        cacheCreation1hTokens: 300,
        dedupeKey: expect.any(String),
      },
    ];

    expect(parse(advisorTurn)).toEqual(expected);
    expect(claudeUsageFormat.parseProjected(advisorTurn, undefined)).toEqual(expected);
  });
});

describe("Claude cache write pricing", () => {
  it("prices one-hour cache writes at the one-hour rate and the rest at the five-minute rate", () => {
    const model = "claude-opus-4-5-20251101";
    const rates = parseRateTable({
      [model]: {
        litellm_provider: "anthropic",
        input_cost_per_token: 5e-6,
        output_cost_per_token: 25e-6,
        cache_read_input_token_cost: 5e-7,
        cache_creation_input_token_cost: 6.25e-6,
        cache_creation_input_token_cost_above_1hr: 1e-5,
      },
    });
    const [record] = parseClaudeLine(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-08-07T04:05:13.944Z",
        sessionId: "s",
        message: {
          id: "msg_ttl",
          model,
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 1_000_000,
            cache_creation: {
              ephemeral_5m_input_tokens: 400_000,
              ephemeral_1h_input_tokens: 600_000,
            },
            output_tokens: 0,
          },
        },
      }),
    );

    if (record === undefined) throw new Error("expected a usage record");
    // 0.4M x $6.25/M + 0.6M x $10/M
    expect(priceUsage(rates, record).costUsd).toBeCloseTo(8.5, 9);
  });
});
