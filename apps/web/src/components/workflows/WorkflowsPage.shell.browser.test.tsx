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
const detailBox = () => {
  const { x, width } = document
    .querySelector("[data-workflows-detail-pane]")!
    .getBoundingClientRect();
  return { x: Math.round(x), width: Math.round(width) };
};
const detailHeading = () =>
  document.querySelector("[data-workflows-detail-pane] h2")?.textContent ?? "";
const press = (init: KeyboardEventInit) =>
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
    );
  });

// Its own file: fakeEnvironment keeps one server connection per module.
it("lands on the unified runs list with what needs you selected beside a 256px sidebar, supports toggling and Definitions, and keeps links in the address", async () => {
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

  // Something waits on you, so the unified runs view opens with it selected in the detail pane.
  await expect.element(screen.getByText("Ship v2.4.0 to production?").first()).toBeVisible();
  expect(detailBox()).toEqual({ x: 256, width: 1184 });
  await expect.element(screen.getByRole("searchbox", { name: "Search runs" })).toBeVisible();

  // The sidebar toggle collapses the Workflows sidebar and restores it, just like Threads.
  await screen.getByRole("button", { name: "Toggle main sidebar" }).click();
  await expect.poll(() => detailBox()).toEqual({ x: 0, width: 1440 });
  await screen.getByRole("button", { name: "Toggle main sidebar" }).click();
  await expect.poll(() => detailBox()).toEqual({ x: 256, width: 1184 });

  // The right panel's toggle hides the run and gives the column the room, where its button waits.
  await press({ key: "b", ctrlKey: true, altKey: true });
  await expect.poll(() => runPanel().isOpen).toBe(false);
  await screen.getByRole("button", { name: "Toggle right panel" }).click();
  await expect.poll(() => runPanel().isOpen).toBe(true);
  // Closing hides it too, and reopening the closed view brings the same run back.
  await press({ key: "w", ctrlKey: true });
  await expect.poll(() => runPanel().isOpen).toBe(false);
  expect(useClosedViewStore.getState().entries[0]).toMatchObject({
    kind: "panel-tab",
    surface: { kind: "workflow-run", runId: "approve" },
  });
  await press({ key: "t", ctrlKey: true, shiftKey: true });
  await expect.poll(() => runPanel().isOpen).toBe(true);
  expect(search(router)).toMatchObject({ env: ENVIRONMENT_ID, run: "approve" });
  expect(runPanel().surfaces).toHaveLength(1);
  await expect.poll(() => detailHeading()).toContain("Ship v2.4.0 to production?");

  // An explicit queue address still focuses on questions waiting on you.
  await router.navigate({ to: "/workflows", search: { view: "queue" } });
  await expect.element(screen.getByRole("searchbox", { name: "Search questions" })).toBeVisible();
  expect(search(router).view).toBe("queue");

  // A link to a run lands where every run is listed, with that run open.
  await router.navigate({ to: "/workflows", search: { env: ENVIRONMENT_ID, run: "sweep" } });
  await expect.poll(() => detailHeading()).toContain("Nightly bug sweep");
  expect(document.querySelector("[role=option][aria-selected=true]")?.textContent).toContain(
    "Nightly bug sweep",
  );

  // Definitions open from the sidebar control row and go back to the same run.
  await screen.getByRole("button", { name: "Definitions", exact: true }).click();
  await expect
    .poll(() => search(router))
    .toMatchObject({
      definitions: true,
      env: ENVIRONMENT_ID,
      run: "sweep",
    });
  await screen.getByRole("button", { name: "Back to runs" }).click();
  await expect.poll(() => search(router).definitions).toBeUndefined();
  expect(search(router)).toMatchObject({ env: ENVIRONMENT_ID, run: "sweep" });
  await expect.poll(() => detailHeading()).toContain("Nightly bug sweep");
});
