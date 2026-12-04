import "~/index.css";

import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";

import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers, render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

function pointer(target: EventTarget, type: string, clientX: number) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      button: type === "pointermove" ? -1 : 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: Math.round(clientX),
      clientY: 120,
    }),
  );
}

const nextFrame = () => act(() => vi.advanceTimersToNextFrame());

function getTopRightControls() {
  const threadDetails = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Toggle thread details panel"]',
  );
  const rightPanel = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Toggle right panel"]',
  );
  const maximize = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Maximize panel"], button[aria-label="Restore panel size"]',
  );
  return { threadDetails, rightPanel, maximize };
}

function expectNoOverlap(left: HTMLElement, right: HTMLElement) {
  const leftRect = left.getBoundingClientRect();
  const rightRect = right.getBoundingClientRect();
  expect(leftRect.width).toBeGreaterThan(0);
  expect(rightRect.width).toBeGreaterThan(0);
  expect(leftRect.right).toBeLessThanOrEqual(rightRect.left);
}

async function mountThreadWithOpenPanel(threadId: string) {
  await page.viewport(1280, 800);
  const thread = threadWithHistory(threadId, 1);
  const environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const storageKey = `t3code:preview-panel-width:${scopedThreadKey(threadRef)}`;
  localStorage.setItem(storageKey, "500");
  useRightPanelStore.getState().open(threadRef, "diff");

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });

  await vi.waitFor(() => {
    expect(document.querySelector('[data-preview-panel-mode="inline"]')).not.toBeNull();
    expect(document.querySelector('[role="separator"]')).not.toBeNull();
    expect(getTopRightControls().threadDetails).not.toBeNull();
    expect(getTopRightControls().rightPanel).not.toBeNull();
  });

  const panel = document.querySelector<HTMLElement>('[data-preview-panel-mode="inline"]')!;
  const handle = document.querySelector<HTMLElement>('[role="separator"]')!;
  const captureSpy = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});

  return {
    threadRef,
    panel,
    handle,
    [Symbol.asyncDispose]: async () => {
      captureSpy.mockRestore();
      localStorage.removeItem(storageKey);
      useRightPanelStore.getState().close(threadRef);
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

describe("right panel edge-collapse close preview titlebar", () => {
  it("switches titlebar controls to closed layout without overlap during close preview, restores on drag back, and closes cleanly on release", async () => {
    await using ctx = await mountThreadWithOpenPanel("thread-edge-collapse-titlebar");
    using _timers = fakeTimers();
    const { threadRef, panel, handle } = ctx;
    const chatHeader = document.querySelector<HTMLElement>("[data-chat-header]")!;

    const initial = getTopRightControls();
    expect(initial.threadDetails).not.toBeNull();
    expect(initial.rightPanel).not.toBeNull();
    expect(initial.maximize).not.toBeNull();
    expect(chatHeader.contains(initial.threadDetails)).toBe(true);
    expectNoOverlap(initial.threadDetails!, initial.rightPanel!);
    expect(initial.rightPanel!.getAttribute("aria-pressed")).toBe("true");
    expect(initial.maximize!.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe("false");

    const panelRight = panel.getBoundingClientRect().right;
    const startX = handle.getBoundingClientRect().left;
    await act(() => pointer(handle, "pointerdown", startX));

    // Drag all the way right into the close zone (within 40px of the right edge).
    pointer(handle, "pointermove", panelRight - 40);
    await nextFrame();

    expect(panel.getBoundingClientRect().width).toBe(0);
    const inClosePreview = getTopRightControls();
    expect(inClosePreview.threadDetails).not.toBeNull();
    expect(inClosePreview.rightPanel).not.toBeNull();
    expectNoOverlap(inClosePreview.threadDetails!, inClosePreview.rightPanel!);
    expect(chatHeader.contains(inClosePreview.threadDetails)).toBe(false);
    expect(inClosePreview.rightPanel!.getAttribute("aria-pressed")).toBe("false");
    expect(inClosePreview.maximize?.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe(
      "true",
    );

    // Drag back left out of the close zone: open titlebar layout restores.
    pointer(handle, "pointermove", panelRight - 420);
    await nextFrame();

    expect(panel.getBoundingClientRect().width).toBeGreaterThan(0);
    const afterDragBack = getTopRightControls();
    expect(chatHeader.contains(afterDragBack.threadDetails)).toBe(true);
    expectNoOverlap(afterDragBack.threadDetails!, afterDragBack.rightPanel!);
    expect(afterDragBack.rightPanel!.getAttribute("aria-pressed")).toBe("true");
    expect(afterDragBack.maximize?.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe(
      "false",
    );

    // Drag into the close zone again and release to close.
    pointer(handle, "pointermove", panelRight - 40);
    await nextFrame();
    await act(() => pointer(handle, "pointerup", panelRight - 40));

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).isOpen,
    ).toBe(false);
    const afterClose = getTopRightControls();
    expect(afterClose.threadDetails).not.toBeNull();
    expect(afterClose.rightPanel).not.toBeNull();
    expect(afterClose.threadDetails!.closest("[data-panel-layout-controls]")).toBe(
      afterClose.rightPanel!.closest("[data-panel-layout-controls]"),
    );
    expectNoOverlap(afterClose.threadDetails!, afterClose.rightPanel!);
    expect(afterClose.rightPanel!.getAttribute("aria-pressed")).toBe("false");
  });

  it("restores the open titlebar layout when a close-preview drag is cancelled", async () => {
    await using ctx = await mountThreadWithOpenPanel("thread-edge-collapse-cancel");
    using _timers = fakeTimers();
    const { panel, handle } = ctx;
    const chatHeader = document.querySelector<HTMLElement>("[data-chat-header]")!;

    const panelRight = panel.getBoundingClientRect().right;
    const startX = handle.getBoundingClientRect().left;
    await act(() => pointer(handle, "pointerdown", startX));
    pointer(handle, "pointermove", panelRight - 40);
    await nextFrame();

    expect(panel.getBoundingClientRect().width).toBe(0);
    const preview = getTopRightControls();
    expectNoOverlap(preview.threadDetails!, preview.rightPanel!);
    expect(chatHeader.contains(preview.threadDetails)).toBe(false);

    await act(() => pointer(handle, "pointercancel", panelRight - 40));

    expect(panel.getBoundingClientRect().width).toBeGreaterThan(0);
    const restored = getTopRightControls();
    expect(chatHeader.contains(restored.threadDetails)).toBe(true);
    expectNoOverlap(restored.threadDetails!, restored.rightPanel!);
    expect(restored.rightPanel!.getAttribute("aria-pressed")).toBe("true");
    expect(restored.maximize?.closest("[aria-hidden]")?.getAttribute("aria-hidden")).toBe("false");
  });
});
