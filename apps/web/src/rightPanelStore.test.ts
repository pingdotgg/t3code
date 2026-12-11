<<<<<<< HEAD
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  RunId,
  SlackChannelId,
  type SlackConversationRef,
  SlackTs,
  ThreadId,
} from "@t3tools/contracts";
||||||| 163c174803
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
=======
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
>>>>>>> 48308f146c
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useClosedViewStore } from "./closedViewStore";
<<<<<<< HEAD
import { openSlackConversationInPanel, openSlackInboxInPanel } from "./components/slack/slackPanel";
import { linkedThreadTitle } from "./linkedThreadSurface";
import { reopenClosedView } from "./reopenClosedView";
||||||| 163c174803
import { linkedThreadTitle } from "./linkedThreadSurface";
import { reopenClosedView } from "./reopenClosedView";
=======
>>>>>>> 48308f146c
import {
  hostRightPanel,
  isPreviewFileSurface,
  migratePersistedRightPanelState,
  pullRequestSurface,
  pullRequestSurfaceId,
  withPullRequestUrlHost,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectThreadPanelOpen,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const refB = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-B"));

beforeEach(() => {
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    terminalObservationsByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
});

async function reloadRightPanelStore() {
  const { storage, name } = useRightPanelStore.persist.getOptions();
  const persisted = await storage!.getItem(name!);
  expect(persisted).not.toBeNull();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  await storage!.setItem(name!, persisted!);
  await useRightPanelStore.persist.rehydrate();
  expect(useRightPanelStore.persist.hasHydrated()).toBe(true);
}

describe("rightPanelStore", () => {
  it("opens a hosted side chat's panel actions in its parent's panel until unhosted", () => {
    const store = useRightPanelStore.getState();
    const unhost = hostRightPanel(refB, refA);
    store.openFile(refB, "src/app.ts");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "file:src/app.ts",
    );
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).surfaces,
    ).toEqual([]);
    unhost();
    store.openFile(refB, "src/app.ts");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)?.id).toBe(
      "file:src/app.ts",
    );
  });

  it("records single and bulk tab closes, newest first", () => {
    const store = useRightPanelStore.getState();
    const pr = pullRequestSurface({
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 42,
    });
    store.openFile(refA, "src/app.ts");
    store.open(refA, "device");
    store.openPullRequest(refA, pr);
    store.open(refA, "diff");
    store.closeSurface(refA, pr.id);
    store.closeSurfacesToRight(refA, "device");
    store.closeOtherSurfaces(refA, "file:src/app.ts");
    expect(
      useClosedViewStore
        .getState()
        .entries.map((entry) => (entry.kind === "panel-tab" ? entry.surface.id : null)),
    ).toEqual(["device", "diff", pr.id]);
  });

  it("gives each host/device its own tab and preserves renamed tabs", () => {
    const store = useRightPanelStore.getState();
    const android = {
      hostId: "nucbox",
      deviceId: "emulator-5580",
      name: "Pixel",
      platform: "android",
    } as const;
    const ios = { hostId: "macmini", deviceId: "ios-1", name: "iPhone", platform: "ios" } as const;
    store.open(refA, "device");
    store.openDevice(refA, android);
    store.open(refA, "device");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toHaveLength(2);
    store.openDevice(refA, ios);
    let state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual([
      "device:nucbox:emulator-5580",
      "device:macmini:ios-1",
    ]);
    store.renameDevice(refA, "device:nucbox:emulator-5580", "Android test");
    store.openDevice(refA, android);
    state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces).toHaveLength(2);
    expect(state.surfaces[0]).toMatchObject({ title: "Android test", target: android });
    expect(state.activeSurfaceId).toBe("device:nucbox:emulator-5580");
    store.closeSurface(refA, state.activeSurfaceId!);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toEqual([expect.objectContaining({ target: ios })]);
  });

  it.each(["one"])("keeps device tabs dismissed across reload after closing %s", (mode) => {
    const store = useRightPanelStore.getState();
    const target = {
      hostId: "nucbox",
      deviceId: "emulator-5580",
      name: "Pixel",
      platform: "android",
    } as const;
    store.open(refA, "files");
    store.openDevice(refA, target);
    if (mode === "one") store.closeSurface(refA, "device:nucbox:emulator-5580");
    if (mode === "all") store.closeAllSurfaces(refA);
    if (mode === "others") store.closeOtherSurfaces(refA, "files");
    if (mode === "right") store.closeSurfacesToRight(refA, "files");
    const persisted = JSON.parse(
      JSON.stringify({ byThreadKey: useRightPanelStore.getState().byThreadKey }),
    );
    useRightPanelStore.setState(migratePersistedRightPanelState(persisted));
    store.openDevice(refA, target, true);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.some(
        (surface) => surface.kind === "device",
      ),
    ).toBe(false);
    store.openDevice(refA, target);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.some(
        (surface) => surface.kind === "device",
      ),
    ).toBe(true);
  });

  const completedDiff = { kind: "diff", turnId: RunId.make("turn-1") } as const;
  const linkedPullRequest = pullRequestSurface({
    projectId: "project-a",
    repository: "pingdotgg/t3code",
    number: 42,
  });

  it.each([
    { order: "diff-first", surface: linkedPullRequest },
    { order: "pull-request-first", surface: linkedPullRequest },
  ])(
    "prioritizes $surface.kind over browser and diff with $order delivery",
    ({ order, surface }) => {
      const store = useRightPanelStore.getState();
      store.openBrowser(refA, "existing-browser");
      const revision = store.getUserActionRevision(refA);
      const requests = order === "diff-first" ? [completedDiff, surface] : [surface, completedDiff];
      for (const surface of requests) store.openProactive(refA, surface, revision);
      store.reconcileBrowserSurfaces(refA, ["existing-browser", "agent-browser"]);

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toEqual(surface);

      store.open(refA, "diff");
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
    },
  );

  it.each([
    { choice: "file", choose: () => useRightPanelStore.getState().openFile(refA, "src/app.ts") },
    { choice: "hide", choose: () => useRightPanelStore.getState().close(refA) },
  ])("keeps a later $choice choice when automatic requests arrive", ({ choose }) => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    const revision = store.getUserActionRevision(refA);
    choose();
    const chosen = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);

    expect(store.openProactive(refA, completedDiff, revision)).toBe(false);
    expect(store.openProactive(refA, linkedPullRequest, revision)).toBe(false);
    expect(
      store.openProactive(refA, { id: "pull-requests", kind: "pull-requests" }, revision),
    ).toBe(false);
    const { isOpen, activeSurfaceId, surfaces } = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      refA,
    );
    expect({ isOpen, activeSurfaceId, surfaces }).toEqual({
      isOpen: chosen.isOpen,
      activeSurfaceId: chosen.activeSurfaceId,
      surfaces: chosen.surfaces,
    });
  });

  it("offers each completed diff once across dismissal, panel changes, and reload", async () => {
    const store = useRightPanelStore.getState();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");

    store.close(refA);
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(false);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    store.open(refA, "files");
    store.openFile(refA, "src/app.ts");
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(false);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("file");

    store.closeAllSurfaces(refA);
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedDiff, store.getUserActionRevision(refA))).toBe(false);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    const otherEnvironment = scopeThreadRef("env-2" as EnvironmentId, refA.threadId);
    for (const ref of [refB, otherEnvironment]) {
      expect(store.openProactive(ref, completedDiff, store.getUserActionRevision(ref))).toBe(true);
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, ref)).toBe("diff");
    }

    const nextTurn = { ...completedDiff, turnId: RunId.make("turn-2") };
    expect(store.openProactive(refA, nextTurn, store.getUserActionRevision(refA))).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");

    const completedWhileOpen = { ...completedDiff, turnId: RunId.make("turn-3") };
    const existingDiff = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      refA,
    );
    expect(store.openProactive(refA, completedWhileOpen, store.getUserActionRevision(refA))).toBe(
      false,
    );
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual(
      existingDiff,
    );
    store.closeSurface(refA, "diff");
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedWhileOpen, store.getUserActionRevision(refA))).toBe(
      false,
    );
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    // A later storage migration must preserve the dismissal, just like an ordinary reload.
    const { storage, name, version } = useRightPanelStore.persist.getOptions();
    const persisted = await storage!.getItem(name!);
    await storage!.setItem(name!, { ...persisted!, version: version! - 1 });
    await reloadRightPanelStore();
    expect(store.openProactive(refA, completedWhileOpen, store.getUserActionRevision(refA))).toBe(
      false,
    );
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();

    expect(
      store.openProactive(
        refA,
        { ...completedDiff, turnId: RunId.make("turn-4") },
        store.getUserActionRevision(refA),
      ),
    ).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
    store.closeSurface(refA, "diff");
    store.open(refA, "diff");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
  });

  it("does not treat resource reconciliation as a manual choice", () => {
    const store = useRightPanelStore.getState();
    store.openFile(refA, "src/app.ts");
    const revision = store.getUserActionRevision(refA);
    store.reconcileBrowserSurfaces(refA, ["agent-browser"]);
    store.reconcileFileSurfaces(refA, false);

    expect(store.openProactive(refA, completedDiff, revision)).toBe(true);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
  });

  it("opens subagents proactively once per key, preserves dismissal across reload, and allows proactive diff after settle", async () => {
    const store = useRightPanelStore.getState();
    const activePanel = () =>
      selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA);
    const rev = () => store.getUserActionRevision(refA);
    const initialRevision = rev();

    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, initialRevision)).toBe(true);
    expect(activePanel()).toBe("subagents");
    expect(store.openProactive(refA, completedDiff, initialRevision)).toBe(true);
    expect(activePanel()).toBe("diff");
    store.open(refA, "subagents");
    expect(
      store.openProactive(refA, { kind: "diff", turnId: RunId.make("turn-2") }, initialRevision),
    ).toBe(false);
    expect(activePanel()).toBe("subagents");

    store.closeSurface(refA, "diff");
    store.closeSurface(refA, "subagents");
    await reloadRightPanelStore();
    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, rev())).toBe(false);
    expect(activePanel()).toBeNull();
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(true);
    expect(activePanel()).toBe("subagents");

    store.close(refA);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(false);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2,c3" }, rev())).toBe(true);
    expect(activePanel()).toBe("subagents");

    store.closeSurface(refA, "subagents");
    expect(store.openProactive(refA, { kind: "subagents", key: "c1,c2" }, rev())).toBe(false);
    expect(activePanel()).toBeNull();
  });

  it("closes an open thread details popover when opening a thread tab while the panel is open", () => {
    const store = useRightPanelStore.getState();
    const popoverOpen = () =>
      selectThreadPanelOpen(
        useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
        refA,
        "popover",
      );
    store.open(refA, "subagents");
    store.setThreadPanelOpen(refA, "popover", true);
    expect(popoverOpen()).toBe(true);
    store.openThread(refA, ThreadId.make("child-1"));
    expect(popoverOpen()).toBe(false);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "thread:child-1",
    );
  });

  it("keeps saved linked threads it can show and drops surfaces it cannot", () => {
    const linked = {
      id: "linked-thread:stale-id",
      kind: "linked-thread",
      viaEnvironmentId: "env-1",
      environmentId: "env-b",
      threadId: "there",
      label: "fs-17",
    };
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "linked-thread:stale-id",
          surfaces: [
            linked,
            { ...linked, id: "linked-thread:no-thread", threadId: undefined },
            { id: "hologram:1", kind: "hologram" },
            null,
            { id: "diff", kind: "diff" },
          ],
        },
      },
    });
    expect(selectThreadRightPanelState(migrated.byThreadKey, refA)).toEqual({
      isOpen: true,
      // The saved id no longer names a surface, so the first one left is shown.
      activeSurfaceId: "linked-thread:env-1:env-b:there",
      surfaces: [
        {
          id: "linked-thread:env-1:env-b:there",
          kind: "linked-thread",
          viaEnvironmentId: "env-1",
          environmentId: "env-b",
          threadId: "there",
          label: "fs-17",
          title: null,
        },
        { id: "diff", kind: "diff" },
      ],
    });
  });

  it("opens a side chat or subagent once per thread, and never the panel's own thread", () => {
    const store = useRightPanelStore.getState();
    const child = ThreadId.make("child");
    store.openThread(refA, child);
    store.open(refA, "diff");
    store.openThread(refA, child);
    store.openThread(refA, refA.threadId);
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(panel.surfaces.map((surface) => surface.id)).toEqual(["thread:child", "diff"]);
    expect(panel.activeSurfaceId).toBe("thread:child");
  });

  // regression: a Source PR in a GitHub checkout opened as a GitHub PR "not found"
  it("takes a host-less pull request's host from its URL", () => {
    const sourcePullRequest = {
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 49038,
      url: "https://source.tanstack.com/@pingdotgg/t3code/pull/49038",
    };
    const hosted = pullRequestSurface({ ...sourcePullRequest, host: "source.tanstack.com" });
    expect(withPullRequestUrlHost(sourcePullRequest)).toEqual({
      ...sourcePullRequest,
      host: "source.tanstack.com",
    });
    expect(withPullRequestUrlHost({ ...sourcePullRequest, host: "github.com" }).host).toBe(
      "github.com",
    );

    const hostless = { ...sourcePullRequest, id: pullRequestSurfaceId(sourcePullRequest) };
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: hostless.id,
          surfaces: [{ ...hostless, kind: "pull-request" }],
        },
      },
    });
    const panel = selectThreadRightPanelState(migrated.byThreadKey, refA);
    expect(panel.surfaces).toEqual([hosted]);
    expect(panel.activeSurfaceId).toBe(hosted.id);

    // Saved beside the hosted tab of the same PR, the two become one, keeping the active tab.
    const both = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: hostless.id,
          surfaces: [
            { ...hosted, detailTab: "summary" },
            { ...hostless, kind: "pull-request", detailTab: "code" },
          ],
        },
      },
    });
    const merged = selectThreadRightPanelState(both.byThreadKey, refA);
    expect(merged.surfaces).toEqual([{ ...hosted, detailTab: "code" }]);
    expect(merged.activeSurfaceId).toBe(hosted.id);
  });

  it("keeps side chat tabs saved before they became thread surfaces", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "side-chat:side",
          surfaces: [
            { id: "diff", kind: "diff" },
            { id: "side-chat:side", kind: "side-chat", threadId: "side" },
            { id: "side-chat:gone", kind: "side-chat" },
            { id: "thread:stale", kind: "thread", threadId: "sub" },
          ],
        },
      },
    });
    expect(selectThreadRightPanelState(migrated.byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "thread:side",
      surfaces: [
        { id: "diff", kind: "diff" },
        { id: "thread:side", kind: "thread", threadId: "side" },
        { id: "thread:sub", kind: "thread", threadId: "sub" },
      ],
    });
  });

