import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  flattenSplitPanes,
  paneCurrentTarget,
  resetSplitViewStoreForTests,
  useSplitViewStore,
} from "~/splitViewStore";
import {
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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// One test: the app's shell subscription outlives a test, and it must list both threads.
it("shows a second thread beside the main one, keeps typing in its column, and swaps and closes it", async () => {
  const main = threadWithHistory("split-main", 1);
  const side = threadWithHistory("split-side", 1);
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([main, side]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  resetSplitViewStoreForTests();
  useSplitViewStore.getState().syncFromRoute({
    kind: "thread",
    environmentId: ENVIRONMENT_ID,
    threadId: main.id,
  });
  useSplitViewStore.getState().openBeside({
    kind: "thread",
    environmentId: ENVIRONMENT_ID,
    threadId: side.id,
  });
  // Keep main focused initially.
  useSplitViewStore.getState().focusPane(useSplitViewStore.getState().columns[0]!.panes[0]!.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${main.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const mainEditor = screen.getByRole("textbox", { name: `Message ${main.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(mainEditor).toBeVisible();
  await expect.element(sideEditor).toBeVisible();

  // Typing in the pane stays in the pane; the main view's type-to-focus leaves it alone.
  await userEvent.click(sideEditor);
  await userEvent.keyboard("pane draft");
  await expect.element(sideEditor).toHaveTextContent("pane draft");
  await expect.element(mainEditor).not.toHaveTextContent("pane draft");

  // Moving the pane to the main view puts the old main thread in its place: still two columns.
  await userEvent.click(screen.getByRole("button", { name: "Move to main view", exact: true }));
  await expect.poll(() => router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${side.id}`);
  await expect.element(mainEditor).toBeVisible();
  await expect.element(sideEditor).toBeVisible();
  const afterSwapTargets = flattenSplitPanes(useSplitViewStore.getState().columns).map((pane) =>
    paneCurrentTarget(pane),
  );
  expect(afterSwapTargets).toEqual([
    { kind: "thread", environmentId: ENVIRONMENT_ID, threadId: side.id },
    { kind: "thread", environmentId: ENVIRONMENT_ID, threadId: main.id },
  ]);
  // The draft followed its thread into the main view.
  await expect.element(sideEditor).toHaveTextContent("pane draft");

  // Closing the secondary pane leaves one column.
  const secondaryPane = screen.container.querySelector<HTMLElement>("[data-split-thread-pane]")!;
  const closeBtn = secondaryPane.querySelector<HTMLButtonElement>(
    'button[aria-label="Close split pane"]',
  )!;
  await userEvent.click(closeBtn);
  await expect.element(mainEditor).not.toBeInTheDocument();
  await expect.element(sideEditor).toBeVisible();
  expect(useSplitViewStore.getState().columns).toHaveLength(1);
});
