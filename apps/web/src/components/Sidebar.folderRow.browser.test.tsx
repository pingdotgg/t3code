import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { describe, expect, it, vi } from "vite-plus/test";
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

async function renderSnoozableFolderRow() {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("snoozable", 1);
  const environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  const row = page.getByTestId("sidebar-row-folder").filter({ hasText: thread.title });
  return {
    row,
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("offers snooze on an active thread row inside a boring sidebar folder", async () => {
  await using screen = await renderSnoozableFolderRow();
  const { row } = screen;
  await expect.element(row.getByRole("button", { name: "Settle thread" })).toBeInTheDocument();
  await expect.element(row.getByRole("button", { name: "Snooze thread" })).toBeInTheDocument();

  // Hovered, the actions keep the slot's height and the hidden status label takes no clicks.
  await userEvent.hover(row);
  const settle = row.getByRole("button", { name: "Settle thread" }).element();
  const label = settle.parentElement?.previousElementSibling;
  // Layer 6 takes the hidden status label out of the row (display: none).
  expect(label && getComputedStyle(label).display).toBe("none");
  for (const name of ["Settle thread", "Snooze thread"]) {
    expect(row.getByRole("button", { name }).element().getBoundingClientRect().height).toBe(24);
  }

  // Clicking the snooze button opens the menu anchored to it.
  const snoozeButton = row.getByRole("button", { name: "Snooze thread" });
  await userEvent.click(snoozeButton);
  const menu = page.getByRole("menu");
  await expect.element(menu).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: "Custom…" })).toBeVisible();
  const buttonRect = snoozeButton.element().getBoundingClientRect();
  const menuRect = menu.element().getBoundingClientRect();
  expect(menuRect.top).toBeGreaterThanOrEqual(buttonRect.top);
});

describe("opening the snooze menu from a fresh row", () => {
  it.each([
    { open: "a click", key: null, focus: "popup" },
    { open: "Enter", key: "{Enter}", focus: "first" },
    { open: "Space", key: "[Space]", focus: "first" },
    { open: "ArrowDown", key: "{ArrowDown}", focus: "first" },
    { open: "ArrowUp", key: "{ArrowUp}", focus: "last" },
  ])("$open focuses the $focus item, Escape returns to the button", async ({ key, focus }) => {
    await using screen = await renderSnoozableFolderRow();
    await userEvent.hover(screen.row);
    const snoozeButton = screen.row.getByRole("button", { name: "Snooze thread" });
    await expect.element(snoozeButton).toBeInTheDocument();
    if (key === null) {
      await userEvent.click(snoozeButton);
    } else {
      snoozeButton.element().focus();
      await userEvent.keyboard(key);
    }
    const menu = page.getByRole("menu");
    await expect.element(menu.getByRole("menuitem", { name: "Custom…" })).toBeVisible();
    const items = menu.getByRole("menuitem").elements();
    const expected =
      focus === "popup" ? menu.element() : focus === "first" ? items[0] : items.at(-1);
    await expect.poll(() => document.activeElement).toBe(expected);

    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    await expect.poll(() => document.activeElement).toBe(snoozeButton.element());
  });
});
