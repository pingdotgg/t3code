import { describe, expect, it } from "vite-plus/test";

import {
  isFirstRunWorkspaceProvenanceAuthoritative,
  isFreshFirstRunWorkspace,
  resolveFirstRunDecision,
  transitionFirstRunGateState,
} from "./firstRun.logic";

const freshWorkspace = {
  enabled: true,
  hydrated: true,
  completed: false,
  bootstrapped: true,
  authoritative: true,
  workspaceAuthoritative: true,
  workspaceProvenanceAuthoritative: true,
  catalogReady: true,
  serverConfigAvailable: true,
  workspaceFresh: true,
  projectCount: 1,
  threadCount: 1,
} as const;

describe("resolveFirstRunDecision", () => {
  it("opens the wizard for an authoritative fresh workspace", () => {
    expect(resolveFirstRunDecision(freshWorkspace)).toEqual({
      decision: "wizard",
      persistCompletion: false,
    });
  });

  it("backfills completion once existing projects are confirmed by the server", () => {
    expect(
      resolveFirstRunDecision({
        ...freshWorkspace,
        projectCount: 3,
        workspaceFresh: false,
      }),
    ).toEqual({
      decision: "app",
      persistCompletion: true,
    });
  });

  it("waits when the initial welcome is pending and opens the wizard after completion", () => {
    const pendingProvenance = isFirstRunWorkspaceProvenanceAuthoritative({
      welcomeReceived: true,
      bootstrapStatus: "pending",
    });
    expect(
      resolveFirstRunDecision({
        ...freshWorkspace,
        workspaceProvenanceAuthoritative: pendingProvenance,
      }),
    ).toEqual({ decision: "pending", persistCompletion: false });

    const completedProvenance = isFirstRunWorkspaceProvenanceAuthoritative({
      welcomeReceived: true,
      bootstrapStatus: "complete",
    });
    expect(
      resolveFirstRunDecision({
        ...freshWorkspace,
        workspaceProvenanceAuthoritative: completedProvenance,
      }),
    ).toEqual({ decision: "wizard", persistCompletion: false });
  });

  it("does not wait for server data after onboarding is already complete", () => {
    expect(
      resolveFirstRunDecision({
        ...freshWorkspace,
        authoritative: false,
        bootstrapped: false,
        completed: true,
        serverConfigAvailable: false,
      }),
    ).toEqual({
      decision: "app",
      persistCompletion: false,
    });
  });
});

describe("transitionFirstRunGateState", () => {
  it.each([{ previous: "app", workspaceFresh: true, decision: "wizard" }] as const)(
    "updates $previous to $decision when authoritative workspace evidence changes",
    ({ previous, workspaceFresh, decision }) => {
      const evidence = resolveFirstRunDecision({ ...freshWorkspace, workspaceFresh });
      expect(
        transitionFirstRunGateState(
          { decision: previous, stalled: false },
          { type: "evidence", decision: evidence.decision },
        ),
      ).toEqual({ decision, stalled: false });
    },
  );

  // regression: #19680 unchanged gate evidence must not produce a new state
  it.each(["app"] as const)("preserves state identity for unchanged %s evidence", (decision) => {
    const state = { decision, stalled: false };
    expect(transitionFirstRunGateState(state, { type: "evidence", decision })).toBe(state);
  });
});

const primaryEnvironmentId = "primary-environment";
const bootstrapProject = {
  id: "bootstrap-project",
  environmentId: primaryEnvironmentId,
  workspaceRoot: "/projects/current",
};
const bootstrapThread = {
  id: "bootstrap-thread",
  projectId: bootstrapProject.id,
  environmentId: primaryEnvironmentId,
  latestRun: null,
  latestUserMessageAt: null,
  runtime: null,
};

describe("isFreshFirstRunWorkspace", () => {
  const startup = {
    primaryEnvironmentId,
    serverCwd: "/projects/current/",
    bootstrapProjectId: bootstrapProject.id,
    bootstrapThreadId: bootstrapThread.id,
    bootstrapProjectCreated: true,
    bootstrapThreadCreated: true,
    projects: [bootstrapProject],
    threads: [bootstrapThread],
  };

  it.each(["bootstrapProjectCreated", "bootstrapThreadCreated"] as const)(
    "uses welcome provenance when %s is false before projects and threads load",
    (flag) => {
      expect(
        isFreshFirstRunWorkspace({ ...startup, [flag]: false, projects: [], threads: [] }),
      ).toBe(false);
    },
  );

  it("accepts only the unused project and thread created from the server cwd", () => {
    expect(isFreshFirstRunWorkspace({ ...startup, projects: [], threads: [] })).toBe(true);
    expect(isFreshFirstRunWorkspace(startup)).toBe(true);
    expect(
      isFreshFirstRunWorkspace({
        ...startup,
        threads: [{ ...bootstrapThread, latestUserMessageAt: "2026-01-01T00:00:00Z" }],
      }),
    ).toBe(false);
  });

  it("rejects an existing unused cwd project and thread reused by startup", () => {
    expect(
      isFreshFirstRunWorkspace({
        ...startup,
        bootstrapProjectCreated: false,
        bootstrapThreadCreated: false,
      }),
    ).toBe(false);
  });
});
