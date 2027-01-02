import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/env", () => ({
  isElectron: true,
}));

import { ISSUES_PANEL_REF, PULL_REQUESTS_PANEL_REF } from "~/rightPanelStore";
import {
  selectEffectivePopoutRef,
  selectIsPopoutPinned,
  selectIsPoppedOutForRef,
  usePopoutStore,
} from "./popoutStore";

const THREAD_A = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-a"));
const THREAD_B = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-b"));

describe("popoutStore context tracking and pinning", () => {
  it("follows active context while unpinned and retains last valid target on non-panel routes", () => {
    const store = usePopoutStore.getState();
    store.resetForTests();

    store.setActiveContext("right-panel", THREAD_A);
    store.setOpen("right-panel", true);
    expect(selectEffectivePopoutRef(usePopoutStore.getState(), "right-panel")).toEqual(THREAD_A);
    expect(selectIsPoppedOutForRef(usePopoutStore.getState(), "right-panel", THREAD_A)).toBe(true);

    // Navigating to Pull Requests or Issues follows the shared panel sentinel ref.
    store.setActiveContext("right-panel", PULL_REQUESTS_PANEL_REF);
    expect(selectEffectivePopoutRef(usePopoutStore.getState(), "right-panel")).toEqual(
      PULL_REQUESTS_PANEL_REF,
    );
    expect(selectIsPoppedOutForRef(usePopoutStore.getState(), "right-panel", THREAD_A)).toBe(false);
    expect(
      selectIsPoppedOutForRef(usePopoutStore.getState(), "right-panel", PULL_REQUESTS_PANEL_REF),
    ).toBe(true);

    store.setActiveContext("right-panel", ISSUES_PANEL_REF);
    expect(selectEffectivePopoutRef(usePopoutStore.getState(), "right-panel")).toEqual(
      ISSUES_PANEL_REF,
    );

    // Navigating to Settings (null context) retains the last valid target instead of going blank.
    store.setActiveContext("right-panel", null);
    expect(selectEffectivePopoutRef(usePopoutStore.getState(), "right-panel")).toEqual(
      ISSUES_PANEL_REF,
    );
  });

  it("locks onto Thread A when pinned so Thread B can use inline panels/drawers independently", () => {
    const store = usePopoutStore.getState();
    store.resetForTests();

    store.setActiveContext("right-panel", THREAD_A);
    store.setActiveContext("terminal-drawer", THREAD_A);
    store.setOpen("right-panel", true);
    store.setOpen("terminal-drawer", true);

    store.togglePin("right-panel");
    store.togglePin("terminal-drawer");
    expect(selectIsPopoutPinned(usePopoutStore.getState(), "right-panel")).toBe(true);
    expect(selectIsPopoutPinned(usePopoutStore.getState(), "terminal-drawer")).toBe(true);

    // Main window navigates to Thread B.
    store.setActiveContext("right-panel", THREAD_B);
    store.setActiveContext("terminal-drawer", THREAD_B);

    const pinnedState = usePopoutStore.getState();
    expect(selectEffectivePopoutRef(pinnedState, "right-panel")).toEqual(THREAD_A);
    expect(selectEffectivePopoutRef(pinnedState, "terminal-drawer")).toEqual(THREAD_A);
    expect(selectIsPoppedOutForRef(pinnedState, "right-panel", THREAD_A)).toBe(true);
    expect(selectIsPoppedOutForRef(pinnedState, "terminal-drawer", THREAD_A)).toBe(true);
    // Thread B is not popped out, so its inline right panel and inline terminal drawer work normally.
    expect(selectIsPoppedOutForRef(pinnedState, "right-panel", THREAD_B)).toBe(false);
    expect(selectIsPoppedOutForRef(pinnedState, "terminal-drawer", THREAD_B)).toBe(false);

    // Unpinning snaps back to following the main window's current Thread B.
    store.togglePin("right-panel");
    store.togglePin("terminal-drawer");
    const unpinnedState = usePopoutStore.getState();
    expect(selectEffectivePopoutRef(unpinnedState, "right-panel")).toEqual(THREAD_B);
    expect(selectEffectivePopoutRef(unpinnedState, "terminal-drawer")).toEqual(THREAD_B);
    expect(selectIsPoppedOutForRef(unpinnedState, "right-panel", THREAD_B)).toBe(true);
    expect(selectIsPoppedOutForRef(unpinnedState, "terminal-drawer", THREAD_B)).toBe(true);
  });

  it("retargets pinnedRef and lastActiveRef when a draft changes environment or threadId", () => {
    const store = usePopoutStore.getState();
    store.resetForTests();
    const migratedRef = scopeThreadRef(EnvironmentId.make("env-2"), ThreadId.make("thread-a-new"));

    store.setActiveContext("right-panel", THREAD_A);
    store.togglePin("right-panel");
    store.setActiveContext("terminal-drawer", THREAD_A);

    store.retargetThreadRef(THREAD_A, migratedRef);
    const next = usePopoutStore.getState();
    expect(next.rightPanel.pinnedRef).toEqual(migratedRef);
    expect(next.rightPanel.lastActiveRef).toEqual(migratedRef);
    expect(next.terminalDrawer.lastActiveRef).toEqual(migratedRef);
  });

  it("disables all popout selectors and window opens when isElectron is false", async () => {
    vi.resetModules();
    vi.doMock("~/env", () => ({ isElectron: false }));
    try {
      const webStore = await import("./popoutStore");
      const webWindows = await import("./popoutWindows");
      webStore.usePopoutStore.getState().setActiveContext("right-panel", THREAD_A);
      webStore.usePopoutStore.getState().setOpen("right-panel", true);
      expect(
        webStore.selectIsPoppedOutForRef(
          webStore.usePopoutStore.getState(),
          "right-panel",
          THREAD_A,
        ),
      ).toBe(false);
      expect(
        webStore.selectPoppedOutThreadKey(webStore.usePopoutStore.getState(), "right-panel"),
      ).toBeNull();
      expect(webWindows.openPopoutWindow("right-panel", THREAD_A)).toBe(false);
    } finally {
      vi.resetModules();
      vi.doMock("~/env", () => ({ isElectron: true }));
    }
  });
});
