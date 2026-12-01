import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantStore from "./LabServantStore.ts";

/** LS Manager version 2 state, with made-up names, shaped like the real file. */
function stateV2(options: { readonly heldSlot: boolean }) {
  const env = (name: string, extra: Record<string, unknown>) => ({
    id: `id-${name}`,
    name: `labservant.${name}`,
    path: `/code/ls-environment/labservant.${name}`,
    client: "ACME",
    branch: "master",
    database: `lsm_labservant_${name}_0123456789`,
    testDatabase: `lsm_labservant_${name}_0123456789_test`,
    ownedDatabases: [`lsm_labservant_${name}_0123456789`, `lsm_labservant_${name}_0123456789_test`],
    status: "ready",
    createdAt: "2026-09-22T08:57:35.939Z",
    linked: true,
    sourceDatabase: "labservant_acme",
    notes: null,
    ...extra,
  });
  return {
    environments: [
      env("athens", { status: "removed", ownedDatabases: [] }),
      env("berlin", { branch: "fix/1-dialog", cloneProfile: "development", snapshots: [] }),
      env("cairo", {
        branch: "feature/2-thing",
        setup: { completed: ["databases", "copy"] },
        snapshots: [{ id: "s1", name: "cairo-before-refresh" }],
        ...(options.heldSlot
          ? { slot: { commit: "4e231d4c2b8e5a1f0d9c7b6a5e4d3c2b1a0f9e8d" } }
          : {}),
      }),
      env("delft", {
        branch: "feature/3-unfinished-setup",
        status: "creating",
        linked: false,
        setup: { completed: ["databases"] },
        ownedDatabases: ["lsm_labservant_delft_0123456789_test"],
      }),
    ],
    jobs: [
      {
        id: "job-done",
        environmentId: "id-berlin",
        kind: "test",
        title: "Tests · berlin",
        status: "done",
        createdAt: "2026-11-10T10:00:00.000Z",
        steps: [{ message: "Run tests", time: "2026-11-10T10:00:01.000Z", status: "done" }],
        summary: "3 passed",
      },
      {
        id: "job-running",
        environmentId: "id-cairo",
        kind: "test",
        title: "Test · cairo",
        status: "running",
        createdAt: "2026-11-12T14:00:00.000Z",
        startedAt: "2026-11-12T14:00:01.000Z",
        steps: [{ message: "Run tests", time: "2026-11-12T14:00:01.000Z", status: "running" }],
        interruptible: true,
      },
    ],
    sourceReady: true,
    settings: {
      defaultBranch: "master",
      defaultClient: "ACME",
      cloneProfile: "development",
      notifications: true,
    },
    version: 2,
  };
}

const prepare = Effect.fn("test.prepare")(function* (state?: unknown) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-labservant-store-" });
  // ServerConfig.layerTest keeps state in <home>/userdata.
  const directory = path.join(home, "userdata", "labservant");
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  const statePath = path.join(directory, "state.json");
  if (state !== undefined)
    yield* fileSystem.writeFileString(statePath, JSON.stringify(state, null, 2));
  return { stateDir: home, directory, statePath };
});

const storeLayer = (
  stateDir: string,
  options: {
    readonly lsManagerDataDirs?: ReadonlyArray<string>;
    readonly exec?: LabServantExec.FakeExec;
  } = {},
) =>
  LabServantStore.layerWith({ lsManagerDataDirs: options.lsManagerDataDirs ?? [] }).pipe(
    Layer.provide((options.exec ?? LabServantExec.makeFake()).layer),
    Layer.provide(ServerConfig.layerTest("/", stateDir)),
  );

/** Runs `use` against a fresh store instance, as one server start. */
const withStore = <A, E>(
  stateDir: string,
  use: (store: LabServantStore.LabServantStore["Service"]) => Effect.Effect<A, E, Scope.Scope>,
  options?: Parameters<typeof storeLayer>[1],
) =>
  Effect.gen(function* () {
    return yield* use(yield* LabServantStore.LabServantStore);
  }).pipe(Effect.provide(storeLayer(stateDir, options)), Effect.scoped);

const listBackups = (directory: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.readDirectory(directory)),
    Effect.map((files) => files.filter((file) => file.startsWith("state.v")).toSorted()),
  );

