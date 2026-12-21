// oxlint-disable effecttsgo/node-builtin-import -- resolves expected DSH home paths with the platform path module
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { totalTokens } from "@t3tools/provider-core/server/usage";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { AcpRegistrySettings } from "../settings.ts";
import { dshUsageFormat, dshUsageReader } from "./dshUsage.ts";

const decodeConfig = Schema.decodeSync(AcpRegistrySettings);
const dshFileNames = ["session.v4.jsonl", "session.v4.jsonl.zstd"];

const sessionId = "10563989-96d4-49e9-a593-91018608a430";
const messageId = "cc8cbd3e-ae51-488c-9fc5-b137f0e745d7";
const timestamp = 1_797_799_329_809;

const header = {
  type: "session",
  version: 4,
  id: sessionId,
  createdAt: 1_797_803_924_242,
  cwd: "/Users/example",
};

const requestHeader = (provider = "boundless", model = "deepseek/deepseek-v4.1-flash-1214") => ({
  type: "request/header",
  seq: 2,
  time: timestamp,
  data: { reason: "initial", header: { config: { provider, model } } },
});

const usageChunk = (usage: Record<string, unknown>, time = timestamp) => ({
  type: "chunk",
  time,
  chunk: { type: "usage", usage },
});

const assistant = (overrides: Record<string, unknown> = {}) => ({
  type: "assistant/message",
  seq: 15,
  time: timestamp,
  data: {
    turn: 1,
    step: 1,
    message: {
      role: "assistant",
      id: messageId,
      source: {
        kind: "model",
        provider: "boundless",
        model: "deepseek/deepseek-v4.1-flash-1214",
      },
    },
    usage: {
      inputTokens: 120,
      outputTokens: 769,
      totalTokens: 26105,
      cacheReadTokens: 384,
      cacheWriteTokens: 24832,
    },
  },
  ...overrides,
});

function parseLines(lines: readonly unknown[]) {
  const state = dshUsageFormat.state!.initial();
  return lines.flatMap((line) => dshUsageFormat.parseLine(JSON.stringify(line), state));
}

