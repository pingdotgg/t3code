import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  isLabServantRefusal,
  LabServantRefusal,
  type LabServantSnapshot,
  LabServantUpdate,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as LabServant from "./LabServant.ts";
import {
  layerTest,
  makeCheckouts,
  TestSettings,
  type TestLayerOptions,
} from "./LabServant.testkit.ts";
import * as LabServantCommitTests from "./LabServantCommitTests.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantEnvironments from "./LabServantEnvironments.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantObservations from "./LabServantObservations.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { databaseName } from "./lib/names.ts";

type Checkouts = Effect.Success<ReturnType<typeof makeCheckouts>>;

/** A state file written before LabServant starts. */
const writeState = Effect.fn("test.writeState")(function* (
  stateDir: string,
  state: LabServantStore.LabServantState,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.join(stateDir, "labservant"), { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(stateDir, "labservant", "state.json"),
    JSON.stringify(state),
  );
});

/** An environment whose checkout, marker and databases all check out. */
const ownedEnvironment = Effect.fn("test.ownedEnvironment")(function* (
  checkouts: Checkouts,
  city: string,
  extra: Partial<LabServantStore.StoredEnvironment> = {},
  options: { readonly checkout?: boolean } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = `labservant.${city}`;
  const id = `id-${city}`;
  const envPath = path.join(checkouts.root, name);
  if (options.checkout !== false) {
    yield* fileSystem.makeDirectory(envPath, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(envPath, ".ls-manager.json"),
      JSON.stringify({ id }),
    );
  }
  const database = databaseName(name, id);
  const testDatabase = databaseName(name, id, "_test");
  return {
    id,
    name,
    path: envPath,
    client: "ACME",
    database,
    testDatabase,
    ownedDatabases: [database, testDatabase],
    status: "ready",
    createdAt: "2026-11-01T00:00:00.000Z",
    linked: true,
    sourceDatabase: "labservant_acme",
    ...extra,
  } satisfies LabServantStore.StoredEnvironment;
});

const finishedJob = (index: number, target = "source"): LabServantStore.StoredJob => ({
  id: `job-${String(index).padStart(3, "0")}`,
  environmentId: target,
  kind: "test",
  title: `Tests · run ${index}`,
  status: "done",
  createdAt: `2026-11-01T00:${String(index % 60).padStart(2, "0")}:00.000Z`,
  startedAt: "2026-11-01T00:00:01.000Z",
  finishedAt: "2026-11-01T00:00:02.000Z",
  steps: [
    {
      message: "Run tests",
      time: "2026-11-01T00:00:01.000Z",
      status: "done",
      output: "x".repeat(2000),
    },
  ],
  summary: "3 failed, 52 passed (58 assertions)",
});

/**
 * Runs `body` with LabServant over a temp source checkout and environments folder,
 * collecting every update the live stream sends.
 */
