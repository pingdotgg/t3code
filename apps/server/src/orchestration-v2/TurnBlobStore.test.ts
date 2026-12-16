// oxlint-disable effecttsgo/node-builtin-import -- the test checks the digest against node:crypto.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  OrchestrationV2TurnItemJson,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnBlobStore from "./TurnBlobStore.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";

const policy: TurnBlobStore.TurnBlobPolicy = {
  ...TurnBlobStore.defaultTurnBlobPolicy,
  thresholdBytes: 1_024,
  previewChars: 64,
  orphanGraceMs: 60_000,
};
const heavy = (label: string) => `${label}:${"é".repeat(2_000)}`;
const roundTrip = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const encode = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

const base = (id: string) => {
  const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread:blobs"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed" as const,
    title: id,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
};

const heavyItems: ReadonlyArray<OrchestrationV2TurnItem> = [
  { ...base("command"), type: "command_execution", input: "ls -R", output: heavy("output") },
  {
    ...base("file-change"),
    type: "file_change",
    fileName: "src/index.ts",
    diffStr: heavy("diff"),
    oldStr: heavy("old"),
    newStr: heavy("new"),
  },
  {
    ...base("tool"),
    type: "dynamic_tool",
    toolName: "search",
    input: { query: heavy("query"), limit: 3 },
    output: { hits: [heavy("hit")] },
  },
  {
    ...base("subagent"),
    type: "subagent",
    subagentId: NodeId.make("node:subagent"),
    origin: "provider_native",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: null,
    prompt: heavy("prompt"),
    result: heavy("result"),
  },
];

const withStore = <A, E>(
  use: (
    store: TurnBlobStore.TurnBlobStoreShape,
    directory: string,
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | SqlClient.SqlClient>,
  /** The file system the store sees, to run a step between two of its calls. */
  storeFs: (fs: FileSystem.FileSystem) => FileSystem.FileSystem = (fs) => fs,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "turn-blobs-" });
    const store = yield* TurnBlobStore.TurnBlobStore.pipe(
      Effect.provide(
        TurnBlobStore.layerAt(directory, policy).pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, storeFs(fs))),
        ),
      ),
    );
    return yield* use(store, directory);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, SqlitePersistence.layerMemory)),
  );

/** The same bytes with one ASCII character changed, so the length still matches. */
const corruptInPlace = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const content = yield* fs.readFileString(path);
    yield* fs.writeFileString(path, `${content[0] === "a" ? "b" : "a"}${content.slice(1)}`);
  });

const blobFiles = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(directory, { recursive: true });
    return entries.filter((entry) => entry.endsWith(".blob")).toSorted();
  });

it.effect("keeps bodies at or under the threshold in the item", () =>
  withStore((store) =>
    Effect.sync(() => {
      const item: OrchestrationV2TurnItem = {
        ...base("small"),
        type: "command_execution",
        input: "pwd",
        output: "x".repeat(policy.thresholdBytes),
      };
      const offloaded = store.offload(item, false);
      assert.strictEqual(offloaded.item, item);
      assert.isNull(offloaded.refsJson);
      assert.deepEqual(offloaded.blobs, []);
    }),
  ),
);

it.effect("moves every heavy body out and reads each item type back whole", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const tool = {
        ...base("card"),
        type: "dynamic_tool" as const,
        toolName: "search",
        input: { query: "query".repeat(4_000) },
        output: { isError: true, text: heavy("failure") },
      };
      for (const item of [...heavyItems, tool]) {
        const offloaded = store.offload(item, false);
        assert.isNotNull(offloaded.refsJson);
        const stored = encode(offloaded.item);
        assert.isBelow(stored.length, 2_048, `${item.type} payload stays small`);
        const compact = roundTrip(stored);
        assert.strictEqual(compact.id, item.id);
        assert.strictEqual(compact.type, item.type);
        assert.strictEqual(compact.status, item.status);
        yield* store.write(offloaded.blobs);
        assert.deepEqual(yield* store.hydrate(compact, offloaded.refsJson!), item);
        const wire = yield* store.hydrate(compact, offloaded.refsJson!, true);
        assert.deepEqual(projectTurnItemForWire(wire), projectTurnItemForWire(item));
      }
    }),
  ),
);

it.effect("leaves a dynamic tool's output in the item when told to", () =>
  withStore((store) =>
    Effect.sync(() => {
      const tool = heavyItems.find((item) => item.type === "dynamic_tool")!;
      const offloaded = store.offload(tool, true);
      assert.deepEqual(Object.keys(JSON.parse(offloaded.refsJson!)), ["input"]);
      assert.deepEqual(
        (offloaded.item as typeof tool & { readonly output: unknown }).output,
        (tool as typeof tool & { readonly output: unknown }).output,
      );
    }),
  ),
);

