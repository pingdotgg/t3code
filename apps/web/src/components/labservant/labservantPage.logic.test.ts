import type {
  LabServantClient,
  LabServantEnabledSnapshot,
  LabServantEnvironment,
  LabServantJobSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  labservantCreateProblem,
  labservantNameConfirmed,
  labservantPaletteActions,
  labservantPaneTabs,
  normalizeLabServantCity,
  settleLabServantFollowUps,
  sortLabServantJobs,
} from "./labservantPage.logic";

const environment = (overrides: Partial<LabServantEnvironment> = {}): LabServantEnvironment => ({
  id: "env-1",
  name: "labservant.ghent",
  path: "/work/envs/labservant.ghent",
  client: "acme",
  status: "ready",
  createdAt: "2026-11-01T10:00:00.000Z",
  linked: true,
  siteUrl: "https://labservant.ghent.test",
  database: "lsm_labservant_ghent_0123456789",
  testDatabase: "lsm_labservant_ghent_0123456789_test",
  otherOwnedDatabases: [],
  cloneProfile: "development",
  pinned: false,
  notes: "",
  git: { branch: "master", head: "abc1234", changedFiles: 0, ahead: 0, behind: 0 },
  ...overrides,
});

const job = (overrides: Partial<LabServantJobSummary> = {}): LabServantJobSummary => ({
  id: "job-1",
  target: "env-1",
  kind: "migrate",
  title: "Run migrations",
  status: "done",
  createdAt: "2026-11-01T10:00:00.000Z",
  stepCount: 1,
  cancellable: false,
  interruptible: false,
  ...overrides,
});

const snapshot = (
  overrides: Partial<LabServantEnabledSnapshot> = {},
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
  source: { path: "/work/labservant", ready: true, siteUrl: "https://labservant.test" },
  environments: [environment()],
  jobs: [],
  tasks: [],
  ...overrides,
});

const client = (overrides: Partial<LabServantClient> = {}): LabServantClient => ({
  name: "acme",
  database: "acme",
  available: true,
  bytes: 2e9,
  telemetryBytes: 1e9,
  ...overrides,
});

describe("create dialog validation", () => {
  const input = {
    snapshot: snapshot(),
    city: "kyoto",
    database: client(),
    profile: "development" as const,
    freeBytes: 100e9,
  };

  it("accepts a free city with a local client and room on disk", () => {
    expect(labservantCreateProblem(input)).toBeNull();
  });

  it("says what blocks a create, setup first", () => {
    expect(
      labservantCreateProblem({ ...input, snapshot: snapshot({ configured: { ok: false } }) }),
    ).toBe("not-configured");
    expect(
      labservantCreateProblem({
        ...input,
        snapshot: snapshot({ source: { path: "/work/labservant", ready: false, siteUrl: null } }),
      }),
    ).toBe("source-not-ready");
    expect(labservantCreateProblem({ ...input, database: client({ available: false }) })).toBe(
      "no-client",
    );
    expect(labservantCreateProblem({ ...input, database: undefined })).toBe("no-client");
    expect(labservantCreateProblem({ ...input, city: "Kyoto" })).toBe("invalid-name");
    expect(labservantCreateProblem({ ...input, city: "kyoto--2" })).toBe("invalid-name");
    expect(labservantCreateProblem({ ...input, city: "2kyoto" })).toBe("invalid-name");
    expect(labservantCreateProblem({ ...input, city: "ghent" })).toBe("taken");
  });

  it("leaves Telescope out of a development copy when checking disk space", () => {
    // 2 GB client, 1 GB of it Telescope: development needs 1.3 + 4 GB, full needs 2.6 + 4 GB.
    expect(labservantCreateProblem({ ...input, freeBytes: 6e9 })).toBeNull();
    expect(labservantCreateProblem({ ...input, freeBytes: 6e9, profile: "full" })).toBe("disk");
    expect(labservantCreateProblem({ ...input, freeBytes: null, profile: "full" })).toBeNull();
  });

  it("normalizes what is typed for a city", () => {
    expect(normalizeLabServantCity("  Labservant.Kyoto ")).toBe("kyoto");
  });

  it("confirms only the exact name", () => {
    expect(labservantNameConfirmed("labservant.ghent", "labservant.ghent")).toBe(true);
    expect(labservantNameConfirmed(" labservant.ghent ", "labservant.ghent")).toBe(true);
    expect(labservantNameConfirmed("ghent", "labservant.ghent")).toBe(false);
    expect(labservantNameConfirmed("labservant.Ghent", "labservant.ghent")).toBe(false);
  });
});

describe("labservantPaneTabs", () => {
  it("offers every tab for a ready environment, settings alone while it isn't, and health/tasks/logs for the source", () => {
    expect(labservantPaneTabs(environment())).toEqual([
      "health",
      "git",
      "tasks",
      "logs",
      "settings",
    ]);
    expect(labservantPaneTabs(environment({ status: "creating" }))).toEqual(["settings"]);
    expect(labservantPaneTabs(environment({ status: "failed" }))).toEqual(["settings"]);
    expect(labservantPaneTabs(null)).toEqual(["health", "tasks", "logs"]);
  });
});

