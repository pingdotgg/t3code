import type {
  LabServantEnabledSnapshot,
  LabServantEnvironment,
  LabServantJobSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyLabServantUpdate, labservantTargetFor } from "./labservantState.logic";

const environment = (id: string, path: string): LabServantEnvironment => ({
  id,
  name: `labservant.${id}`,
  path,
  client: "ACME",
  status: "ready",
  createdAt: "2026-11-01T00:00:00.000Z",
  linked: true,
  siteUrl: null,
  database: `lsm_${id}`,
  testDatabase: `lsm_${id}_test`,
  otherOwnedDatabases: [],
  cloneProfile: "development",
  pinned: false,
  notes: "",
});

const job = (
  id: string,
  status: LabServantJobSummary["status"] = "done",
): LabServantJobSummary => ({
  id,
  target: "source",
  kind: "test",
  title: id,
  status,
  createdAt: "2026-11-01T00:00:00.000Z",
  stepCount: 1,
  cancellable: false,
  interruptible: true,
});

const snapshot: LabServantEnabledSnapshot = {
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
  source: { path: "/code/labservant", ready: true },
  environments: [
    environment("ghent", "/code/labservant.ghent"),
    environment("oslo", "/code/labservant.oslo"),
  ],
  jobs: [job("j1"), job("j2", "running")],
  tasks: [],
};

describe("applyLabServantUpdate", () => {
  it("replaces changed records in place, appends new ones and drops removed ones", () => {
    const next = applyLabServantUpdate(snapshot, {
      _tag: "changes",
      environments: [
        { ...environment("oslo", "/code/labservant.oslo"), status: "failed" },
        environment("kyoto", "/k"),
      ],
      removedEnvironmentIds: ["ghent"],
      jobs: [job("j2"), job("j3", "running")],
      removedJobIds: ["j1"],
      importNeeded: true,
    });
    expect(next?.enabled && next.environments.map((env) => [env.id, env.status])).toEqual([
      ["oslo", "failed"],
      ["kyoto", "ready"],
    ]);
    expect(next?.enabled && next.jobs.map((summary) => [summary.id, summary.status])).toEqual([
      ["j2", "done"],
      ["j3", "running"],
    ]);
    expect(next?.enabled && next.importNeeded).toBe(true);
  });

  it("takes a snapshot whole and ignores deltas while LabServant is off", () => {
    expect(
      applyLabServantUpdate(snapshot, { _tag: "snapshot", snapshot: { enabled: false } }),
    ).toEqual({ enabled: false });
    expect(
      applyLabServantUpdate({ enabled: false }, { _tag: "changes", importNeeded: true }),
    ).toEqual({ enabled: false });
    expect(
      applyLabServantUpdate(undefined, { _tag: "changes", importNeeded: true }),
    ).toBeUndefined();
    expect(applyLabServantUpdate(snapshot, { _tag: "jobFinished", job: job("j2") })).toBe(snapshot);
  });
});

describe("labservantTargetFor", () => {
  it("matches the source checkout or an environment by folder, ignoring a trailing slash", () => {
    expect(labservantTargetFor(snapshot, "/code/labservant/")).toBe("source");
    expect(labservantTargetFor(snapshot, "/code/labservant.oslo")).toBe("oslo");
    expect(labservantTargetFor(snapshot, "/code/elsewhere")).toBeNull();
    expect(labservantTargetFor({ enabled: false }, "/code/labservant")).toBeNull();
  });
});