describe("LabServantStore", () => {
  it.effect("upgrading refuses while an environment holds a test slot, and changes nothing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { stateDir, directory, statePath } = yield* prepare(stateV2({ heldSlot: true }));
      const original = yield* fileSystem.readFileString(statePath);
      const refusal = yield* withStore(stateDir, (store) => store.acquire).pipe(Effect.flip);
      assert.strictEqual(refusal._tag, "LabServantRefusal");
      assert.deepStrictEqual(
        refusal._tag === "LabServantRefusal" && refusal.environmentName,
        "labservant.cairo",
      );
      expect(yield* fileSystem.readFileString(statePath)).toBe(original);
      expect(yield* listBackups(directory)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "upgrading v2 state keeps every environment, database, job and setting and writes a backup",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const before = stateV2({ heldSlot: false });
        const { stateDir, directory, statePath } = yield* prepare(before);
        const original = yield* fileSystem.readFileString(statePath);
        yield* withStore(stateDir, (store) => store.acquire);

        expect(yield* listBackups(directory)).toEqual(["state.v2.json"]);
        expect(yield* fileSystem.readFileString(path.join(directory, "state.v2.json"))).toBe(
          original,
        );
        const after = JSON.parse(yield* fileSystem.readFileString(statePath));
        expect(after.version).toBe(4);
        expect(after.environments.map((env: { id: string }) => env.id)).toEqual(
          before.environments.map((env) => env.id),
        );
        for (const [index, env] of after.environments.entries()) {
          const old = before.environments[index]!;
          expect(env.ownedDatabases).toEqual(old.ownedDatabases);
          expect(env.database).toBe(old.database);
          expect(env.testDatabase).toBe(old.testDatabase);
          expect(env.snapshots).toEqual((old as Record<string, unknown>).snapshots);
          expect(env.branch).toBeUndefined();
          expect("slot" in env).toBe(false);
        }
        // An unfinished setup keeps the branch it was cloning; finished ones read it from Git.
        expect(
          after.environments.map((env: { setupBranch?: string }) => env.setupBranch ?? null),
        ).toEqual([null, null, null, "feature/3-unfinished-setup"]);
        expect(after.settings).toEqual(before.settings);
        expect(after.jobs.map((job: { id: string }) => job.id)).toEqual([
          "job-done",
          "job-running",
        ]);
        const interrupted = after.jobs[1];
        expect(interrupted.status).toBe("failed");
        expect(interrupted.error).toBe(LabServantStore.INTERRUPTED_JOB_ERROR);
        expect(interrupted.steps[0].status).toBe("failed");
        // A ready environment whose test run was interrupted stays ready; a setup with no
        // job left to finish it fails, so it can be resumed or removed.
        expect(after.environments.map((env: { status: string }) => env.status)).toEqual([
          "removed",
          "ready",
          "ready",
          "failed",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "a second start never replaces the v2 backup, and a v4 file is read without another backup",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir, directory, statePath } = yield* prepare(stateV2({ heldSlot: false }));
        yield* withStore(stateDir, (store) => store.acquire);
        const backup = yield* fileSystem.readFileString(path.join(directory, "state.v2.json"));
        yield* withStore(stateDir, (store) => store.acquire);
        expect(yield* listBackups(directory)).toEqual(["state.v2.json"]);

        // A restored v2 file while a backup already exists gets a backup of its own.
        yield* fileSystem.writeFileString(statePath, backup);
        yield* withStore(stateDir, (store) => store.acquire);
        expect(yield* fileSystem.readFileString(path.join(directory, "state.v2.json"))).toBe(
          backup,
        );
        const backups = yield* listBackups(directory);
        expect(backups).toHaveLength(2);
        expect(backups.filter((file) => file.startsWith("state.v2-"))).toHaveLength(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("v3 state upgrades to v4 with only the version changed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const v3 = {
        environments: [
          {
            id: "a",
            name: "labservant.athens",
            status: "removed",
            ownedDatabases: [],
            addedByIntermediateBuild: true,
          },
          {
            id: "b",
            name: "labservant.berlin",
            status: "ready",
            ownedDatabases: ["x"],
            linked: true,
          },
        ],
        jobs: [],
        sourceReady: true,
        settings: { defaultClient: "ACME" },
        version: 3,
      };
      const { stateDir, statePath } = yield* prepare(v3);
      yield* withStore(stateDir, (store) => store.acquire);
      expect(JSON.parse(yield* fileSystem.readFileString(statePath))).toEqual({
        ...v3,
        version: 4,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("migrates imported state in memory and refuses newer versions", () => {
    const state = stateV2({ heldSlot: false }) as unknown as LabServantStore.LabServantState;
    expect(LabServantStore.migrateState(state)).toBe(2);
    expect(state.version).toBe(4);
    expect(state.environments.find((env) => env.name === "labservant.delft")?.setupBranch).toBe(
      "feature/3-unfinished-setup",
    );
    expect(() =>
      LabServantStore.migrateState({ version: 5, environments: [], jobs: [] }),
    ).toThrow();
    const held = stateV2({ heldSlot: true }) as unknown as LabServantStore.LabServantState;
    expect(() => LabServantStore.migrateState(held)).toThrow();
    expect(held.version).toBe(2);
  });

  it("recovers an interrupted client switch and source update the same way for native and imported state", () => {
    const state: LabServantStore.LabServantState = {
      version: 4,
      sourceReady: true,
      environments: [
        { id: "e", name: "labservant.ghent", status: "ready" } as LabServantStore.StoredEnvironment,
      ],
      jobs: [
        {
          id: "j1",
          environmentId: "e",
          kind: "switch-client",
          title: "Switch",
          status: "running",
          createdAt: "t",
          steps: [{ message: "Copy", time: "t", status: "running" }],
        },
        {
          id: "j2",
          environmentId: "source",
          kind: "source-update",
          title: "Update",
          status: "running",
          createdAt: "t",
          steps: [{ message: "Fetch", time: "t", status: "done" }],
        },
        {
          id: "j3",
          environmentId: "source",
          kind: "test",
          title: "Queued",
          status: "queued",
          createdAt: "t",
          steps: [],
        },
      ],
    };
    const change = LabServantStore.recoverInterruptedJobs(state, "now");
    expect(change).toEqual({ jobs: ["j1", "j2", "j3"], environments: ["e"], source: true });
    expect(state.jobs.map((job) => job.status)).toEqual(["failed", "failed", "failed"]);
    expect(state.environments[0]?.status).toBe("failed");
    expect(state.sourceReady).toBe(false);
  });

  it("fails a record left creating without a saved job, and keeps one whose job still runs", () => {
    const env = (id: string, status: LabServantStore.StoredEnvironmentStatus) =>
      ({ id, name: `labservant.${id}`, status }) as LabServantStore.StoredEnvironment;
    const state: LabServantStore.LabServantState = {
      version: 4,
      environments: [env("orphan", "creating"), env("busy", "creating"), env("done", "ready")],
      jobs: [
        {
          id: "j",
          environmentId: "busy",
          kind: "create",
          title: "Create",
          status: "running",
          createdAt: "t",
          steps: [],
        },
      ],
    };
    const keepRunning = (job: LabServantStore.StoredJob) => job.id === "none";
    expect(LabServantStore.recoverInterruptedJobs(state, "now", keepRunning).environments).toEqual(
      [],
    );
    expect(state.environments.map((value) => value.status)).toEqual([
      "creating",
      "creating",
      "ready",
    ]);
    LabServantStore.recoverInterruptedJobs(state, "now");
    expect(state.environments.map((value) => value.status)).toEqual(["failed", "failed", "ready"]);
  });

  it.effect("holds writes for 200 ms, writes atomically and keeps the file private", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { stateDir, directory, statePath } = yield* prepare();
      yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.acquire;
          const read = () =>
            fileSystem.readFileString(statePath).pipe(Effect.map((text) => JSON.parse(text)));
          yield* store.update({ source: true }, (state) => {
            state.sourceReady = false;
          });
          yield* store.update({}, (state) => {
            state.importedFrom = { path: "/x", version: 4, at: "t" };
          });
          expect((yield* read()).sourceReady).toBeUndefined();
          yield* TestClock.adjust("200 millis");
          // The scheduled write is on disk once the write lock is free again.
          yield* store.flush;
          const written = yield* read();
          expect(written.sourceReady).toBe(false);
          expect(written.importedFrom).toEqual({ path: "/x", version: 4, at: "t" });
        }),
      );
      expect(
        (yield* fileSystem.readDirectory(directory)).filter((file) => file.endsWith(".tmp")),
      ).toEqual([]);
      expect(((yield* fileSystem.stat(statePath)).mode & 0o777).toString(8)).toBe("600");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prunes the oldest finished jobs past 250 and says which left", () =>
    Effect.gen(function* () {
      const jobs = Array.from({ length: 260 }, (_, index) => ({
        id: `job-${index}`,
        environmentId: "source",
        title: "x",
        status: index === 0 ? "running" : "done",
        createdAt: "t",
        steps: [],
      }));
      const { stateDir } = yield* prepare({ version: 4, environments: [], jobs });
      const removed = yield* withStore(stateDir, (store) =>
        Effect.gen(function* () {
          const changes = yield* store.subscribeChanges;
          yield* store.acquire;
          const state = yield* store.read;
          return { left: state.jobs.length, change: yield* Stream.runHead(changes) };
        }),
      );
      expect(removed.left).toBe(250);
      // job-0 was running when the server stopped, so it is failed first and then oldest.
      assert.deepStrictEqual(
        removed.change._tag === "Some" ? removed.change.value.removedJobs : undefined,
        Array.from({ length: 10 }, (_, index) => `job-${index}`),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "puts intent on disk before the side effect, and rolls back records when the write fails",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { stateDir, directory, statePath } = yield* prepare({
          version: 4,
          environments: [
            { id: "e", name: "labservant.ghent", status: "ready", ownedDatabases: [] },
          ],
          jobs: [],
        });
        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.acquire;
            const seenBySideEffect: Array<unknown> = [];
            yield* store
              .commit({ environments: ["e"] }, (state) => {
                state.environments[0]!.pendingReturn = { commit: "abc", rebuildTests: false };
              })
              .pipe(
                Effect.andThen(
                  fileSystem
                    .readFileString(statePath)
                    .pipe(
                      Effect.tap((text) =>
                        Effect.sync(() =>
                          seenBySideEffect.push(JSON.parse(text).environments[0].pendingReturn),
                        ),
                      ),
                    ),
                ),
              );
            expect(seenBySideEffect).toEqual([{ commit: "abc", rebuildTests: false }]);

            // A folder the store can't write to: the commit fails and nothing after it runs.
            yield* fileSystem.chmod(directory, 0o500);
            let sideEffectRan = false;
            const failed = yield* store
              .commit({ environments: ["e"] }, (state) => {
                state.environments[0]!.pendingDatabase = "lsm_new";
              })
              .pipe(Effect.andThen(Effect.sync(() => (sideEffectRan = true))), Effect.flip);
            yield* fileSystem.chmod(directory, 0o700);
            expect(failed._tag).toBe("LabServantStoreError");
            expect(sideEffectRan).toBe(false);
            const env = (yield* store.read).environments[0]!;
            expect(env.pendingDatabase).toBeUndefined();
            expect(env.pendingReturn).toEqual({ commit: "abc", rebuildTests: false });
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses while another live server owns the state folder, and takes over a stale lock",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir, directory } = yield* prepare();
        const lock = path.join(directory, "labservant.lock");
        yield* fileSystem.writeFileString(
          lock,
          JSON.stringify({ pid: process.ppid, startedAt: "t" }),
        );
        const refusal = yield* withStore(stateDir, (store) => store.acquire).pipe(Effect.flip);
        expect(refusal._tag === "LabServantRefusal" && refusal.reason).toBe("owned-elsewhere");

        yield* fileSystem.writeFileString(
          lock,
          JSON.stringify({ pid: 2 ** 22 + 7, startedAt: "t" }),
        );
        yield* withStore(stateDir, (store) =>
          Effect.gen(function* () {
            yield* store.acquire;
            expect(JSON.parse(yield* fileSystem.readFileString(lock)).pid).toBe(process.pid);
          }),
        );
        // The lock goes with the server.
        expect(yield* fileSystem.exists(lock)).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sees LS Manager running only while its lock names a live LS Manager process", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir, directory } = yield* prepare();
      const dataDir = path.join(directory, "ls-manager");
      yield* fileSystem.makeDirectory(dataDir);
      let command = "bun /code/ls-manager/server/index.ts";
      const exec = LabServantExec.makeFake({ run: { ps: () => Effect.sync(() => command) } });
      const running = () =>
        withStore(stateDir, (store) => store.lsManagerRunning, {
          lsManagerDataDirs: [dataDir],
          exec,
        });
      expect(yield* running()).toBe(false);
      yield* fileSystem.writeFileString(path.join(dataDir, "manager.lock"), String(process.ppid));
      expect(yield* running()).toBe(true);
      // A recycled pid that now belongs to something else is not LS Manager.
      command = "/usr/bin/vim";
      expect(yield* running()).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
