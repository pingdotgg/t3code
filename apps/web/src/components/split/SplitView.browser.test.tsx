import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// Drag regions come from the app stylesheet.
import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  flattenSplitPanes,
  paneCurrentTarget,
  resetSplitViewStoreForTests,
  useSplitViewStore,
} from "~/splitViewStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The desktop app: window chrome, and so every window drag region, only exists there.
vi.mock("~/env", () => ({ isElectron: true }));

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

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// The app's shell subscription outlives a test, so every test lists both threads.
const main = threadWithHistory("split-main", 1);
const side = threadWithHistory("split-side", 1);

it("shows a second thread beside the main one, keeps typing in its column, and swaps and closes it", async () => {
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment([main, side]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  resetSplitViewStoreForTests();
  useSplitViewStore.getState().syncFromRoute({
    kind: "thread",
    environmentId: ENVIRONMENT_ID,
    threadId: main.id,
  });
  useSplitViewStore.getState().openBeside({
    kind: "thread",
    environmentId: ENVIRONMENT_ID,
    threadId: side.id,
  });
  // Keep main focused initially.
  useSplitViewStore.getState().focusPane(useSplitViewStore.getState().columns[0]!.panes[0]!.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${main.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const mainEditor = screen.getByRole("textbox", { name: `Message ${main.title}`, exact: true });
  const sideEditor = screen.getByRole("textbox", { name: `Message ${side.title}`, exact: true });
  await expect.element(mainEditor).toBeVisible();
  await expect.element(sideEditor).toBeVisible();

  // Typing in the pane stays in the pane; the main view's type-to-focus leaves it alone.
  await userEvent.click(sideEditor);
  await userEvent.keyboard("pane draft");
  await expect.element(sideEditor).toHaveTextContent("pane draft");
  await expect.element(mainEditor).not.toHaveTextContent("pane draft");

  // Moving the pane to the main view puts the old main thread in its place: still two columns.
  await userEvent.click(screen.getByRole("button", { name: "Move to main view", exact: true }));
  await expect.poll(() => router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${side.id}`);
  await expect.element(mainEditor).toBeVisible();
  await expect.element(sideEditor).toBeVisible();
  const afterSwapTargets = flattenSplitPanes(useSplitViewStore.getState().columns).map((pane) =>
    paneCurrentTarget(pane),
  );
  expect(afterSwapTargets).toEqual([
    { kind: "thread", environmentId: ENVIRONMENT_ID, threadId: side.id },
    { kind: "thread", environmentId: ENVIRONMENT_ID, threadId: main.id },
  ]);
  // The draft followed its thread into the main view.
  await expect.element(sideEditor).toHaveTextContent("pane draft");

  // Closing the secondary pane leaves one column.
  const secondaryPane = screen.container.querySelector<HTMLElement>("[data-split-thread-pane]")!;
  const closeBtn = secondaryPane.querySelector<HTMLButtonElement>(
    'button[aria-label="Close split pane"]',
  )!;
  await userEvent.click(closeBtn);
  await expect.element(mainEditor).not.toBeInTheDocument();
  await expect.element(sideEditor).toBeVisible();
  expect(useSplitViewStore.getState().columns).toHaveLength(1);
});

/**
 * Electron builds the window's drag shape from every element with an app region, in document
 * order: a drag rectangle adds to the shape and a no-drag rectangle cuts it out, so the last
 * rectangle covering a point decides it. A click on a point left in the shape moves the window and
 * never reaches the page.
 */
function appRegionAt(rects: ReadonlyArray<{ region: string; box: DOMRect }>, x: number, y: number) {
  let region = "none";
  for (const { region: next, box } of rects) {
    if (
      box.width > 0 &&
      box.height > 0 &&
      x >= box.left &&
      x < box.right &&
      y >= box.top &&
      y < box.bottom
    ) {
      region = next;
    }
  }
  return region;
}

it("keeps every split pane header control clickable instead of in the window drag region", async () => {
  const thread = main;
  await page.viewport(2200, 900);
  using _environment = installFakeEnvironment([main, side]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  resetSplitViewStoreForTests();
  // The reported layout: a Messaging DM pane, then a thread pane with its right panel open.
  useSplitViewStore.getState().syncFromRoute({
    kind: "messaging-chat",
    environmentId: ENVIRONMENT_ID,
    conversationKey: "dm:teammate",
  });
  useSplitViewStore.getState().openBeside({
    kind: "thread",
    environmentId: ENVIRONMENT_ID,
    threadId: thread.id,
  });
  useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "files");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, { router: false });

  await expect
    .element(screen.getByRole("textbox", { name: `Message ${thread.title}`, exact: true }))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Toggle right panel" })).toBeVisible();
  await expect.poll(() => document.querySelectorAll("[data-workspace-pane-header]").length).toBe(2);
  await expect.poll(() => document.querySelector("[data-right-panel-tabbar]")).not.toBeNull();

  const rects = Array.from(document.querySelectorAll<HTMLElement>("*")).flatMap((element) => {
    const region = getComputedStyle(element).getPropertyValue("-webkit-app-region");
    return region === "drag" || region === "no-drag"
      ? [{ region, box: element.getBoundingClientRect() }]
      : [];
  });
  // Sanity check: the headers do make the window draggable.
  expect(rects.some(({ region }) => region === "drag")).toBe(true);

  const controls = Array.from(
    document.querySelectorAll<HTMLElement>(
      [
        "[data-workspace-pane-header] button",
        "[data-workspace-pane-header] [role=button]",
        "[data-chat-header] button",
        "[data-right-panel-tabbar] button",
        "[data-workspace-titlebar-controls] button",
      ].join(", "),
    ),
  ).filter((control) => {
    const box = control.getBoundingClientRect();
    return (
      box.width > 0 &&
      !control.matches(":disabled") &&
      control.closest("[inert], [aria-hidden=true]") === null
    );
  });
  // Both pane frames, the thread header and the right panel's corner controls.
  for (const name of [
    "Close split pane",
    "Maximize split pane",
    "Pane options",
    "Move to main view",
    "Toggle right panel",
    "Toggle terminal drawer",
  ]) {
    expect(
      controls.some((control) => control.getAttribute("aria-label") === name),
      name,
    ).toBe(true);
  }

  const blocked = controls.flatMap((control) => {
    const box = control.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    const region = appRegionAt(rects, x, y);
    const reachable = hit !== null && (hit === control || control.contains(hit));
    return region === "no-drag" && reachable
      ? []
      : [
          `${control.getAttribute("aria-label") ?? control.textContent} (${region}, hit=${reachable})`,
        ];
  });
  expect(blocked).toEqual([]);
});