describe("dsh usage records", () => {
  it("parses disjoint input, cache, and output counters with header session attribution", () => {
    const records = parseLines([header, assistant()]);
    expect(records).toEqual([
      {
        provider: "dsh",
        timestampMs: timestamp,
        model: "boundless/deepseek/deepseek-v4.1-flash-1214",
        rateModel: "deepseek/deepseek-v4.1-flash-1214",
        sessionId,
        totals: {
          uncachedInputTokens: 120,
          cachedInputTokens: 384,
          cacheCreationTokens: 24832,
          outputTokens: 769,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: JSON.stringify([
          "dsh",
          messageId,
          timestamp,
          "boundless/deepseek/deepseek-v4.1-flash-1214",
        ]),
      },
    ]);
    expect(totalTokens(records[0]!.totals)).toBe(26105);
  });

  it("clamps optional reasoning tokens to output tokens", () => {
    const entry = assistant();
    entry.data.usage = { ...entry.data.usage, outputTokens: 10, reasoningTokens: 25 } as never;
    expect(parseLines([header, entry])[0]?.totals.reasoningTokens).toBe(10);

    const smaller = assistant();
    smaller.data.usage = { ...smaller.data.usage, outputTokens: 10, reasoningTokens: 4 } as never;
    expect(parseLines([header, smaller])[0]?.totals.reasoningTokens).toBe(4);
  });

  it("prefers explicit message usage over the stream sample", () => {
    const entry = assistant();
    const withStream = {
      ...entry,
      data: {
        ...entry.data,
        usage: {
          inputTokens: 30,
          outputTokens: 5,
          totalTokens: 45,
          cacheReadTokens: 10,
          cacheWriteTokens: 1,
        },
        stream: [usageChunk({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 })],
      },
    };
    const [record] = parseLines([header, withStream]);
    expect(record?.totals).toEqual({
      uncachedInputTokens: 30,
      cachedInputTokens: 10,
      cacheCreationTokens: 1,
      outputTokens: 5,
      reasoningTokens: 0,
    });
  });

  it("falls back to the last stream usage chunk when a message omits usage", () => {
    const entry = assistant();
    const { usage: _usage, ...dataWithoutUsage } = entry.data;
    const withStream = {
      ...entry,
      data: {
        ...dataWithoutUsage,
        stream: [
          usageChunk({ inputTokens: 10, outputTokens: 1 }),
          { type: "text-chunks", texts: ["ignored"] },
          usageChunk({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 }),
        ],
      },
    };
    const [record] = parseLines([header, withStream]);
    expect(record?.model).toBe("boundless/deepseek/deepseek-v4.1-flash-1214");
    expect(record?.totals).toEqual({
      uncachedInputTokens: 100,
      cachedInputTokens: 50,
      cacheCreationTokens: 0,
      outputTokens: 20,
      reasoningTokens: 0,
    });
  });

  it("counts a failed attempt and its retried message as separate billed attempts", () => {
    const attempt = {
      type: "assistant/attempt",
      seq: 4,
      time: timestamp,
      data: {
        turn: 1,
        step: 1,
        stream: [
          usageChunk({ inputTokens: 10, outputTokens: 1 }),
          usageChunk({
            inputTokens: 100,
            outputTokens: 20,
            totalTokens: 170,
            cacheReadTokens: 50,
          }),
        ],
      },
    };
    const retried = assistant({ seq: 7 });
    retried.data.usage = {
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 70,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
    };
    const records = parseLines([
      header,
      requestHeader(),
      attempt,
      { type: "llm/retry", seq: 5, time: timestamp, data: { turn: 1, step: 1, retry: 1 } },
      {
        type: "llm/retry-started",
        seq: 6,
        time: timestamp,
        data: { turn: 1, step: 1, retry: 1 },
      },
      retried,
    ]);
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.model)).toEqual([
      "boundless/deepseek/deepseek-v4.1-flash-1214",
      "boundless/deepseek/deepseek-v4.1-flash-1214",
    ]);
    expect(records[0]?.totals).toEqual({
      uncachedInputTokens: 100,
      cachedInputTokens: 50,
      cacheCreationTokens: 0,
      outputTokens: 20,
      reasoningTokens: 0,
    });
    expect(records[1]?.totals).toEqual({
      uncachedInputTokens: 40,
      cachedInputTokens: 20,
      cacheCreationTokens: 0,
      outputTokens: 10,
      reasoningTokens: 0,
    });
    expect(records.reduce((sum, record) => sum + totalTokens(record.totals), 0)).toBe(240);
    expect(records[0]?.dedupeKey).not.toBe(records[1]?.dedupeKey);
  });

  it("keeps bare model IDs when the source omits its provider", () => {
    const bare = assistant();
    bare.data.message.source = {
      kind: "model",
      provider: undefined as never,
      model: "deepseek-v4.1-flash-1214",
    };
    const [record] = parseLines([header, bare]);
    expect(record?.model).toBe("deepseek-v4.1-flash-1214");
    expect(record?.rateModel).toBe("deepseek-v4.1-flash-1214");
    expect(record?.dedupeKey).toBe(
      JSON.stringify(["dsh", messageId, timestamp, "deepseek-v4.1-flash-1214"]),
    );
  });

  it("keeps a provider-less vendor prefix in both the displayed and rate model", () => {
    const bare = assistant();
    bare.data.message.source = {
      kind: "model",
      provider: undefined as never,
      model: "deepseek/deepseek-v4.1-flash-1214",
    };
    const [record] = parseLines([header, bare]);
    expect(record?.model).toBe("deepseek/deepseek-v4.1-flash-1214");
    expect(record?.rateModel).toBe("deepseek/deepseek-v4.1-flash-1214");
  });

  it("ignores malformed, missing, zero, and non-assistant usage", () => {
    const withoutUsage = assistant();
    const zeroUsage = assistant();
    zeroUsage.data.usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    } as never;
    const withoutModel = assistant();
    withoutModel.data.message.source = { kind: "model", provider: "boundless" } as never;
    const { usage: _usage, ...dataWithoutUsage } = withoutUsage.data;
    const state = dshUsageFormat.state!.initial();
    const records = [
      "not json",
      JSON.stringify({ type: "user/message", data: { usage: { inputTokens: 99 } } }),
      JSON.stringify(header),
      JSON.stringify({ ...withoutUsage, data: dataWithoutUsage }),
      JSON.stringify(zeroUsage),
      JSON.stringify(withoutModel),
    ].flatMap((line) => dshUsageFormat.parseLine(line, state));
    expect(records).toEqual([]);
  });

  it("keeps a stable dedupe key when a message is copied into another session", () => {
    const original = parseLines([header, assistant()]);
    const copied = parseLines([
      { ...header, id: "copied-session" },
      { ...assistant(), seq: 99 },
    ]);
    expect(copied[0]?.sessionId).toBe("copied-session");
    expect(copied[0]?.dedupeKey).toBe(original[0]?.dedupeKey);
    expect(parseLines([header, assistant()])[0]?.dedupeKey).toBe(original[0]?.dedupeKey);

    const nextMessage = assistant();
    nextMessage.data.message.id = "another-message";
    expect(parseLines([header, nextMessage])[0]?.dedupeKey).not.toBe(original[0]?.dedupeKey);
  });

  it("falls back to session and sequence when a message has no ID", () => {
    const entry = assistant();
    const { id: _id, ...messageWithoutId } = entry.data.message;
    entry.data.message = messageWithoutId as never;
    const [record] = parseLines([{ ...header, id: "session-a" }, entry]);
    expect(record?.dedupeKey).toBe(
      JSON.stringify([
        "dsh",
        `session-a:${entry.seq}`,
        timestamp,
        "boundless/deepseek/deepseek-v4.1-flash-1214",
      ]),
    );
  });

  it("leaves dedupeKey null for a headerless message without an ID", () => {
    const entry = assistant();
    const { id: _id, ...messageWithoutId } = entry.data.message;
    entry.data.message = messageWithoutId as never;
    const [record] = parseLines([entry]);
    expect(record?.sessionId).toBe("");
    expect(record?.dedupeKey).toBeNull();
  });

  it("normalizes model aliases with the original source model for rates", () => {
    expect(dshUsageReader.rateModel?.("boundless/deepseek/deepseek-v4.1-flash-1214")).toBe(
      "deepseek/deepseek-v4.1-flash-1214",
    );
    expect(dshUsageReader.rateModel?.("deepseek/deepseek-v4.1-flash-1214")).toBe(
      "deepseek/deepseek-v4.1-flash-1214",
    );
    expect(dshUsageReader.rateModel?.("boundless/deepseek-chat")).toBe("deepseek-chat");
    expect(dshUsageReader.rateModel?.("deepseek-v4.1-flash-1214")).toBe("deepseek-v4.1-flash-1214");
  });
});

