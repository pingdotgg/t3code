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
const workspacePage = () => document.querySelector<HTMLElement>('main[data-slot="sidebar-inset"]');
const box = (element: Element | null) => {
  const { x, y, width, height } = element!.getBoundingClientRect();
  return { x, y, width, height };
};

// Its own file: fakeEnvironment keeps one server connection per module.
it("switches to Workflows in place of the threads, and its hidden undo notice, without moving the brand switcher, restores the thread, and opens from the command palette", async () => {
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

  const visibleSwitcher = () =>
    [...document.querySelectorAll<HTMLElement>("[data-sidebar-mode-switch]")].find(
      (element) => element.getBoundingClientRect().width > 0,
    ) ?? null;

  await expect
    .poll(() => visibleSwitcher()?.getAttribute("aria-label"))
    .toBe("Workspace: Threads. Workflows has 3 waiting on you");
  const threadsSwitcherBox = box(visibleSwitcher());
  expect(threadSidebar()!.getBoundingClientRect().width).toBeGreaterThan(0);

  await userEvent.click(visibleSwitcher()!);
  const workflowsItem = page.getByRole("menuitem", { name: /Workflows/ });
  await expect.element(workflowsItem).toBeVisible();
  expect(workflowsItem.element().textContent).toContain("3");
  await workflowsItem.click();

  await expect.element(screen.getByText("No workflow runs yet")).toBeVisible();
  expect(router.state.location.pathname).toBe("/workflows");
  expect(threadSidebar()!.getClientRects()).toHaveLength(0);
  expect(box(workspacePage())).toMatchObject({ x: 0, width: window.innerWidth });
  await expect
    .poll(() => visibleSwitcher()?.getAttribute("aria-label"))
    .toBe("Workspace: Workflows");
  expect(box(visibleSwitcher())).toMatchObject({
    x: threadsSwitcherBox.x,
    y: threadsSwitcherBox.y,
  });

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

  await userEvent.click(visibleSwitcher()!);
  await page.getByRole("menuitem", { name: "Threads" }).click();
  await expect.poll(() => router.state.location.pathname).toBe(threadPath);
  await expect.element(screen.getByText("Answer 0 for thread-mode.")).toBeVisible();
  expect(threadSidebar()!.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(box(visibleSwitcher())).toMatchObject({
    x: threadsSwitcherBox.x,
    y: threadsSwitcherBox.y,
  });

  openCommandPalette({ query: "Open workflows" });
  await page.getByRole("option", { name: /Open workflows/ }).click();
  await expect.element(screen.getByText("No workflow runs yet")).toBeVisible();
  expect(router.state.location.pathname).toBe("/workflows");
  expect(threadSidebar()!.getClientRects()).toHaveLength(0);
  await expect
    .poll(() => visibleSwitcher()?.getAttribute("aria-label"))
    .toBe("Workspace: Workflows");
});
