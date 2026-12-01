import type {
  LabServantEnabledSnapshot,
  LabServantEnvironment,
  LabServantJobSummary,
  LabServantLogEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterLabServantLogEntries,
  followLabServantLog,
  labservantActionIds,
  labservantActionState,
  labservantArtisanIsDestructive,
  labservantGitState,
  labservantHealthChecks,
  type LabServantMenuContext,
  labservantSections,
  labservantTargetView,
  labservantPlainOutput,
} from "./labservantEnvironment.logic";

const environment = (overrides: Partial<LabServantEnvironment> = {}): LabServantEnvironment => ({
  id: "env-ghent",
  name: "labservant.ghent",
  path: "/envs/ghent",
  client: "ACME",
  status: "ready",
  createdAt: "2026-11-01T00:00:00.000Z",
  linked: true,
  siteUrl: "https://ghent.test",
  database: "lsm_ghent",
  testDatabase: "lsm_ghent_test",
  otherOwnedDatabases: [],
  cloneProfile: "development",
  pinned: false,
  notes: "",
  git: { branch: "feature", head: "abc1234", changedFiles: 0, ahead: 2, behind: 3 },
  ...overrides,
});

const runningJob: LabServantJobSummary = {
  id: "job-1",
  target: "env-ghent",
  kind: "routine",
  title: "Run migrations",
  status: "running",
  createdAt: "2026-11-01T00:00:00.000Z",
  stepCount: 1,
  cancellable: false,
  interruptible: true,
};

const snapshot = (
  env: LabServantEnvironment,
  jobs: ReadonlyArray<LabServantJobSummary> = [],
): LabServantEnabledSnapshot => ({
  enabled: true,
  configured: { ok: true },
  capabilities: {
    platform: "linux",
    herd: false,
    tablePlus: false,
    finder: false,
    mysqlClient: true,
    clone: "reflink",
  },
  importNeeded: false,
  source: { path: "/src/labservant", ready: true },
  environments: [env],
  jobs,
  tasks: [],
});

const contextFor = (
  data: LabServantEnabledSnapshot,
  target: string,
  overrides: Partial<Omit<LabServantMenuContext, "view">> = {},
): LabServantMenuContext => ({
  view: labservantTargetView(data, target)!,
  capabilities: data.capabilities,
  canAct: true,
  canOpenEditor: true,
  ...overrides,
});

describe("labservantSections", () => {
  it.each([
    {
      name: "a ready environment in the panel",
      env: environment(),
      target: "env-ghent",
      surface: "panel",
      tab: undefined,
      sections: ["status", "health", "git", "logs"],
    },
    {
      name: "a ready environment's page tab",
      env: environment(),
      target: "env-ghent",
      surface: "page",
      tab: "settings",
      sections: ["status", "settings"],
    },
    {
      name: "the page's default tab",
      env: environment(),
      target: "env-ghent",
      surface: "page",
      tab: undefined,
      sections: ["status", "health"],
    },
    {
      name: "the source in the panel",
      env: environment(),
      target: "source",
      surface: "panel",
      tab: undefined,
      sections: ["status", "health", "logs"],
    },
    {
      name: "the source's missing Git tab",
      env: environment(),
      target: "source",
      surface: "page",
      tab: "git",
      sections: ["status"],
    },
    {
      name: "a failed environment in the panel",
      env: environment({ status: "failed" }),
      target: "env-ghent",
      surface: "panel",
      tab: undefined,
      sections: ["status"],
    },
    {
      name: "a failed environment's Health tab",
      env: environment({ status: "failed" }),
      target: "env-ghent",
      surface: "page",
      tab: "health",
      sections: ["status"],
    },
    {
      name: "a failed environment's Settings tab",
      env: environment({ status: "failed" }),
      target: "env-ghent",
      surface: "page",
      tab: "settings",
      sections: ["status", "settings"],
    },
  ] as const)("shows $name", ({ env, target, surface, tab, sections }) => {
    const view = labservantTargetView(snapshot(env), target)!;
    expect(labservantSections(view, surface, tab)).toEqual(sections);
  });

  it("finds the environment's active job and its newest finished one", () => {
    const failed = { ...runningJob, id: "job-0", status: "failed" as const };
    const view = labservantTargetView(snapshot(environment(), [failed, runningJob]), "env-ghent")!;
    expect(view.activeJob?.id).toBe("job-1");
    expect(view.lastJob?.id).toBe("job-0");
    expect(labservantTargetView(snapshot(environment()), "env-gone")).toBeNull();
  });
});

