import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ManagedPolicyDocument, ZenCookieAutoSyncMapping } from "@t3tools/contracts";
import type { CookiesSetDetails, Session } from "electron";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as NodeSqlite from "node:sqlite";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as ZenCookieAutoSync from "./ZenCookieAutoSync.ts";

const mapping: ZenCookieAutoSyncMapping = {
  sourceId: "zen",
  sourceProfileDirectory: "Profiles/zen.default",
  sourceContainerId: 0,
  targetProfileId: "default",
};

const allow = (): ManagedPolicyDocument => ({ schemaVersion: 1, organization: "T3" });
const deny = (): ManagedPolicyDocument => ({
  schemaVersion: 1,
  organization: "Acme",
  limits: { browserCookieImport: false },
});

const writeDatabase = (
  file: string,
  cookies: ReadonlyArray<{ name: string; value: string; originAttributes?: string }>,
) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    database.exec("pragma user_version = 15");
    database.exec(`create table moz_cookies (
      host text, name text, value text, path text, expiry integer,
      isSecure integer, isHttpOnly integer, sameSite integer,
      originAttributes text not null default ''
    )`);
    const insert = database.prepare(
      "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const cookie of cookies) {
      insert.run(
        "example.test",
        cookie.name,
        cookie.value,
        "/",
        1_800_000_000,
        1,
        0,
        1,
        cookie.originAttributes ?? "",
      );
    }
    database.close();
  });

const insertCookies = (
  file: string,
  cookies: ReadonlyArray<{ readonly name: string; readonly value: string }>,
) =>
  Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(file);
    const insert = database.prepare(
      "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const cookie of cookies) {
      insert.run("example.test", cookie.name, cookie.value, "/", 1_800_000_000, 1, 0, 1, "");
    }
    database.close();
  });

const cookieSession = (options?: { readonly rejectCookieName?: string }) => {
  const written: Array<CookiesSetDetails> = [];
  let flushes = 0;
  const flushWaiters: Array<() => void> = [];
  const session = {
    cookies: {
      set: (details: CookiesSetDetails) => {
        if (options?.rejectCookieName !== undefined && details.name === options.rejectCookieName) {
          return Promise.reject(new Error(`Rejected cookie ${details.name}`));
        }
        written.push(details);
        return Promise.resolve();
      },
      flushStore: () => {
        flushes += 1;
        for (const resolve of flushWaiters.splice(0)) resolve();
        return Promise.resolve();
      },
    },
  } as unknown as Session;
  return {
    session,
    written,
    flushes: () => flushes,
    /** Resolves the next time a completed import is flushed; no polling or sleep. */
    nextFlush: () => new Promise<void>((resolve) => flushWaiters.push(resolve)),
  };
};

const withService = <A, E>(
  input: {
    readonly home: string;
    readonly session: Session;
    readonly policy: ManagedPolicyDocument;
    readonly policyLayer?: Layer.Layer<DesktopManagedPolicy.DesktopManagedPolicy>;
    readonly debounceMs?: number;
    readonly nowMs?: () => number;
    readonly onBackgroundSyncComplete?: () => void;
    readonly onCopyFile?: (fromPath: string) => void;
    readonly onReadFileString?: (filePath: string) => void;
    readonly onGetSession?: () => void;
  },
  use: (service: ZenCookieAutoSync.ZenCookieAutoSync["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* ZenCookieAutoSync.ZenCookieAutoSync;
    return yield* use(service);
  }).pipe(
    Effect.provide(
      ZenCookieAutoSync.layerWithOptions({
        ...(input.debounceMs === undefined ? {} : { debounceMs: input.debounceMs }),
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
        ...(input.onBackgroundSyncComplete === undefined
          ? {}
          : { onBackgroundSyncComplete: input.onBackgroundSyncComplete }),
        getSession: () => {
          input.onGetSession?.();
          return Effect.succeed(input.session);
        },
      }).pipe(
        Layer.provide(input.policyLayer ?? DesktopManagedPolicy.layerTest(input.policy)),
        Layer.provide(Layer.succeed(HostProcess.Environment, { HOME: input.home })),
        Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        Layer.provide(
          input.onCopyFile === undefined && input.onReadFileString === undefined
            ? NodeServices.layer
            : Layer.effect(
                FileSystem.FileSystem,
                Effect.map(FileSystem.FileSystem, (fileSystem) => ({
                  ...fileSystem,
                  copyFile: (fromPath, toPath) =>
                    Effect.sync(() => input.onCopyFile?.(fromPath)).pipe(
                      Effect.andThen(fileSystem.copyFile(fromPath, toPath)),
                    ),
                  readFileString: (path, encoding) =>
                    Effect.sync(() => input.onReadFileString?.(path)).pipe(
                      Effect.andThen(fileSystem.readFileString(path, encoding)),
                    ),
                })),
              ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    ),
    Effect.scoped,
  );

const zenFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const profile = `${root}/Profiles/zen.default`;
  yield* fileSystem.makeDirectory(profile, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
  );
  yield* writeDatabase(`${profile}/cookies.sqlite`, [
    { name: "one", value: "v1" },
    { name: "two", value: "v2" },
  ]);
  return { home, profile, database: `${profile}/cookies.sqlite` };
});

const zenContainerFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const profile = `${root}/Profiles/zen.default`;
  yield* fileSystem.makeDirectory(profile, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
  );
  yield* writeDatabase(`${profile}/cookies.sqlite`, [
    { name: "default-one", value: "v1" },
    { name: "default-two", value: "v2" },
    { name: "container", value: "v3", originAttributes: "^userContextId=2" },
  ]);
  return { home };
});

