import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests, updateClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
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

it("opens coordination tasks alongside their coordinator in either sidebar layout", async () => {
  await page.viewport(1400, 900);
  const coordinator = threadWithHistory("effort-coordinator", 1);
  const task = {
    ...threadWithHistory("API review", 1),
    projectCoordinatorThreadId: coordinator.id,
  };
  const ordinary = threadWithHistory("unrelated", 1);
  const storefront = ProjectId.make("storefront");
  const frontendTask = {
    ...threadWithHistory("Checkout UI", 1),
    projectId: storefront,
    projectCoordinatorThreadId: coordinator.id,
  };
  using _environment = installFakeEnvironment([coordinator, task, frontendTask, ordinary], {
    extraProjects: [{ id: storefront, title: "Storefront" }],
    settings: {
      coordinationProjects: [
        {
          id: "checkout-release",
          title: "Ship checkout v2",
          coordinatorThreadId: coordinator.id,
          workspaceProjectIds: [PROJECT_ID, storefront],
        },
      ],
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const effort = page.getByRole("button", { name: "Ship checkout v2", exact: true });
  await expect.element(effort).toBeVisible();
  const tree = effort.element().closest("li")!;
  const buttons = () =>
    Array.from(tree.querySelectorAll<HTMLButtonElement>("button[data-sidebar-row]")).map(
      (row) => row.textContent,
    );
  await vi.waitFor(() =>
    expect(buttons()).toEqual(["Ship checkout v2", "Coordinator", "render", "Storefront"]),
  );
  await expect
    .element(page.getByRole("button", { name: /Thread unrelated/ }).first())
    .toBeVisible();
  expect(
    document.querySelectorAll(`[data-thread-item="${ENVIRONMENT_ID}:${coordinator.id}"]`),
  ).toHaveLength(0);
  expect(
    document.querySelectorAll(`[data-thread-item="${ENVIRONMENT_ID}:${task.id}"]`),
  ).toHaveLength(0);
  await userEvent.click(effort);
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(coordinator.id));
  const [apiWorkspace, storefrontWorkspace] = tree.querySelectorAll<HTMLButtonElement>(
    "button[aria-expanded=false]",
  );
  await userEvent.click(storefrontWorkspace!);
  expect(storefrontWorkspace!.parentElement?.textContent).toContain(frontendTask.title);
  expect(storefrontWorkspace!.parentElement?.textContent).not.toContain(task.title);
  await userEvent.click(apiWorkspace!);
  const taskButton = page
    .getByRole("navigation", { name: "Threads" })
    .getByRole("button", { name: task.title, exact: true });
  await userEvent.click(taskButton);
  await expect
    .element(page.getByRole("textbox", { name: `Message ${task.title}` }))
    .toBeInTheDocument();
  expect(router.state.location.pathname).toContain(coordinator.id);
  await updateClientSettings({ boringSidebarEnabled: true });
  await expect.element(page.getByTestId("sidebar-project-folder").first()).toBeVisible();
  await expect.element(effort).toBeVisible();
  await expect
    .element(
      page
        .getByRole("navigation", { name: "Threads" })
        .getByRole("button", { name: "Coordinator", exact: true }),
    )
    .toBeVisible();
  expect(
    document.querySelectorAll(`[data-thread-item="${ENVIRONMENT_ID}:${coordinator.id}"]`),
  ).toHaveLength(0);
});