describe("labservant menus", () => {
  it("disables TablePlus and Finder on a machine without them and keeps the rest usable", () => {
    const context = contextFor(snapshot(environment()), "env-ghent");
    expect(labservantActionState("tablePlus", context)).toBe("unavailable");
    expect(labservantActionState("finder", context)).toBe("unavailable");
    expect(labservantActionState("migrate", context)).toBeNull();
    expect(
      labservantActionState("finder", {
        ...context,
        capabilities: { ...context.capabilities, finder: true },
      }),
    ).toBeNull();
  });

  it("gates every action on the permission but leaves opening things to the client", () => {
    const context = contextFor(snapshot(environment()), "env-ghent", { canAct: false });
    const states = Object.fromEntries(
      labservantActionIds(context.view, true).map((id) => [id, labservantActionState(id, context)]),
    );
    expect(states).toMatchObject({
      openSite: null,
      openEditor: null,
      openTerminal: null,
      loginLink: "permission",
      migrate: "permission",
      remove: "permission",
      tablePlus: "permission",
    });
    expect(labservantGitState("fetch", context.view, false)).toBe("permission");
  });

  it("blocks job-starting actions while the environment is busy, except stopping the dev stack", () => {
    const busy = contextFor(
      snapshot(environment({ dev: { status: "running", externalProcesses: 0 } }), [runningJob]),
      "env-ghent",
    );
    expect(labservantActionState("migrate", busy)).toBe("busy");
    expect(labservantActionState("remove", busy)).toBe("busy");
    expect(labservantActionState("devStart", busy)).toBe("devRunning");
    expect(labservantActionState("devStop", busy)).toBeNull();
    expect(labservantActionState("openSite", busy)).toBeNull();
    expect(labservantGitState("pull", busy.view, true)).toBe("busy");
  });

  it("lists source actions without environment-only items, and Open terminal only in a thread", () => {
    const source = labservantTargetView(snapshot(environment()), "source")!;
    expect(labservantActionIds(source, true)).not.toContain("remove");
    expect(labservantActionIds(source, true)).toContain("updateSource");
    expect(labservantActionIds(source, false)).not.toContain("openTerminal");
  });

  it.each([
    {
      name: "uncommitted changes",
      git: { changedFiles: 2 },
      pendingReturn: false,
      states: { fetch: null, merge: "dirty", switch: "dirty", master: "dirty" },
    },
    {
      name: "a branch behind master",
      git: {},
      pendingReturn: false,
      states: { fetch: null, merge: null, switch: null, master: null },
    },
    {
      name: "master itself",
      git: { branch: "master" },
      pendingReturn: false,
      states: { fetch: null, merge: "onMaster", switch: null, master: "onMaster" },
    },
    {
      name: "an unfinished return",
      git: { branch: "master" },
      pendingReturn: true,
      states: {
        fetch: "pendingReturn",
        merge: "pendingReturn",
        switch: "pendingReturn",
        master: null,
      },
    },
  ] as const)("enables Git items on $name", ({ git, pendingReturn, states }) => {
    const env = environment({
      git: { ...environment().git!, ...git },
      ...(pendingReturn ? { pendingReturn: { commit: "abc1234", rebuildTests: false } } : {}),
    });
    const view = labservantTargetView(snapshot(env), "env-ghent")!;
    expect({
      fetch: labservantGitState("fetch", view, true),
      merge: labservantGitState("merge-master", view, true),
      switch: labservantGitState("switch", view, true),
      master: labservantGitState("master", view, true),
    }).toEqual(states);
  });
});

