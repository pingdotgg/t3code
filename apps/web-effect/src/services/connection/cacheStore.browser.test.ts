import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
} from "@t3tools/client-runtime/platform";
import {
  EnvironmentId,
  ProjectId,
  ServerConfig,
  ThreadId,
  VcsListRefsResult,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfigFixtures from "../ServerConfig.test-fixtures.ts";
import { projection } from "../../../testkit/fixtures/Timeline.ts";
import { make, makeQueryStore } from "./cacheStore.ts";

const OWN_DATABASE = "t3code:web-effect:connection-cache";
const APPS_WEB_DATABASE = "t3code:connection-runtime";
const BOX = EnvironmentId.make("build-box");
const KEY = JSON.stringify(["environment-data:pull-requests:list", { state: "open" }]);

const deleteDatabase = (name: string) =>
  Effect.callback<void>((resume) => {
    const request = indexedDB.deleteDatabase(name);
    request.addEventListener("success", () => resume(Effect.void));
    request.addEventListener("error", () => resume(Effect.void));
    request.addEventListener("blocked", () => resume(Effect.void));
  });

// apps/web's connection database with one per-query row, as its connection/storage.ts writes it
// (stamped at the epoch the test clock reads).
const seedAppsWebQuery = (payload: string) =>
  Effect.callback<void>((resume) => {
    const request = indexedDB.open(APPS_WEB_DATABASE, 5);
    request.addEventListener("upgradeneeded", () => {
      request.result
        .createObjectStore("query")
        .createIndex("environment-updated", ["environmentId", "updatedAt", "bytes"]);
    });
    request.addEventListener("success", () => {
      const database = request.result;
      const transaction = database.transaction("query", "readwrite");
      transaction
        .objectStore("query")
        .put(
          { environmentId: BOX, payload, updatedAt: 0, bytes: payload.length },
          `${BOX}:v1:${KEY}`,
        );
      transaction.addEventListener("complete", () => {
        database.close();
        resume(Effect.void);
      });
    });
  });

it.effect("a list read apps/web kept is read from its database and kept in this one", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(OWN_DATABASE);
    yield* deleteDatabase(APPS_WEB_DATABASE);
    yield* seedAppsWebQuery('{"kept":true}');
    const store = yield* makeQueryStore;
    assert.deepStrictEqual(yield* store.load(BOX, KEY), Option.some('{"kept":true}'));
    // apps/web's row is left as it was; this app answers from its own copy from now on.
    yield* deleteDatabase(APPS_WEB_DATABASE);
    assert.deepStrictEqual(yield* store.load(BOX, KEY), Option.some('{"kept":true}'));
    yield* store.save(BOX, KEY, '{"fresh":true}');
    assert.deepStrictEqual(yield* store.load(BOX, KEY), Option.some('{"fresh":true}'));
  }).pipe(Effect.scoped),
);

const PROJECT = {
  id: ProjectId.make("proj-apps-web"),
  title: "Opened in apps/web",
  workspaceRoot: "/work/apps-web",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const CONFIG = ServerConfigFixtures.serverConfig({
  environment: { environmentId: BOX, label: "Build box" },
  settings: { environmentIcon: "cloud" },
});
const REFS: VcsListRefsResult = {
  refs: [],
  isRepo: true,
  hasPrimaryRemote: false,
  nextCursor: null,
  totalCount: 0,
};
const APPS_WEB_STORES = ["catalog", "shell", "thread", "server-config", "vcs-refs", "query"];

/** Every row of every store in apps/web's database, and its version, to compare before and after. */
const dumpAppsWeb = Effect.callback<{ version: number; rows: Record<string, unknown> }>(
  (resume) => {
    const request = indexedDB.open(APPS_WEB_DATABASE);
    request.addEventListener("success", () => {
      const database = request.result;
      const transaction = database.transaction(APPS_WEB_STORES, "readonly");
      const reads = APPS_WEB_STORES.map((name) => {
        const store = transaction.objectStore(name);
        return { name, keys: store.getAllKeys(), values: store.getAll() };
      });
      transaction.addEventListener("complete", () => {
        const version = database.version;
        database.close();
        const rows = Object.fromEntries(
          reads.map(({ name, keys, values }) => [
            name,
            { keys: keys.result, values: values.result },
          ]),
        );
        resume(Effect.succeed({ version, rows }));
      });
    });
  },
);

const encodeShellRow = Schema.encodeEffect(Schema.fromJsonString(StoredOrchestrationShellSnapshot));
const encodeConfigRow = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Literal(1),
      environmentId: EnvironmentId,
      config: ServerConfig,
    }),
  ),
);
const encodeRefsRow = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      schemaVersion: Schema.Literal(1),
      environmentId: EnvironmentId,
      cwd: Schema.String,
      refs: VcsListRefsResult,
    }),
  ),
);

