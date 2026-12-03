import appCss from "../index.css?inline";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { THREAD_CONTEXT_DROP_EVENT } from "./chat/threadContextDrag";
import { SidebarSearchResultRow } from "./sidebar/SidebarThreadRow";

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

it("shows the titled preview inside and outside search results from a collapsed folder", async () => {
  await page.viewport(1400, 900);
  const [first, second] = [threadWithHistory("visible", 1), threadWithHistory("search-target", 1)];
  using _environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const folder = page.getByRole("button", { name: /^render/ });
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  // A removed row fades out as a clone without its test id, so match the live row only.
  const secondRow = page.getByTestId("sidebar-row-folder").filter({ hasText: second.title });
  await expect.element(secondRow).toBeInTheDocument();
  // The shift guard drops pointer presses on a row that appeared under 500ms ago; keys pass.
  folder.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(secondRow).not.toBeInTheDocument();
  await userEvent.fill(page.getByRole("combobox", { name: "Search threads" }), "search-target");
  const result = page.getByRole("option", { name: /Thread search-target/ });
  await expect.element(result).toBeVisible();
  const bounds = result.element().getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", -100, 100)),
  };
  await act(() => {
    result.element().dispatchEvent(pointer("pointerdown", bounds.x + 10, bounds.y + 10));
    document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10));
  });
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", -100, 100)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() =>
    document.dispatchEvent(
      new KeyboardEvent("keydown", { code: "Escape", key: "Escape", bubbles: true }),
    ),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('body > div[aria-hidden="true"].pointer-events-none')).toBeNull();
  });
});

it("keeps focus in the search box when a click picks a search result", async () => {
  const onSelect = vi.fn();
  await using screen = await render(
    <>
      <input aria-label="Search threads" />
      <ul role="listbox">
        <SidebarSearchResultRow
          isSettled={false}
          thread={makeThreadFixture({ title: "Invoice export" })}
          project={null}
          projectDisplayName={null}
          environmentLabel={null}
          environmentMachine="server"
          providerEntryByInstanceId={new Map()}
          isHighlighted={false}
          isRouteActive={false}
          resultId="result-0"
          searchMatch={null}
          searchQuery="invoice"
          onHighlight={() => {}}
          onSelect={onSelect}
          onContextMenu={() => {}}
          onFileDropThreads={() => {}}
        />
      </ul>
    </>,
  );
  const search = screen.getByRole("textbox", { name: "Search threads" });
  await userEvent.click(search);
  await userEvent.click(screen.getByRole("option"));
  expect(onSelect).toHaveBeenCalledOnce();
  // A focused result would take focus from the search box, and its recovery scrolls the list.
  await expect.element(search).toHaveFocus();
});

it.each([{ clearsSearchMidDrag: false }, { clearsSearchMidDrag: true }])(
  "drops only the search results it started from with %o",
  async ({ clearsSearchMidDrag }) => {
    await page.viewport(1400, 900);
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const [open, target, alsoShown, hidden] = [
      threadWithHistory("open", 1),
      threadWithHistory("search-target", 1),
      threadWithHistory("search-also", 1),
      threadWithHistory("unrelated", 1),
    ];
    using _environment = installFakeEnvironment([open, target, alsoShown, hidden]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${open.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    for (const thread of [target, hidden, alsoShown]) {
      selection.toggleThread(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id)));
    }
    const search = page.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "search-");
    const result = page.getByRole("option", { name: /Thread search-target/ });
    await expect.element(result).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Thread search-also/ })).toBeVisible();
    await vi.waitFor(() =>
      expect(document.querySelector("[data-thread-context-drop]")).not.toBeNull(),
    );
    const composer = document.querySelector<HTMLElement>("[data-thread-context-drop]")!;
    const dropped: Array<ReadonlyArray<{ readonly threadId: string }>> = [];
    const capture = (event: Event) => {
      dropped.push((event as CustomEvent<ReadonlyArray<{ readonly threadId: string }>>).detail);
    };
    composer.addEventListener(THREAD_CONTEXT_DROP_EVENT, capture);
    using _listener = {
      [Symbol.dispose]: () => composer.removeEventListener(THREAD_CONTEXT_DROP_EVENT, capture),
    };
    const from = result.element().getBoundingClientRect();
    const to = composer.getBoundingClientRect();
    const [endX, endY] = [to.x + to.width / 2, to.y + to.height / 2];
    const pointer = (type: string, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => {
      result.element().dispatchEvent(pointer("pointerdown", from.x + 10, from.y + 10));
      document.dispatchEvent(pointer("pointermove", from.x + 30, from.y + 10));
    });
    await act(() => document.dispatchEvent(pointer("pointermove", endX, endY)));
    await vi.waitFor(() => expect(composer.hasAttribute("data-thread-context-over")).toBe(true));
    if (clearsSearchMidDrag) {
      await userEvent.fill(search, "");
      await expect
        .element(page.getByRole("listbox", { name: "Thread search results" }))
        .not.toBeInTheDocument();
      await act(() => document.dispatchEvent(pointer("pointermove", endX, endY)));
    }
    await act(() => document.dispatchEvent(pointer("pointerup", endX, endY)));
    expect(dropped.map((refs) => refs.map((ref) => ref.threadId))).toEqual([
      [target.id, alsoShown.id],
    ]);
  },
);
