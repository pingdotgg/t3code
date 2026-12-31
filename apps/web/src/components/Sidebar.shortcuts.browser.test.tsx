import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act, stubGlobal } from "../../test/render";
import {
  closeAllThreadPopouts,
  openThreadPopout,
  threadPopoutWindow,
  useThreadPopoutStore,
} from "~/threadPopoutStore";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next", when: "!previewFocus && !previewOpen" },
    { key: "mod+1", command: "thread.jump.1", when: "!previewFocus" },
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
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  await using app = await openApp(path(first.id));
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(third.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}q{/Control}");
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await userEvent.keyboard("{Control>}e{/Control}");
    expect(app.router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  expect(app.router.history.location.pathname).toBe(path(second.id));
});

it("steps through threads from a pop-out and raises the window that shows the next one", async () => {
  const threads = ["thread-a", "thread-b", "thread-c"].map((id) => threadWithHistory(id, 1));
  const [first, second, third] = threads as [
    (typeof threads)[0],
    (typeof threads)[0],
    (typeof threads)[0],
  ];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  await using app = await openApp(path(first.id));
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const revealWindow = vi.fn(async () => {});
  const revealThreadPopout = vi.fn(async (_name: string) => {});
  using _bridge = stubGlobal("desktopBridge", {
    allowThreadPopout: async () => {},
    revealWindow,
    revealThreadPopout,
  });
  using _popouts = { [Symbol.dispose]: closeAllThreadPopouts };
  const ref = scopeThreadRef(ENVIRONMENT_ID, second.id);
  await act(() =>
    openThreadPopout(ref, async () => ({
      ChatView: () => null,
      ensurePierreIconSprite: () => {},
    })),
  );

  await userEvent.keyboard("{Control>}e{/Control}");
  expect(revealThreadPopout).toHaveBeenCalledExactlyOnceWith(
    useThreadPopoutStore.getState().popouts[0]!.name,
  );
  expect(app.router.history.location.pathname).toBe(path(first.id));

  await act(() => {
    threadPopoutWindow(ref)!.document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "e", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  });
  await vi.waitFor(() => expect(app.router.history.location.pathname).toBe(path(third.id)));
  expect(revealWindow).toHaveBeenCalledTimes(1);
});
