import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import type { ReleaseJob } from "@t3tools/tasks-contracts/v1";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ThreadDeployStatus } from "../../../../apps/web/src/product/releaseActions.ts";
import { groupReadyDeployItems, summarizeDeployQueue } from "./SidebarDeployQueueSection.tsx";
import {
  DEFAULT_SIDEBAR_WIDGETS,
  isDefaultSidebarWidgets,
  parseSidebarWidgets,
  readSidebarWidgets,
  resetSidebarWidgets,
  SIDEBAR_WIDGET_IDS,
  SIDEBAR_WIDGETS_STORAGE_KEY,
  subscribeSidebarWidgets,
  toggleSidebarWidget,
  writeSidebarWidgets,
} from "./sidebarWidgets.ts";

function withMockBrowserWindow(
  run: (ctx: { readonly storage: Map<string, string>; readonly target: EventTarget }) => void,
): void {
  const storage = new Map<string, string>();
  const target = new EventTarget();
  const mockWindow = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };

  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  try {
    resetSidebarWidgets();
    run({ storage, target });
  } finally {
    if (previous) {
      Object.defineProperty(globalThis, "window", previous);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
}

describe("sidebarWidgets", () => {
  it("exposes focused v3 widgets with Schedules off and no right-side Recent widget", () => {
    withMockBrowserWindow(({ storage }) => {
      // Stale v2 prefs (including old recent:true or working:false) must not carry over.
      storage.set(
        "cue:right-sidebar-widgets:v2",
        JSON.stringify({ needsYou: false, working: false, recent: true, deployQueue: false }),
      );

      expect(SIDEBAR_WIDGETS_STORAGE_KEY).toBe("cue:right-sidebar-widgets:v3");
      expect(SIDEBAR_WIDGET_IDS).toEqual([
        "needsYou",
        "working",
        "readyToDeploy",
        "deploying",
        "schedules",
      ]);
      expect(DEFAULT_SIDEBAR_WIDGETS).toEqual({
        needsYou: true,
        working: true,
        readyToDeploy: true,
        deploying: true,
        schedules: false,
      });
      expect(readSidebarWidgets()).toEqual(DEFAULT_SIDEBAR_WIDGETS);
      expect(isDefaultSidebarWidgets(readSidebarWidgets())).toBe(true);
    });
  });

  it("parses partial, stale, and invalid JSON safely while dropping removed keys", () => {
    expect(parseSidebarWidgets(null)).toEqual(DEFAULT_SIDEBAR_WIDGETS);
    expect(parseSidebarWidgets("not-json")).toEqual(DEFAULT_SIDEBAR_WIDGETS);
    const parsed = parseSidebarWidgets(
      '{"schedules":true,"readyToDeploy":false,"recent":true,"deployQueue":false,"deploying":"bad"}',
    );
    expect(parsed).toEqual({
      needsYou: true,
      working: true,
      readyToDeploy: false,
      deploying: true,
      schedules: true,
    });
    expect("recent" in parsed).toBe(false);
    expect(isDefaultSidebarWidgets(parseSidebarWidgets('{"recent":true}'))).toBe(true);
  });

  it("toggles, persists, notifies subscribers, and resets cleanly", () => {
    withMockBrowserWindow(({ storage }) => {
      const listener = vi.fn();
      const unsubscribe = subscribeSidebarWidgets(listener);

      const enabledSchedules = toggleSidebarWidget("schedules");
      expect(enabledSchedules.schedules).toBe(true);
      expect(readSidebarWidgets().schedules).toBe(true);
      expect(storage.get(SIDEBAR_WIDGETS_STORAGE_KEY)).toBeDefined();
      expect(listener).toHaveBeenCalledTimes(1);

      const hiddenReady = toggleSidebarWidget("readyToDeploy");
      expect(hiddenReady.readyToDeploy).toBe(false);
      expect(isDefaultSidebarWidgets(hiddenReady)).toBe(false);
      expect(listener).toHaveBeenCalledTimes(2);

      const hiddenDeploying = toggleSidebarWidget("deploying");
      expect(hiddenDeploying.deploying).toBe(false);
      expect(listener).toHaveBeenCalledTimes(3);

      writeSidebarWidgets(DEFAULT_SIDEBAR_WIDGETS);
      expect(storage.has(SIDEBAR_WIDGETS_STORAGE_KEY)).toBe(false);
      expect(readSidebarWidgets()).toEqual(DEFAULT_SIDEBAR_WIDGETS);
      expect(listener).toHaveBeenCalledTimes(4);

      unsubscribe();
      toggleSidebarWidget("working");
      expect(listener).toHaveBeenCalledTimes(4);
    });
  });
});

function makeReleaseJob(overrides: Partial<ReleaseJob>): ReleaseJob {
  return {
    id: TrimmedNonEmptyString.make("rel-1"),
    kind: "deploy",
    status: "running",
    threadId: ThreadId.make("thread-1"),
    threadTitle: "Ship sidebar",
    projectId: ProjectId.make("proj-1"),
    projectTitle: TrimmedNonEmptyString.make("Cue"),
    branch: "feat/sidebar",
    headSha: null,
    step: TrimmedNonEmptyString.make("Building app…"),
    summary: null,
    error: null,
    prUrl: null,
    canRestart: false,
    startedAt: IsoDateTime.make("2026-12-03T00:00:00.000Z"),
    finishedAt: null,
    ...overrides,
  };
}

const ENV_ID = EnvironmentId.make("env-1");

const READY_DEPLOY_STATUS: ThreadDeployStatus = {
  projectId: "proj-1",
  projectTitle: "Cue",
  branch: "main",
  headSha: "sha-cue-1",
  undeployedCommits: 3,
  hasDeployScript: true,
  isSelfApp: true,
  autoDeploy: false,
  autoRestartApp: false,
  deploying: false,
};

describe("summarizeDeployQueue", () => {
  it("returns totalCount 0 when there are no jobs or undeployed commits", () => {
    const summary = summarizeDeployQueue({
      releases: [],
      readyCandidates: [],
      dismissedDeployKeys: new Set(),
    });
    expect(summary.totalCount).toBe(0);
    expect(summary.deployingCount).toBe(0);
    expect(summary.activeCount).toBe(0);
    expect(summary.readyItems).toEqual([]);
  });

  it("buckets running, queued, restart-ready, and failed jobs and suppresses matching ready items while active", () => {
    const running = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-run"),
      status: "running",
    });
    const queued = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-q"),
      status: "running",
      queuePosition: 1,
      projectId: ProjectId.make("proj-2"),
      projectTitle: TrimmedNonEmptyString.make("Docs"),
    });
    const restart = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-restart"),
      status: "succeeded",
      canRestart: true,
      summary: "Installed Cue.app",
    });
    const plainDone = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-done"),
      status: "succeeded",
      canRestart: false,
      summary: "Merged to main",
    });
    const failed = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-fail"),
      status: "failed",
      error: "codesign failed",
    });

    const summary = summarizeDeployQueue({
      releases: [running, queued, restart, plainDone, failed],
      readyCandidates: [
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-1"),
          status: READY_DEPLOY_STATUS,
          threadTitle: "Cue release",
          updatedAt: "2026-12-03T00:10:00.000Z",
        },
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-3"),
          status: {
            ...READY_DEPLOY_STATUS,
            projectId: "proj-3",
            projectTitle: "Parley",
            branch: "feat/inbox",
            headSha: "sha-parley-1",
            undeployedCommits: 2,
          },
          threadTitle: "Inbox polish",
          updatedAt: "2026-12-03T00:09:00.000Z",
          isWorktree: true,
        },
      ],
      dismissedDeployKeys: new Set(),
    });

    expect(summary.runningJobs.map((j) => j.id)).toEqual(["rel-run"]);
    expect(summary.queuedJobs.map((j) => j.id)).toEqual(["rel-q"]);
    expect(summary.restartJobs.map((j) => j.id)).toEqual(["rel-restart"]);
    expect(summary.failedJobs.map((j) => j.id)).toEqual(["rel-fail"]);
    expect(summary.readyItems).toHaveLength(1);
    expect(summary.readyItems[0]?.projectTitle).toBe("Parley");
    expect(summary.readyItems[0]?.canMergeBranch).toBe(true);
    expect(summary.activeCount).toBe(2);
    expect(summary.deployingCount).toBe(4);
    expect(summary.totalCount).toBe(5);
  });

  it("does not show a Restart button for apps that were already auto-restarted", () => {
    const autoRestarted = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-auto-restarted"),
      status: "succeeded",
      canRestart: false,
      step: TrimmedNonEmptyString.make("Deployed · restarted Halo"),
      summary: "Deployed and restarted Halo.",
    });
    const legacyAutoRestarted = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-legacy-restarted"),
      status: "succeeded",
      canRestart: undefined,
      step: TrimmedNonEmptyString.make("Deployed · restarted Halo"),
      summary: "Deployed and restarted Halo.",
    });
    const manualRestartNeeded = makeReleaseJob({
      id: TrimmedNonEmptyString.make("rel-manual-restart"),
      status: "succeeded",
      canRestart: undefined,
      step: TrimmedNonEmptyString.make("Deployed · restart Halo"),
      summary: "Deployed. Please restart Halo.",
    });

    const summary = summarizeDeployQueue({
      releases: [autoRestarted, legacyAutoRestarted, manualRestartNeeded],
      readyCandidates: [],
      dismissedDeployKeys: new Set(),
    });

    expect(summary.restartJobs.map((j) => j.id)).toEqual(["rel-manual-restart"]);
  });

  it("collects ready-to-deploy items across all projects, deduplicates matching SHAs, and honors dismissals", () => {
    const shown = summarizeDeployQueue({
      releases: [],
      readyCandidates: [
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-1"),
          status: READY_DEPLOY_STATUS,
          threadTitle: "Cue release A",
          updatedAt: "2026-12-03T00:10:00.000Z",
        },
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-1b"),
          status: READY_DEPLOY_STATUS,
          threadTitle: "Cue release duplicate",
          updatedAt: "2026-12-03T00:05:00.000Z",
        },
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-2"),
          status: {
            ...READY_DEPLOY_STATUS,
            projectId: "proj-2",
            projectTitle: "Shots",
            branch: "feat/recording",
            headSha: "sha-shots-1",
            undeployedCommits: 1,
          },
          threadTitle: "Recording polish",
          updatedAt: "2026-12-03T00:12:00.000Z",
          isWorktree: true,
        },
      ],
      dismissedDeployKeys: new Set(),
    });
    expect(shown.readyItems.map((i) => i.projectTitle)).toEqual(["Shots", "Cue"]);
    expect(shown.totalCount).toBe(2);

    const cueKey = shown.readyItems.find((i) => i.projectTitle === "Cue")?.key ?? "";
    const dismissed = summarizeDeployQueue({
      releases: [],
      readyCandidates: [
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-1"),
          status: READY_DEPLOY_STATUS,
          threadTitle: "Cue release A",
          updatedAt: "2026-12-03T00:10:00.000Z",
        },
      ],
      dismissedDeployKeys: new Set([cueKey]),
    });
    expect(dismissed.readyItems).toEqual([]);
    expect(dismissed.totalCount).toBe(0);
  });

  it("groups multiple ready branches of the same project together without changing project order", () => {
    const summary = summarizeDeployQueue({
      releases: [],
      readyCandidates: [
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-parley"),
          status: {
            ...READY_DEPLOY_STATUS,
            projectId: "proj-parley",
            projectTitle: "parley",
            branch: "luke/bots-rebuild",
            headSha: "sha-parley-1",
            undeployedCommits: 1,
          },
          threadTitle: "Email Display",
          updatedAt: "2026-12-03T00:15:00.000Z",
          isWorktree: true,
        },
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-cue-a"),
          status: {
            ...READY_DEPLOY_STATUS,
            projectId: "proj-cue",
            projectTitle: "cue",
            branch: "cue-public-release-readiness",
            headSha: "sha-cue-a",
            undeployedCommits: 1,
          },
          threadTitle: "Cue Public Release Readiness",
          updatedAt: "2026-12-03T00:14:00.000Z",
          isWorktree: true,
        },
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-shots"),
          status: {
            ...READY_DEPLOY_STATUS,
            projectId: "proj-shots",
            projectTitle: "shots",
            branch: "main",
            headSha: "sha-shots-1",
            undeployedCommits: 8,
          },
          threadTitle: "Cue Built-In Simulator Praise",
          updatedAt: "2026-12-03T00:13:00.000Z",
        },
        {
          environmentId: ENV_ID,
          threadId: ThreadId.make("thread-cue-b"),
          status: {
            ...READY_DEPLOY_STATUS,
            projectId: "proj-cue",
            projectTitle: "cue",
            branch: "cue-server-update-build-lock",
            headSha: "sha-cue-b",
            undeployedCommits: 3,
          },
          threadTitle: "Cue Server Update Build Conflict",
          updatedAt: "2026-12-03T00:12:00.000Z",
          isWorktree: true,
        },
      ],
      dismissedDeployKeys: new Set(),
    });

    const groups = groupReadyDeployItems(summary.readyItems);
    expect(groups.map((g) => g.projectTitle)).toEqual(["parley", "cue", "shots"]);
    expect(groups[1]?.items.map((i) => i.branch)).toEqual([
      "cue-public-release-readiness",
      "cue-server-update-build-lock",
    ]);
  });
});