describe("labservantHealthChecks", () => {
  it("offers each problem's fix and none for passing checks", () => {
    const env = environment({
      health: {
        checkedAt: "2026-11-01T00:00:00.000Z",
        pendingMigrations: 2,
        unknownMigrations: 1,
        unknownNames: ["2026_01_01_000000_other"],
        errorsLastHour: 0,
        vite: null,
        envMissing: 3,
        anonymized: true,
        telescope: false,
        debugbar: false,
        databaseBytes: 1024,
        testDatabaseBytes: 512,
        problems: ["Herd isn't available on this machine; the site wasn't linked"],
      },
    });
    const checks = labservantHealthChecks(labservantTargetView(snapshot(env), "env-ghent")!);
    expect(checks.map((check) => [check.id, check.fixes])).toEqual([
      ["migrations", ["migrate"]],
      ["unknownMigrations", ["changeClient"]],
      ["errors", []],
      ["dev", ["startDev"]],
      ["env", ["syncEnv"]],
      ["anonymized", []],
      ["problem:0", ["refresh"]],
    ]);
  });
});

describe("labservant logs", () => {
  const entry = (
    offset: number,
    level: string,
    message = `entry ${offset}`,
  ): LabServantLogEntry => ({
    time: "2026-11-01 10:00:00",
    level,
    channel: "local",
    message,
    details: offset === 1 ? "Stack trace: PaymentGateway" : "",
    offset,
  });
  const read = (entries: ReadonlyArray<LabServantLogEntry>, rotated: boolean) => ({
    _tag: "logs.read" as const,
    file: "storage/logs/laravel.log",
    size: 100,
    from: 0,
    entries,
    truncated: false,
    cursor: { file: "storage/logs/laravel.log", offset: 100, size: 100 },
    rotated,
  });

  it("filters by level and searches messages and details", () => {
    const entries = [entry(3, "DEBUG"), entry(2, "WARNING"), entry(1, "ERROR")];
    expect(filterLabServantLogEntries(entries, "warnings", "").map((e) => e.offset)).toEqual([
      2, 1,
    ]);
    expect(filterLabServantLogEntries(entries, "errors", "").map((e) => e.offset)).toEqual([1]);
    expect(
      filterLabServantLogEntries(entries, "all", "paymentgateway").map((e) => e.offset),
    ).toEqual([1]);
  });

  it("puts followed entries first and restarts from the tail after rotation", () => {
    const shown = [entry(2, "INFO"), entry(1, "INFO")];
    expect(
      followLabServantLog(shown, read([entry(3, "INFO")], false)).map((e) => e.offset),
    ).toEqual([3, 2, 1]);
    expect(followLabServantLog(shown, read([], false))).toBe(shown);
    expect(followLabServantLog(shown, read([entry(0, "INFO")], true)).map((e) => e.offset)).toEqual(
      [0],
    );
  });
});

describe("labservantArtisanIsDestructive", () => {
  it.each([
    ["migrate:fresh --seed", true],
    ["php artisan db:wipe", true],
    ["artisan --env=local labservant:users:anonymize", true],
    ["migrate", false],
    ["route:list --path=api", false],
  ] as const)("%s → %s", (line, destructive) => {
    expect(labservantArtisanIsDestructive(line)).toBe(destructive);
  });
});

describe("labservantPlainOutput", () => {
  it("drops color and title escapes from command output", () => {
    expect(
      labservantPlainOutput(
        "\u001b[2m$ php artisan dev\u001b[0m\n\u001b[32m  VITE ready\u001b[39m\u001b]0;title\u0007\n",
      ),
    ).toBe("$ php artisan dev\n  VITE ready\n");
  });
});
