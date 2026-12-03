import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadEnvironment } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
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

it("writes order keys for hidden keyless pins when dropping onto their closed shelf", async () => {
  appAtomRegistry.reset();
  using _registry = { [Symbol.dispose]: () => appAtomRegistry.reset() };
  await page.viewport(1400, 900);
  const [first, second, moving] = [
    threadWithHistory("keyless-one", 1),
    threadWithHistory("keyless-two", 1),
    threadWithHistory("moving", 1),
  ];
  using _environment = installFakeEnvironment([first, second, moving], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${moving.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const source = page.getByTestId("sidebar-row-card").filter({ hasText: moving.title });
  await expect.element(source).toBeInTheDocument();
  for (const thread of [first, second]) {
    await act(async () => {
      const result = await runAtomCommand(appAtomRegistry, threadEnvironment.pin, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: thread.id },
      });
      expect(result._tag).toBe("Success");
    });
  }
  const shelf = page.getByTestId("sidebar-pinned-shelf-toggle");
  await expect.element(shelf).toHaveTextContent("Pinned2");
  if (shelf.element().getAttribute("aria-expanded") === "false") await userEvent.click(shelf);
  shelf.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(first.title, { exact: true })).not.toBeInTheDocument();
  const start = source.element().getBoundingClientRect();
  const end = shelf.element().getBoundingClientRect();
  const pointer = {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    isPrimary: true,
    button: 0,
    buttons: 1,
  };
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(new PointerEvent("pointercancel", pointer)),
  };
  await act(() => {
    source.element().dispatchEvent(
      new PointerEvent("pointerdown", {
        ...pointer,
        clientX: start.x + 80,
        clientY: start.y + 40,
      }),
    );
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        ...pointer,
        clientX: start.x + 90,
        clientY: start.y + 40,
      }),
    );
  });
  await act(() =>
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        ...pointer,
        clientX: end.x + 80,
        clientY: end.y + 16,
      }),
    ),
  );
  await expect.element(page.getByText("Pin", { exact: true })).toBeVisible();
  await act(() =>
    document.dispatchEvent(
      new PointerEvent("pointerup", {
        ...pointer,
        buttons: 0,
        clientX: end.x + 80,
        clientY: end.y + 16,
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(
      dispatchedCommands()
        .filter((command) => command.type === "thread.pin.reorder")
        .map((command) => command.threadId),
    ).toEqual([first.id, second.id]),
  );
});
