import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { IssueTrackerKind, ProjectId, WS_METHODS, type IssueListEntry } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { installCommandPaletteCommands } from "~/shortcuts/commandPaletteCommands";
import {
  ENVIRONMENT_ID,
  type FakeDriver,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { ComposerAttachButton } from "./ComposerAttachButton";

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

it("opens the Files and Folder menu with a mouse click and picks a folder", async () => {
  const onOpenPicker = vi.fn();
  const onPickFolder = vi.fn();
  await using _screen = await render(
    <ComposerAttachButton onOpenPicker={onOpenPicker} onPickFolder={onPickFolder} />,
  );

  await userEvent.click(page.getByRole("button", { name: "Attach files or a folder" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Folder…" }));

  expect(onPickFolder).toHaveBeenCalledOnce();
  expect(onOpenPicker).not.toHaveBeenCalled();
});

it("orders the attachment choices and picks only Note… when selected", async () => {
  using _styles = installStylesheet();
  const onOpenPicker = vi.fn();
  const onPickFolder = vi.fn();
  const onPickNote = vi.fn();
  await using _screen = await render(
    <ComposerAttachButton
      onOpenPicker={onOpenPicker}
      onPickFolder={onPickFolder}
      onPickNote={onPickNote}
      noteShortcutLabel="⌥⇧N"
    />,
  );

  await userEvent.click(page.getByRole("button", { name: "Attach files, a folder or a note" }));
  const menu = page.getByRole("menu");
  await expect.element(menu.getByRole("menuitem", { name: "Files…" })).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: "Folder…" })).toBeVisible();
  await expect.element(menu.getByRole("separator")).toBeVisible();
  const note = menu.getByRole("menuitem", { name: /Note…/ });
  await expect.element(note.getByText("⌥⇧N", { exact: true })).toBeVisible();
  expect(
    Array.from(menu.element().querySelectorAll('[role="menuitem"], [role="separator"]'), (item) =>
      item.getAttribute("role") === "separator" ? "|" : item.textContent,
    ),
  ).toEqual(["Files…", "Folder…", "|", "Note…⌥⇧N"]);
  await userEvent.click(note);

  expect(onPickNote).toHaveBeenCalledOnce();
  expect(onOpenPicker).not.toHaveBeenCalled();
  expect(onPickFolder).not.toHaveBeenCalled();
});

it("offers notes without a folder and omits the shortcut when it is unassigned", async () => {
  const onOpenPicker = vi.fn();
  await using _screen = await render(
    <ComposerAttachButton
      onOpenPicker={onOpenPicker}
      onPickNote={vi.fn()}
      noteShortcutLabel={null}
    />,
  );

  await userEvent.click(page.getByRole("button", { name: "Attach files or a note" }));
  const menu = page.getByRole("menu");
  await expect.element(menu.getByRole("menuitem", { name: "Note…", exact: true })).toBeVisible();
  await expect.element(menu.getByRole("menuitem", { name: "Folder…" })).not.toBeInTheDocument();
  expect(menu.element().querySelector("kbd")).toBeNull();
  await userEvent.click(menu.getByRole("menuitem", { name: "Files…" }));
  expect(onOpenPicker).toHaveBeenCalledOnce();
});

it("opens the file picker directly when there are no other choices", async () => {
  const onOpenPicker = vi.fn();
  await using _screen = await render(<ComposerAttachButton onOpenPicker={onOpenPicker} />);

  await userEvent.click(page.getByRole("button", { name: "Attach files", exact: true }));
  expect(onOpenPicker).toHaveBeenCalledOnce();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
});

function openNote(key: string, title: string): IssueListEntry {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    projectId: PROJECT_ID,
    projectTitle: "Widgets",
    state: { category: "open", name: "Open" },
    createdAt: "2026-06-12T18:08:00.000Z",
    updatedAt: "2026-06-12T18:08:00.000Z",
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  };
}

const checklist = openNote("checklist", "Tighten the release checklist");
const onboarding = openNote("onboarding", "Sketch the onboarding copy");

function installStylesheet() {
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function setupThread(
  name: string,
  supportsNotes: boolean,
  projectMissing = false,
  newThread = false,
) {
  appAtomRegistry.reset();
  const styles = installStylesheet();
  const thread = threadWithHistory(name, 1);
  const environment = installFakeEnvironment([
    supportsNotes
      ? { ...thread, issues: [{ ...checklist, source: "manual", linkedAt: checklist.createdAt }] }
      : thread,
  ]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("paperclip-without-project");
  if (projectMissing) {
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        scopeProjectRef(ENVIRONMENT_ID, ProjectId.make("missing-project")),
        draftId,
      );
  }
  if (newThread) {
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: thread.id,
      });
  }
  const location =
    projectMissing || newThread ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [location] }));
  return {
    router,
    [Symbol.dispose]: () => {
      styles[Symbol.dispose]();
      environment[Symbol.dispose]();
    },
  };
}

function dispatchAttachNote(target: Element, repeat = false) {
  return target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "˜",
      code: "KeyN",
      altKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
      repeat,
    }),
  );
}

