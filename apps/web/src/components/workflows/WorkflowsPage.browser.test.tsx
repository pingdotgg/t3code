import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  installFakeEnvironment,
  releaseConfig,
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

it("waits for the first connection instead of saying no environment is connected", async () => {
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([], {
    holdConfig: true,
    settings: { workflowsEnabled: true },
  });
  using _runs = answerRpc(WS_METHODS.workflowsSubscribe, () =>
    Stream.make({ workflows: [], runs: [], questions: [] }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/workflows"] }));
  await router.load();
  // The app root brings its own router.
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await expect.element(screen.getByText("Loading workflow runs…")).toBeVisible();
  await expect.element(screen.getByText("No environment connected")).not.toBeInTheDocument();
  await releaseConfig();
  await expect.element(screen.getByText("No workflow runs yet")).toBeVisible();
});

it("gives a narrow pane on a wide window only the thread open beside the run", async () => {
  await page.viewport(1400, 900);
  const agent = threadWithHistory("agent", 1);
  using _environment = installFakeEnvironment([agent], { settings: { workflowsEnabled: true } });
  using _runs = answerRpc(WS_METHODS.workflowsSubscribe, () =>
    Stream.make({
      workflows: [],
      runs: [
        {
          runId: "ship",
          workflow: "release",
          version: 1,
          title: "Release 1.2",
          status: "running",
          detail: null,
          result: null,
          pauses: 0,
          retired: false,
          resumesAt: null,
          parentRunId: null,
          parentStep: null,
          startedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:05.000Z",
          endedAt: null,
        },
      ],
      questions: [],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/workflows"] }));
  await router.navigate({
    to: "/workflows",
    search: { run: "ship", pane: [{ thread: agent.id }] },
  });
  const container = document.createElement("div");
  container.style.width = "460px";
  container.style.height = "900px";
  container.style.display = "flex";
  await using screen = await render(<AppRoot router={router} />, { container, router: false });

  const aside = screen.getByRole("complementary", { name: "Beside the run" });
  await expect.element(aside.getByText("agent: question 0")).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Workflows" })).not.toBeInTheDocument();
  const row = aside.element().closest("[data-workspace-area='workflows']")?.firstElementChild;
  expect(aside.element().getBoundingClientRect().width).toBe(row?.getBoundingClientRect().width);
});
