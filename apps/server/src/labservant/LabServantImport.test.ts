import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type LabServantRefusal,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettingsModule from "../serverSettings.ts";
import { layerRuntime, makeCheckouts } from "./LabServant.testkit.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantImport from "./LabServantImport.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { databaseName } from "./lib/names.ts";

type Checkouts = Effect.Success<ReturnType<typeof makeCheckouts>>;

/** A synthetic LS Manager record for `labservant.<city>` under `root`. */
const record = (
  root: string,
  city: string,
  extra: Partial<LabServantStore.StoredEnvironment> = {},
): LabServantStore.StoredEnvironment => {
  const name = `labservant.${city}`;
  const id = `id-${city}`;
  const database = databaseName(name, id);
  return {
    id,
    name,
    path: `${root}/${name}`,
    client: "ACME",
    database,
    testDatabase: `${database}_test`,
    ownedDatabases: [database, `${database}_test`],
    status: "ready",
    createdAt: "2026-10-01T09:00:00.000Z",
    linked: true,
    sourceDatabase: "labservant_acme",
    ...extra,
  };
};

const finishedJob = (id: string, environmentId: string): LabServantStore.StoredJob => ({
  id,
  environmentId,
  kind: "routine",
  title: "Clear configuration",
  status: "done",
  createdAt: "2026-10-02T09:00:00.000Z",
  finishedAt: "2026-10-02T09:01:00.000Z",
  steps: [{ message: "Clear config", time: "2026-10-02T09:00:01.000Z", status: "done" }],
});

const runningJob = (
  id: string,
  environmentId: string,
  extra: Partial<LabServantStore.StoredJob> = {},
): LabServantStore.StoredJob => ({
  id,
  environmentId,
  kind: "test",
  title: "Run tests",
  status: "running",
  createdAt: "2026-10-03T09:00:00.000Z",
  steps: [{ message: "Run tests", time: "2026-10-03T09:00:01.000Z", status: "running" }],
  ...extra,
});

const LS_MANAGER_SETTINGS = {
  defaultClient: "ACME",
  cloneProfile: "full",
  phpVersion: "8.3",
  adminUser: "admin@example.invalid",
  startAfterCreate: true,
  editor: "zed",
  terminal: "ghostty",
  notifications: false,
};

/** Version 4 state with a verified checkout, one whose marker is gone and a removed one. */
const fixtureState = (root: string) => ({
  version: 4,
  settings: LS_MANAGER_SETTINGS,
  sourceReady: true,
  environments: [
    record(root, "ghent", {
      pinned: true,
      notes: "billing work",
      cloneProfile: "full",
      setup: { completed: ["clone", "database"], complete: true },
      pendingReturn: { commit: "abc1234", rebuildTests: true },
    }),
    record(root, "kyoto"),
    record(root, "oslo", { status: "removed" }),
  ],
  jobs: [finishedJob("job-done", "id-ghent"), runningJob("job-running", "id-ghent")],
});

interface Fixture {
  readonly checkouts: Checkouts;
  readonly projects: string;
  readonly older: string;
  readonly settingsPatches: Array<ServerSettingsPatch>;
  readonly fake: LabServantExec.FakeExec;
}

/**
 * Both LS Manager state locations (the current `LS Manager Projects` file and an older
 * `LS Manager` one), a checkout for ghent with its marker, and the import service.
 */