// apps/web's connection database as its connection/storage.ts lays it out, with rows for one
// environment it opened (and one thread row too damaged to read).
const seedAppsWebCaches = Effect.gen(function* () {
  const shell = yield* encodeShellRow({
    schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
    environmentId: BOX,
    snapshot: {
      schemaVersion: 1,
      snapshotSequence: 3,
      projects: [PROJECT],
      threads: [],
      archivedThreads: [],
    },
  });
  const config = yield* encodeConfigRow({ schemaVersion: 1, environmentId: BOX, config: CONFIG });
  const refs = yield* encodeRefsRow({
    schemaVersion: 1,
    environmentId: BOX,
    cwd: "/work/apps-web",
    refs: REFS,
  });
  yield* Effect.callback<void>((resume) => {
    const request = indexedDB.open(APPS_WEB_DATABASE, 5);
    request.addEventListener("upgradeneeded", () => {
      for (const name of APPS_WEB_STORES) request.result.createObjectStore(name);
    });
    request.addEventListener("success", () => {
      const database = request.result;
      const transaction = database.transaction(APPS_WEB_STORES, "readwrite");
      transaction.objectStore("shell").put(shell, BOX);
      transaction.objectStore("thread").put("{not json", `${BOX}:thread-broken`);
      transaction.objectStore("server-config").put(config, BOX);
      transaction.objectStore("vcs-refs").put(refs, `${BOX}:/work/apps-web`);
      transaction.addEventListener("complete", () => {
        database.close();
        resume(Effect.void);
      });
    });
  });
});

const appsWebDatabaseExists = Effect.promise(() => indexedDB.databases()).pipe(
  Effect.map((databases) => databases.some((database) => database.name === APPS_WEB_DATABASE)),
);

it.effect("an environment only apps/web opened paints from apps/web's caches, never written", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(OWN_DATABASE);
    yield* deleteDatabase(APPS_WEB_DATABASE);
    yield* seedAppsWebCaches;
    const before = yield* dumpAppsWeb;
    const store = yield* make;

    const shell = yield* store.loadShell(BOX);
    assert.deepStrictEqual(
      Option.map(shell, (snapshot) => snapshot.projects.map((project) => project.title)),
      Option.some(["Opened in apps/web"]),
    );
    const config = yield* store.loadServerConfig(BOX);
    assert.strictEqual(Option.getOrNull(config)?.settings.environmentIcon, "cloud");
    assert.deepStrictEqual(yield* store.loadVcsRefs(BOX, "/work/apps-web"), Option.some(REFS));
    // A row it cannot read is skipped, not discarded as this app's own would be.
    assert.isTrue(Option.isNone(yield* store.loadThread(BOX, ThreadId.make("thread-broken"))));

    // Writes and clears go to this app's database only.
    yield* store.saveServerConfig(BOX, CONFIG);
    yield* store.clear(BOX);
    assert.deepStrictEqual(yield* dumpAppsWeb, before);
  }).pipe(Effect.scoped),
);