it.effect(
  "stores one file per distinct body, rewrites a damaged file, and keeps an intact one",
  () =>
    withStore((store, directory) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const output = heavy("shared");
        const first = store.offload(
          { ...base("first"), type: "command_execution", input: "a", output },
          false,
        );
        const second = store.offload(
          { ...base("second"), type: "command_execution", input: "b", output },
          false,
        );
        assert.deepEqual(second.blobs, first.blobs);
        yield* store.write(first.blobs);
        yield* store.write(second.blobs);
        const files = yield* blobFiles(directory);
        assert.strictEqual(files.length, 1);

        const path = (yield* Path.Path).join(directory, files[0]!);
        const before = yield* fs.stat(path);
        yield* store.write(first.blobs);
        assert.deepEqual((yield* fs.stat(path)).mtime, before.mtime);

        yield* fs.writeFileString(path, output.slice(0, 10));
        yield* store.write(first.blobs);
        assert.strictEqual(yield* fs.readFileString(path), output);
        yield* corruptInPlace(path);
        yield* store.write(first.blobs);
        assert.strictEqual(yield* fs.readFileString(path), output);
        assert.deepEqual(yield* blobFiles(directory), files);
      }),
    ),
);

it.effect(
  "reads a missing, torn, or corrupted blob back as its preview with an expiry notice",
  () =>
    withStore((store, directory) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const [command, , tool, subagent] = heavyItems;
        const commandStored = store.offload(command!, false);
        const toolStored = store.offload(tool!, false);
        yield* store.write(toolStored.blobs);
        const path = yield* Path.Path;
        for (const torn of yield* blobFiles(directory)) {
          yield* fs.writeFileString(path.join(directory, torn), "{");
        }
        const subagentStored = store.offload(subagent!, false);
        const tornFiles = yield* blobFiles(directory);
        yield* store.write(subagentStored.blobs);
        for (const file of yield* blobFiles(directory)) {
          if (!tornFiles.includes(file)) yield* corruptInPlace(path.join(directory, file));
        }
        const corrupted = yield* store.hydrate(
          roundTrip(encode(subagentStored.item)),
          subagentStored.refsJson!,
        );
        assert.strictEqual(corrupted.type, "subagent");
        if (corrupted.type !== "subagent") return;
        for (const value of [corrupted.prompt, corrupted.result]) {
          assert.match(String(value), /\[Output expired after 7 days \(\d+ bytes\)\]$/);
        }

        const expiredCommand = yield* store.hydrate(
          roundTrip(encode(commandStored.item)),
          commandStored.refsJson!,
        );
        assert.strictEqual(expiredCommand.type, "command_execution");
        if (expiredCommand.type !== "command_execution") return;
        assert.strictEqual(
          expiredCommand.output,
          `${heavy("output").slice(0, policy.previewChars)}\n\n[Output expired after 7 days (${Buffer.byteLength(heavy("output"))} bytes)]`,
        );

        const expiredTool = yield* store.hydrate(
          roundTrip(encode(toolStored.item)),
          toolStored.refsJson!,
        );
        assert.strictEqual(expiredTool.type, "dynamic_tool");
        if (expiredTool.type !== "dynamic_tool") return;
        for (const value of [expiredTool.input, expiredTool.output]) {
          assert.include(value as object, { expired: true });
          assert.match((value as { readonly message: string }).message, /^Output expired after 7/);
        }
        assert.deepEqual(roundTrip(encode(expiredTool)), expiredTool);
      }),
    ),
);

it.effect("unlinks a released blob only after no committed row names it", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const offloaded = store.offload(heavyItems[0]!, false);
      yield* store.write(offloaded.blobs);
      const blobKey = offloaded.blobs[0]!.blobKey;
      yield* sql`
        INSERT INTO orchestration_v2_turn_item_blobs (
          turn_item_id, thread_id, field_name, blob_key, byte_size, updated_at
        ) VALUES ('command', 'thread:blobs', 'output', ${blobKey}, 1, '2026-12-01')
      `;
      yield* store.release([blobKey]);
      yield* TestClock.adjust(policy.orphanGraceMs);

      // Inside a transaction the reference's uncommitted delete must not count.
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM orchestration_v2_turn_item_blobs`;
            yield* store.sweep(sql);
            return yield* Effect.fail("rolled back");
          }),
        )
        .pipe(Effect.flip);
      yield* store.sweep(sql);
      assert.lengthOf(yield* blobFiles(directory), 1);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM orchestration_v2_turn_item_blobs`;
          yield* store.release([blobKey]);
        }),
      );
      yield* TestClock.adjust(policy.orphanGraceMs);
      // A key from the database that is not a digest never reaches the file system.
      const fs = yield* FileSystem.FileSystem;
      const victim = (yield* Path.Path).join(directory, "victim.blob");
      yield* fs.writeFileString(victim, "kept");
      yield* store.release(["aa/../../victim"]);
      yield* store.sweep(sql);
      assert.deepEqual(yield* blobFiles(directory), ["victim.blob"]);
    }),
  ),
);