const withImport = <A, E>(
  use: (
    fixture: Fixture,
    services: {
      readonly imports: LabServantImport.LabServantImport["Service"];
      readonly store: LabServantStore.LabServantStore["Service"];
    },
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  options: {
    readonly projectsState?: (root: string) => unknown;
    readonly ps?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts();
    const support = path.join(checkouts.base, "Application Support");
    const projects = path.join(support, "LS Manager Projects", "state.json");
    const older = path.join(support, "LS Manager", "state.json");
    yield* fileSystem.makeDirectory(path.dirname(projects), { recursive: true });
    yield* fileSystem.makeDirectory(path.dirname(older), { recursive: true });
    yield* fileSystem.writeFileString(
      projects,
      JSON.stringify(
        options.projectsState?.(checkouts.root) ?? fixtureState(checkouts.root),
        null,
        2,
      ),
    );
    yield* fileSystem.writeFileString(
      older,
      JSON.stringify({ version: 4, environments: [record(checkouts.root, "haarlem")], jobs: [] }),
    );
    // Seconds since the epoch: 2026-11-20 and 2026-03-01.
    yield* fileSystem.utimes(projects, 1_795_132_800, 1_795_132_800);
    yield* fileSystem.utimes(older, 1_772_323_200, 1_772_323_200);
    const ghent = path.join(checkouts.root, "labservant.ghent");
    yield* fileSystem.makeDirectory(ghent);
    yield* fileSystem.writeFileString(
      path.join(ghent, ".ls-manager.json"),
      JSON.stringify({ id: "id-ghent" }),
    );
    yield* fileSystem.makeDirectory(path.join(checkouts.root, "labservant.kyoto"));

    const fake = LabServantExec.makeFake({
      run: { ps: () => Effect.succeed(options.ps ?? "") },
    });
    const settingsPatches: Array<ServerSettingsPatch> = [];
    const fixture: Fixture = { checkouts, projects, older, settingsPatches, fake };
    const settings = Layer.mock(ServerSettingsModule.ServerSettingsService)({
      updateSettings: (patch) =>
        Effect.sync(() => {
          settingsPatches.push(patch);
          return DEFAULT_SERVER_SETTINGS;
        }),
    });
    return yield* Effect.gen(function* () {
      yield* (yield* LabServantCore.LabServantCore).activate({
        enabled: true,
        sourcePath: checkouts.sourcePath,
        root: checkouts.root,
        prefs: DEFAULT_SERVER_SETTINGS.labservant,
      });
      const store = yield* LabServantStore.LabServantStore;
      yield* store.acquire;
      return yield* use(fixture, { imports: yield* LabServantImport.LabServantImport, store });
    }).pipe(
      Effect.provide(
        LabServantImport.layerWith({ stateFiles: [projects, older] }).pipe(
          Layer.provideMerge(settings),
          Layer.provideMerge(
            layerRuntime({
              home: checkouts.home,
              exec: fake.layer,
              lsManagerDataDirs: [path.dirname(projects), path.dirname(older)],
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const refusalOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => {
      assert(error._tag === "LabServantRefusal");
      return (error as unknown as LabServantRefusal).reason;
    }),
  );

describe("LabServantImport", () => {
  it.effect(
    "offers both LS Manager files and a typed one, defaulting to the newest version 4",
    () =>
      withImport(({ checkouts, projects, older }, { imports }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          // A newer file from before version 4 is offered but never the default.
          const legacy = path.join(checkouts.base, "legacy-state.json");
          yield* fileSystem.writeFileString(
            legacy,
            JSON.stringify({ version: 3, environments: [], jobs: [] }),
          );
          const missing = path.join(checkouts.base, "missing.json");
          const result = yield* imports.candidates([legacy, missing, "relative/state.json"]);
          expect(result.defaultPath).toBe(projects);
          expect(result.candidates.map((candidate) => candidate.path)).toEqual([
            projects,
            older,
            legacy,
          ]);
          expect(result.candidates[0]).toEqual({
            path: projects,
            version: 4,
            modifiedAt: "2026-11-20T00:00:00.000Z",
            environments: 2,
            inferredRoot: checkouts.root,
            inferredSource: checkouts.sourcePath,
            lockHeld: false,
          });
          expect(result.candidates[2]?.version).toBe(3);
        }),
      ),
  );

  it.effect("refuses while LS Manager's lock names a live LS Manager", () =>
    withImport(
      ({ projects }, { imports }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem.writeFileString(
            path.join(path.dirname(projects), "manager.lock"),
            String(process.ppid),
          );
          const result = yield* imports.candidates();
          expect(result.candidates.find((candidate) => candidate.path === projects)?.lockHeld).toBe(
            true,
          );
          expect(yield* refusalOf(imports.run({ stateFile: projects, dryRun: true }))).toBe(
            "ls-manager-running",
          );
          expect(yield* refusalOf(imports.run({ stateFile: projects, dryRun: false }))).toBe(
            "ls-manager-running",
          );
        }),
      { ps: "bun run server/index.ts\n" },
    ),
  );

  it.effect("a dry run lists records whose path isn't in the environments folder", () =>
    withImport(
      ({ projects, settingsPatches }, { imports, store }) =>
        Effect.gen(function* () {
          const report = yield* imports.run({ stateFile: projects, dryRun: true });
          expect(report.imported).toBe(false);
          expect(report.mismatches).toEqual([
            {
              name: "labservant.ghent",
              path: "/Volumes/Dev/code/ls-environment/labservant.ghent",
              expected: expect.stringMatching(/\/environments\/labservant\.ghent$/),
            },
          ]);
          expect(yield* refusalOf(imports.run({ stateFile: projects, dryRun: false }))).toBe(
            "redirected-path",
          );
          const state = yield* store.read;
          expect([state.environments.length, state.importedFrom, settingsPatches]).toEqual([
            0,
            undefined,
            [],
          ]);
        }),
      {
        projectsState: (root) => {
          const state = fixtureState(root);
          state.environments[0]!.path = "/Volumes/Dev/code/ls-environment/labservant.ghent";
          return state;
        },
      },
    ),
  );

  it.effect("adopts records verbatim, fails unverified ones and maps settings", () =>
    withImport(({ projects, settingsPatches, checkouts }, { imports, store }) =>
      Effect.gen(function* () {
        const dry = yield* imports.run({ stateFile: projects, dryRun: true });
        expect(dry).toMatchObject({
          imported: false,
          environments: 2,
          jobs: 2,
          mismatches: [],
          failedMarkers: ["labservant.kyoto"],
        });
        expect((yield* store.read).environments).toEqual([]);

        const report = yield* imports.run({ stateFile: projects, dryRun: false });
        expect(report).toMatchObject({
          stateFile: projects,
          version: 4,
          imported: true,
          failedMarkers: ["labservant.kyoto"],
          settings: [
            "defaultClient",
            "cloneProfile",
            "phpVersion",
            "adminUser",
            "startAfterCreate",
            "notifyOnJobEnd",
          ],
        });
        const original = fixtureState(checkouts.root);
        const state = yield* store.read;
        expect(state.environments[0]).toEqual(original.environments[0]);
        expect(state.environments[2]).toEqual(original.environments[2]);
        expect(state.environments[1]).toMatchObject({
          id: "id-kyoto",
          status: "failed",
          quarantine: { reason: "marker-mismatch (imported)" },
        });
        expect(state.jobs.map((job) => [job.id, job.status])).toEqual([
          ["job-done", "done"],
          ["job-running", "failed"],
        ]);
        expect(state.jobs[1]?.error).toBe(LabServantStore.INTERRUPTED_JOB_ERROR);
        expect(state.sourceReady).toBe(true);
        expect(state.importedFrom).toMatchObject({ path: projects, version: 4 });
        expect(settingsPatches).toEqual([
          {
            labservant: {
              defaultClient: "ACME",
              cloneProfile: "full",
              phpVersion: "8.3",
              adminUser: "admin@example.invalid",
              startAfterCreate: true,
              notifyOnJobEnd: false,
            },
          },
        ]);

        // On disk too, ready for the next start.
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const saved = JSON.parse(
          yield* fileSystem.readFileString(
            path.join(checkouts.stateDir, "labservant", "state.json"),
          ),
        ) as LabServantStore.LabServantState;
        expect(saved.importedFrom?.path).toBe(projects);
        expect(saved.environments.map((env) => env.id)).toEqual([
          "id-ghent",
          "id-kyoto",
          "id-oslo",
        ]);
      }),
    ),
  );

  it.effect("never writes the LS Manager file", () =>
    withImport(({ projects }, { imports }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const before = yield* fileSystem.readFile(projects);
        const statBefore = yield* fileSystem.stat(projects);
        yield* imports.run({ stateFile: projects, dryRun: true });
        yield* imports.run({ stateFile: projects, dryRun: false });
        expect(yield* fileSystem.readFile(projects)).toEqual(before);
        expect((yield* fileSystem.stat(projects)).mtime).toEqual(statBefore.mtime);
      }),
    ),
  );

  it.effect("a second import is refused", () =>
    withImport(({ projects, older, settingsPatches }, { imports, store }) =>
      Effect.gen(function* () {
        yield* imports.run({ stateFile: projects, dryRun: false });
        expect(yield* refusalOf(imports.run({ stateFile: older, dryRun: false }))).toBe(
          "already-imported",
        );
        expect(yield* refusalOf(imports.run({ stateFile: projects, dryRun: true }))).toBe(
          "already-imported",
        );
        expect(settingsPatches).toHaveLength(1);
        expect((yield* store.read).environments.map((env) => env.name)).toEqual([
          "labservant.ghent",
          "labservant.kyoto",
          "labservant.oslo",
        ]);
      }),
    ),
  );

  it.effect("a damaged record is refused, not half-imported", () =>
    withImport(
      ({ projects }, { imports, store }) =>
        Effect.gen(function* () {
          expect(
            (yield* imports.candidates()).candidates.map((candidate) => candidate.path),
          ).not.toContain(projects);
          expect(yield* refusalOf(imports.run({ stateFile: projects, dryRun: false }))).toBe(
            "state-unreadable",
          );
          expect((yield* store.read).environments).toEqual([]);
        }),
      {
        projectsState: (root) => {
          const state = fixtureState(root);
          delete (state.environments[1] as Partial<LabServantStore.StoredEnvironment>).id;
          return state;
        },
      },
    ),
  );

  it.effect("an interrupted source update is imported as not ready", () =>
    withImport(
      ({ projects }, { imports, store }) =>
        Effect.gen(function* () {
          yield* imports.run({ stateFile: projects, dryRun: false });
          const state = yield* store.read;
          expect(state.sourceReady).toBe(false);
          expect(state.jobs.find((job) => job.id === "job-source")?.status).toBe("failed");
        }),
      {
        projectsState: (root) => ({
          ...fixtureState(root),
          sourceReady: true,
          jobs: [
            runningJob("job-source", "source", {
              kind: "source-update",
              title: "Update source master",
            }),
          ],
        }),
      },
    ),
  );
});