it.each(["paperclip", "shortcut"] as const)(
  "opens above the composer from the %s, inserts two notes at the caret, and restores focus",
  async (entryPoint) => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    using setup = setupThread(`paperclip-${entryPoint}`, true);
    using _notes = answerRpc(WS_METHODS.issuesList, () =>
      Effect.succeed({
        entries: [checklist, onboarding],
        errors: [],
        viewers: {},
        trackers: [],
        nextCursors: {},
      }),
    );
    await setup.router.load();
    await using _screen = await render(<AppRoot router={setup.router} />, {
      // AppRoot supplies the chat route and its connection.
      router: false,
    });
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await cdp().send("Input.insertText", { text: "Before after" });
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
    if (entryPoint === "paperclip") {
      await userEvent.click(page.getByRole("button", { name: "Attach files or a note" }));
      await userEvent.click(page.getByRole("menuitem", { name: /Note…/ }));
    } else {
      await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
    }
    const search = page.getByPlaceholder("Search notes");
    await expect.element(search).toHaveFocus();
    expect(search.element().getBoundingClientRect().bottom).toBeLessThan(
      editor.element().getBoundingClientRect().top,
    );

    const note = (title: string) => page.getByRole("option", { name: new RegExp(title) });
    await userEvent.click(note(checklist.title));
    await userEvent.click(note(onboarding.title));
    await userEvent.click(page.getByRole("button", { name: /Attach 2 notes/ }));

    await expect.element(search).not.toBeInTheDocument();
    await expect.element(editor).toHaveFocus();
    expect(editor.getByRole("group", { name: `Note, ${checklist.title}` }).elements()).toHaveLength(
      1,
    );
    expect(
      editor.getByRole("group", { name: `Note, ${onboarding.title}` }).elements(),
    ).toHaveLength(1);
    expect(editor.element().textContent?.trim().replace(/\s+/g, " ")).toBe(
      "Before Tighten the release checklist Sketch the onboarding copy after",
    );
  },
);