describe("dsh usage history discovery", () => {
  const directories = (
    environment: NodeJS.ProcessEnv,
    options: {
      readonly home?: string;
      readonly platform?: NodeJS.Platform;
      readonly config?: unknown;
    } = {},
  ) => {
    const rawConfig =
      "config" in options
        ? options.config
        : { source: "local", commandPath: "dsh", commandArgs: ["acp"] };
    const config = rawConfig == null ? undefined : decodeConfig(rawConfig);
    return Effect.gen(function* () {
      if (dshUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      return yield* dshUsageReader.directories(
        {
          instanceId: ProviderInstanceId.make("acpRegistry_dsh"),
          configured: true,
          config,
          environment,
        },
        { awaitRefresh: false },
      );
    }).pipe(
      Effect.provide([NodeServices.layer]),
      Effect.provideService(HostProcess.HomeDirectory, options.home ?? "/host-home"),
      Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
    );
  };

  it.effect("returns no directories for undefined or non-DSH ACP configuration", () =>
    Effect.gen(function* () {
      for (const config of [
        undefined,
        {},
        { source: "local" },
        { source: "local", commandPath: "goose" },
        { source: "local", commandPath: "/usr/local/bin/cline" },
        { source: "registry", agentId: "" },
        { source: "registry", agentId: "goose" },
        { source: "registry", agentId: "cline" },
      ]) {
        expect(yield* directories({}, { config })).toEqual([]);
      }
    }),
  );

  it.effect("recognizes local and registry DSH configurations", () =>
    Effect.gen(function* () {
      const expected = [
        { dir: NodePath.resolve("/host-home/.dsh", "sessions"), fileName: dshFileNames },
      ];
      expect(yield* directories({}, { config: { source: "local", commandPath: "dsh" } })).toEqual(
        expected,
      );
      expect(
        yield* directories(
          {},
          { config: { source: "local", commandPath: "C:\\Tools\\dsh.cmd", commandArgs: ["acp"] } },
        ),
      ).toEqual(expected);
      expect(yield* directories({}, { config: { source: "registry", agentId: "dsh" } })).toEqual(
        expected,
      );
      expect(
        yield* directories({}, { config: { source: "registry", agentId: "deepseek-harness" } }),
      ).toEqual(expected);
    }),
  );

  it.effect("uses DSH_HOME when configured, expanding a leading home path", () =>
    Effect.gen(function* () {
      expect(yield* directories({ DSH_HOME: "~/custom-dsh/" })).toEqual([
        {
          dir: NodePath.resolve("/host-home/custom-dsh", "sessions"),
          fileName: dshFileNames,
        },
      ]);
      expect(yield* directories({ DSH_HOME: " /opt/dsh " })).toEqual([
        { dir: NodePath.resolve("/opt/dsh", "sessions"), fileName: dshFileNames },
      ]);
    }),
  );

  it.effect("falls back to ~/.dsh/sessions when no DSH_HOME is set", () =>
    Effect.gen(function* () {
      const fallback = {
        dir: NodePath.resolve("/host-home/.dsh", "sessions"),
        fileName: dshFileNames,
      };
      expect(yield* directories({})).toEqual([fallback]);
      expect(yield* directories({ DSH_HOME: "  " })).toEqual([fallback]);
      expect(yield* directories({ DSH_HOME: "~/.dsh" })).toEqual([fallback]);
    }),
  );

  it.effect("uses the instance HOME for default and home-relative DSH paths", () =>
    Effect.gen(function* () {
      expect(yield* directories({ HOME: "/isolated" })).toEqual([
        {
          dir: NodePath.resolve("/isolated/.dsh", "sessions"),
          fileName: dshFileNames,
        },
      ]);
      expect(yield* directories({ HOME: "/isolated", DSH_HOME: "~/custom" })).toEqual([
        {
          dir: NodePath.resolve("/isolated/custom", "sessions"),
          fileName: dshFileNames,
        },
      ]);
      expect(yield* directories({ HOME: "  " })).toEqual([
        {
          dir: NodePath.resolve("/host-home/.dsh", "sessions"),
          fileName: dshFileNames,
        },
      ]);
    }),
  );

  it.effect("uses USERPROFILE on Windows instead of HOME", () =>
    Effect.gen(function* () {
      expect(
        yield* directories(
          { HOME: "/unix-home", USERPROFILE: "/win-profile" },
          { platform: "win32" },
        ),
      ).toEqual([
        {
          dir: NodePath.resolve("/win-profile/.dsh", "sessions"),
          fileName: dshFileNames,
        },
      ]);
      expect(
        yield* directories(
          { HOME: "/unix-home", USERPROFILE: "/win-profile", DSH_HOME: "~/custom" },
          { platform: "win32" },
        ),
      ).toEqual([
        {
          dir: NodePath.resolve("/win-profile/custom", "sessions"),
          fileName: dshFileNames,
        },
      ]);
      expect(
        yield* directories({ HOME: "/unix-home", USERPROFILE: "  " }, { platform: "win32" }),
      ).toEqual([
        {
          dir: NodePath.resolve("/host-home/.dsh", "sessions"),
          fileName: dshFileNames,
        },
      ]);
    }),
  );
});
