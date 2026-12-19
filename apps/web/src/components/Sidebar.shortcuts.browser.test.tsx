import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { ensureLocalApi } from "~/localApi";
import { getRouter } from "~/router";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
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

it("requires Shift on the delete button and deletes only that thread in a selection", async () => {
  const first = threadWithHistory("first", 1);
  const second = threadWithHistory("second", 1);
  using _environment = installFakeEnvironment([first, second], { acceptCommands: true });
  using _sessions = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, () =>
    Effect.succeed({ providerSessions: [] }),
  );
  using confirm = vi.spyOn(ensureLocalApi().dialogs, "confirm").mockResolvedValue(false);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    confirmThreadDelete: true,
  });
  await page.viewport(1280, 800);
  const path = `/${ENVIRONMENT_ID}/${first.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  await using app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const row = app.getByText(second.title, { exact: true });
  const button = app.getByRole("button", { name: `Delete ${second.title}`, includeHidden: true });
  const deletes = () => dispatchedCommands().filter((command) => command.type === "thread.delete");
  const selection = () => useThreadSelectionStore.getState().selectedThreadKeys;
  using _selection = {
    [Symbol.dispose]: () => useThreadSelectionStore.getState().clearSelection(),
  };
  await userEvent.hover(row);
  await expect.element(button).not.toBeInTheDocument();
  await userEvent.keyboard("{Shift>}");
  await expect.element(button).toBeVisible();
  await userEvent.hover(button);
  await commands.pointerDown();
  try {
    await userEvent.keyboard("{/Shift}");
  } finally {
    await commands.pointerUp();
  }
  await expect.element(button).not.toBeInTheDocument();
  expect(router.history.location.pathname).toBe(path);
  expect(deletes()).toEqual([]);

  await userEvent.click(row, { modifiers: ["Shift"] });
  expect(selection().size).toBe(2);
  expect(deletes()).toEqual([]);
  await userEvent.hover(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Shift>}");
  await expect.element(button).not.toBeInTheDocument();
  await userEvent.hover(row);
  await userEvent.click(button);
  await userEvent.keyboard("{/Shift}");
  const firstKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, first.id));
  await vi.waitFor(() => expect(selection()).toEqual(new Set([firstKey])));
  expect(deletes()).toMatchObject([{ threadId: second.id }]);
  expect(confirm).not.toHaveBeenCalled();
  expect(router.history.location.pathname).toBe(path);
});