const zenTwoProfileFixture = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-" });
  const root = `${home}/Library/Application Support/zen`;
  const personal = `${root}/Profiles/zen.default`;
  const work = `${root}/Profiles/zen.work`;
  yield* fileSystem.makeDirectory(personal, { recursive: true });
  yield* fileSystem.makeDirectory(work, { recursive: true });
  yield* fileSystem.writeFileString(
    `${root}/profiles.ini`,
    [
      "[Profile0]",
      "Name=Personal",
      "IsRelative=1",
      "Path=Profiles/zen.default",
      "[Profile1]",
      "Name=Work",
      "IsRelative=1",
      "Path=Profiles/zen.work",
      "",
    ].join("\n"),
  );
  yield* writeDatabase(`${personal}/cookies.sqlite`, [
    { name: "one", value: "v1" },
    { name: "two", value: "v2" },
  ]);
  yield* writeDatabase(`${work}/cookies.sqlite`, [{ name: "three", value: "v3" }]);
  return { home };
});

describe("ZenCookieAutoSync", () => {
  it.effect("watches and reads nothing while disabled", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            assert.isFalse((yield* service.getStatus).enabled);
            const result = yield* service.syncNow();
            assert.equal(result.imported, 0);
            yield* service.syncBeforeNavigate();
            assert.isFalse((yield* service.getStatus).enabled);
          }),
      );
      assert.lengthOf(fake.written, 0);
      assert.equal(fake.flushes(), 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("imports incrementally and skips unchanged files before navigation", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            assert.isTrue((yield* service.getStatus).enabled);
            assert.equal((yield* service.getStatus).totalSynced, 2);
            // Enabling copies the cookies already in the database.
            assert.lengthOf(fake.written, 2);
            assert.equal(fake.flushes(), 1);

            const first = yield* service.syncNow();
            assert.deepEqual(
              { imported: first.imported, totalSynced: first.totalSynced, skipped: first.skipped },
              {
                imported: 0,
                totalSynced: 2,
                skipped: 0,
              },
            );
            assert.lengthOf(fake.written, 2);

            const second = yield* service.syncNow();
            assert.equal(second.imported, 0);
            assert.equal(second.totalSynced, 2);
            assert.lengthOf(fake.written, 2);

            const syncedAt = (yield* service.getStatus).lastSyncedAt;
            yield* service.syncBeforeNavigate("env1");
            assert.equal((yield* service.getStatus).lastSyncedAt, syncedAt);

            yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
            yield* service.syncBeforeNavigate("env1");
            assert.equal((yield* service.getStatus).totalSynced, 3);
            assert.lengthOf(fake.written, 3);
            assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
              "one",
              "three",
              "two",
            ]);

            yield* insertCookies(fixture.database, [{ name: "four", value: "v4" }]);
            const incremental = yield* service.syncNow();
            assert.deepEqual(
              {
                imported: incremental.imported,
                totalSynced: incremental.totalSynced,
                skipped: incremental.skipped,
              },
              { imported: 1, totalSynced: 4, skipped: 0 },
            );
            assert.equal((yield* service.getStatus).totalSynced, 4);

            yield* service.configure({ environmentId: "env1", enabled: false, mappings: [] });
            assert.isFalse((yield* service.getStatus).enabled);
            assert.equal((yield* service.getStatus).totalSynced, 0);
            const disabled = yield* service.syncNow();
            assert.equal(disabled.imported, 0);
            assert.equal(disabled.totalSynced, 0);
            assert.lengthOf(fake.written, 4);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a mapping whose profile directory is not in the source listing", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [{ ...mapping, sourceProfileDirectory: "../../../etc" }],
            });
            // The saved path is rejected before any watcher, database read, or cookie write.
            assert.equal((yield* service.syncNow()).imported, 0);
            yield* service.syncBeforeNavigate("env1");
          }),
      );
      assert.lengthOf(fake.written, 0);
      assert.equal(fake.flushes(), 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops syncing when the policy changes to forbid cookie import", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      const policyRef = yield* Ref.make(allow());
      const policyLayer = Layer.succeed(
        DesktopManagedPolicy.DesktopManagedPolicy,
        DesktopManagedPolicy.DesktopManagedPolicy.of({
          read: Ref.get(policyRef).pipe(
            Effect.map((document) => ({ source: "/test/policy.json", document })),
          ),
        }),
      );
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow(), policyLayer },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping],
            });
            // The initial import ran once, so Sync now has nothing new to write.
            assert.equal((yield* service.syncNow()).imported, 0);
            assert.lengthOf(fake.written, 2);

            yield* Ref.set(policyRef, deny());
            const blocked = yield* service.syncNow();
            assert.equal(blocked.imported, 0);
            assert.isFalse((yield* service.getStatus).enabled);
          }),
      );
      assert.lengthOf(fake.written, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports the total imported count across every mapping", () =>
    Effect.gen(function* () {
      const fixture = yield* zenTwoProfileFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [
                mapping,
                { ...mapping },
                { ...mapping, sourceProfileDirectory: "Profiles/zen.work" },
              ],
            });
            // Duplicate mappings are deduplicated and a later mapping must not replace the aggregate.
            const initialStatus = yield* service.getStatus;
            assert.equal(initialStatus.lastImported, 3);
            assert.equal(initialStatus.totalSynced, 3);
            const noChange = yield* service.syncNow();
            assert.equal(noChange.imported, 0);
            assert.equal(noChange.totalSynced, 3);

            // Removing one mapping keeps the surviving mapping's tracked cookies without re-importing.
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping],
            });
            assert.equal((yield* service.getStatus).totalSynced, 2);
            const afterRemoval = yield* service.syncNow();
            assert.equal(afterRemoval.imported, 0);
            assert.equal(afterRemoval.totalSynced, 2);
          }),
      );
      assert.lengthOf(fake.written, 3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("updates totalSynced during initialSync when another mapping fails", () =>
    Effect.gen(function* () {
      const fixture = yield* zenTwoProfileFixture();
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        `${fixture.home}/Library/Application Support/zen/Profiles/zen.work/cookies.sqlite`,
        "corrupt-sqlite-database",
      );
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping, { ...mapping, sourceProfileDirectory: "Profiles/zen.work" }],
            });
            const status = yield* service.getStatus;
            assert.isTrue(status.enabled);
            assert.equal(status.totalSynced, 2);
            assert.isNotNull(status.lastError);
          }),
      );
      assert.lengthOf(fake.written, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses to start when the managed policy forbids browser cookie import", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService({ home: fixture.home, session: fake.session, policy: deny() }, (service) =>
        Effect.gen(function* () {
          yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
          assert.isFalse((yield* service.getStatus).enabled);
          assert.equal((yield* service.syncNow()).imported, 0);
        }),
      );
      assert.lengthOf(fake.written, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("imports the cookies already present as soon as syncing is enabled", () =>
    Effect.gen(function* () {
      const fixture = yield* zenContainerFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            const status = yield* service.getStatus;
            assert.isTrue(status.enabled);
            assert.equal(status.lastImported, 2);
            assert.isNotNull(status.lastSyncedAt);
            // The default-container mapping must not copy the container's cookie.
            assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
              "default-one",
              "default-two",
            ]);
            assert.equal(fake.flushes(), 1);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps its watchers and writes when the same configuration repeats", () =>
    Effect.gen(function* () {
      const fixture = yield* zenFixture();
      const fake = cookieSession();
      yield* withService(
        { home: fixture.home, session: fake.session, policy: allow() },
        (service) =>
          Effect.gen(function* () {
            const input = {
              environmentId: "env1",
              enabled: true,
              mappings: [mapping] as ReadonlyArray<ZenCookieAutoSyncMapping>,
            };
            yield* service.configure(input);
            const syncedAt = (yield* service.getStatus).lastSyncedAt;
            assert.lengthOf(fake.written, 2);

            yield* service.configure(input);
            assert.equal((yield* service.getStatus).lastSyncedAt, syncedAt);
            assert.lengthOf(fake.written, 2);
            assert.equal(fake.flushes(), 1);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("observes cookies appended in place to an existing WAL file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-zen-sync-wal-" });
      const root = `${home}/Library/Application Support/zen`;
      const profile = `${root}/Profiles/zen.default`;
      yield* fileSystem.makeDirectory(profile, { recursive: true });
      yield* fileSystem.writeFileString(
        `${root}/profiles.ini`,
        "[Profile0]\nName=Zen\nIsRelative=1\nPath=Profiles/zen.default\n",
      );
      const database = `${profile}/cookies.sqlite`;
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const connection = new NodeSqlite.DatabaseSync(database);
          connection.exec("pragma user_version = 15");
          connection.exec("pragma journal_mode = WAL");
          // Keep every commit in the WAL so the fixture stays a live, uncheckpointed file.
          connection.exec("pragma wal_autocheckpoint = 0");
          connection.exec(`create table moz_cookies (
            host text, name text, value text, path text, expiry integer,
            isSecure integer, isHttpOnly integer, sameSite integer,
            originAttributes text not null default ''
          )`);
          const insert = connection.prepare(
            "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          );
          insert.run("example.test", "one", "v1", "/", 1_800_000_000, 1, 0, 1, "");
          insert.run("example.test", "two", "v2", "/", 1_800_000_000, 1, 0, 1, "");
          return connection;
        }),
        (connection) => Effect.sync(() => connection.close()),
      );

      const fake = cookieSession();
      yield* withService(
        { home, session: fake.session, policy: allow(), debounceMs: 20 },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({ environmentId: "env1", enabled: true, mappings: [mapping] });
            assert.lengthOf(fake.written, 2);

            const nextFlush = fake.nextFlush();
            // Appending through the open writer changes the existing WAL in place: no rotation,
            // no rename, and no directory-level event on macOS.
            yield* Effect.sync(() => {
              writer
                .prepare(
                  "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .run("example.test", "three", "v3", "/", 1_800_000_000, 1, 0, 1, "");
            });
            yield* Effect.promise(() => nextFlush);

            assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), [
              "one",
              "three",
              "two",
            ]);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes concurrent configure calls with identical mappings into one initial sync",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        yield* withService(
          { home: fixture.home, session: fake.session, policy: allow(), debounceMs: 20 },
          (service) =>
            Effect.gen(function* () {
              const input = { environmentId: "env1", enabled: true, mappings: [mapping] };
              yield* Effect.all([service.configure(input), service.configure(input)], {
                concurrency: "unbounded",
              });
              assert.lengthOf(fake.written, 2);
              assert.equal(fake.flushes(), 1);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "avoids copying SQLite during profile lookup and settles unchanged permanently skipped cookies",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession({ rejectCookieName: "two" });
        const copiedDatabases: Array<string> = [];
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(copiedDatabases, 1);
              assert.lengthOf(fake.written, 1);

              // First unchanged navigation retries the skipped cookie once.
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 2);

              // Subsequent unchanged navigations settle instead of re-copying SQLite on every call.
              yield* service.syncBeforeNavigate("env1");
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 2);

              // A real database change wakes syncBeforeNavigate again.
              yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 3);
              assert.deepEqual(fake.written.map((cookie) => cookie.name).sort(), ["one", "three"]);

              // Explicit syncNow still forces a read.
              const forced = yield* service.syncNow();
              assert.equal(forced.skipped, 1);
              assert.lengthOf(copiedDatabases, 4);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses the resolved database path and skips getSession when target container cookies are unchanged",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        let profilesIniReads = 0;
        let sessionCalls = 0;
        const copiedDatabases: Array<string> = [];
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            onReadFileString: (filePath) => {
              if (filePath.endsWith("profiles.ini")) profilesIniReads += 1;
            },
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
            onGetSession: () => {
              sessionCalls += 1;
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.equal(profilesIniReads, 1);
              assert.equal(sessionCalls, 1);
              assert.lengthOf(copiedDatabases, 1);

              yield* service.syncBeforeNavigate("env1");
              assert.equal(profilesIniReads, 1);
              assert.equal(sessionCalls, 1);
              assert.lengthOf(copiedDatabases, 1);

              // Modify the database in another container so the file fingerprint changes while
              // the watched default container (0) keeps the exact same cookies.
              yield* Effect.sync(() => {
                const database = new NodeSqlite.DatabaseSync(fixture.database);
                database
                  .prepare(
                    "insert into moz_cookies (host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                  )
                  .run(
                    "example.test",
                    "other-container",
                    "v3",
                    "/",
                    1_800_000_000,
                    1,
                    0,
                    1,
                    "^userContextId=2",
                  );
                database.close();
              });

              yield* service.syncBeforeNavigate("env1");
              const forced = yield* service.syncNow();
              assert.equal(forced.imported, 0);
              assert.equal(profilesIniReads, 1);
              assert.equal(sessionCalls, 1);
              assert.lengthOf(copiedDatabases, 3);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lists source profiles once per configure for mappings that share a source", () =>
    Effect.gen(function* () {
      const fixture = yield* zenTwoProfileFixture();
      const fake = cookieSession();
      let profilesIniReads = 0;
      yield* withService(
        {
          home: fixture.home,
          session: fake.session,
          policy: allow(),
          onReadFileString: (filePath) => {
            if (filePath.endsWith("profiles.ini")) profilesIniReads += 1;
          },
        },
        (service) =>
          Effect.gen(function* () {
            yield* service.configure({
              environmentId: "env1",
              enabled: true,
              mappings: [mapping, { ...mapping, sourceProfileDirectory: "Profiles/zen.work" }],
            });
            assert.equal(profilesIniReads, 1);
            yield* service.syncBeforeNavigate("env1");
            assert.equal(profilesIniReads, 1);
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips background watcher copies after a long idle period and resumes after navigation",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenFixture();
        const fake = cookieSession();
        let now = 0;
        const copiedDatabases: Array<string> = [];
        const pendingBackgroundSyncs: Array<() => void> = [];
        const nextBackgroundSync = () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                pendingBackgroundSyncs.push(resolve);
              }),
          );
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            debounceMs: 20,
            nowMs: () => now,
            onBackgroundSyncComplete: () => {
              pendingBackgroundSyncs.shift()?.();
            },
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.lengthOf(copiedDatabases, 1);

              // With recent activity, the watcher folds a real write into a sync.
              const firstWatch = nextBackgroundSync();
              yield* insertCookies(fixture.database, [{ name: "three", value: "v3" }]);
              yield* firstWatch;
              assert.lengthOf(copiedDatabases, 2);
              assert.lengthOf(fake.written, 3);

              // After the idle window, background writes no longer copy SQLite.
              now = 6 * 60_000;
              const idleWatch = nextBackgroundSync();
              yield* insertCookies(fixture.database, [{ name: "four", value: "v4" }]);
              yield* idleWatch;
              assert.lengthOf(copiedDatabases, 2);
              assert.lengthOf(fake.written, 3);

              // A navigation marks the mapping active again and syncs immediately.
              yield* service.syncBeforeNavigate("env1");
              assert.lengthOf(copiedDatabases, 3);
              assert.lengthOf(fake.written, 4);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "invalidates the cached database path when the database disappears and the profile leaves profiles.ini",
    () =>
      Effect.gen(function* () {
        const fixture = yield* zenTwoProfileFixture();
        const fileSystem = yield* FileSystem.FileSystem;
        const fake = cookieSession();
        let profilesIniReads = 0;
        const copiedDatabases: Array<string> = [];
        yield* withService(
          {
            home: fixture.home,
            session: fake.session,
            policy: allow(),
            onReadFileString: (filePath) => {
              if (filePath.endsWith("profiles.ini")) profilesIniReads += 1;
            },
            onCopyFile: (fromPath) => {
              if (fromPath.endsWith("cookies.sqlite")) copiedDatabases.push(fromPath);
            },
          },
          (service) =>
            Effect.gen(function* () {
              yield* service.configure({
                environmentId: "env1",
                enabled: true,
                mappings: [mapping],
              });
              assert.equal(profilesIniReads, 1);
              assert.lengthOf(copiedDatabases, 1);

              const root = `${fixture.home}/Library/Application Support/zen`;
              const removedDatabase = `${root}/Profiles/zen.default/cookies.sqlite`;
              yield* fileSystem.remove(removedDatabase);
              yield* fileSystem.writeFileString(`${removedDatabase}-wal`, "orphan-wal");
              yield* fileSystem.writeFileString(
                `${root}/profiles.ini`,
                "[Profile1]\nName=Work\nIsRelative=1\nPath=Profiles/zen.work\n",
              );

              yield* service.syncBeforeNavigate("env1");
              assert.equal(profilesIniReads, 2);
              assert.lengthOf(copiedDatabases, 1);
              assert.isNull((yield* service.getStatus).lastError);

              // Recreating the file outside the allowlist must not bypass profile validation.
              yield* writeDatabase(removedDatabase, [{ name: "rogue", value: "v9" }]);
              const forced = yield* service.syncNow();
              assert.equal(forced.imported, 0);
              assert.equal(profilesIniReads, 3);
              assert.lengthOf(copiedDatabases, 1);
            }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
