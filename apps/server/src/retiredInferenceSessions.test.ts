// oxlint-disable effecttsgo/node-builtin-import -- Exercise cross-volume publication without requiring another mounted filesystem.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "./config.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import { makeClaudeContinuationGroupKey } from "./provider/Drivers/ClaudeHome.ts";
import * as Registry from "./provider/ProviderInstanceRegistry.ts";
import { adoptSessions } from "./retiredInferenceSessions.ts";

vi.mock("node:fs/promises", { spy: true });

const claude = ProviderInstanceId.make("claudeAgent");
const driverKind = ProviderDriverKind.make("claudeAgent");
const retiredInferenceInstance = "inference_claudeAgent_0123456789abcdef";
const id = (n: number) => `8ae0fc8b-42f4-47b8-9e5f-${String(n).padStart(12, "0")}`;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const retiredInferenceRoot = path.join(stateDir, "providers", "inference");
  const destination = path.join(stateDir, "native-claude");
  const key = yield* makeClaudeContinuationGroupKey({ homePath: destination });
  const registry = Registry.ProviderInstanceRegistry.of({
    getInstance: (instanceId) => Effect.succeed(instanceId === claude ? instance : undefined),
    listInstances: Effect.succeed([]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.die("unexpected subscription"),
  });
  const instance = {
    instanceId: claude,
    driverKind,
    nativeSessionHome: destination,
    continuationIdentity: { driverKind, continuationKey: key },
    displayName: undefined,
    enabled: true,
    get snapshot(): never {
      throw new Error("unexpected snapshot access");
    },
    get orchestrationAdapter(): never {
      throw new Error("unexpected adapter access");
    },
    get textGeneration(): never {
      throw new Error("unexpected text generation access");
    },
  };
  const seed = Effect.fn(function* (
    n: number,
    { instanceId = claude as string, storedKey = true, project = "-repo" } = {},
  ) {
    const homePath = path.join(retiredInferenceRoot, instanceId);
    const dir = path.join(homePath, "projects", project);
    yield* fs.makeDirectory(dir, { recursive: true });
    const nativeId = id(n);
    const file = path.join(dir, `${nativeId}.jsonl`);
    yield* fs.writeFileString(file, `transcript ${n}`);
    const oldKey = yield* makeClaudeContinuationGroupKey({ homePath });
    const threadId = `thread-${n}`;
    const payload = JSON.stringify({
      id: `binding-${n}`,
      appThreadId: threadId,
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId, driver: "claudeAgent" },
      nativeMetadata: {
        ...(storedKey ? { continuationKey: oldKey } : {}),
        claudeAttachmentBudget: { bytesUsed: 1, pagesUsed: 0 },
      },
    });
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
      provider_thread_id: `binding-${n}`,
      thread_id: threadId,
      driver: "claudeAgent",
      provider_instance_id: instanceId,
      provider: instanceId,
      status: "idle",
      updated_at: "2026-11-01T00:00:00Z",
      payload_json: payload,
    })}`;
    yield* sql`INSERT INTO orchestration_events ${sql.insert({
      application_event_version: 2,
      event_id: `event-${n}`,
      stream_id: threadId,
      stream_version: 1,
      aggregate_kind: "thread",
      event_type: "provider-thread.updated",
      occurred_at: "2026-11-01T00:00:00Z",
      actor_kind: "system",
      payload_json: payload,
      metadata_json: JSON.stringify({ providerInstanceId: instanceId }),
    })}`;
    return {
      file,
      oldKey,
      to: path.join(destination, "projects", project, `${nativeId}.jsonl`),
      companions: path.join(dir, nativeId),
      destinationCompanions: path.join(destination, "projects", project, nativeId),
    };
  });
  const stored = (n: number) => sql<{ instance: string; key: string | null; bytes: number }>`
    SELECT provider_instance_id AS instance, json_extract(payload_json, '$.nativeMetadata.continuationKey') AS key,
      json_extract(payload_json, '$.nativeMetadata.claudeAttachmentBudget.bytesUsed') AS bytes
    FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${`binding-${n}`}
    UNION ALL
    SELECT json_extract(metadata_json, '$.providerInstanceId'), json_extract(payload_json, '$.nativeMetadata.continuationKey'),
      json_extract(payload_json, '$.nativeMetadata.claudeAttachmentBudget.bytesUsed')
    FROM orchestration_events WHERE event_id = ${`event-${n}`}
  `;
  return {
    seed,
    stored,
    adopt: adoptSessions.pipe(
      Effect.provideService(Registry.ProviderInstanceRegistry, registry),
      Effect.provideService(ServerConfig.ServerConfig, { ...serverConfig, stateDir }),
    ),
    key,
    destination,
    retiredInferenceRoot,
  };
});

it.layer(
  Layer.mergeAll(
    Sqlite.layerMemory,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-native-adopt-" }),
  ).pipe(Layer.provideMerge(NodeServices.layer)),
)("retired routed Claude sessions", (it) => {
  it.effect(
    "moves direct session transcripts, resumes an interrupted publication, and reruns without changes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { seed, adopt, key, stored } = yield* fixture;
        const keyed = yield* seed(1);
        const keyless = yield* seed(2, { storedKey: false });
        const route = yield* seed(3, { instanceId: retiredInferenceInstance });
        yield* fs.makeDirectory(path.dirname(route.to), { recursive: true });
        yield* fs.link(route.file, route.to);
        assert.deepEqual(
          yield* stored(3),
          Array.from({ length: 2 }, () => ({
            instance: retiredInferenceInstance,
            key: route.oldKey,
            bytes: 1,
          })),
        );
        const config = path.join(path.dirname(keyed.file), "settings.json");
        yield* fs.writeFileString(config, "{}");
        const companions = path.join(keyed.companions, "subagents");
        const adoptedCompanions = path.join(keyed.destinationCompanions, "subagents");
        yield* fs.makeDirectory(path.join(companions, "nested"), { recursive: true });
        yield* fs.writeFileString(path.join(companions, "agent-task.jsonl"), "child history");
        yield* fs.writeFileString(path.join(companions, "nested", "metadata.json"), "{}");
        yield* adopt;
        for (const [i, candidate] of [keyed, keyless, route].entries()) {
          assert.isFalse(yield* fs.exists(candidate.file));
          assert.equal(yield* fs.readFileString(candidate.to), `transcript ${i + 1}`);
          assert.deepEqual(
            yield* stored(i + 1),
            Array.from({ length: 2 }, () => ({ instance: claude, key, bytes: 1 })),
          );
        }
        assert.equal(
          yield* fs.readFileString(path.join(adoptedCompanions, "agent-task.jsonl")),
          "child history",
        );
        assert.equal(
          yield* fs.readFileString(path.join(adoptedCompanions, "nested", "metadata.json")),
          "{}",
        );
        assert.isFalse(yield* fs.exists(keyed.companions));
        assert.isTrue(yield* fs.exists(config));
        const before = yield* fs.stat(route.to);
        const records = yield* stored(3);
        yield* adopt;
        assert.isFalse(yield* fs.exists(route.file));
        assert.equal(yield* fs.readFileString(route.to), "transcript 3");
        assert.deepEqual((yield* fs.stat(route.to)).mtime, before.mtime);
        assert.deepEqual(yield* stored(3), records);
      }),
  );

  it.effect(
    "preserves collisions, leaves Codex in place, and keeps going after a failed file",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { seed, adopt, stored, retiredInferenceRoot } = yield* fixture;
        const collision = yield* seed(11);
        const failure = yield* seed(12, { project: "-broken" });
        const adoptable = yield* seed(13);
        const codex = path.join(retiredInferenceRoot, "codex", "sessions", "2026", "11", "01");
        yield* fs.makeDirectory(codex, { recursive: true });
        yield* fs.writeFileString(path.join(codex, `rollout-${id(5)}.jsonl`), "codex rollout");
        yield* fs.makeDirectory(path.dirname(collision.to), { recursive: true });
        yield* fs.writeFileString(collision.to, "existing destination");
        yield* fs.makeDirectory(collision.companions, { recursive: true });
        yield* fs.writeFileString(path.join(collision.companions, "metadata.json"), "{}");
        yield* fs.writeFileString(path.dirname(failure.to), "cannot create directory here");
        yield* adopt;
        assert.equal(yield* fs.readFileString(collision.to), "existing destination");
        assert.isFalse(yield* fs.exists(collision.destinationCompanions));
        for (const [n, candidate] of [
          [11, collision],
          [12, failure],
        ] as const) {
          assert.equal(yield* fs.readFileString(candidate.file), `transcript ${n}`);
          assert.deepEqual(
            yield* stored(n),
            Array.from({ length: 2 }, () => ({
              instance: claude,
              key: candidate.oldKey,
              bytes: 1,
            })),
          );
        }
        assert.isFalse(yield* fs.exists(adoptable.file));
        assert.isTrue(yield* fs.exists(path.join(codex, `rollout-${id(5)}.jsonl`)));
      }),
  );

  it.effect("retries a cross-volume publication after its database transaction fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const { seed, adopt, key, stored, retiredInferenceRoot } = yield* fixture;
      const session = yield* seed(31);
      const child = path.join(session.companions, "subagents", "agent-task.jsonl");
      const publishedChild = path.join(
        session.destinationCompanions,
        "subagents",
        "agent-task.jsonl",
      );
      yield* fs.makeDirectory(path.dirname(child), { recursive: true });
      yield* fs.writeFileString(child, "child history");
      const { link } = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      using _crossVolume = vi
        .spyOn(NodeFSP, "link")
        .mockImplementation((source, destination) =>
          typeof source === "string" && source.startsWith(retiredInferenceRoot)
            ? Promise.reject(Object.assign(new Error("cross-volume fixture"), { code: "EXDEV" }))
            : link(source, destination),
        );
      yield* sql`CREATE TEMP TRIGGER refuse_adoption BEFORE UPDATE
        ON orchestration_v2_projection_provider_threads
        WHEN OLD.provider_thread_id = 'binding-31'
        BEGIN SELECT RAISE(ABORT, 'test adoption failure'); END`;
      yield* adopt;
      assert.isTrue(yield* fs.exists(session.file));
      assert.equal(yield* fs.readFileString(session.to), "transcript 31");
      assert.equal(yield* fs.readFileString(child), "child history");
      assert.equal(yield* fs.readFileString(publishedChild), "child history");
      assert.notEqual((yield* fs.stat(session.file)).ino, (yield* fs.stat(session.to)).ino);
      assert.deepEqual(
        yield* stored(31),
        Array.from({ length: 2 }, () => ({ instance: claude, key: session.oldKey, bytes: 1 })),
      );
      yield* sql`DROP TRIGGER refuse_adoption`;
      yield* adopt;
      assert.isFalse(yield* fs.exists(session.file));
      assert.isFalse(yield* fs.exists(session.companions));
      assert.equal(yield* fs.readFileString(session.to), "transcript 31");
      assert.equal(yield* fs.readFileString(publishedChild), "child history");
      assert.deepEqual(
        yield* stored(31),
        Array.from({ length: 2 }, () => ({ instance: claude, key, bytes: 1 })),
      );
    }),
  );

  it.effect("keeps a session bound to its old home until every companion can be published", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { seed, adopt, key, stored } = yield* fixture;
      const session = yield* seed(32);
      const sourceDirectory = session.companions;
      const destinationDirectory = session.destinationCompanions;
      const child = path.join(sourceDirectory, "subagents", "agent-task.jsonl");
      const publishedChild = path.join(destinationDirectory, "subagents", "agent-task.jsonl");
      yield* fs.makeDirectory(path.dirname(child), { recursive: true });
      yield* fs.makeDirectory(path.dirname(publishedChild), { recursive: true });
      yield* fs.writeFileString(child, "original child");
      yield* fs.writeFileString(publishedChild, "existing child");
      yield* adopt;
      assert.isTrue(yield* fs.exists(session.file));
      assert.equal(yield* fs.readFileString(child), "original child");
      assert.equal(yield* fs.readFileString(publishedChild), "existing child");
      assert.deepEqual(
        yield* stored(32),
        Array.from({ length: 2 }, () => ({ instance: claude, key: session.oldKey, bytes: 1 })),
      );
      yield* fs.remove(publishedChild);
      yield* adopt;
      assert.isFalse(yield* fs.exists(session.file));
      assert.isFalse(yield* fs.exists(sourceDirectory));
      assert.equal(yield* fs.readFileString(publishedChild), "original child");
      assert.deepEqual(
        yield* stored(32),
        Array.from({ length: 2 }, () => ({ instance: claude, key, bytes: 1 })),
      );
    }),
  );

  it.effect.skipIf(!symlinksSupported)("refuses companion symlinks in either home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { seed, adopt, stored } = yield* fixture;
      const outside = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(outside, "agent-task.jsonl"), "outside history");
      for (const [n, linkedHome] of [
        [41, "source"],
        [42, "destination"],
      ] as const) {
        const session = yield* seed(n);
        const sourceDirectory = session.companions;
        const destinationDirectory = session.destinationCompanions;
        const linked = linkedHome === "source" ? sourceDirectory : destinationDirectory;
        const regular = linkedHome === "source" ? destinationDirectory : sourceDirectory;
        yield* fs.makeDirectory(linked, { recursive: true });
        yield* fs.symlink(outside, path.join(linked, "subagents"));
        yield* fs.makeDirectory(path.join(regular, "subagents"), { recursive: true });
        yield* fs.writeFileString(
          path.join(regular, "subagents", "agent-task.jsonl"),
          "child history",
        );
        yield* adopt;
        assert.isTrue(yield* fs.exists(session.file));
        assert.deepEqual(
          yield* stored(n),
          Array.from({ length: 2 }, () => ({ instance: claude, key: session.oldKey, bytes: 1 })),
        );
      }
      assert.equal(
        yield* fs.readFileString(path.join(outside, "agent-task.jsonl")),
        "outside history",
      );
    }),
  );

  it.effect("does not create folders on a state directory with no routed sessions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { adopt, destination, retiredInferenceRoot } = yield* fixture;
      yield* adopt;
      assert.isFalse(yield* fs.exists(destination));
      assert.isFalse(yield* fs.exists(retiredInferenceRoot));
    }),
  );
});