it.effect("reading for an environment never creates apps/web's database", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(OWN_DATABASE);
    yield* deleteDatabase(APPS_WEB_DATABASE);
    const store = yield* make;
    assert.isTrue(Option.isNone(yield* store.loadShell(BOX)));
    assert.isTrue(Option.isNone(yield* store.loadServerConfig(BOX)));
    assert.isFalse(yield* appsWebDatabaseExists);
  }).pipe(Effect.scoped),
);

it.effect("an environment cleared here never paints from apps/web's caches again", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(OWN_DATABASE);
    yield* deleteDatabase(APPS_WEB_DATABASE);
    yield* seedAppsWebCaches;
    yield* seedAppsWebQuery('{"kept":true}');
    const before = yield* dumpAppsWeb;
    const store = yield* make;
    const queries = yield* makeQueryStore;

    yield* store.clear(BOX);
    assert.isTrue(Option.isNone(yield* store.loadShell(BOX)));
    assert.isTrue(Option.isNone(yield* store.loadServerConfig(BOX)));
    assert.isTrue(Option.isNone(yield* store.loadVcsRefs(BOX, "/work/apps-web")));
    assert.isTrue(Option.isNone(yield* queries.load(BOX, KEY)));

    // The live connection's saves read back as usual.
    yield* store.saveServerConfig(BOX, CONFIG);
    yield* store.saveVcsRefs(BOX, "/work/apps-web", REFS);
    yield* queries.save(BOX, KEY, '{"fresh":true}');
    assert.strictEqual(
      Option.getOrNull(yield* store.loadServerConfig(BOX))?.settings.environmentIcon,
      "cloud",
    );
    assert.deepStrictEqual(yield* store.loadVcsRefs(BOX, "/work/apps-web"), Option.some(REFS));
    assert.deepStrictEqual(yield* queries.load(BOX, KEY), Option.some('{"fresh":true}'));

    // Cleared again, they are gone, not replaced by apps/web's.
    yield* store.clearVcsRefs(BOX);
    assert.isTrue(Option.isNone(yield* store.loadVcsRefs(BOX, "/work/apps-web")));
    assert.deepStrictEqual(yield* dumpAppsWeb, before);
  }).pipe(Effect.scoped),
);

it.effect("removed Git refs stay removed instead of reading apps/web's copy", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(OWN_DATABASE);
    yield* deleteDatabase(APPS_WEB_DATABASE);
    yield* seedAppsWebCaches;
    const before = yield* dumpAppsWeb;
    const store = yield* make;
    assert.deepStrictEqual(yield* store.loadVcsRefs(BOX, "/work/apps-web"), Option.some(REFS));
    yield* store.removeVcsRefs(BOX, "/work/apps-web");
    assert.isTrue(Option.isNone(yield* store.loadVcsRefs(BOX, "/work/apps-web")));
    // Other rows of the environment still carry over.
    assert.isTrue(Option.isSome(yield* store.loadShell(BOX)));
    assert.deepStrictEqual(yield* dumpAppsWeb, before);
  }).pipe(Effect.scoped),
);

it.effect("a background save fills a missing copy and replaces only an older one", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(OWN_DATABASE);
    yield* deleteDatabase(APPS_WEB_DATABASE);
    const store = yield* make;
    const thread = projection("thread-background-save");
    const sequenceAfter = (snapshotSequence: number, wanted = true) =>
      store
        .saveThreadIfNewer(BOX, { snapshotSequence, projection: thread }, () => wanted)
        .pipe(
          Effect.andThen(store.loadThread(BOX, thread.thread.id)),
          Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
        );
    assert.deepStrictEqual(yield* sequenceAfter(11, false), Option.none());
    assert.deepStrictEqual(yield* sequenceAfter(11), Option.some(11));
    yield* store.saveThread(BOX, { snapshotSequence: 12, projection: thread });
    assert.deepStrictEqual(yield* sequenceAfter(11), Option.some(12));
    assert.deepStrictEqual(yield* sequenceAfter(13), Option.some(13));
  }).pipe(Effect.scoped),
);