<<<<<<< HEAD
  it("drops a surface kind this build does not know and falls back to the default layout", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "board:roadmap",
          surfaces: [
            { id: "diff", kind: "diff" },
            { id: "board:roadmap", kind: "board" },
          ],
        },
        "env-1:thread-B": {
          isOpen: true,
          activeSurfaceId: "board:roadmap",
          surfaces: [{ id: "board:roadmap", kind: "board" }],
        },
      },
    });
    expect(selectThreadRightPanelState(migrated.byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff", kind: "diff" }],
    });
    expect(migrated.byThreadKey["env-1:thread-B"]).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("drops the legacy singleton terminal surface during migration", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            activeSurfaceId: "terminal",
            surfaces: [
              { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
              { id: "terminal", kind: "terminal" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("upgrades saved single-session terminal surfaces to split-capable surfaces", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "terminal:term-1",
            surfaces: [{ id: "terminal:term-1", kind: "terminal", resourceId: "term-1" }],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "terminal:term-1",
          surfaces: [
            {
              id: "terminal:term-1",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1"],
              activeTerminalId: "term-1",
            },
          ],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("upgrades the legacy singleton pull request surface to a reference-keyed tab", () => {
    const id = pullRequestSurfaceId({
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 4909,
    });
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "pull-request",
            surfaces: [
              {
                id: "pull-request",
                kind: "pull-request",
                projectId: "project-a",
                repository: "pingdotgg/t3code",
                number: 4909,
              },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: id,
          surfaces: [
            {
              id,
              kind: "pull-request",
              projectId: "project-a",
              repository: "pingdotgg/t3code",
              number: 4909,
            },
          ],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("drops the pull-request list's shared panel so a restart opens the page fresh", () => {
    const id = pullRequestSurfaceId({
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 4909,
    });
    const panelState = {
      isOpen: true,
      activeSurfaceId: id,
      surfaces: [
        {
          id,
          kind: "pull-request" as const,
          projectId: "project-a",
          repository: "pingdotgg/t3code",
          number: 4909,
        },
      ],
    };
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:pull-requests-panel": panelState,
          "env-1:thread-A": panelState,
        },
      }),
    ).toEqual({
      byThreadKey: { "env-1:thread-A": panelState },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it.each([
    { kind: "plan", isOpen: true },
    { kind: "agents", isOpen: true },
    { kind: "agents", isOpen: false },
  ])("drops $kind with isOpen=$isOpen and falls back", ({ kind, isOpen }) => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen,
            activeSurfaceId: kind,
            surfaces: [{ id: kind, kind }],
          },
          "env-1:thread-B": {
            isOpen,
            activeSurfaceId: kind,
            surfaces: [
              { id: kind, kind },
              { id: "diff", kind: "diff" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [],
        },
        "env-1:thread-B": {
          isOpen,
          activeSurfaceId: "diff",
          surfaces: [{ id: "diff", kind: "diff" }],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("persists inline preference without restoring an open popover", () => {
    expect(
      migratePersistedRightPanelState({
        threadPanelVisibilityByThreadKey: {
          "env-1:thread-A": { inlineOpen: false, popoverOpen: true },
          "env-1:thread-B": { inlineOpen: true, popoverOpen: true },
        },
      }),
    ).toEqual({
      byThreadKey: {},
      threadPanelVisibilityByThreadKey: {
        "env-1:thread-A": { inlineOpen: false, popoverOpen: false },
      },
    });
  });

  it("closes the popover atomically when the real right panel opens", () => {
    useRightPanelStore.getState().setThreadPanelOpen(refA, "popover", true);
    useRightPanelStore.getState().open(refA, "diff");

    expect(
      selectThreadPanelVisibility(
        useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
        refA,
      ),
    ).toEqual({ inlineOpen: true, popoverOpen: false });
  });

  it("keeps an open popover visible by promoting it to inline when the real panel closes", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    store.setThreadPanelOpen(refA, "inline", false);
    store.setThreadPanelOpen(refA, "popover", true);
    store.close(refA);

    expect(
      selectThreadPanelVisibility(
        useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
        refA,
      ),
    ).toEqual({ inlineOpen: true, popoverOpen: true });
  });

  it("opens workspace-root links as the singleton files explorer", () => {
    const store = useRightPanelStore.getState();
    store.openFile(refA, "README.md");
    store.openFile(refA, ".");
    store.openFile(refA, ".");
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.activeSurfaceId).toBe("files");
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["file:README.md", "files"]);
    store.closeSurface(refA, "files");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).activeSurfaceId,
    ).toBe("file:README.md");
    store.openFile(refA, ".");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).activeSurfaceId,
    ).toBe("files");
  });

||||||| 163c174803
  it("drops the legacy singleton terminal surface during migration", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            activeSurfaceId: "terminal",
            surfaces: [
              { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
              { id: "terminal", kind: "terminal" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("upgrades saved single-session terminal surfaces to split-capable surfaces", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "terminal:term-1",
            surfaces: [{ id: "terminal:term-1", kind: "terminal", resourceId: "term-1" }],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "terminal:term-1",
          surfaces: [
            {
              id: "terminal:term-1",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1"],
              activeTerminalId: "term-1",
            },
          ],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("upgrades the legacy singleton pull request surface to a reference-keyed tab", () => {
    const id = pullRequestSurfaceId({
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 4909,
    });
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "pull-request",
            surfaces: [
              {
                id: "pull-request",
                kind: "pull-request",
                projectId: "project-a",
                repository: "pingdotgg/t3code",
                number: 4909,
              },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: id,
          surfaces: [
            {
              id,
              kind: "pull-request",
              projectId: "project-a",
              repository: "pingdotgg/t3code",
              number: 4909,
            },
          ],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("drops the pull-request list's shared panel so a restart opens the page fresh", () => {
    const id = pullRequestSurfaceId({
      projectId: "project-a",
      repository: "pingdotgg/t3code",
      number: 4909,
    });
    const panelState = {
      isOpen: true,
      activeSurfaceId: id,
      surfaces: [
        {
          id,
          kind: "pull-request" as const,
          projectId: "project-a",
          repository: "pingdotgg/t3code",
          number: 4909,
        },
      ],
    };
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:pull-requests-panel": panelState,
          "env-1:thread-A": panelState,
        },
      }),
    ).toEqual({
      byThreadKey: { "env-1:thread-A": panelState },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it.each([
    { kind: "plan", isOpen: true },
    { kind: "agents", isOpen: true },
    { kind: "agents", isOpen: false },
  ])("drops $kind with isOpen=$isOpen and falls back", ({ kind, isOpen }) => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen,
            activeSurfaceId: kind,
            surfaces: [{ id: kind, kind }],
          },
          "env-1:thread-B": {
            isOpen,
            activeSurfaceId: kind,
            surfaces: [
              { id: kind, kind },
              { id: "diff", kind: "diff" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [],
        },
        "env-1:thread-B": {
          isOpen,
          activeSurfaceId: "diff",
          surfaces: [{ id: "diff", kind: "diff" }],
        },
      },
      threadPanelVisibilityByThreadKey: {},
    });
  });

  it("persists inline preference without restoring an open popover", () => {
    expect(
      migratePersistedRightPanelState({
        threadPanelVisibilityByThreadKey: {
          "env-1:thread-A": { inlineOpen: false, popoverOpen: true },
          "env-1:thread-B": { inlineOpen: true, popoverOpen: true },
        },
      }),
    ).toEqual({
      byThreadKey: {},
      threadPanelVisibilityByThreadKey: {
        "env-1:thread-A": { inlineOpen: false, popoverOpen: false },
      },
    });
  });

  it("closes the popover atomically when the real right panel opens", () => {
    useRightPanelStore.getState().setThreadPanelOpen(refA, "popover", true);
    useRightPanelStore.getState().open(refA, "diff");

    expect(
      selectThreadPanelVisibility(
        useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
        refA,
      ),
    ).toEqual({ inlineOpen: true, popoverOpen: false });
  });

  it("keeps an open popover visible by promoting it to inline when the real panel closes", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    store.setThreadPanelOpen(refA, "inline", false);
    store.setThreadPanelOpen(refA, "popover", true);
    store.close(refA);

    expect(
      selectThreadPanelVisibility(
        useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
        refA,
      ),
    ).toEqual({ inlineOpen: true, popoverOpen: true });
  });

  it("opens workspace-root links as the singleton files explorer", () => {
    const store = useRightPanelStore.getState();
    store.openFile(refA, "README.md");
    store.openFile(refA, ".");
    store.openFile(refA, ".");
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.activeSurfaceId).toBe("files");
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["file:README.md", "files"]);
    store.closeSurface(refA, "files");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).activeSurfaceId,
    ).toBe("file:README.md");
    store.openFile(refA, ".");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).activeSurfaceId,
    ).toBe("files");
  });

=======
>>>>>>> 48308f146c
  it("walks a folder browser up and back down in one tab", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.openFile(refA, "README.md");
    store.openFile(refA, "apps/web/src");

    store.navigateFolder(refA, "file:apps/web/src", "apps", "apps/web/src");
    expect(state().activeSurfaceId).toBe("file:apps");
    expect(state().surfaces).toEqual([
      expect.objectContaining({ id: "file:README.md" }),
      expect.objectContaining({
        id: "file:apps",
        relativePath: "apps",
        folderTrail: "apps/web/src",
      }),
    ]);

    store.navigateFolder(refA, "file:apps", "", "apps/web/src");
    expect(state().surfaces.map((surface) => surface.id)).toEqual(["file:README.md", "files"]);
    expect(state().surfaces[1]).toEqual({
      id: "files",
      kind: "files",
      folderTrail: "apps/web/src",
    });

    store.navigateFolder(refA, "files", "apps/web/src", "apps/web/src");
    expect(state().activeSurfaceId).toBe("file:apps/web/src");
    expect(state().surfaces[1]).toEqual({
      id: "file:apps/web/src",
      kind: "file",
      relativePath: "apps/web/src",
      revealLine: null,
      revealRequestId: 1,
    });
  });

  it("replaces the standalone explorer with peer file surfaces", () => {
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "README.md");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:README.md",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: expect.any(Number),
        },
        {
          id: "file:README.md",
          kind: "file",
          relativePath: "README.md",
          revealLine: null,
          revealRequestId: expect.any(Number),
        },
      ],
    });
  });

  it("reuses a file preview while preserving files opened permanently", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.open(refA, "files");
    store.openFile(refA, "src/index.ts", undefined, "preview");
    store.openFile(refA, "README.md", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual(["file:README.md"]);

    store.openFile(refA, "README.md");
    store.openFile(refA, "src/app.ts", undefined, "preview");
    store.openFile(refA, "README.md", undefined, "preview");
    store.openFile(refA, "package.json", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:README.md",
      "file:package.json",
    ]);
    expect(state().activeSurfaceId).toBe("file:package.json");
    store.keepFile(refA, "package.json");
    expect(
      state().surfaces.find((surface) => surface.id === "file:package.json"),
    ).not.toHaveProperty("tabMode");
    store.openFile(refA, "src/other.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:README.md",
      "file:package.json",
      "file:src/other.ts",
    ]);
    expect(useClosedViewStore.getState().entries).toEqual([]);
  });

  it("keeps hosted and trailing-slash file previews consistently with openFile", () => {
    const store = useRightPanelStore.getState();
    const unhost = hostRightPanel(refB, refA);
    try {
      store.openFile(refB, "src/hosted.ts/", undefined, "preview");
      const preview = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(preview).toBeDefined();
      expect(isPreviewFileSurface(preview!)).toBe(true);

      store.keepFile(refB, "src/hosted.ts/");
      const kept = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA);
      expect(kept).toBeDefined();
      expect(kept).not.toHaveProperty("tabMode");
      expect(isPreviewFileSurface(kept!)).toBe(false);
    } finally {
      unhost();
    }
  });

  it("validates persisted file tabMode values and caps preview tabs to one per thread", () => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "file:src/second.ts",
          surfaces: [
            {
              id: "attachment:att-1",
              kind: "file",
              relativePath: "README.md",
              revealLine: null,
              revealRequestId: 0,
              tabMode: "preview",
              attachment: {
                type: "file",
                id: "att-1",
                name: "README.md",
                mimeType: "text/markdown",
                sizeBytes: 12,
              },
            },
            {
              id: 123,
              kind: "file",
              relativePath: "src/malformed.ts",
              revealLine: null,
              revealRequestId: 0,
              tabMode: "preview",
            },
            {
              id: "file:src/kept.ts",
              kind: "file",
              relativePath: "src/kept.ts",
              revealLine: null,
              revealRequestId: 1,
              tabMode: "kept",
            },
            {
              id: "file:src/invalid.ts",
              kind: "file",
              relativePath: "src/invalid.ts",
              revealLine: null,
              revealRequestId: 2,
              tabMode: "bogus",
            },
            {
              id: "file:src/first.ts",
              kind: "file",
              relativePath: "src/first.ts",
              revealLine: null,
              revealRequestId: 3,
              tabMode: "preview",
            },
            {
              id: "file:src/second.ts",
              kind: "file",
              relativePath: "src/second.ts",
              revealLine: null,
              revealRequestId: 4,
              tabMode: "preview",
            },
          ],
        },
      },
    });
    const surfaces = migrated.byThreadKey["env-1:thread-A"]?.surfaces ?? [];
    expect(surfaces.filter(isPreviewFileSurface).map((surface) => surface.id)).toEqual([
      "file:src/second.ts",
    ]);
    for (const surface of surfaces) {
      if (surface.id === "file:src/second.ts") {
        expect(surface).toMatchObject({ tabMode: "preview" });
      } else {
        expect(surface).not.toHaveProperty("tabMode");
      }
    }
  });

  it("keeps a workspace file preview when an attachment shares its name", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.openAttachment(refA, {
      type: "file",
      id: "att-readme",
      name: "README.md",
      mimeType: "text/markdown",
      sizeBytes: 12,
    });
    store.openFile(refA, "README.md", undefined, "preview");
    store.keepFile(refA, "README.md");
    store.openFile(refA, "src/other.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "attachment:att-readme",
      "file:README.md",
      "file:src/other.ts",
    ]);
  });

  it("updates line reveal requests when reopening a file surface", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 42);
    const requestId = () => {
      const surface = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      if (surface?.kind !== "file") return expect.unreachable();
      return surface.revealRequestId;
    };
    const first = requestId();
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 87);
    expect(requestId()).toBeGreaterThan(first);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: 87,
          revealRequestId: expect.any(Number),
        },
      ],
    });

    useRightPanelStore.getState().openFile(refA, "src/index.ts");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: expect.any(Number),
        },
      ],
    });
  });

  it("tracks one surface per pull request", () => {
    const first = { projectId: "project-a", repository: "pingdotgg/t3code", number: 4909 };
    const second = { projectId: "project-a", repository: "pingdotgg/t3code", number: 4910 };
    useRightPanelStore.getState().openPullRequest(refA, first);
    useRightPanelStore.getState().openPullRequest(refA, second);
    const url = "https://gitlab.example.com/pingdotgg/t3code/-/merge_requests/4909";
    useRightPanelStore.getState().openPullRequest(refA, { ...first, url });
    useRightPanelStore.getState().openPullRequest(refA, first);

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual([
      pullRequestSurfaceId(first),
      pullRequestSurfaceId(second),
    ]);
    expect(state.activeSurfaceId).toBe(pullRequestSurfaceId(first));
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ url });
    expect(state.surfaces[1]).not.toHaveProperty("url");
    expect(state.surfaces[0]).not.toHaveProperty("revealUrl");
  });

  it("tracks split panes and the active pane within a terminal surface", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().splitTerminal(refA, "terminal:term-1", "term-2");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
    });

    useRightPanelStore.getState().activateTerminal(refA, "terminal:term-1", "term-1");
    useRightPanelStore.getState().closeTerminal(refA, "terminal:term-1", "term-1");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal:term-1",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-2"],
      activeTerminalId: "term-2",
    });
  });

  it("closing the final terminal pane removes its surface and closes the panel", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeTerminal(refA, "terminal:term-1", "term-1");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("closing the active surface activates a neighboring surface", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeSurface(refA, "terminal:term-1");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "browser:tab-a",
    );
  });

  it("hides the panel when browser reconciliation removes its last session tab", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(refA, "tab-a");
    store.reconcileBrowserSurfaces(refA, []);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });

    store.openBrowser(refA, "tab-b");
    store.open(refA, "diff");
    store.reconcileBrowserSurfaces(refA, []);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ isOpen: true, activeSurfaceId: "diff" });
  });

  it("skips the store write when browser reconciliation changes nothing", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(refA, "tab-a");
    let writes = 0;
    const unsubscribe = useRightPanelStore.subscribe(() => {
      writes += 1;
    });
    store.reconcileBrowserSurfaces(refA, ["tab-a"]);
    store.reconcileBrowserSurfaces(refA, ["tab-a", "tab-hidden"], new Set(["tab-hidden"]));
    store.reconcileBrowserSurfaces(refB, []);
    unsubscribe();
    expect(writes).toBe(0);
  });

  it("drops panel terminals the server stopped listing, even behind another tab", () => {
    const store = useRightPanelStore.getState();
    store.openTerminal(refA, "term-1");
    store.splitTerminal(refA, "terminal:term-1", "term-2");
    store.openTerminal(refA, "term-3");
    store.openTerminal(refA, "term-4");
    store.open(refA, "diff");
    store.openTerminal(refB, "term-1");
    const revision = store.getUserActionRevision(refA);
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    const surfaceIds = () => state().surfaces.map((surface) => surface.id);

    // The first listing is a baseline; term-4 is not listed yet, as right after this client opens it.
    store.reconcileTerminalSurfaces(refA, ["term-1", "term-2", "term-3"], "manager-1");
    expect(surfaceIds()).toEqual(["terminal:term-1", "terminal:term-3", "terminal:term-4", "diff"]);

    // An unchanged listing, such as a summary update, writes nothing.
    const unchanged = useRightPanelStore.getState();
    store.reconcileTerminalSurfaces(refA, ["term-3", "term-2", "term-1", "other"], "manager-1");
    expect(useRightPanelStore.getState()).toBe(unchanged);

    // Another thread's listing, as while the user is away from this one, leaves it alone.
    store.reconcileTerminalSurfaces(refB, [], "manager-1");
    store.reconcileTerminalSurfaces(refA, ["term-1", "term-4"], "manager-1");
    expect(state()).toMatchObject({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [
        { id: "terminal:term-1", terminalIds: ["term-1"], activeTerminalId: "term-1" },
        { id: "terminal:term-4" },
        { id: "diff" },
      ],
    });

    // A different manager can list nothing before old sessions reattach.
    store.reconcileTerminalSurfaces(refA, [], "manager-2");
    expect(surfaceIds()).toEqual(["terminal:term-1", "terminal:term-4", "diff"]);
    store.reconcileTerminalSurfaces(refA, ["term-1", "term-4"], "manager-2");
    store.reconcileTerminalSurfaces(refA, [], "manager-2");
    expect(state()).toMatchObject({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff" }],
    });
    expect(store.getUserActionRevision(refA)).toBe(revision);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).surfaces,
    ).toMatchObject([{ id: "terminal:term-1" }]);
  });

  it("moves a surface to a new index and keeps it there through browser reconciliation", () => {
    const store = useRightPanelStore.getState();
    store.openTerminal(refA, "term-1");
    store.openBrowser(refA, "tab-a");
    store.open(refA, "diff");
    const revision = store.getUserActionRevision(refA);
    const surfaceIds = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      );

    store.moveSurface(refA, "browser:tab-a", 0);
    expect(surfaceIds()).toEqual(["browser:tab-a", "terminal:term-1", "diff"]);
    store.moveSurface(refA, "browser:tab-a", 2);
    expect(surfaceIds()).toEqual(["terminal:term-1", "diff", "browser:tab-a"]);
    store.moveSurface(refA, "browser:tab-a", 0);

    store.reconcileBrowserSurfaces(refA, ["tab-a", "tab-b"]);
    expect(surfaceIds()).toEqual(["browser:tab-a", "terminal:term-1", "diff", "browser:tab-b"]);
    store.moveSurfaces(refA, ["terminal:term-1", "diff"], "browser:tab-b");
    expect(surfaceIds()).toEqual(["browser:tab-a", "browser:tab-b", "terminal:term-1", "diff"]);
    store.moveSurfaces(refA, ["terminal:term-1", "diff"], "browser:tab-a");
    expect(surfaceIds()).toEqual(["terminal:term-1", "diff", "browser:tab-a", "browser:tab-b"]);
    expect(store.getUserActionRevision(refA)).toBe(revision);
  });

  it("promotes a moved preview file tab without altering unmoved previews", () => {
    const store = useRightPanelStore.getState();
    const state = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    store.open(refA, "diff");
    store.openFile(refA, "README.md");
    store.openFile(refA, "src/preview.ts", undefined, "preview");

    store.moveSurfaces(refA, ["diff"], "file:README.md");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:README.md",
      "diff",
      "file:src/preview.ts",
    ]);
    const stillPreview = state().surfaces.find((surface) => surface.id === "file:src/preview.ts");
    expect(stillPreview).toBeDefined();
    expect(isPreviewFileSurface(stillPreview!)).toBe(true);

    store.moveSurfaces(refA, ["file:src/preview.ts"], "file:src/preview.ts");
    const afterNoop = state().surfaces.find((surface) => surface.id === "file:src/preview.ts");
    expect(afterNoop).toBeDefined();
    expect(isPreviewFileSurface(afterNoop!)).toBe(true);

    store.moveSurfaces(refA, ["file:src/preview.ts"], "file:README.md");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:src/preview.ts",
      "file:README.md",
      "diff",
    ]);
    const promoted = state().surfaces.find((surface) => surface.id === "file:src/preview.ts");
    expect(promoted).toBeDefined();
    expect(promoted).not.toHaveProperty("tabMode");
    expect(isPreviewFileSurface(promoted!)).toBe(false);

    store.openFile(refA, "src/next.ts", undefined, "preview");
    expect(state().surfaces.map((surface) => surface.id)).toEqual([
      "file:src/preview.ts",
      "file:README.md",
      "diff",
      "file:src/next.ts",
    ]);
  });
});

