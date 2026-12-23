import { createMemoryHistory } from "@tanstack/react-router";
import { projectCoordinatorThreadId } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  PROJECT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

it("pins the project conversation first and offers snooze on an ordinary thread inside a folder", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("snoozable", 1);
  const coordinator = {
    ...threadWithHistory(projectCoordinatorThreadId(PROJECT_ID), 0),
    title: "Project conversation",
    pinnedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  };
  using _environment = installFakeEnvironment([thread, coordinator]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect
    .element(
      page.getByTestId("sidebar-row-folder").first().getByText(coordinator.title, { exact: true }),
    )
    .toBeVisible();
  const row = page.getByTestId("sidebar-row-folder").filter({ hasText: thread.title });
  await expect.element(row.getByRole("button", { name: "Settle thread" })).toBeInTheDocument();
  await expect.element(row.getByRole("button", { name: "Snooze thread" })).toBeInTheDocument();

  // Hovered, the actions keep the slot's height and the hidden status label takes no clicks.
  await userEvent.hover(row);
  const settle = row.getByRole("button", { name: "Settle thread" }).element();
  const label = settle.parentElement?.previousElementSibling;
  // The hover styles sit behind `(any-hover: hover)`, which some headless runners report as unmatched.
  if (matchMedia("(any-hover: hover)").matches) {
    expect(label && getComputedStyle(label).pointerEvents).toBe("none");
  }
  for (const name of ["Settle thread", "Snooze thread"]) {
    expect(row.getByRole("button", { name }).element().getBoundingClientRect().height).toBe(24);
  }
});