it("keeps the picker below the top bar in a new-thread draft on a short window", async () => {
  await page.viewport(1280, 360);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  using setup = setupThread("paperclip-short-window", true, false, true);
  using _notes = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed({
      entries: [checklist, onboarding],
      errors: [],
      viewers: {},
      trackers: [],
      nextCursors: {},
    }),
  );
  await setup.router.load();
  await using _screen = await render(<AppRoot router={setup.router} />, {
    // AppRoot supplies the chat route and its connection.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  await expect.element(page.getByPlaceholder("Search notes")).toHaveFocus();
  const header = document.querySelector("[data-chat-header]");
  const layer = document.querySelector("[data-composer-drawer-layer]");
  expect(header?.getBoundingClientRect().bottom).toBeGreaterThan(0);
  expect(layer?.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    header?.getBoundingClientRect().bottom ?? Number.POSITIVE_INFINITY,
  );
});

it("measures the top bar when the picker opens and on resize, not on every scroll", async () => {
  await page.viewport(1280, 360);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  using setup = setupThread("paperclip-measure-once", true, false, true);
  using _notes = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed({
      entries: [checklist],
      errors: [],
      viewers: {},
      trackers: [],
      nextCursors: {},
    }),
  );
  await setup.router.load();
  await using _screen = await render(<AppRoot router={setup.router} />, {
    // AppRoot supplies the chat route and its connection.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  await expect.element(page.getByPlaceholder("Search notes")).toHaveFocus();

  using probes = vi.spyOn(document.body, "append");
  await act(() => {
    window.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("scroll"));
  });
  expect(probes).not.toHaveBeenCalled();
});

it("replaces the @ menu, returns focus on Escape, and gives quick capture its own focus", async () => {
  await page.viewport(1280, 800);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  using setup = setupThread("paperclip-dismiss", true);
  using _notes = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed({ entries: [], errors: [], viewers: {}, trackers: [], nextCursors: {} }),
  );
  await setup.router.load();
  await using _screen = await render(<AppRoot router={setup.router} />, {
    // AppRoot supplies the chat route and its connection.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await cdp().send("Input.insertText", { text: "@" });
  await expect.element(editor).toHaveTextContent("@");
  const drawers = () => document.querySelectorAll("[data-composer-drawer-layer]");
  await expect.poll(() => drawers().length).toBe(1);
  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  const search = page.getByPlaceholder("Search notes");
  await expect.element(search).toHaveFocus();
  await act(() => dispatchAttachNote(search.element(), true));
  expect(drawers()).toHaveLength(1);
  await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("@");
  expect(drawers()).toHaveLength(0);

  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  await expect.element(search).toHaveFocus();
  await userEvent.click(page.getByRole("button", { name: "New note", exact: true }));
  await expect.element(search).not.toBeInTheDocument();
  const dialog = page.getByRole("dialog", { name: "New note" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByRole("textbox", { name: "Title", exact: true })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("keeps plain Option+N on quick capture without opening the picker", async () => {
  await page.viewport(1280, 800);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  using setup = setupThread("paperclip-quick-capture", true);
  const uninstall = installCommandPaletteCommands(setup.router);
  using _commands = { [Symbol.dispose]: uninstall };
  using _notes = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed({ entries: [], errors: [], viewers: {}, trackers: [], nextCursors: {} }),
  );
  await setup.router.load();
  await using _screen = await render(<AppRoot router={setup.router} />, {
    // AppRoot supplies the chat route and its connection.
    router: false,
  });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await act(() =>
    editor.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Dead",
        code: "KeyN",
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );

  const dialog = page.getByRole("dialog", { name: "New note" });
  await expect.element(dialog).toBeVisible();
  await expect.element(page.getByPlaceholder("Search notes")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it.each(["no issues capability", "no project"] as const)(
  "keeps the file button and lets the shortcut through with %s",
  async (reason) => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    using setup = setupThread(
      `paperclip-${reason.replaceAll(" ", "-")}`,
      reason === "no project",
      reason === "no project",
    );
    await setup.router.load();
    await using _screen = await render(<AppRoot router={setup.router} />, {
      // AppRoot supplies the chat route and its connection.
      router: false,
    });
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Attach files", exact: true }))
      .toBeVisible();
    await act(() => expect(dispatchAttachNote(editor.element())).toBe(true));
    await expect.element(page.getByPlaceholder("Search notes")).not.toBeInTheDocument();
  },
);

async function renderThreadWithNotes(name: string, entries: ReadonlyArray<IssueListEntry>) {
  await page.viewport(1280, 800);
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const setup = setupThread(name, true);
  const notes = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed({
      entries: [...entries],
      errors: [],
      viewers: {},
      trackers: [],
      nextCursors: {},
    }),
  );
  await setup.router.load();
  const screen = await render(<AppRoot router={setup.router} />, {
    // AppRoot supplies the chat route and its connection.
    router: false,
  });
  return {
    editor: page.getByTestId("composer-editor"),
    search: page.getByPlaceholder("Search notes"),
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      notes[Symbol.dispose]();
      setup[Symbol.dispose]();
      platform.mockRestore();
    },
  };
}

const drawerLayers = () => document.querySelectorAll("[data-composer-drawer-layer]");

it("closes the picker when the editor is clicked, and typing @ then offers the menu again", async () => {
  await using view = await renderThreadWithNotes("picker-click-away", [checklist]);
  const { editor, search } = view;
  await userEvent.click(editor);
  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  await expect.element(search).toHaveFocus();

  await userEvent.click(editor);
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(editor).toHaveFocus();

  await cdp().send("Input.insertText", { text: "@" });
  await expect.poll(() => drawerLayers().length).toBe(1);
  await expect.element(page.getByText("Notes", { exact: true })).toBeVisible();
  await expect.element(page.getByText(checklist.title, { exact: true })).toBeVisible();
});

it("closes the picker and returns focus to the editor when Shift+Tab leaves its search box", async () => {
  await using view = await renderThreadWithNotes("picker-shift-tab", [checklist]);
  const { editor, search } = view;
  await userEvent.click(editor);
  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  await expect.element(search).toHaveFocus();

  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(editor).toHaveFocus();
  expect(drawerLayers()).toHaveLength(0);
});

it("keeps focus inside the paperclip menu opened while the picker is open", async () => {
  await using view = await renderThreadWithNotes("picker-paperclip-menu", [checklist]);
  const { editor, search } = view;
  await userEvent.click(editor);
  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  await expect.element(search).toHaveFocus();

  await userEvent.click(page.getByRole("button", { name: "Attach files or a note" }));
  const menu = page.getByRole("menu");
  await expect.element(menu).toBeVisible();
  await expect.element(search).not.toBeInTheDocument();
  await expect.poll(() => menu.element().contains(document.activeElement)).toBe(true);

  const highlighted = () => menu.element().querySelector("[data-highlighted]")?.textContent;
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(highlighted).toContain("Files…");
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(highlighted).toContain("Note…");
  expect(menu.element().contains(document.activeElement)).toBe(true);
  expect(editor.element()).not.toBe(document.activeElement);
});

it("closes the picker on Escape pressed in the editor", async () => {
  await using view = await renderThreadWithNotes("picker-escape-editor", [checklist]);
  const { editor, search } = view;
  await userEvent.click(editor);
  await act(() => expect(dispatchAttachNote(editor.element())).toBe(false));
  await expect.element(search).toBeVisible();

  await act(() => {
    editor
      .element()
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
  });
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(editor).toHaveFocus();
});

it("lets Alt+Shift+N through when the key is pressed inside the quick-note dialog", async () => {
  await using view = await renderThreadWithNotes("picker-behind-dialog", []);
  await userEvent.click(view.editor);
  await act(() => expect(dispatchAttachNote(view.editor.element())).toBe(false));
  await userEvent.click(page.getByRole("button", { name: "New note", exact: true }));
  const title = page
    .getByRole("dialog", { name: "New note" })
    .getByRole("textbox", { name: "Title", exact: true });
  await expect.element(title).toHaveFocus();

  await act(() => expect(dispatchAttachNote(title.element())).toBe(true));
  await expect.element(view.search).not.toBeInTheDocument();
  expect(drawerLayers()).toHaveLength(0);
});
