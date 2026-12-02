import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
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

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next", when: "!previewFocus && !previewOpen" },
    { key: "mod+1", command: "thread.jump.1", when: "!previewFocus" },
    { key: "mod+arrowup", command: "thread.previous", when: "terminalOpen" },
    { key: "ctrl+e", command: "thread.next", when: "!terminalFocus" },
    { key: "ctrl+q", command: "thread.previous", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

it("keeps custom thread shortcuts working after the composer takes focus", async () => {
  const first = threadWithHistory("thread-a", 1);
  const second = threadWithHistory("thread-b", 1);
  const third = threadWithHistory("thread-c", 1);
  const threads = [first, second, third];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path(first.id)] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(third.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}q{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await userEvent.keyboard("{Control>}e{/Control}");
    expect(router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  expect(router.history.location.pathname).toBe(path(second.id));
});

it("leaves thread shortcuts and their hints to the preview when their rules exclude it", async () => {
  const [first, second] = [threadWithHistory("thread-a", 1), threadWithHistory("thread-b", 1)];
  using _environment = installFakeEnvironment([first, second]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Thread ${second.id}`).first()).toBeVisible();

  const previewChrome = document.createElement("div");
  previewChrome.dataset.previewPanelMode = "browser";
  previewChrome.innerHTML = '<button type="button">Reload</button>';
  document.body.append(previewChrome);
  using _chrome = { [Symbol.dispose]: () => previewChrome.remove() };

  const press = () => userEvent.keyboard("{Control>}{Shift>}]{/Shift}{/Control}");
  const jumpHint = () => document.querySelector("[data-jump-hint]");
  const whileHoldingControl = async (assertJumpHints: () => void) => {
    // Every deadline reads as due on subscribe, so hints skip the hold delay.
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    await userEvent.keyboard("{Control>}");
    await act(() => {});
    await vi.waitFor(assertJumpHints);
    await userEvent.keyboard("{/Control}");
  };
  const firstPath = `/${ENVIRONMENT_ID}/${first.id}`;

  await userEvent.click(page.getByRole("button", { name: "Reload" }));
  await press();
  expect(router.history.location.pathname).toBe(firstPath);
  await whileHoldingControl(() => expect(jumpHint()).toBeNull());

  const firstRef = scopeThreadRef(ENVIRONMENT_ID, first.id);
  await act(() => useRightPanelStore.getState().openBrowser(firstRef, null));
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  await press();
  expect(router.history.location.pathname).toBe(firstPath);

  await act(() => useRightPanelStore.getState().close(firstRef));
  await press();
  await vi.waitFor(() =>
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`),
  );
  await whileHoldingControl(() => expect(jumpHint()).not.toBeNull());
});

it("waits on thread navigation shortcuts while a confirmation dialog is open", async () => {
  const [first, second] = [threadWithHistory("thread-a", 1), threadWithHistory("thread-b", 1)];
  using _environment = installFakeEnvironment([first, second]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const firstPath = `/${ENVIRONMENT_ID}/${first.id}`;
  const secondPath = `/${ENVIRONMENT_ID}/${second.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [firstPath] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Thread ${second.id}`).first()).toBeVisible();

  const dialog = document.createElement("div");
  dialog.setAttribute("role", "alertdialog");
  dialog.innerHTML = '<button type="button">Cancel</button>';
  document.body.append(dialog);
  using _dialog = { [Symbol.dispose]: () => dialog.remove() };

  const events: KeyboardEvent[] = [];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "]" || event.key === "}" || event.key === "1") {
      events.push(event);
    }
  };
  window.addEventListener("keydown", onKeyDown);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };

  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  await userEvent.keyboard("{Control>}{Shift>}]{/Shift}{/Control}");
  expect(router.history.location.pathname).toBe(firstPath);
  expect(events.at(-1)?.defaultPrevented).toBe(true);

  dialog.remove();
  await userEvent.keyboard("{Control>}{Shift>}]{/Shift}{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(secondPath));

  document.body.append(dialog);
  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  await userEvent.keyboard("{Control>}1{/Control}");
  expect(router.history.location.pathname).toBe(secondPath);
  expect(events.at(-1)?.defaultPrevented).toBe(true);
});

it("yields macOS Command+ArrowUp to a custom sidebar thread shortcut when its when-clause matches", async () => {
  const { useTerminalUiStateStore } = await import("~/terminalUiStateStore");
  const [first, second] = [threadWithHistory("thread-a", 16), threadWithHistory("thread-b", 16)];
  using _environment = installFakeEnvironment([first, second]);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 640);
  const firstRef = scopeThreadRef(ENVIRONMENT_ID, first.id);
  const secondRef = scopeThreadRef(ENVIRONMENT_ID, second.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${second.id}`] }),
  );
  await router.load();
  const container = document.createElement("div");
  container.style.cssText =
    "height: 640px; width: 1400px; display: flex; flex-direction: column; overflow: hidden;";
  await using _app = await render(<AppRoot router={router} />, {
    container,
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Thread ${first.id}`).first()).toBeVisible();
  await expect.element(page.getByText(`Thread ${second.id}`).first()).toBeVisible();
  await expect.element(page.getByText("Answer 15 for thread-b.")).toBeVisible();
  const scroller = document.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  scroller.style.height = "360px";
  scroller.style.overflowY = "auto";
  await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight));
  await act(async () => {
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
  });
  await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(100));

  await act(() => {
    useTerminalUiStateStore.getState().setTerminalOpen(secondRef, true);
    useTerminalUiStateStore.getState().setTerminalOpen(firstRef, true);
  });
  using _cleanupTerminal = {
    [Symbol.dispose]: () => {
      useTerminalUiStateStore.getState().setTerminalOpen(secondRef, false);
      useTerminalUiStateStore.getState().setTerminalOpen(firstRef, false);
    },
  };

  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("composer-editor");
  await act(async () => scroller.focus());
  await expect.poll(() => document.activeElement).toBe(scroller);
  await userEvent.keyboard("{Meta>}{ArrowUp}{/Meta}");
  await vi.waitFor(() =>
    expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`),
  );

  await expect.element(page.getByText("Answer 15 for thread-a.")).toBeVisible();
  const firstScroller = document.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  firstScroller.style.height = "360px";
  firstScroller.style.overflowY = "auto";
  await vi.waitFor(() =>
    expect(firstScroller.scrollHeight).toBeGreaterThan(firstScroller.clientHeight),
  );
  await act(async () => {
    firstScroller.scrollTop = firstScroller.scrollHeight - firstScroller.clientHeight;
  });
  await vi.waitFor(() => expect(firstScroller.scrollTop).toBeGreaterThan(100));
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe("composer-editor");
  const scrollBeforeTopThreadCmdUp = firstScroller.scrollTop;
  await act(async () => firstScroller.focus());
  await expect.poll(() => document.activeElement).toBe(firstScroller);
  await userEvent.keyboard("{Meta>}{ArrowUp}{/Meta}");
  expect(router.history.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  expect(firstScroller.scrollTop).toBe(scrollBeforeTopThreadCmdUp);
});
