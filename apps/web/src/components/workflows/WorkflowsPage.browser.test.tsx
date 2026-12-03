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
import * as primaryAuth from "~/environments/primary/auth";
import { getRouter } from "~/router";
import {
  answerRpc,
  installFakeEnvironment,
  releaseConfig,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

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

// A config cached by an earlier file in this browser session would stand in for the held one.
function deleteConnectionCache() {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase("t3code:connection-runtime");
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

it("waits for the server's config instead of saying no environment is connected", async () => {
  await deleteConnectionCache();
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
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });
  await page.viewport(1400, 900);
  const notices: Array<string> = [];
  const watcher = new MutationObserver(() => {
    for (const notice of ["No environment connected", "Workflows are off", "is not connected"]) {
      if (document.body.textContent?.includes(notice)) notices.push(notice);
    }
  });
  watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
  try {
    const router = getRouter(createMemoryHistory({ initialEntries: ["/workflows"] }));
    await router.load();
    await using screen = await render(<AppRoot router={router} />, { router: false });

    await expect.element(screen.getByText("Loading workflow runs…")).toBeVisible();
    await releaseConfig();
    await expect.element(screen.getByText("No workflow runs yet")).toBeVisible();
    expect(notices).toEqual([]);
  } finally {
    watcher.disconnect();
  }
});

it("says an environment the link names but the app does not know is not connected", async () => {
  await deleteConnectionCache();
  using _environment = installFakeEnvironment([], { settings: { workflowsEnabled: true } });
  using _runs = answerRpc(WS_METHODS.workflowsSubscribe, () =>
    Stream.make({ workflows: [], runs: [], questions: [] }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: ["/workflows?env=does-not-exist"] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await expect.element(screen.getByText("does-not-exist is not connected")).toBeVisible();
});
