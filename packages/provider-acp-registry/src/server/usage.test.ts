import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import { kiloUsageReader } from "./usage.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const assistantMessage = {
  role: "assistant",
  modelID: "muse-ember-1.1:free",
  providerID: "meta",
  tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } },
  cost: 0.25,
};

const writeKiloDatabase = (
  file: string,
  rows: ReadonlyArray<{ readonly id: string; readonly data: unknown; readonly time: number }>,
) => {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec(
      "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)",
    );
    const insert = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
    for (const row of rows) {
      insert.run(row.id, "ses-1", row.time, JSON.stringify(row.data));
    }
  } finally {
    db.close();
  }
};

describe("kiloUsageReader", () => {
  it.effect("maps Kilo message rows and filters them by the window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "kilo-usage-test-" });
      const home = yield* fileSystem.realPath(temp);
      const dataHome = path.join(home, "xdg");
      const kiloDir = path.join(dataHome, "kilo");
      yield* fileSystem.makeDirectory(kiloDir, { recursive: true });
      writeKiloDatabase(path.join(kiloDir, "kilo.db"), [
        { id: "msg-1", time: 1_780_000_000_000, data: assistantMessage },
        { id: "msg-2", time: 1_780_000_000_000, data: { role: "user", modelID: "x" } },
        {
          id: "msg-3",
          time: 1_780_000_000_000,
          data: { role: "assistant", modelID: "empty", tokens: { input: 0 } },
        },
      ]);
      if (kiloUsageReader.kind !== "scan") throw new Error("Expected a Kilo scan reader");
      const reader = kiloUsageReader;
      const scan = (windowStartMs: number) =>
        reader
          .scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("kilo"),
                config: decodeSettings({ agentId: "kilo" }),
                environment: { XDG_DATA_HOME: dataHome },
                configured: true,
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs,
            retentionCutoffMs: 0,
            awaitRefresh: true,
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, home),
          );

      const [source] = yield* scan(0);
      assert.strictEqual(source?.status, "ok");
      assert.strictEqual(source?.dir, kiloDir);
      assert.strictEqual(source?.files?.length, 1);
      const [record] = source?.files?.[0]?.records ?? [];
      assert.strictEqual(record?.provider, "kilo");
      assert.strictEqual(record?.model, "muse-ember-1.1:free");
      assert.strictEqual(record?.rateModel, "meta/muse-ember-1.1:free");
      assert.strictEqual(record?.sessionId, "ses-1");
      assert.strictEqual(record?.timestampMs, 1_780_000_000_000);
      assert.deepStrictEqual(record?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 20,
        reasoningTokens: 5,
      });
      assert.strictEqual(record?.reportedCostUsd, 0.25);
      assert.strictEqual(record?.speed, "standard");
      assert.strictEqual(record?.dedupeKey, "kilo:msg-1");

      const [outside] = yield* scan(1_780_000_000_001);
      assert.strictEqual(outside?.files?.[0]?.records.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns no sources without a Kilo instance and a missing source otherwise", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "kilo-usage-test-" });
      if (kiloUsageReader.kind !== "scan") throw new Error("Expected a Kilo scan reader");
      const reader = kiloUsageReader;
      const scan = (config: AcpRegistrySettings) =>
        reader
          .scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("acp"),
                config,
                environment: { XDG_DATA_HOME: path.join(home, "xdg") },
                configured: true,
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh: true,
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, home),
          );

      assert.deepStrictEqual(yield* scan(decodeSettings({ agentId: "devin" })), []);
      const [missing] = yield* scan(
        decodeSettings({ source: "local", commandPath: "/opt/bin/kilo" }),
      );
      assert.strictEqual(missing?.status, "missing");
      assert.strictEqual(missing?.files, null);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a malformed database as partial instead of failing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "kilo-usage-test-" });
      const dataHome = path.join(home, "xdg");
      const kiloDir = path.join(dataHome, "kilo");
      yield* fileSystem.makeDirectory(kiloDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(kiloDir, "kilo.db"),
        "not a database".repeat(1000),
      );
      if (kiloUsageReader.kind !== "scan") throw new Error("Expected a Kilo scan reader");
      const reader = kiloUsageReader;
      const [source] = yield* reader
        .scan({
          instances: [
            {
              instanceId: ProviderInstanceId.make("kilo"),
              config: decodeSettings({ agentId: "kilo" }),
              environment: { XDG_DATA_HOME: dataHome },
              configured: true,
            },
          ],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        })
        .pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      assert.strictEqual(source?.status, "partial");
      assert.notStrictEqual(source?.files, null);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("answers from memory with a refreshing copy once a scan covered the window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "kilo-usage-test-" });
      const dataHome = path.join(home, "xdg");
      const kiloDir = path.join(dataHome, "kilo");
      yield* fileSystem.makeDirectory(kiloDir, { recursive: true });
      writeKiloDatabase(path.join(kiloDir, "kilo.db"), [
        { id: "msg-1", time: 1_780_000_000_000, data: assistantMessage },
      ]);
      if (kiloUsageReader.kind !== "scan") throw new Error("Expected a Kilo scan reader");
      const reader = kiloUsageReader;
      const scan = (options: { readonly fromMemory?: boolean; readonly maxStaleMs?: number }) =>
        reader
          .scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("kilo"),
                config: decodeSettings({ agentId: "kilo" }),
                environment: { XDG_DATA_HOME: dataHome },
                configured: true,
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh: true,
            ...options,
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, home),
          );

      assert.strictEqual((yield* scan({}))[0]?.refreshing, undefined);
      const [stale] = yield* scan({ maxStaleMs: 60_000 });
      assert.strictEqual(stale?.refreshing, undefined);
      assert.strictEqual(stale?.files?.[0]?.records.length, 1);
      const [refreshing] = yield* scan({ fromMemory: true });
      assert.strictEqual(refreshing?.refreshing, true);
      assert.strictEqual(refreshing?.files?.[0]?.records.length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
