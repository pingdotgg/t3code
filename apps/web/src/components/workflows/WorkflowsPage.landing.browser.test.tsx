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
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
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

const at = (minute: number) => new Date(Date.UTC(2026, 11, 5, 9, minute)).toISOString();

// Its own file: fakeEnvironment keeps one server connection per module.
it("lands on Needs you for a run paused for you with no question, and shows that run", async () => {
  await page.viewport(1440, 900);
  using _environment = installFakeEnvironment([], { settings: { workflowsEnabled: true } });
  using _counts = answerRpc(WS_METHODS.workflowsCounts, () =>
    Stream.make({ needsYou: 1, active: 0, total: 1 }),
  );
  using _runs = answerRpc(WS_METHODS.workflowsSubscribe, () =>
    Stream.make({
      workflows: [],
      runs: [
        {
          runId: "sweep",
          workflow: "hunt",
          version: 1,
          title: "Nightly bug sweep",
          status: "paused" as const,
          detail: "fix failed after 3 attempts",
          result: null,
          pauses: 1,
          retired: false,
          resumesAt: null,
          parentRunId: null,
          parentStep: null,
          startedAt: at(1),
          updatedAt: at(2),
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
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await expect
    .poll(() => (router.state.location.search as Record<string, unknown>).view)
    .toBe("queue");
  await expect
    .element(screen.getByRole("button", { name: /^Needs you/ }))
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(() => document.querySelector("[role=option][aria-selected=true]")?.textContent)
    .toContain("Nightly bug sweep");
  await expect
    .poll(() => document.querySelector("[data-right-panel-tabbar]")?.textContent ?? "")
    .toContain("Nightly bug sweep");
  await expect.element(screen.getByRole("button", { name: /^Resume/ }).first()).toBeVisible();
  expect(document.body.textContent).not.toContain("Nothing here waits on you");
});
