import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId, type RepositoryIdentity } from "@t3tools/contracts";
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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("offers snooze on an active thread row inside a boring sidebar folder", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("snoozable", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const row = page.getByTestId("sidebar-row-folder").filter({ hasText: thread.title });
  await expect.element(row.getByRole("button", { name: "Settle thread" })).toBeInTheDocument();
  await expect.element(row.getByRole("button", { name: "Snooze thread" })).toBeInTheDocument();

  // Hovered, the actions keep the slot's height and the hidden status label takes no clicks.
  await userEvent.hover(row);
  const settle = row.getByRole("button", { name: "Settle thread" }).element();
  const label = settle.parentElement?.previousElementSibling;
  expect(label && getComputedStyle(label).pointerEvents).toBe("none");
  for (const name of ["Settle thread", "Snooze thread"]) {
    expect(row.getByRole("button", { name }).element().getBoundingClientRect().height).toBe(24);
  }
});

it("shows the project's icon on a thread row in a checkout added after the icon was chosen", async () => {
  const repositoryIdentity: RepositoryIdentity = {
    canonicalKey: "github.com/acme/demo",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/demo.git",
    },
  };
  const thread = threadWithHistory("second-checkout", 1);
  // The icon was chosen while only the first checkout existed, so only it carries the icon.
  using _environment = installFakeEnvironment([thread], {
    project: { title: "demo", workspaceRoot: "/two/demo", repositoryIdentity, projectIcon: null },
    extraProjects: [
      {
        id: ProjectId.make("project-first-checkout"),
        title: "demo",
        workspaceRoot: "/one/demo",
        repositoryIdentity,
        projectIcon: { kind: "emoji", emoji: "🌱" },
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const row = page.getByRole("button", { name: `${thread.title}, demo` });
  await expect.element(row).toBeVisible();
  await expect.poll(() => row.element().textContent).toContain("🌱");
});
