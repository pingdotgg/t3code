import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { AsyncResult } from "effect/reactivity";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
import { startMainAppLocationTracking } from "~/components/sidebar/mainAppLocation";
import { showThreadUndoNotice } from "~/hooks/showThreadUndoNotice";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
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

const threadSidebar = () => document.querySelector<HTMLElement>("[data-app-sidebar]");
const box = (element: Element | null) => {
  const { x, y, width, height } = element!.getBoundingClientRect();
  return { x, y, width, height };
};

// Its own file: fakeEnvironment keeps one server connection per module.
it("switches to Workflows inside the same mounted sidebar without moving T3 Code or the strip, restores the thread, and opens from the command palette", async () => {
  await page.viewport(1440, 900);
  const thread = threadWithHistory("thread-mode", 1);
  using _environment = installFakeEnvironment([thread], { settings: { workflowsEnabled: true } });
  using _counts = answerRpc(WS_METHODS.workflowsCounts, () =>
    Stream.make({ needsYou: 3, active: 1, total: 4 }),
  );
  using _runs = answerRpc(WS_METHODS.workflowsSubscribe, () =>
    Stream.make({ workflows: [], runs: [], questions: [] }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadPath = `/${ENVIRONMENT_ID}/${thread.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [threadPath] }));
  await router.load();
  using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };
  await using screen = await render(<AppRoot router={router} />, { router: false });

  const sidebarEl = threadSidebar()!;
  const brand = () => screen.getByRole("link", { name: "T3 Code home" }).element();
  const modeSwitch = () => screen.getByRole("group", { name: "Workspace" }).element();
  const workflows = screen.getByRole("button", { name: "Workflows" });
  await expect.element(workflows).toBeVisible();
  expect(workflows.element().textContent).toBe("Workflows");

  const threadsBrand = box(brand());
  const threadsSwitch = box(modeSwitch());
  expect(sidebarEl.getBoundingClientRect().width).toBeGreaterThan(0);

  await workflows.click();
  await expect.element(screen.getByText("No workflow runs yet")).toBeVisible();
  expect(router.state.location.pathname).toBe("/workflows");
  // The exact same Sidebar DOM node stays mounted — zero skeleton reload.
  expect(threadSidebar()).toBe(sidebarEl);
  expect(document.querySelector("[data-thread-sidebar-host]")?.hasAttribute("hidden")).toBe(true);
  expect(box(brand())).toEqual(threadsBrand);
  expect(box(modeSwitch())).toEqual(threadsSwitch);
  await expect
    .element(screen.getByRole("button", { name: "Threads" }))
    .toHaveAttribute("aria-pressed", "false");

  const undo = vi.fn(async () => AsyncResult.success(undefined));
  showThreadUndoNotice({
    action: "Unpinned",
    failureTitle: "Restore failed",
    undo,
    claim: ThreadUndo.begin("pin", `${ENVIRONMENT_ID}/${thread.id}`),
  });
  using _undoClaim = {
    [Symbol.dispose]: () => ThreadUndo.invalidate("pin", `${ENVIRONMENT_ID}/${thread.id}`),
  };
  await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
  expect(undo).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Threads" }).click();
  await expect.poll(() => router.state.location.pathname).toBe(threadPath);
  await expect.element(screen.getByText("Answer 0 for thread-mode.")).toBeVisible();
  expect(threadSidebar()).toBe(sidebarEl);
  expect(box(brand())).toEqual(threadsBrand);
  expect(box(modeSwitch())).toEqual(threadsSwitch);

  openCommandPalette({ query: "Open workflows" });
  await page.getByRole("option", { name: /Open workflows/ }).click();
  await expect.element(screen.getByText("No workflow runs yet")).toBeVisible();
  expect(router.state.location.pathname).toBe("/workflows");
  expect(threadSidebar()).toBe(sidebarEl);
  await expect
    .element(screen.getByRole("button", { name: "Workflows" }))
    .toHaveAttribute("aria-pressed", "true");
});
