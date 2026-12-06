import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS, type WorkflowRun } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { useClosedViewStore } from "~/closedViewStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import {
  selectThreadRightPanelState,
  useRightPanelStore,
  WORKFLOWS_PANEL_REF,
} from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";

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

const at = (minute: number) => new Date(Date.UTC(2026, 11, 5, 9, minute)).toISOString();
const run = (runId: string, title: string, minute: number): WorkflowRun => ({
  runId,
  workflow: "release",
  version: 1,
  title,
  status: "running",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(minute),
  updatedAt: at(minute),
  endedAt: null,
});
const snapshot = {
  workflows: [],
  runs: [run("approve", "Approve release v2.4.0", 1), run("sweep", "Nightly bug sweep", 2)],
  questions: [
    {
      runId: "approve",
      name: "ship-approval",
      request: { title: "Ship v2.4.0 to production?", choices: ["Ship", "Hold"] },
      askedAt: at(3),
      thread: null,
    },
  ],
};

const search = (router: ReturnType<typeof getRouter>) =>
  router.state.location.search as Record<string, unknown>;
const runPanel = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, WORKFLOWS_PANEL_REF);
const panelBox = () => {
  const { x, width } = document
    .querySelector('[data-preview-panel-mode="inline"]')!
    .getBoundingClientRect();
  return { x: Math.round(x), width: Math.round(width) };
};
const tabStrip = () => document.querySelector("[data-right-panel-tabbar]")?.textContent ?? "";
const press = (init: KeyboardEventInit) =>
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
    );
  });

// Its own file: fakeEnvironment keeps one server connection per module.
it("lands on what needs you in the address, shows the run in the right panel's tab beside a 460px column, and keeps the scope, links and Definitions in the address", async () => {
  await page.viewport(1440, 900);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  using _environment = installFakeEnvironment([], { settings: { workflowsEnabled: true } });
  using _counts = answerRpc(WS_METHODS.workflowsCounts, () =>
    Stream.make({ needsYou: 1, active: 1, total: 2 }),
  );
  using _runs = answerRpc(WS_METHODS.workflowsSubscribe, () => Stream.make(snapshot));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/workflows"] }));
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  // Something waits on you, so the page lands on Needs you and says so in the address.
  await expect.element(screen.getByText("Ship v2.4.0 to production?").first()).toBeVisible();
  await expect.poll(() => search(router).view).toBe("queue");
  await expect
    .element(
      screen
        .getByRole("group", { name: "How to show workflows" })
        .getByRole("button", { name: /^Needs you/ }),
    )
    .toHaveAttribute("aria-pressed", "true");
  // The list's column and the run's tab beside it, leaving room for the run canvas at 1440px.
  await expect.poll(() => tabStrip()).toContain("Approve release v2.4.0");
  expect(panelBox()).toEqual({ x: 433, width: 1007 });
  await expect.element(screen.getByRole("searchbox", { name: "Search questions" })).toBeVisible();

  // The right panel's toggle hides the run and gives the column the room, where its button waits.
  await press({ key: "b", ctrlKey: true, altKey: true });
  await expect.poll(() => runPanel().isOpen).toBe(false);
  await screen.getByRole("button", { name: "Toggle right panel" }).click();
  await expect.poll(() => runPanel().isOpen).toBe(true);
  // Closing the tab hides it too, and reopening the closed view brings the same run back.
  await press({ key: "w", ctrlKey: true });
  await expect.poll(() => runPanel().isOpen).toBe(false);
  expect(useClosedViewStore.getState().entries[0]).toMatchObject({
    kind: "panel-tab",
    surface: { kind: "workflow-run", runId: "approve" },
  });
  await press({ key: "t", ctrlKey: true, shiftKey: true });
  await expect.poll(() => runPanel().isOpen).toBe(true);
  expect(search(router)).toMatchObject({ env: ENVIRONMENT_ID, run: "approve", view: "all" });
  expect(runPanel().surfaces).toHaveLength(1);
  await expect.poll(() => tabStrip()).toContain("Approve release v2.4.0");

  // A picked scope is a step in the address, so Back and Forward keep it.
  await screen
    .getByRole("group", { name: "How to show workflows" })
    .getByRole("button", { name: /^Needs you/ })
    .click();
  await expect.poll(() => search(router).view).toBe("queue");
  await expect.element(screen.getByRole("searchbox", { name: "Search questions" })).toBeVisible();
  router.history.back();
  await expect.poll(() => search(router).view).toBe("all");
  router.history.forward();
  await expect.poll(() => search(router).view).toBe("queue");
  // An address that names its scope keeps it, even while something waits on you.
  await router.navigate({ to: "/workflows", search: { view: "all" } });
  await expect.element(screen.getByRole("searchbox", { name: "Search runs" })).toBeVisible();
  expect(search(router).view).toBe("all");

  // A link to a run lands where every run is listed, with that run in the tab.
  await router.navigate({ to: "/workflows", search: { env: ENVIRONMENT_ID, run: "sweep" } });
  await expect.poll(() => search(router).view).toBe("all");
  await expect.poll(() => tabStrip()).toContain("Nightly bug sweep");
  expect(document.querySelector("[role=option][aria-selected=true]")?.textContent).toContain(
    "Nightly bug sweep",
  );

  // Definitions open from the column's top and go back to the same run and scope.
  await screen.getByRole("button", { name: "Definitions" }).click();
  await expect
    .poll(() => search(router))
    .toMatchObject({
      definitions: true,
      env: ENVIRONMENT_ID,
      run: "sweep",
      view: "all",
    });
  await expect.element(screen.getByRole("group", { name: "Workspace" })).toBeVisible();
  await screen.getByRole("button", { name: "Workflows", exact: true }).click();
  await expect.poll(() => search(router).definitions).toBeUndefined();
  expect(search(router)).toMatchObject({ env: ENVIRONMENT_ID, run: "sweep", view: "all" });
  await expect.poll(() => tabStrip()).toContain("Nightly bug sweep");
});
