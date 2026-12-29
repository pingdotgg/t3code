import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { kiloUsageReader } from "./kiloUsage.ts";

const decodeSettings = Schema.decodeUnknownSync(AcpRegistrySettings);

const writeMessages = Effect.fn(function* (
  filename: string,
  messages: ReadonlyArray<{ readonly id: string; readonly data: object }>,
) {
  const db = yield* Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );
  yield* db.unsafe(
    "CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER)",
  );
  for (const { id, data } of messages) {
    yield* db.unsafe(
      "INSERT INTO message (id, session_id, data, time_created) VALUES (?, ?, ?, ?)",
      [id, "session-1", JSON.stringify(data), 1780000000000],
    );
  }
});

const instance = (config: unknown) => ({
  instanceId: ProviderInstanceId.make("acpRegistry_test"),
  config: decodeSettings(config),
  environment: {},
  configured: true,
});

describe("kiloUsageReader", () => {
  it("applies only to Kilo from the ACP registry", () => {
    assert.isTrue(kiloUsageReader.appliesTo?.(instance({ agentId: "kilo" })));
    assert.isFalse(kiloUsageReader.appliesTo?.(instance({ agentId: "mistral-vibe" })));
    assert.isFalse(
      kiloUsageReader.appliesTo?.(
        instance({ source: "local", agentId: "kilo", commandPath: "/bin/agent" }),
      ),
    );
  });

  it.effect("reads Kilo's database with the cost Kilo recorded from its own price table", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "kilo-usage-test-" });
      const kiloRoot = path.join(home, ".local", "share", "kilo");
      const openCodeRoot = path.join(home, ".local", "share", "opencode");
      yield* fileSystem.makeDirectory(kiloRoot, { recursive: true });
      yield* fileSystem.makeDirectory(openCodeRoot, { recursive: true });
      const reply = {
        role: "assistant",
        providerID: "palantir-openai-responses-api",
        modelID: "gpt-6-1-sol",
        time: { created: 1780000000000 },
        tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 4000, write: 0 } },
        cost: 0.0125,
      };
      yield* writeMessages(path.join(kiloRoot, "kilo.db"), [{ id: "msg-1", data: reply }]);
      yield* writeMessages(path.join(openCodeRoot, "opencode.db"), [{ id: "msg-2", data: reply }]);

      if (kiloUsageReader.kind !== "scan") throw new Error("Expected a Kilo scan reader");
      const sources = yield* kiloUsageReader
        .scan({
          instances: [instance({ agentId: "kilo" })],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        })
        .pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );

      const realKiloRoot = yield* fileSystem.realPath(kiloRoot);
      assert.deepStrictEqual(
        sources.map((source) => source.dir),
        [realKiloRoot],
      );
      const records = sources.flatMap((source) => source.files ?? []).flatMap((f) => f.records);
      assert.deepStrictEqual(
        records.map(({ provider, model, dedupeKey, reportedCostUsd, totals }) => ({
          provider,
          model,
          dedupeKey,
          reportedCostUsd,
          totals,
        })),
        [
          {
            provider: "kilo",
            model: "gpt-6-1-sol",
            dedupeKey: "kilo:msg-1",
            reportedCostUsd: 0.0125,
            totals: {
              uncachedInputTokens: 1000,
              cachedInputTokens: 4000,
              cacheCreationTokens: 0,
              outputTokens: 250,
              reasoningTokens: 50,
            },
          },
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