describe("slack surface", () => {
  const channel: SlackConversationRef = { channelId: SlackChannelId.make("C0123ABC") };
  const thread: SlackConversationRef = {
    channelId: SlackChannelId.make("D0456DEF"),
    threadTs: SlackTs.make("1700000000.000100"),
  };
  const panel = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
  const slackSurfaces = () => panel().surfaces.filter((surface) => surface.kind === "slack");

  it("opens the panel on one active Slack surface holding the conversation, replacing an earlier one", () => {
    openSlackConversationInPanel(refA, channel);
    expect(panel().isOpen).toBe(true);
    expect(panel().activeSurfaceId).toBe("slack");
    expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack", conversation: channel }]);

    openSlackConversationInPanel(refA, thread);
    expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack", conversation: thread }]);
  });

  it("activates the surface over other tabs without clearing its conversation", () => {
    openSlackConversationInPanel(refA, channel);
    useRightPanelStore.getState().open(refA, "diff");
    expect(panel().activeSurfaceId).toBe("diff");

    openSlackInboxInPanel(refA);
    expect(panel().activeSurfaceId).toBe("slack");
    expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack", conversation: channel }]);
  });

  it("opens the inbox on the list when nothing was open before", () => {
    openSlackInboxInPanel(refA);
    expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack" }]);
    expect(panel().isOpen).toBe(true);
  });

  it("goes back to the list by removing the conversation but keeping the surface", () => {
    openSlackConversationInPanel(refA, channel);
    useRightPanelStore.getState().setSlackConversation(refA, null);
    const [surface] = slackSurfaces();
    expect(surface).toEqual({ id: "slack", kind: "slack" });
    expect(surface).not.toHaveProperty("conversation");
    expect(panel().activeSurfaceId).toBe("slack");

    useRightPanelStore.getState().setSlackConversation(refA, thread);
    expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack", conversation: thread }]);
  });

  it("keeps each thread's Slack surface separate", () => {
    openSlackConversationInPanel(refA, channel);
    openSlackConversationInPanel(refB, thread);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toEqual([{ id: "slack", kind: "slack", conversation: channel }]);
  });

  it("restores the surface and its conversation ids after a reload", async () => {
    openSlackConversationInPanel(refA, thread);
    await reloadRightPanelStore();
    expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack", conversation: thread }]);
    expect(panel().activeSurfaceId).toBe("slack");
  });

  it.each([
    { name: "a malformed channel id", conversation: { channelId: "not-a-channel" } },
    {
      name: "a malformed thread ts",
      conversation: { channelId: "C0123ABC", threadTs: "1700000000.1" },
    },
    { name: "a non-object", conversation: "C0123ABC" },
    { name: "null", conversation: null },
  ])("keeps the surface and drops a persisted conversation with $name", ({ conversation }) => {
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "slack",
          surfaces: [{ id: "slack", kind: "slack", conversation }],
        },
      },
    });
    const state = migrated.byThreadKey["env-1:thread-A"]!;
    expect(state.surfaces).toEqual([{ id: "slack", kind: "slack" }]);
    expect(state.surfaces[0]).not.toHaveProperty("conversation");
    expect(state.activeSurfaceId).toBe("slack");
  });

  it.each(["migration", "reload at the current version"] as const)(
    "keeps one Slack surface with the singleton id on %s",
    async (path) => {
      const saved = {
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "slack:other",
            surfaces: [
              null,
              "slack",
              7,
              { kind: "slack" },
              { id: 1, kind: "slack" },
              { id: "slack:other", kind: "slack", conversation: thread },
              { id: "slack", kind: "slack", conversation: channel },
              { id: "slack", kind: "slack", conversation: thread },
              { id: "slack", kind: "slack", conversation: { channelId: "not-a-channel" } },
              { id: "diff", kind: "diff" },
            ],
          },
        },
      };
      if (path === "migration") {
        useRightPanelStore.setState(migratePersistedRightPanelState(saved));
      } else {
        const { storage, name, version } = useRightPanelStore.persist.getOptions();
        await storage!.setItem(name!, { state: saved, version: version! });
        await useRightPanelStore.persist.rehydrate();
      }
      expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack", conversation: channel }]);
      expect(panel().surfaces.map((surface) => surface.id)).toEqual(["slack", "diff"]);
      expect(panel().activeSurfaceId).toBe("slack");
    },
  );

  it("drops a malformed Slack conversation when reloading at the current version", async () => {
    const { storage, name, version } = useRightPanelStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "slack",
            surfaces: [{ id: "slack", kind: "slack", conversation: { channelId: "nope" } }],
          },
        },
      },
      version: version!,
    });
    await useRightPanelStore.persist.rehydrate();
    expect(slackSurfaces()).toEqual([{ id: "slack", kind: "slack" }]);
  });

  it("reopens a closed Slack tab as the Slack surface", async () => {
    openSlackConversationInPanel(refA, channel);
    useRightPanelStore.getState().closeSurface(refA, "slack");
    expect(slackSurfaces()).toEqual([]);
    await reopenClosedView(useClosedViewStore.getState().entries[0]!, {
      workspaceAvailable: true,
      openPreview: () => {
        throw new Error("A Slack tab must not create a browser session");
      },
    });
    expect(slackSurfaces()).toHaveLength(1);
    expect(panel().activeSurfaceId).toBe("slack");
  });
});