describe("sortLabServantJobs", () => {
  it("lists active jobs first, then the newest", () => {
    const sorted = sortLabServantJobs([
      job({ id: "old", createdAt: "2026-11-01T09:00:00.000Z" }),
      job({ id: "running", status: "running", createdAt: "2026-11-01T08:00:00.000Z" }),
      job({ id: "new", createdAt: "2026-11-01T11:00:00.000Z" }),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual(["running", "new", "old"]);
  });
});

describe("settleLabServantFollowUps", () => {
  it("settles follow-ups whose job ended, however it ended, and keeps the rest", () => {
    const pending = new Map([
      ["created", "add-project"],
      ["failed", "add-project"],
      ["running", "archive-project"],
      ["gone", "archive-project"],
    ]);
    const settled = settleLabServantFollowUps(pending, [
      job({ id: "created", status: "done" }),
      job({ id: "failed", status: "failed" }),
      job({ id: "running", status: "running" }),
    ]);
    expect(settled.map(({ jobId, followUp, job }) => [jobId, followUp, job.status])).toEqual([
      ["created", "add-project", "done"],
      ["failed", "add-project", "failed"],
    ]);
  });
});

describe("labservantPaletteActions", () => {
  const base = { reachable: true, canAct: true, snapshot: snapshot(), thread: null };

  it("offers nothing while no server has LabServant on", () => {
    expect(labservantPaletteActions({ ...base, reachable: false })).toEqual([]);
  });

  it("offers the page, a new environment and a source update", () => {
    expect(labservantPaletteActions(base)).toEqual(["open", "new", "update-source"]);
  });

  it("offers only the page without permission or setup", () => {
    expect(labservantPaletteActions({ ...base, canAct: false })).toEqual(["open"]);
    expect(
      labservantPaletteActions({ ...base, snapshot: snapshot({ configured: { ok: false } }) }),
    ).toEqual(["open"]);
  });

  it("holds new environments until the source is ready, and a second source update", () => {
    expect(
      labservantPaletteActions({
        ...base,
        snapshot: snapshot({
          source: { path: "/work/labservant", ready: false, siteUrl: null },
          jobs: [job({ target: "source", status: "running" })],
        }),
      }),
    ).toEqual(["open"]);
  });

  it("offers an environment thread its actions", () => {
    const thread = { target: "env-1", snapshot: snapshot(), canAct: true };
    expect(labservantPaletteActions({ ...base, thread })).toEqual([
      "open",
      "new",
      "update-source",
      "migrate",
      "open-site",
      "login-link",
    ]);
  });

  it("offers to open a ready site on the host when the Mac can run actions", () => {
    const mac = snapshot();
    const thread = {
      target: "env-1",
      snapshot: { ...mac, capabilities: { ...mac.capabilities, platform: "darwin", finder: true } },
      canAct: true,
    };
    expect(labservantPaletteActions({ ...base, thread })).toContain("open-site-on-host");
    const readOnly = labservantPaletteActions({ ...base, thread: { ...thread, canAct: false } });
    expect(readOnly).toContain("open-site");
    expect(readOnly).not.toContain("open-site-on-host");
  });

  it("offers Back to master off master or with a return pending, never during a job", () => {
    const offMaster = snapshot({
      environments: [
        environment({
          git: { branch: "feature", head: "a", changedFiles: 0, ahead: 0, behind: 0 },
        }),
      ],
    });
    const thread = { target: "env-1", snapshot: offMaster, canAct: true };
    expect(labservantPaletteActions({ ...base, thread })).toContain("back-to-master");
    const pending = snapshot({
      environments: [environment({ pendingReturn: { commit: "abc", rebuildTests: false } })],
    });
    expect(
      labservantPaletteActions({ ...base, thread: { ...thread, snapshot: pending } }),
    ).toContain("back-to-master");
    const busy = snapshot({
      environments: [
        environment({
          activeJobId: "job-1",
          git: { branch: "feature", head: "a", changedFiles: 0, ahead: 0, behind: 0 },
        }),
      ],
    });
    const actions = labservantPaletteActions({ ...base, thread: { ...thread, snapshot: busy } });
    expect(actions).not.toContain("back-to-master");
    expect(actions).not.toContain("migrate");
  });

  it("keeps Open site but drops commands for an environment that isn't ready", () => {
    const failed = snapshot({ environments: [environment({ status: "failed" })] });
    const thread = { target: "env-1", snapshot: failed, canAct: true };
    expect(labservantPaletteActions({ ...base, thread })).toEqual([
      "open",
      "new",
      "update-source",
      "open-site",
    ]);
  });

  it("offers the source checkout's thread migrate, open site and login link gated on readiness, siteUrl, idle and finder", () => {
    const mac = snapshot();
    const readyMac = {
      ...mac,
      capabilities: { ...mac.capabilities, platform: "darwin", finder: true },
    };
    const thread = { target: "source", snapshot: readyMac, canAct: true };
    expect(labservantPaletteActions({ ...base, thread })).toEqual([
      "open",
      "new",
      "update-source",
      "migrate",
      "open-site",
      "open-site-on-host",
      "login-link",
    ]);

    const readOnly = labservantPaletteActions({ ...base, thread: { ...thread, canAct: false } });
    expect(readOnly).toEqual(["open", "new", "update-source", "open-site"]);

    const busySource = {
      ...readyMac,
      jobs: [job({ target: "source", status: "running" })],
    };
    expect(
      labservantPaletteActions({ ...base, thread: { ...thread, snapshot: busySource } }),
    ).toEqual(["open", "new", "update-source", "open-site", "open-site-on-host", "login-link"]);

    const notReadySource = {
      ...readyMac,
      source: { path: "/work/labservant", ready: false, siteUrl: null },
    };
    expect(
      labservantPaletteActions({ ...base, thread: { ...thread, snapshot: notReadySource } }),
    ).toEqual(["open", "new", "update-source"]);
  });
});
