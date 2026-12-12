import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useQuietThreadShells } from "~/state/entities";
import {
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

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

vi.mock(import("~/state/entities"), async (original) => {
  const actual = await original();
  return { ...actual, useQuietThreadShells: vi.fn(actual.useQuietThreadShells) };
});

/** The fake environment writes no thread tags, so this adds them to the sidebar's shells. */
function tagThreadShells(tagsById: ReadonlyMap<ThreadId, ReadonlyArray<string>>): Disposable {
  const real = vi.mocked(useQuietThreadShells).getMockImplementation()!;
  const tagged = new WeakMap<
    ReadonlyArray<EnvironmentThreadShell>,
    ReadonlyArray<EnvironmentThreadShell>
  >();
  vi.mocked(useQuietThreadShells).mockImplementation(() => {
    const shells = real();
    const cached = tagged.get(shells);
    if (cached !== undefined) return cached;
    const next = shells.map((shell) => {
      const tags = tagsById.get(shell.id);
      return tags === undefined ? shell : { ...shell, source: { ...shell.source, tags } };
    });
    tagged.set(shells, next);
    return next;
  });
  return { [Symbol.dispose]: () => vi.mocked(useQuietThreadShells).mockImplementation(real) };
}

it("un-settles an earlier Jarvis day once when it is dragged off the Settled shelf", async () => {
  await page.viewport(1400, 900);
  const [today, yesterday] = [
    threadWithHistory("visible", 1),
    threadWithHistory("search-target", 1),
  ];
  using _environment = installFakeEnvironment([today, yesterday]);
  using _tags = tagThreadShells(
    new Map([
      [today.id, ["jarvis", "jarvis:2026-12-01"]],
      [yesterday.id, ["jarvis", "jarvis:2026-11-30"]],
    ]),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${today.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot already owns the app router.
    router: false,
  });
  const rowOf = (threadId: ThreadId) =>
    document.querySelector<HTMLElement>(
      `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, threadId))}"]`,
    );
  const shelf = page.getByTestId("sidebar-settled-shelf-toggle");
  await expect.element(shelf).toHaveTextContent("Settled1");
  // The shift guard drops presses on rows that moved without the user's own input; a key is one.
  if (shelf.element().getAttribute("aria-expanded") !== "true") {
    (shelf.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  }
  await vi.waitFor(() =>
    expect(rowOf(yesterday.id)?.getAttribute("data-sidebar-parent")).toBe("shelf:settled"),
  );
  expect(rowOf(today.id)?.getAttribute("data-sidebar-parent")).toBeNull();

  const from = rowOf(yesterday.id)!.getBoundingClientRect();
  const to = rowOf(today.id)!.getBoundingClientRect();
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
  const [startX, startY] = [from.x + 40, from.y + from.height / 2];
  const [endX, endY] = [to.x + 40, to.y + to.height / 2];
  await act(() => rowOf(yesterday.id)!.dispatchEvent(pointer("pointerdown", startX, startY)));
  for (const step of [0.1, 0.4, 0.7, 1]) {
    await act(() =>
      document.dispatchEvent(pointer("pointermove", startX, startY + (endY - startY) * step)),
    );
  }
  await act(() => document.dispatchEvent(pointer("pointerup", endX, endY)));

  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.unsettle")).toEqual([
      expect.objectContaining({ threadId: yesterday.id }),
    ]),
  );
  expect(dispatchedCommands().filter((command) => command.type === "thread.settle")).toEqual([]);
  expect(rowOf(yesterday.id)?.getAttribute("data-sidebar-parent")).toBeNull();
});
