import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import { factoryUsageReader } from "./factoryUsage.ts";

const settings = Schema.decodeSync(AcpRegistrySettings);

const writeSettings = Effect.fn(function* (filePath: string, body: unknown) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, `${JSON.stringify(body, null, 2)}\n`);
});

describe("factoryUsageReader", () => {
  it.effect("counts Factory session totals once and ignores other ACP agents", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "factory-usage-test-" });
      const sessions = path.join(home, ".factory", "sessions");
      yield* writeSettings(path.join(sessions, "project-a", "ses-1.settings.json"), {
        model: "claude-opus-5-5",
        providerLockTimestamp: "2026-12-04T02:40:33.351Z",
        tokenUsage: {
          inputTokens: 1540,
          outputTokens: 24,
          cacheCreationTokens: 8779,
          cacheReadTokens: 16454,
          thinkingTokens: 10,
        },
      });
      yield* writeSettings(path.join(sessions, "project-a", "ses-1.jsonl"), { type: "ignored" });
      yield* writeSettings(path.join(sessions, "project-b", "ses-sub.settings.json"), {
        model: "claude-opus-5-5",
        callingSessionId: "ses-1",
        providerLockTimestamp: "2026-12-04T03:00:00.000Z",
        tokenUsage: { inputTokens: 9_999, outputTokens: 9_999 },
      });
      yield* writeSettings(path.join(sessions, "project-b", "ses-empty.settings.json"), {
        model: "claude-sonnet-5-5",
        providerLockTimestamp: "2026-12-04T04:00:00.000Z",
        tokenUsage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          thinkingTokens: 0,
        },
      });
      yield* writeSettings(path.join(sessions, "project-b", "ses-old.settings.json"), {
        model: "glm-5.3-flash",
        providerLockTimestamp: "2026-10-01T00:00:00.000Z",
        tokenUsage: { inputTokens: 100, outputTokens: 20 },
      });

      if (factoryUsageReader.kind !== "scan") throw new Error("Expected a scan reader");
      const sources = yield* factoryUsageReader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("factory"),
            config: settings({ agentId: "factory-droid" }),
            environment: { FACTORY_HOME: path.join(home, ".factory") },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("factory-local"),
            config: settings({ source: "local", commandPath: "/bin/droid" }),
            environment: { FACTORY_HOME: path.join(home, ".factory") },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("unrelated"),
            config: settings({ source: "local", commandPath: "/bin/other" }),
            environment: { FACTORY_HOME: path.join(home, ".factory") },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
        retentionCutoffMs: Date.parse("2026-12-01T00:00:00.000Z"),
        awaitRefresh: true,
      });

      expect(sources).toHaveLength(1);
      expect(sources[0]?.status).toBe("ok");
      expect(sources[0]?.files?.flatMap((file) => file.records)).toEqual([
        {
          provider: "factory",
          timestampMs: Date.parse("2026-12-04T02:40:33.351Z"),
          model: "claude-opus-5-5",
          sessionId: "ses-1",
          totals: {
            uncachedInputTokens: 1540,
            cachedInputTokens: 16454,
            cacheCreationTokens: 8779,
            outputTokens: 34,
            reasoningTokens: 10,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: "factory:ses-1",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("treats unreadable Factory session files as a partial scan", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "factory-usage-bad-" });
      const sessions = path.join(home, ".factory", "sessions");
      yield* fileSystem.makeDirectory(sessions, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(sessions, "ses-bad.settings.json"),
        "{not-json\n",
      );

      if (factoryUsageReader.kind !== "scan") throw new Error("Expected a scan reader");
      const sources = yield* factoryUsageReader.scan({
        instances: [
          {
            instanceId: ProviderInstanceId.make("factory"),
            config: settings({ agentId: "factory-droid" }),
            environment: { FACTORY_HOME: path.join(home, ".factory") },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: Date.parse("2026-12-01T00:00:00.000Z"),
        retentionCutoffMs: Date.parse("2026-12-01T00:00:00.000Z"),
        awaitRefresh: true,
      });

      expect(sources).toHaveLength(1);
      expect(sources[0]?.status).toBe("partial");
      expect(sources[0]?.files?.flatMap((file) => file.records)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
