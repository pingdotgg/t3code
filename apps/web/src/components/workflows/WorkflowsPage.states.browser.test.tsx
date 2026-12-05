import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer, but for one switch: the environment can be taken away.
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
const offline = vi.hoisted(() => ({ value: false }));
vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useConnectedEnvironmentIds: () => {
      const connected = actual.useConnectedEnvironmentIds();
      return offline.value ? [] : connected;
    },
  };
});

// Its own file: fakeEnvironment keeps one server connection per module.
it("says workflows are off, with the threads beside it, and that nothing is connected", async () => {
  await page.viewport(1440, 900);
  using _environment = installFakeEnvironment([], { settings: { workflowsEnabled: false } });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/workflows"] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await expect.element(screen.getByText("Workflows are off")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Settings → Labs" }))
    .toHaveAttribute("href", "/settings/labs");
  // Off everywhere, no part of Workflows shows, and the threads keep their sidebar.
  expect(screen.getByRole("group", { name: "Mode" }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Definitions" }).query()).toBeNull();
  expect(
    document.querySelector<HTMLElement>("[data-app-sidebar]")!.getBoundingClientRect().width,
  ).toBeGreaterThan(0);

  offline.value = true;
  await router.navigate({ to: "/workflows", search: { view: "all" } });
  await expect.element(screen.getByText("No environment connected")).toBeVisible();
  await expect.element(screen.getByText("Workflows are off")).not.toBeInTheDocument();
});
