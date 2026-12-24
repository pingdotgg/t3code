import { scopeThreadRef, scopedThreadKey } from "@t2code/client-runtime/environment";
import { EnvironmentId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId, SpaceBlockId } from "@t2code/contracts/spaces";
import { spacePageSurfaceId } from "@t2code/client-runtime/spaces";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useClosedViewStore } from "./closedViewStore";
import { openPanelInPlace, showPanelOnPage, startPanelOpen } from "./rightPanelStore";
import { reopenClosedView } from "./reopenClosedView";
import { hostRightPanel, isPreviewFileSurface, migratePersistedRightPanelState, pullRequestSurface, pullRequestSurfaceId, withPullRequestUrlHost, selectActiveRightPanel, selectActiveRightPanelSurface, selectThreadPanelOpen, selectThreadRightPanelState, useRightPanelStore } from "./rightPanelStore";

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

  it("shows a thread's page for what the user opens in its unseen panel, and only for that", () => {
    const store = useRightPanelStore.getState();
    const activeId = () =>
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id;
    const startedOnThreadPage = startPanelOpen();
    let shown = 0;
    const stop = showPanelOnPage(refA, () => {
      // The page reads the panel as it navigates, so the open is stored by now.
      expect(activeId()).toBeDefined();
      shown += 1;
    });

    store.openThread(refA, ThreadId.make("subagent"));
    expect(shown).toBe(1);
    // Asking for the tab that is already active still has to show it.
    store.openThread(refA, ThreadId.make("subagent"));
    expect(shown).toBe(2);
    startPanelOpen()(() => store.openFile(refA, "src/late.ts"));
    expect(shown).toBe(3);

    store.openFile(refB, "src/other-thread.ts");
    store.closeSurface(refA, "file:src/late.ts");
    openPanelInPlace(() => store.openFile(refA, "src/reopened.ts"));
    startedOnThreadPage(() => store.openFile(refA, "src/slow.ts"));
    expect(activeId()).toBe("file:src/slow.ts");
    expect(shown).toBe(3);

    stop();
    store.openFile(refA, "src/after.ts");
    expect(shown).toBe(3);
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
    store.renameDevice(refA, "device:nucbox:emulator-5580", "Android test", "Device");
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

  it("closes a stopped device's tabs in that environment without dismissing them", () => {
    const store = useRightPanelStore.getState();
    const target = {
      hostId: "nucbox",
      deviceId: "emulator-5580",
      name: "Pixel",
      platform: "android",
    } as const;
    const otherEnv = scopeThreadRef("env-2" as EnvironmentId, ThreadId.make("thread-A"));
    for (const ref of [refA, refB, otherEnv]) store.openDevice(ref, target);
    store.closeStoppedDevice("env-1", target);
    const deviceIds = (ref: typeof refA) =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces.map(
        (surface) => surface.id,
      );
    expect([deviceIds(refA), deviceIds(refB), deviceIds(otherEnv)]).toEqual([
      [],
      [],
      ["device:nucbox:emulator-5580"],
    ]);
    store.openDevice(refA, target, true);
    expect(deviceIds(refA)).toEqual(["device:nucbox:emulator-5580"]);
  });

  const completedDiff = { kind: "diff", turnId: RunId.make("turn-1") } as const;
  const linkedPullRequest = pullRequestSurface({
    projectId: "project-a",
    repository: "ashutoshpw/t2code",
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

  it.each([
    { name: "Linked items", surface: { id: "pull-requests", kind: "pull-requests" } as const },
    { name: "linked pull request", surface: linkedPullRequest },
  ])(
    "keeps a closed proactive $name tab closed when the thread is revisited",
    async ({ surface }) => {
      const store = useRightPanelStore.getState();
      expect(store.openProactive(refA, surface, store.getUserActionRevision(refA))).toBe(true);

      store.closeSurface(refA, surface.id);
      await reloadRightPanelStore();
      expect(store.openProactive(refA, surface, store.getUserActionRevision(refA))).toBe(false);
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
    },
  );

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
    // A follow-up joins its child's entry, which was offered under its spawn record id.
    expect(
      store.openProactive(refA, { kind: "subagents", key: "c1|c4|thread:k1,c2,c3" }, rev()),
    ).toBe(false);
    // Its child stays seen once the spawn record drops out of the loaded window.
    expect(store.openProactive(refA, { kind: "subagents", key: "c4|thread:k1" }, rev())).toBe(
      false,
    );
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

  // regression: #56014 a starting subagent switched an active side chat to the Subagents tab
  it("keeps an active side chat in front when subagents are offered proactively", () => {
    const store = useRightPanelStore.getState();
    store.openThread(refA, ThreadId.make("side"));
    const revisionAtTurnStart = store.getUserActionRevision(refA);
    store.openProactive(refA, { kind: "subagents", key: "c1" }, revisionAtTurnStart);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "thread:side",
    );
  });

  it("adds the subagents tab behind an active side chat, and in front of one that shows no composer", () => {
    const store = useRightPanelStore.getState();
    store.openThread(refA, ThreadId.make("side"));
    const revision = store.getUserActionRevision(refA);
    expect(store.openProactive(refA, { kind: "subagents", key: "c1" }, revision)).toBe(true);
    const behind = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(behind.surfaces.map((surface) => surface.id)).toEqual(["thread:side", "subagents"]);
    expect(behind.activeSurfaceId).toBe("thread:side");

    store.closeSurface(refA, "subagents");
    store.openProactive(
      refA,
      { kind: "subagents", key: "c1,c2", activeThreadYields: true },
      store.getUserActionRevision(refA),
    );
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "subagents",
    );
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

    const visibility = useRightPanelStore.getState().threadPanelVisibilityByThreadKey;
    expect(selectThreadPanelOpen(visibility, refA, "inline")).toBe(true);
    expect(selectThreadPanelOpen(visibility, refA, "popover")).toBe(false);
  });

  it("keeps an open popover visible by promoting it to inline when the real panel closes", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    store.setThreadPanelOpen(refA, "inline", false);
    store.setThreadPanelOpen(refA, "popover", true);
    store.close(refA);

    const visibility = useRightPanelStore.getState().threadPanelVisibilityByThreadKey;
    expect(selectThreadPanelOpen(visibility, refA, "inline")).toBe(true);
    expect(selectThreadPanelOpen(visibility, refA, "popover")).toBe(true);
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

  it.each([
    ["generated\\", "generated"],
    ["notes/meeting ", "notes/meeting"],
    [" notes/meeting", "notes/meeting"],
  ])("keeps %j and %j in separate file tabs", (firstPath, secondPath) => {
    useRightPanelStore.getState().openFile(refA, firstPath);
    useRightPanelStore.getState().openFile(refA, secondPath);

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toMatchObject([
      { id: `file:${firstPath}`, relativePath: firstPath },
      { id: `file:${secondPath}`, relativePath: secondPath },
    ]);
  });

  it("keeps attachment and workspace file ids disjoint", () => {
    useRightPanelStore.getState().openFile(refA, "attachment:shared-id");
    useRightPanelStore.getState().openAttachment(refA, {
      type: "file",
      id: "shared-id",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
    });

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["file:attachment:shared-id", "attachment:shared-id"]);
  });

  it.each(["none", "next"])(
    "assigns a fresh line request after closing a file tab (persisted ID: %s)",
    async (persisted) => {
      const store = useRightPanelStore.getState();
      const requestId = () => {
        const surface = selectActiveRightPanelSurface(
          useRightPanelStore.getState().byThreadKey,
          refA,
        );
        if (surface?.kind !== "file") return expect.unreachable();
        return surface.revealRequestId;
      };
      if (persisted !== "none") {
        store.openFile(refA, "seed.log", 42);
        const persistedId = requestId() + 1;
        useRightPanelStore.setState({
          byThreadKey: {
            [scopedThreadKey(refA)]: {
              isOpen: true,
              activeSurfaceId: "file:app.log",
              surfaces: [
                {
                  id: "file:app.log",
                  kind: "file",
                  relativePath: "app.log",
                  revealLine: 42,
                  revealRequestId: persistedId,
                },
              ],
            },
          },
        });
        await reloadRightPanelStore();
      } else {
        store.openFile(refA, "app.log", 42);
      }
      const first = requestId();
      store.closeSurface(refA, "file:app.log");

      store.openFile(refA, "app.log", 42);
      const reopened = requestId();
      expect(reopened).not.toBe(first);
    },
  );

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

  it("settles a file's line reveal only for the request that made it", () => {
    const fileSurface = () => {
      const surface = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      if (surface?.kind !== "file") return expect.unreachable();
      return surface;
    };
    useRightPanelStore.getState().openFile(refA, "README.md", 12);
    const stale = fileSurface().revealRequestId;
    useRightPanelStore.getState().openFile(refA, "README.md", 30);

    useRightPanelStore.getState().settleFileReveal(refA, "README.md", stale);
    expect(fileSurface().revealLine).toBe(30);

    useRightPanelStore
      .getState()
      .settleFileReveal(refA, "README.md", fileSurface().revealRequestId);
    expect(fileSurface()).toMatchObject({ relativePath: "README.md", revealLine: null });
  });

  it("tracks one surface per pull request", () => {
    const first = { projectId: "project-a", repository: "ashutoshpw/t2code", number: 4909 };
    const second = { projectId: "project-a", repository: "ashutoshpw/t2code", number: 4910 };
    useRightPanelStore.getState().openPullRequest(refA, first);
    useRightPanelStore.getState().openPullRequest(refA, second);
    const url = "https://gitlab.example.com/ashutoshpw/t2code/-/merge_requests/4909";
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

  it("skips the store write when file reconciliation changes nothing", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    store.openFile(refA, "src/app.ts");
    let writes = 0;
    const unsubscribe = useRightPanelStore.subscribe(() => {
      writes += 1;
    });
    store.reconcileFileSurfaces(refA, true);
    store.reconcileFileSurfaces(refA, false);
    store.reconcileFileSurfaces(refA, false);
    store.reconcileFileSurfaces(refB, false);
    unsubscribe();
    expect(writes).toBe(1);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff", kind: "diff" }],
    });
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

it("keeps one pull request read from two servers as two tabs", () => {
  const local = {
    environmentId: "local",
    projectId: "project-a",
    repository: "pingdotgg/t3code",
    number: 4909,
  };
  const remote = { ...local, environmentId: "remote" };

  useRightPanelStore.getState().openPullRequest(refA, local);
  useRightPanelStore.getState().openPullRequest(refA, remote);

  const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
  expect(state.surfaces.map((surface) => surface.id)).toEqual([
    pullRequestSurfaceId(local),
    pullRequestSurfaceId(remote),
  ]);
});

it("reuses a file preview while preserving files opened permanently", () => {
  const store = useRightPanelStore.getState();
  const state = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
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
  expect(state().surfaces.find((surface) => surface.id === "file:package.json")).not.toHaveProperty(
    "tabMode",
  );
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
    const preview = selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA);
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
  const state = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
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
  const state = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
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

it("promotes a moved preview file tab without altering unmoved previews", () => {
  const store = useRightPanelStore.getState();
  const state = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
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

describe("Spaces panel lifecycle", () => {
  it("keeps destination identity through hint updates, reload, close and reopen", async () => {
    const first = {
      environmentId: EnvironmentId.make("a:b"),
      spaceId: SpaceId.make("space"),
      pageId: SpacePageId.make("c"),
    };
    const other = {
      ...first,
      environmentId: EnvironmentId.make("a"),
      pageId: SpacePageId.make("b:c"),
    };
    const moved = {
      ...first,
      spaceId: SpaceId.make("new-space"),
      blockId: SpaceBlockId.make("block"),
    };
    const store = useRightPanelStore.getState();
    store.openSpacePage(refA, first);
    store.openSpacePage(refA, other);
    store.openSpacePage(refA, moved);
    store.openSpacePage(refB, first);
    store.openFile(refB, "other.ts");
    const revision = store.getUserActionRevision(refB);
    store.updateSpacePageLocation(refB, { ...first, spaceId: SpaceId.make("current-space") });
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)?.kind,
    ).toBe("file");
    expect(store.getUserActionRevision(refB)).toBe(revision);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).surfaces.find(
        (surface) => surface.kind === "space-page",
      ),
    ).toMatchObject({ target: { ...first, spaceId: "current-space" } });
    store.closeSurface(refB, "file:other.ts");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toHaveLength(2);
    await reloadRightPanelStore();
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: spacePageSurfaceId(first),
      kind: "space-page",
      target: moved,
    });
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB),
    ).toMatchObject({ target: { ...first, spaceId: "current-space" } });
    store.closeSurface(refA, spacePageSurfaceId(first));
    const closed = useClosedViewStore.getState().entries[0]!;
    expect(
      await reopenClosedView(closed, {
        workspaceAvailable: false,
        openPreview: () => {
          throw new Error("A Space page must not open a browser");
        },
      }),
    ).toBe(true);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ target: moved });
    store.openSpacePage(refA, first);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: spacePageSurfaceId(first),
      kind: "space-page",
      target: first,
    });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toHaveLength(2);
  });

  it("migrates only navigation targets and drops malformed Spaces surfaces", () => {
    const target = {
      environmentId: "environment",
      spaceId: "space",
      pageId: "page",
      blockId: "block",
      blocks: ["private draft"],
      draft: "private draft",
    };
    const result = migratePersistedRightPanelState({
      byThreadKey: {
        "environment:thread": {
          isOpen: true,
          activeSurfaceId: "old",
          surfaces: [
            { kind: "space-page", id: "old", target, draft: "private draft" },
            { kind: "space-page", id: "broken", target: { ...target, pageId: "" } },
          ],
        },
      },
    });
    expect(result.byThreadKey["environment:thread"]?.surfaces).toEqual([
      {
        kind: "space-page",
        id: 'space-page:["environment","page"]',
        target: {
          environmentId: "environment",
          spaceId: "space",
          pageId: "page",
          blockId: "block",
        },
      },
    ]);
    expect(result.byThreadKey["environment:thread"]?.activeSurfaceId).toBe(
      'space-page:["environment","page"]',
    );
  });
});