it.effect("keeps a released blob for the grace window after its last reference goes", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const offloaded = store.offload(heavyItems[0]!, false);
      yield* store.write(offloaded.blobs);
      yield* store.release(offloaded.blobs.map((blob) => blob.blobKey));

      yield* TestClock.adjust(policy.orphanGraceMs - 1);
      yield* store.sweep(sql);
      assert.lengthOf(yield* blobFiles(directory), 1);

      yield* TestClock.adjust(1);
      yield* store.sweep(sql);
      assert.deepEqual(yield* blobFiles(directory), []);
    }),
  ),
);

it.effect("a sweep that fails keeps its queue for the next sweep", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const offloaded = store.offload(heavyItems[0]!, false);
      yield* store.write(offloaded.blobs);
      yield* store.release(offloaded.blobs.map((blob) => blob.blobKey));
      yield* TestClock.adjust(policy.orphanGraceMs);

      const failReferenceCheck: Statement.Transformer = (statement) =>
        statement.compile()[0].includes("orchestration_v2_turn_item_blobs")
          ? Effect.die("transient database failure")
          : Effect.succeed(statement);
      yield* store
        .sweep(sql)
        .pipe(Effect.provideService(Statement.CurrentTransformer, failReferenceCheck));
      assert.lengthOf(yield* blobFiles(directory), 1);

      yield* store.sweep(sql);
      assert.deepEqual(yield* blobFiles(directory), []);
    }),
  ),
);

const insertReference = (blobKey: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_turn_item_blobs (
        turn_item_id, thread_id, field_name, blob_key, byte_size, updated_at
      ) VALUES ('command', 'thread:blobs', 'output', ${blobKey}, 1, '2026-12-01')
    `,
  );

it.effect("orphan collection keeps a file whose last reference goes after it read the age", () => {
  let afterStat: (target: string) => Effect.Effect<void> = () => Effect.void;
  return withStore(
    (store, directory) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fs = yield* FileSystem.FileSystem;
        const offloaded = store.offload(heavyItems[0]!, false);
        const [blob] = offloaded.blobs;
        yield* store.write(offloaded.blobs);
        yield* insertReference(blob!.blobKey);
        const [file] = yield* blobFiles(directory);
        const writtenAt = Option.getOrThrow((yield* fs.stat(`${directory}/${file}`)).mtime);
        yield* TestClock.setTime(writtenAt.getTime() + policy.orphanGraceMs + 1_000);
        // A writer drops the last row naming the file once collection has found it old.
        afterStat = (target) => {
          if (!target.endsWith(`${blob!.blobKey}.blob`)) return Effect.void;
          afterStat = () => Effect.void;
          return Effect.orDie(
            sql.withTransaction(
              Effect.andThen(
                sql`DELETE FROM orchestration_v2_turn_item_blobs`,
                store.release([blob!.blobKey]),
              ),
            ),
          );
        };

        assert.equal(yield* store.collectOrphans(sql), 0);
        const byteSize = Buffer.byteLength(blob!.content, "utf8");
        assert.isTrue(yield* store.contains(blob!.blobKey, byteSize));
        yield* TestClock.adjust(policy.orphanGraceMs);
        assert.equal(yield* store.collectOrphans(sql), 1);
        assert.deepEqual(yield* blobFiles(directory), []);
      }),
    (fs) => ({ ...fs, stat: (target) => Effect.tap(fs.stat(target), () => afterStat(target)) }),
  );
});

it.effect("a sweep drains a release queue longer than SQLite's bind limit", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const offloaded = store.offload(heavyItems[0]!, false);
      yield* store.write(offloaded.blobs);
      const absent = Array.from({ length: 33_000 }, (_, index) =>
        NodeCrypto.createHash("sha256").update(String(index)).digest("hex"),
      );
      yield* store.release([...absent, offloaded.blobs[0]!.blobKey]);
      yield* TestClock.adjust(policy.orphanGraceMs);

      yield* store.sweep(sql);
      assert.deepEqual(yield* blobFiles(directory), []);
      let checks = 0;
      const countChecks: Statement.Transformer = (statement) => {
        if (statement.compile()[0].includes("orchestration_v2_turn_item_blobs")) checks++;
        return Effect.succeed(statement);
      };
      yield* store
        .sweep(sql)
        .pipe(Effect.provideService(Statement.CurrentTransformer, countChecks));
      assert.equal(checks, 0, "the queue is empty");
    }),
  ),
);

it.effect("linkTurnBlobs links present files and reports missing keys", () =>
  withStore((store, directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const staging = yield* fs.makeTempDirectoryScoped({ prefix: "turn-blobs-stage-" });
      const offloaded = store.offload(heavyItems[0]!, false);
      yield* store.write(offloaded.blobs);
      const presentKey = offloaded.blobs[0]!.blobKey;
      const missingKey = "a".repeat(64);

      const missing = yield* TurnBlobStore.linkTurnBlobs(directory, staging, [
        presentKey,
        missingKey,
      ]);

      assert.deepEqual(missing, [missingKey]);
      assert.lengthOf(yield* blobFiles(staging), 1);
    }).pipe(Effect.scoped),
  ),
);