const withLabServant = <A, E>(
  body: (input: {
    readonly checkouts: Checkouts;
    readonly labservant: LabServant.LabServant["Service"];
    readonly updates: Queue.Queue<LabServantUpdate>;
    readonly settings: TestSettings["Service"];
    readonly enable: () => Effect.Effect<LabServantSnapshot>;
  }) => Effect.Effect<
    A,
    E,
    | LabServant.LabServant
    | LabServantCore.LabServantCore
    | LabServantJobs.LabServantJobs
    | LabServantStore.LabServantStore
    | LabServantObservations.LabServantObservations
    | FileSystem.FileSystem
    | Path.Path
  >,
  options: {
    readonly sourceEnv?: string;
    readonly state?: (
      checkouts: Checkouts,
    ) => Effect.Effect<
      LabServantStore.LabServantState,
      PlatformError.PlatformError,
      FileSystem.FileSystem | Path.Path
    >;
    readonly layer?: (checkouts: Checkouts) => Partial<TestLayerOptions>;
  } = {},
) =>
  Effect.gen(function* () {
    const checkouts = yield* makeCheckouts(options.sourceEnv);
    if (options.state !== undefined)
      yield* writeState(checkouts.stateDir, yield* options.state(checkouts));
    return yield* Effect.gen(function* () {
      const labservant = yield* LabServant.LabServant;
      const settings = yield* TestSettings;
      const updates = yield* Queue.unbounded<LabServantUpdate>();
      yield* labservant.changes.pipe(
        Stream.runForEach((update) => Queue.offer(updates, update)),
        Effect.forkScoped,
      );
      const enable = () =>
        settings
          .set({
            enabled: true,
            sourcePath: checkouts.sourcePath,
            environmentsRoot: checkouts.root,
          })
          .pipe(Effect.andThen(nextEnabledSnapshot(updates)));
      return yield* body({ checkouts, labservant, updates, settings, enable });
    }).pipe(
      Effect.provide(
        layerTest({
          home: checkouts.home,
          exec: LabServantExec.makeFake().layer,
          ...options.layer?.(checkouts),
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

/** The next full snapshot the stream sends, skipping deltas. */
const nextSnapshot = Effect.fn("test.nextSnapshot")(function* (
  updates: Queue.Queue<LabServantUpdate>,
) {
  while (true) {
    const update = yield* Queue.take(updates);
    if (update._tag === "snapshot") return update.snapshot;
  }
});

/** The next snapshot with LabServant on, skipping the initial "off" one. */
const nextEnabledSnapshot = Effect.fn("test.nextEnabledSnapshot")(function* (
  updates: Queue.Queue<LabServantUpdate>,
) {
  while (true) {
    const snapshot = yield* nextSnapshot(updates);
    if (snapshot.enabled) return snapshot;
  }
});

/** The next batch of changes, after the 250 ms update window. */
const nextChanges = Effect.fn("test.nextChanges")(function* (
  updates: Queue.Queue<LabServantUpdate>,
) {
  yield* TestClock.adjust("250 millis");
  const update = yield* Queue.take(updates);
  if (update._tag !== "changes") return yield* Effect.die(`expected changes, got ${update._tag}`);
  return update;
});

const refusalOf = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (isLabServantRefusal(error) ? error.reason : String(error))),
  );

const WEB: LabServant.LabServantCaller = { _tag: "web" };
const encodeUpdate = Schema.encodeSync(LabServantUpdate);

describe("LabServant", () => {
  it.effect("opens a linked site or its signed login link and refuses a missing site", () => {
    const signedUrl = "https://labservant.ghent.test/login/signed?signature=abc";
    const fake = LabServantExec.makeFake({
      run: {
        "artisan labservant:login:signed": () => Effect.succeed(`Login link: ${signedUrl}\n`),
        open: () => Effect.succeed(""),
      },
    });
    return withLabServant(
      ({ labservant, enable }) =>
        Effect.gen(function* () {
          yield* enable();
          for (const login of [false, true]) {
            expect(
              yield* labservant.act(
                { _tag: "openInBrowser", environmentId: "id-ghent", login },
                WEB,
              ),
            ).toEqual({ _tag: "done" });
          }
          const refused = yield* Effect.flip(
            labservant.act({ _tag: "openInBrowser", environmentId: "id-kyoto", login: false }, WEB),
          );
          expect(refused).toMatchObject({
            _tag: "LabServantRefusal",
            reason: "unavailable-on-machine",
            detail: "labservant.kyoto has no site.",
          });
          expect(
            fake.calls.filter((call) => call.argv[0] === "open").map((call) => call.argv),
          ).toEqual([
            ["open", "https://labservant.ghent.test"],
            ["open", signedUrl],
          ]);
        }),
      {
        state: (checkouts) =>
          Effect.gen(function* () {
            const ghent = yield* ownedEnvironment(checkouts, "ghent");
            const kyoto = yield* ownedEnvironment(checkouts, "kyoto", { linked: false });
            return { version: 4, environments: [ghent, kyoto], jobs: [] };
          }),
        layer: () => ({ exec: fake.layer }),
      },
    ).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
  });

  it.effect(
    "exposes normalized source.siteUrl, opens source site/login, and creates source login links",
    () => {
      const signedUrl = "https://labservant.test/login/signed?signature=src";
      const fake = LabServantExec.makeFake({
        run: {
          "artisan labservant:login:signed": () => Effect.succeed(`Login link: ${signedUrl}\n`),
          open: () => Effect.succeed(""),
        },
      });
      return withLabServant(
        ({ checkouts, labservant, enable }) =>
          Effect.gen(function* () {
            const snapshot = yield* enable();
            assert.isTrue(snapshot.enabled);
            if (!snapshot.enabled) return;
            expect(snapshot.source.siteUrl).toBe("https://labservant.test");

            expect(
              yield* labservant.act({ _tag: "loginLink", environmentId: "source" }, WEB),
            ).toEqual({
              _tag: "url",
              url: signedUrl,
            });
            for (const login of [false, true]) {
              expect(
                yield* labservant.act(
                  { _tag: "openInBrowser", environmentId: "source", login },
                  WEB,
                ),
              ).toEqual({ _tag: "done" });
            }
            expect(
              fake.calls
                .filter((call) => call.argv[0] === "php")
                .every((call) => call.cwd === checkouts.sourcePath),
            ).toBe(true);
            expect(
              fake.calls.filter((call) => call.argv[0] === "open").map((call) => call.argv),
            ).toEqual([
              ["open", "https://labservant.test"],
              ["open", signedUrl],
            ]);
          }),
        {
          sourceEnv:
            "APP_URL=  https://labservant.test/  \nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\n",
          layer: () => ({ exec: fake.layer }),
        },
      ).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
    },
  );

  it.effect(
    "sets source.siteUrl to null and refuses openInBrowser when source APP_URL is absent or invalid",
    () =>
      Effect.gen(function* () {
        for (const appUrl of [undefined, "", "ftp://labservant.test", "not-a-url"]) {
          const sourceEnv = [
            ...(appUrl === undefined ? [] : [`APP_URL=${appUrl}`]),
            "DB_HOST=127.0.0.1",
            "DB_PORT=3306",
            "DB_USERNAME=root",
            "",
          ].join("\n");
          yield* withLabServant(
            ({ labservant, enable }) =>
              Effect.gen(function* () {
                const snapshot = yield* enable();
                assert.isTrue(snapshot.enabled);
                if (!snapshot.enabled) return;
                expect(snapshot.source.siteUrl).toBeNull();
                const refused = yield* Effect.flip(
                  labservant.act(
                    { _tag: "openInBrowser", environmentId: "source", login: false },
                    WEB,
                  ),
                );
                expect(refused).toMatchObject({
                  _tag: "LabServantRefusal",
                  reason: "unavailable-on-machine",
                  environmentName: "labservant",
                  detail: "The source checkout has no site URL in .env.",
                });
              }),
            { sourceEnv },
          );
        }
      }),
  );

  it.effect(
    "refreshes source.siteUrl live from source .env on health.refresh and openInBrowser",
    () => {
      const fake = LabServantExec.makeFake({
        run: { open: () => Effect.succeed("") },
      });
      const baseEnv = "DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\n";
      return withLabServant(
        ({ checkouts, labservant, enable }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const dotEnv = path.join(checkouts.sourcePath, ".env");

            const initial = yield* enable();
            assert.isTrue(initial.enabled);
            if (!initial.enabled) return;
            expect(initial.source.siteUrl).toBeNull();
            expect(
              yield* refusalOf(
                labservant.act(
                  { _tag: "openInBrowser", environmentId: "source", login: false },
                  WEB,
                ),
              ),
            ).toBe("unavailable-on-machine");

            yield* fileSystem.writeFileString(
              dotEnv,
              `APP_URL=https://labservant.test/\n${baseEnv}`,
            );
            yield* labservant.act({ _tag: "health.refresh", environmentId: "source" }, WEB);
            const afterAdd = yield* labservant.snapshot;
            assert.isTrue(afterAdd.enabled);
            if (!afterAdd.enabled) return;
            expect(afterAdd.source.siteUrl).toBe("https://labservant.test");
            expect(
              yield* labservant.act(
                { _tag: "openInBrowser", environmentId: "source", login: false },
                WEB,
              ),
            ).toEqual({ _tag: "done" });
            expect(
              fake.calls.filter((call) => call.argv[0] === "open").map((call) => call.argv),
            ).toEqual([["open", "https://labservant.test"]]);

            yield* fileSystem.writeFileString(dotEnv, baseEnv);
            yield* labservant.act({ _tag: "health.refresh", environmentId: "source" }, WEB);
            const afterRemove = yield* labservant.snapshot;
            assert.isTrue(afterRemove.enabled);
            if (!afterRemove.enabled) return;
            expect(afterRemove.source.siteUrl).toBeNull();
            expect(
              yield* refusalOf(
                labservant.act(
                  { _tag: "openInBrowser", environmentId: "source", login: false },
                  WEB,
                ),
              ),
            ).toBe("unavailable-on-machine");
          }),
        { sourceEnv: baseEnv, layer: () => ({ exec: fake.layer }) },
      ).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
    },
  );

  it("decodes an older server snapshot without source.siteUrl by defaulting it to null", () => {
    const decodeUpdate = Schema.decodeUnknownSync(LabServantUpdate);
    const snapshotUpdate = decodeUpdate({
      _tag: "snapshot",
      snapshot: {
        enabled: true,
        configured: { ok: true },
        capabilities: {
          platform: "darwin",
          herd: true,
          tablePlus: false,
          finder: true,
          mysqlClient: true,
          clone: "clonefile",
        },
        importNeeded: false,
        source: { path: "/environments/labservant", ready: true },
        environments: [],
        jobs: [],
        tasks: [],
      },
    });
    expect(
      snapshotUpdate._tag === "snapshot" &&
        snapshotUpdate.snapshot.enabled &&
        snapshotUpdate.snapshot.source.siteUrl,
    ).toBeNull();

    const changesUpdate = decodeUpdate({
      _tag: "changes",
      source: { path: "/environments/labservant", ready: true },
    });
    expect(changesUpdate._tag === "changes" && changesUpdate.source?.siteUrl).toBeNull();
  });

  it.effect("follows the Labs switch: off, a folder problem, ready, off again", () =>
    withLabServant(({ checkouts, labservant, updates, settings, enable }) =>
      Effect.gen(function* () {
        expect(yield* nextSnapshot(updates)).toEqual({ enabled: false });
        expect(yield* refusalOf(labservant.act({ _tag: "source.update" }, WEB))).toBe("disabled");

        yield* settings.set({ enabled: true });
        const problem = yield* nextSnapshot(updates);
        assert.isTrue(problem.enabled);
        if (!problem.enabled) return;
        expect(problem.configured).toEqual({
          ok: false,
          problem: "Choose the source checkout folder.",
        });
        expect(problem.environments).toEqual([]);
        // Nothing imported yet: the page offers the LS Manager import, which fills the folders in.
        expect(problem.importNeeded).toBe(true);
        expect(yield* refusalOf(labservant.act({ _tag: "source.update" }, WEB))).toBe(
          "not-configured",
        );

        yield* settings.set({
          sourcePath: checkouts.sourcePath,
          environmentsRoot: `${checkouts.root}/missing`,
        });
        const missing = yield* nextSnapshot(updates);
        expect(missing.enabled && missing.configured.problem).toBe(
          "The environments folder doesn't exist.",
        );

        const ready = yield* enable();
        assert.isTrue(ready.enabled);
        if (!ready.enabled) return;
        expect(ready.configured).toEqual({ ok: true });
        expect(ready.importNeeded).toBe(true);
        expect(ready.source).toMatchObject({ path: checkouts.sourcePath, ready: true });
        expect(ready.capabilities.platform).not.toBe("");

        expect(
          yield* refusalOf(
            labservant.act({ _tag: "import", stateFile: "/x/state.json", dryRun: true }, WEB),
          ),
        ).toBe("not-found");
        // Creation reaches its service, which fails on the unscripted `git status`.
        expect(
          yield* refusalOf(
            labservant.act({ _tag: "environment.create", name: "haarlem", client: "ACME" }, WEB),
          ),
        ).toBe("LabServantCommandError: git failed (127)");
        expect(yield* labservant.read({ _tag: "suggestName" })).toMatchObject({
          _tag: "suggestName",
          name: expect.stringMatching(/^labservant\./),
        });
        expect(yield* refusalOf(labservant.act({ _tag: "job.stop", jobId: "nope" }, WEB))).toBe(
          "not-found",
        );

        yield* settings.set({ enabled: false });
        expect(yield* nextSnapshot(updates)).toEqual({ enabled: false });
        expect(yield* refusalOf(labservant.read({ _tag: "clients" }))).toBe("disabled");
      }),
    ),
  );

  it.effect(
    "lets the page run destructive actions, never an outside client, and agents only with approval",
    () =>
      withLabServant(
        ({ labservant, enable }) =>
          Effect.gen(function* () {
            yield* enable();
            const remove = {
              _tag: "environment.remove",
              environmentId: "id-ghent",
              confirm: "labservant.ghent",
            } as const;
            // Authorized removals reach the service, which refuses the missing checkout.
            expect(yield* refusalOf(labservant.act(remove, WEB))).toBe("redirected-path");
            expect(yield* refusalOf(labservant.act({ ...remove, confirm: "ghent" }, WEB))).toBe(
              "confirm-mismatch",
            );
            expect(
              yield* refusalOf(labservant.act(remove, { _tag: "client", fullAccess: true })),
            ).toBe("approval-unavailable");
            expect(
              yield* refusalOf(
                labservant.act(
                  { ...remove, confirm: "ghent" },
                  { _tag: "client", fullAccess: true },
                ),
              ),
            ).toBe("approval-unavailable");
            expect(yield* refusalOf(labservant.act(remove, { _tag: "agent", threadId: "t" }))).toBe(
              "approval-unavailable",
            );
            const asked: Array<LabServant.LabServantApprovalRequest> = [];
            const agent = (
              answer: LabServant.LabServantApprovalAnswer,
            ): LabServant.LabServantCaller => ({
              _tag: "agent",
              threadId: "t",
              approve: (request) => Effect.sync(() => asked.push(request)).pipe(Effect.as(answer)),
            });
            expect(yield* refusalOf(labservant.act(remove, agent("declined")))).toBe(
              "approval-declined",
            );
            expect(yield* refusalOf(labservant.act(remove, agent("accepted")))).toBe(
              "redirected-path",
            );
            expect(asked.map((request) => [request.environmentName, request.action])).toEqual([
              ["labservant.ghent", "environment.remove"],
              ["labservant.ghent", "environment.remove"],
            ]);
            expect(asked[0]?.nonce).not.toBe(asked[1]?.nonce);

            // Data-discarding artisan in the source needs its name, `labservant`; others don't.
            // Authorized calls reach the service, which fails on the unscripted `artisan list`.
            const reached = "LabServantCommandError: artisan list failed (127)";
            const wipe = {
              _tag: "artisan",
              target: "source",
              args: "php artisan migrate:fresh",
            } as const;
            expect(yield* refusalOf(labservant.act(wipe, WEB))).toBe("confirm-mismatch");
            expect(yield* refusalOf(labservant.act({ ...wipe, confirm: "labservant" }, WEB))).toBe(
              reached,
            );
            expect(
              yield* refusalOf(
                labservant.act(
                  { ...wipe, confirm: "labservant" },
                  { _tag: "client", fullAccess: true },
                ),
              ),
            ).toBe("approval-unavailable");
            const list = { _tag: "artisan", target: "source", args: "route:list" } as const;
            expect(
              yield* refusalOf(labservant.act(list, { _tag: "client", fullAccess: true })),
            ).toBe(reached);
            expect(
              yield* refusalOf(labservant.act(list, { _tag: "client", fullAccess: false })),
            ).toBe("approval-unavailable");
            expect(
              yield* refusalOf(
                labservant.act(
                  { _tag: "import", stateFile: "/x", dryRun: true },
                  { _tag: "agent", threadId: "t" },
                ),
              ),
            ).toBe("approval-unavailable");
          }),
        {
          state: (checkouts) =>
            ownedEnvironment(checkouts, "ghent", {}, { checkout: false }).pipe(
              Effect.map((env) => ({ version: 4, environments: [env], jobs: [] })),
            ),
        },
      ),
  );

  it.effect(
    "repairs only validated records, quarantines the rest, and repairs once per server",
    () => {
      const repaired: string[] = [];
      return withLabServant(
        ({ settings, enable, labservant }) =>
          Effect.gen(function* () {
            const ready = yield* enable();
            expect(repaired).toEqual(["labservant.ghent"]);
            const state = yield* (yield* LabServantStore.LabServantStore).read;
            const quarantined = state.environments.find((env) => env.name === "labservant.oslo");
            expect(quarantined?.quarantine?.reason).toBe("redirected-path");
            expect(
              state.environments.find((env) => env.name === "labservant.ghent")?.quarantine,
            ).toBeUndefined();
            const recoveries = ready.enabled
              ? ready.environments.map((env) => [env.name, env.recovery?.action ?? null])
              : [];
            // A record quarantined earlier (as import does) is skipped and shown, whatever its reason.
            expect(recoveries).toEqual([
              ["labservant.ghent", null],
              ["labservant.oslo", "inspect"],
              ["labservant.kyoto", "inspect"],
            ]);

            yield* settings.set({ enabled: false });
            yield* enable();
            expect(repaired).toEqual(["labservant.ghent"]);
            expect((yield* labservant.snapshot).enabled).toBe(true);
          }),
        {
          state: (checkouts) =>
            Effect.all([
              ownedEnvironment(checkouts, "ghent", {
                pendingDatabase: databaseName("labservant.ghent", "id-ghent", "_s1"),
              }),
              ownedEnvironment(
                checkouts,
                "oslo",
                { pendingDatabase: databaseName("labservant.oslo", "id-oslo", "_s1") },
                { checkout: false },
              ),
              ownedEnvironment(checkouts, "kyoto", {
                pendingDatabase: databaseName("labservant.kyoto", "id-kyoto", "_s1"),
                quarantine: { reason: "marker-missing-on-import", at: "2026-11-01T00:00:00.000Z" },
              }),
            ]).pipe(Effect.map((environments) => ({ version: 4, environments, jobs: [] }))),
          layer: () => ({
            environments: Layer.mock(LabServantEnvironments.LabServantEnvironments)({
              repairPendingDatabase: (env) => Effect.sync(() => void repaired.push(env.name)),
              recovery: () => Effect.undefined,
            }),
          }),
        },
      );
    },
  );

  it.effect("stays off while LS Manager's lock names a live LS Manager", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const lockDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ls-manager-" });
      yield* fileSystem.writeFileString(path.join(lockDir, "manager.lock"), String(process.ppid));
      yield* withLabServant(
        ({ enable, labservant }) =>
          Effect.gen(function* () {
            const blocked = yield* enable();
            expect(blocked.enabled && blocked.configured).toEqual({
              ok: false,
              problem: new LabServantRefusal({ reason: "ls-manager-running" }).message,
            });
            expect(yield* refusalOf(labservant.act({ _tag: "source.update" }, WEB))).toBe(
              "not-configured",
            );
          }),
        {
          layer: () => ({
            lsManagerDataDirs: [lockDir],
            exec: LabServantExec.makeFake({
              run: { ps: () => Effect.succeed("bun ls-manager/server/index.ts") },
            }).layer,
          }),
        },
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("waits for running jobs before switching folders, refusing actions meanwhile", () =>
    withLabServant(({ checkouts, settings, enable, updates, labservant }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* enable();
        const jobs = yield* LabServantJobs.LabServantJobs;
        const release = yield* Deferred.make<void>();
        yield* jobs.enqueue("source", { kind: "x", title: "long" }, () => Deferred.await(release));
        const otherRoot = path.join(checkouts.base, "other");
        yield* fileSystem.makeDirectory(otherRoot);
        yield* settings.set({ environmentsRoot: otherRoot });
        const switching = yield* nextSnapshot(updates);
        expect(switching.enabled && switching.configured.ok).toBe(false);
        expect(yield* refusalOf(labservant.act({ _tag: "source.update" }, WEB))).toBe(
          "paths-changing",
        );
        yield* Deferred.succeed(release, undefined);
        const switched = yield* nextSnapshot(updates);
        expect(switched.enabled && switched.configured).toEqual({ ok: true });
      }),
    ),
  );

  it.effect(
    "turning off refuses new work at once and lets accepted jobs finish with their folders, also across off and on",
    () =>
      withLabServant(({ checkouts, settings, enable, updates, labservant }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* enable();
          const jobs = yield* LabServantJobs.LabServantJobs;
          const core = yield* LabServantCore.LabServantCore;
          const release = yield* Deferred.make<void>();
          const sawSource = yield* Deferred.make<string>();
          const job = yield* jobs.enqueue("source", { kind: "x", title: "long" }, () =>
            Deferred.await(release).pipe(
              Effect.andThen(core.context),
              Effect.flatMap((context) => Deferred.succeed(sawSource, context.root)),
              Effect.asVoid,
            ),
          );
          yield* settings.set({ enabled: false });
          const off = yield* nextSnapshot(updates);
          expect(off.enabled).toBe(false);
          expect(yield* refusalOf(labservant.act({ _tag: "source.update" }, WEB))).toBe("disabled");
          // On again with other folders while the job still runs: it keeps the old ones.
          const otherRoot = path.join(checkouts.base, "other");
          yield* fileSystem.makeDirectory(otherRoot);
          yield* settings.set({ enabled: true, environmentsRoot: otherRoot });
          yield* Deferred.succeed(release, undefined);
          expect(yield* Deferred.await(sawSource)).toBe(checkouts.root);
          expect((yield* jobs.wait(job.id, "1 minute")).status).toBe("done");
          const back = yield* nextSnapshot(updates);
          expect(back.enabled && back.configured).toEqual({ ok: true });
        }),
      ),
  );

  it.effect("finishes an imported record's unfinished return to master after the import", () => {
    const recovered: string[] = [];
    return withLabServant(
      ({ checkouts, enable, labservant }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* enable();
          const stateFile = path.join(checkouts.base, "ls-manager-state.json");
          const ghent = yield* ownedEnvironment(checkouts, "ghent", {
            pendingReturn: { commit: "abc1234", rebuildTests: false },
          });
          yield* fileSystem.writeFileString(
            stateFile,
            JSON.stringify({ version: 4, environments: [ghent], jobs: [] }),
          );
          const result = yield* labservant.act({ _tag: "import", stateFile, dryRun: false }, WEB);
          expect(result._tag === "import" && result.report.imported).toBe(true);
          expect(recovered).toEqual(["id-ghent"]);
        }),
      {
        layer: () => ({
          commitTests: Layer.mock(LabServantCommitTests.LabServantCommitTests)({
            recover: (env) =>
              Effect.sync(() => {
                recovered.push(env.id);
                return { ...finishedJob(0, env.id), kind: "back-to-master" };
              }).pipe(Effect.map(LabServantJobs.toJobSummary)),
          }),
        }),
      },
    );
  });

  it.effect(
    "a folder change that interrupts turning off still finishes stopping the old folders' stacks",
    () => {
      const events: string[] = [];
      let blockFirstClose: Deferred.Deferred<void> | undefined;
      let closeEntered: Deferred.Deferred<void> | undefined;
      return withLabServant(
        ({ checkouts, settings, enable, updates }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            yield* enable();
            const otherRoot = path.join(checkouts.base, "other");
            yield* fileSystem.makeDirectory(otherRoot);
            blockFirstClose = yield* Deferred.make<void>();
            const entered = yield* Deferred.make<void>();
            closeEntered = entered;
            // Turning off stalls in its stack sweep, as a slow stack shutdown would.
            yield* settings.set({ enabled: false });
            yield* Deferred.await(entered);
            yield* settings.set({ enabled: true, environmentsRoot: otherRoot });
            const back = yield* nextEnabledSnapshot(updates);
            expect(back.enabled && back.configured).toEqual({ ok: true });
            expect(events).toEqual(["open", "close", "close", "open"]);
          }),
        {
          layer: () => ({
            devStacks: Layer.mock(LabServantDevStacks.LabServantDevStacks)({
              close: Effect.suspend(() => {
                events.push("close");
                const block = blockFirstClose;
                const entered = closeEntered;
                blockFirstClose = undefined;
                closeEntered = undefined;
                return block === undefined
                  ? Effect.void
                  : Deferred.succeed(entered!, undefined).pipe(
                      Effect.andThen(Deferred.await(block)),
                    );
              }),
              open: Effect.sync(() => {
                events.push("open");
              }),
              running: () => Effect.succeed(false),
              external: Effect.succeed({}),
            }),
          }),
        },
      );
    },
  );

  it.effect("sends jobs leaving the window and importNeeded as deltas", () =>
    withLabServant(
      ({ updates, enable }) =>
        Effect.gen(function* () {
          const ready = yield* enable();
          expect(ready.enabled && [ready.importNeeded, ready.jobs.length]).toEqual([true, 50]);
          const store = yield* LabServantStore.LabServantStore;
          const jobs = yield* LabServantJobs.LabServantJobs;

          yield* store.update({ environments: ["id-new"] }, (state) => {
            state.environments.push({
              id: "id-new",
              name: "labservant.new",
              path: "/x/labservant.new",
              client: "ACME",
              database: "lsm_new",
              testDatabase: "lsm_new_test",
              ownedDatabases: [],
              status: "creating",
              createdAt: "2026-11-01T00:00:00.000Z",
              linked: false,
              sourceDatabase: "labservant_acme",
            });
          });
          const created = yield* nextChanges(updates);
          expect(created.importNeeded).toBe(false);
          expect(created.environments?.map((env) => env.id)).toEqual(["id-new"]);

          const job = yield* jobs.enqueue(
            "source",
            { kind: "x", title: "newest" },
            () => Effect.void,
          );
          yield* jobs.wait(job.id, "1 minute");
          const batch = yield* nextChanges(updates);
          expect(batch.removedJobIds).toEqual(["job-000"]);
          expect(batch.jobs?.map((summary) => [summary.id, summary.status])).toEqual([
            [job.id, "done"],
          ]);
          expect(batch.importNeeded).toBeUndefined();
        }),
      {
        state: () =>
          Effect.succeed({
            version: 4,
            environments: [],
            jobs: Array.from({ length: 50 }, (_, index) => finishedJob(index)),
          }),
      },
    ),
  );

  // The worst case: every environment checked with 20 unknown migrations, every listed job failed.
  it.effect(
    "keeps a snapshot of 20 environments and 50 jobs under 64 KB and one change under 8 KB",
    () =>
      withLabServant(
        ({ enable, labservant }) =>
          Effect.gen(function* () {
            yield* enable();
            const observations = yield* LabServantObservations.LabServantObservations;
            const state = yield* (yield* LabServantStore.LabServantStore).read;
            for (const env of state.environments)
              yield* observations.set(env.id, {
                git: {
                  branch: "feature/1234-a-fairly-long-branch-name",
                  head: "0123456789abcdef0123456789abcdef01234567",
                  changedFiles: 12,
                  ahead: 3,
                  behind: 40,
                  upstream: { ahead: 1, behind: 0 },
                },
                health: {
                  checkedAt: "2026-11-01T00:00:00.000Z",
                  pendingMigrations: 2,
                  unknownMigrations: 20,
                  unknownNames: Array.from(
                    { length: 20 },
                    (_, index) => `2026_10_${index}_000000_create_a_table_with_a_long_name`,
                  ),
                  errorsLastHour: 4,
                  vite: "https://labservant.city.test:5173",
                  envMissing: 3,
                  anonymized: true,
                  telescope: false,
                  debugbar: true,
                  databaseBytes: 123_456_789,
                  testDatabaseBytes: 12_345_678,
                  problems: ["2 migrations are pending", "3 keys are missing from .env"],
                },
                dev: { status: "running", externalProcesses: 1 },
              });
            const snapshot = yield* labservant.snapshot;
            const size = (update: LabServantUpdate) => JSON.stringify(encodeUpdate(update)).length;
            expect(
              snapshot.enabled && [snapshot.environments.length, snapshot.jobs.length],
            ).toEqual([20, 50]);
            expect(size({ _tag: "snapshot", snapshot })).toBeLessThanOrEqual(64 * 1024);
            if (!snapshot.enabled) return;
            expect(snapshot.environments[0]?.health?.unknownNames).toHaveLength(5);
            expect(snapshot.jobs[0]?.error?.length).toBeLessThanOrEqual(300);
            expect(
              size({
                _tag: "changes",
                environments: [snapshot.environments[0]!],
                jobs: [snapshot.jobs[0]!],
              }),
            ).toBeLessThanOrEqual(8 * 1024);
          }),
        {
          state: (checkouts) =>
            Effect.forEach(
              Array.from({ length: 20 }, (_, index) => `city${index}`),
              (city) =>
                ownedEnvironment(checkouts, city, {
                  notes: "n".repeat(120),
                  pendingReturn: {
                    commit: "0123456789abcdef0123456789abcdef01234567",
                    rebuildTests: true,
                  },
                }),
            ).pipe(
              Effect.map((environments) => ({
                version: 4,
                environments,
                jobs: Array.from({ length: 60 }, (_, index) => ({
                  ...finishedJob(index, environments[index % 20]!.id),
                  status: "failed" as const,
                  error: "e".repeat(6000),
                })),
              })),
            ),
        },
      ),
  );
});
