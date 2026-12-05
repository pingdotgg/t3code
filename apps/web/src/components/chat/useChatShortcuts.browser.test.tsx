import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { dismissContextMenu, showContextMenuFallback } from "~/contextMenuFallback";
import { isPreviewFocused } from "~/lib/previewFocus";
import { registerCommands } from "~/shortcuts/dispatcher";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { render } from "../../../test/render";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { RightPanelSheet } from "../RightPanelSheet";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup } from "../ui/popover";
import type { ChatComposerHandle } from "./ChatComposer";
import { composerFloatingLayerProps } from "./composerEventScope";
import { ThreadFindBar } from "./ThreadFindBar";
import { useChatShortcuts } from "./useChatShortcuts";

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

const focusOnMount = (element: HTMLElement | null) => element?.focus();

const ctrl = (key: string, command: KeybindingCommand, shiftKey = false) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey, altKey: false, modKey: false },
});

// Stands in for the right panel's launcher, which needs the whole app around it. Like the
// real one it takes focus, advertises its letters in `data-surface-launcher-keys`, and
// claims one from its own window capture listener unless the key was already handled.
function Launcher(props: { keys: string; received: string[] }) {
  useEffect(() => {
    const claim = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const key = surfaceShortcutKey(event);
      if (key === null || !props.keys.toLowerCase().includes(key)) return;
      event.preventDefault();
      props.received.push(event.key);
    };
    window.addEventListener("keydown", claim, true);
    return () => window.removeEventListener("keydown", claim, true);
  }, [props.keys, props.received]);
  return (
    <div
      ref={focusOnMount}
      tabIndex={0}
      aria-label="Open a surface"
      data-surface-launcher-keys={props.keys}
    />
  );
}

// The chat's shortcut listener registers when the chat mounts, so a launcher that opens
// later registers after it. Tests mount the chat first and add the launcher by rerendering.
function Chat(props: {
  composerKeys: string[];
  launcher?: { keys: string; received: string[] };
  finds?: string[];
  toggles?: string[];
  stops?: string[];
  findCloses?: string[];
  scriptKeybindings?: ResolvedKeybindingsConfig;
  scriptsRan?: string[];
  queued?: string[];
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [
      ctrl("f", "chat.find"),
      ctrl("m", "modelPicker.toggle", true),
      ctrl("x", "thread.stop", true),
      ...compileResolvedKeybindingsConfig([
        { key: "ctrl+shift+enter", command: "thread.steerQueuedMessage" },
        { key: "alt+arrowup", command: "thread.editQueuedMessage" },
      ]),
    ],
    scriptKeybindings: props.scriptKeybindings ?? [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: props.findCloses !== undefined,
    // The stand-in composer implements only the methods these shortcut tests invoke.
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.composerKeys.push(key);
          return true;
        },
        isModelPickerOpen: () => false,
        toggleModelPicker: () => void props.toggles?.push("main"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("main"),
    commands: {
      "chat.find": () => void props.finds?.push("main"),
      "thread.stop": () => void props.stops?.push("main"),
      "thread.steerQueuedMessage": () => void props.queued?.push("main steer"),
      "thread.editQueuedMessage": () => void props.queued?.push("main edit"),
    },
    fallback: (command) =>
      props.scriptsRan ? () => void props.scriptsRan?.push(command) : undefined,
  });
  return props.launcher ? <Launcher {...props.launcher} /> : null;
}

// router: false because the chat shortcuts and the launcher stand-in never navigate.
const options = { router: false } as const;

it("leaves the launcher's letters to the launcher, in either case", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("tT");

  expect(received).toEqual(["t", "T"]);
  expect(composerKeys).toEqual([]);
});

it("still types other letters into the composer while the launcher is open", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("a");

  expect(composerKeys).toEqual(["a"]);
  expect(received).toEqual([]);
});

it("leaves a non-Latin launcher letter to the launcher by its physical key", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  // Playwright cannot press a key its US layout lacks, so send what a Ukrainian T key sends.
  const event = new KeyboardEvent("keydown", {
    key: "\u0435",
    code: "KeyT",
    bubbles: true,
    cancelable: true,
  });
  (document.activeElement ?? document.body).dispatchEvent(event);

  expect(composerKeys).toEqual([]);
  expect(received).toEqual(["\u0435"]);
});

it.each([
  { key: "b", code: "KeyN", composer: [], launcher: ["b"] },
  { key: "x", code: "KeyB", composer: ["x"], launcher: [] },
  { key: "è", code: "KeyT", composer: ["è"], launcher: [] },
])("routes $key on $code by the typed letter", async ({ key, code, composer, launcher }) => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(event);

  expect(composerKeys).toEqual(composer);
  expect(received).toEqual(launcher);
});

function UnavailableTerminalCommand({
  command,
  owner,
}: {
  command: KeybindingCommand;
  owner: "drawer" | "right-panel" | null;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: compileResolvedKeybindingsConfig([
      { key: command === "terminal.previous" ? "cmd+shift+[" : "cmd+shift+]", command },
    ]),
    scriptKeybindings: [],
    getShortcutContext: () => ({ ...shortcutContext, terminalFocus: owner !== null }),
    threadFindActive: false,
    composerRef: { current: null },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: { [command]: () => false },
    fallback: () => undefined,
  });
  return (
    <div data-terminal-owner={owner ?? undefined}>
      <input ref={focusOnMount} />
    </div>
  );
}

it.each([
  ["terminal.previous", "drawer", true],
  ["terminal.next", "drawer", true],
  ["terminal.new", "drawer", false],
  ["terminal.previous", "right-panel", true],
  ["terminal.next", "right-panel", true],
  ["terminal.previous", null, false],
  ["terminal.next", null, false],
] as const)("handles unavailable %s with focus owner %s", async (command, owner, prevented) => {
  await using screen = await render(
    <UnavailableTerminalCommand command={command} owner={owner} />,
    options,
  );
  const input = screen.container.querySelector("input")!;
  const received: string[] = [];
  input.addEventListener("keydown", (event) => received.push(event.key));
  const previous = command === "terminal.previous";
  const key = previous ? "{" : "}";
  const event = new KeyboardEvent("keydown", {
    key,
    code: previous ? "BracketLeft" : "BracketRight",
    shiftKey: true,
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(prevented);
  expect(received).toEqual(prevented ? [] : [key]);
});

const sideChatKeybindings: ResolvedKeybindingsConfig = [
  ctrl("m", "modelPicker.toggle", true),
  ctrl("x", "thread.stop", true),
  // The default find and queue rules, with ctrl for mod so they match on every platform.
  ...compileResolvedKeybindingsConfig([
    { key: "ctrl+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
    { key: "ctrl+shift+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
    { key: "alt+arrowup", command: "thread.editQueuedMessage", when: "composerFocus" },
  ]),
];

// A side chat in the main chat's right panel: only its pane's find and queue, and its composer's
// own chords. Passing `findCloses` opens its find.
function SideChat(props: {
  toggles: string[];
  stops: string[];
  finds?: string[];
  findCloses?: string[];
  queued?: string[];
}) {
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
  useChatShortcuts({
    enabled: false,
    embedded: true,
    composerElement,
    keybindings: sideChatKeybindings,
    scriptKeybindings: [],
    getShortcutContext: () => ({
      ...shortcutContext,
      previewFocus: isPreviewFocused(),
      composerFocus: document.activeElement?.getAttribute("aria-label") === "Side chat composer",
    }),
    threadFindActive: props.findCloses !== undefined,
    composerRef: {
      current: {
        isModelPickerOpen: () => false,
        toggleModelPicker: () => props.toggles.push("model"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("side"),
    commands: {
      "thread.stop": () => void props.stops.push("stop"),
      "chat.find": () => void props.finds?.push("side"),
      "thread.steerQueuedMessage": () => void props.queued?.push("side steer"),
      "thread.editQueuedMessage": () => void props.queued?.push("side edit"),
    },
    fallback: () => undefined,
  });
  return (
    <>
      <div data-preview-panel-mode="inline">
        <div data-side-chat-pane>
          <input aria-label="Side chat find" />
          <div tabIndex={0} aria-label="Side chat timeline">
            Conversation
          </div>
          <Menu>
            <MenuTrigger>Side chat actions</MenuTrigger>
            <MenuPopup>
              <MenuItem>Copy</MenuItem>
            </MenuPopup>
          </Menu>
          <div ref={setComposerElement}>
            <textarea aria-label="Side chat composer" />
          </div>
        </div>
      </div>
      <textarea aria-label="Main composer" />
    </>
  );
}

it("runs a side chat's composer chords only from its composer, and never thread.stop", async () => {
  const toggles: string[] = [];
  const stops: string[] = [];
  await using screen = await render(<SideChat toggles={toggles} stops={stops} />, options);

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}{/Control}");
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");

  expect(toggles).toEqual(["model"]);
  expect(stops).toEqual([]);
});

it("opens the side chat's own find for mod+F anywhere in its pane, not the main chat's", async () => {
  const finds: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} finds={finds} />
      <SideChat toggles={[]} stops={[]} finds={finds} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}f{/Control}");
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}f{/Control}");

  expect(finds).toEqual(["side", "side"]);
});

it("steers and edits the side chat's own queue from its pane, not the main chat's", async () => {
  const queued: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} queued={queued} />
      <SideChat toggles={[]} stops={[]} queued={queued} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");

  expect(queued).toEqual(["side steer", "side edit", "side steer"]);
});

function PortalledPopup(props: { label: string; composerLayer?: boolean }) {
  return createPortal(
    <div {...(props.composerLayer ? composerFloatingLayerProps : undefined)}>
      <input aria-label={props.label} />
    </div>,
    document.body,
  );
}

it("routes shortcuts in portalled popups to the chat that opened them", async () => {
  const toggles: string[] = [];
  const finds: string[] = [];
  const stops: string[] = [];
  const findCloses: string[] = [];
  await using screen = await render(
    <>
      <Chat
        composerKeys={[]}
        toggles={toggles}
        finds={finds}
        stops={stops}
        findCloses={findCloses}
      />
      <SideChat toggles={toggles} stops={stops} finds={finds} />
      <PortalledPopup label="Composer popup" composerLayer />
      <PortalledPopup label="Non-composer popup" />
      {createPortal(<span tabIndex={0} data-base-ui-focus-guard="" />, document.body)}
    </>,
    options,
  );

  // Side chat owns portalled composer floating layers across Base UI focus-guard wraps.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  document.querySelector<HTMLElement>("[data-base-ui-focus-guard]")?.focus();
  await userEvent.click(screen.getByLabelText("Composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}f{/Control}{Escape}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model"]);
    expect(finds).toEqual(["side"]);
  });

  // Focusing the main chat hands composer popups back to the main chat.
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.click(screen.getByLabelText("Composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main"]);
    expect(finds).toEqual(["side", "main"]);
  });

  // A menu the side chat opened portals out of its pane and keeps its keys from both chats.
  await userEvent.click(screen.getByRole("button", { name: "Side chat actions" }));
  await expect.element(screen.getByRole("menuitem", { name: "Copy" })).toBeVisible();
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main"]);
    expect(finds).toEqual(["side", "main"]);
  });
  await expect.element(screen.getByRole("menu")).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("menuitem", { name: "Copy" })).not.toBeInTheDocument();

  // Portalled elements that are not popups still route to the main chat.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.click(screen.getByLabelText("Non-composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main"]);
    expect(finds).toEqual(["side", "main", "main"]);
  });

  // Blurring out of the side chat to document.body lets a main shortcut reclaim popup ownership.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main", "main"]);
  });
  (screen.getByLabelText("Composer popup").element() as HTMLElement).focus();
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main", "main", "main"]);
    expect(finds).toEqual(["side", "main", "main", "main"]);
    expect(stops).toEqual([]);
    expect(findCloses).toEqual([]);
  });
});

it("closes the side chat's find for Escape in its find input and elsewhere in its pane", async () => {
  const findCloses: string[] = [];
  await using screen = await render(
    <SideChat toggles={[]} stops={[]} findCloses={findCloses} />,
    options,
  );
  // Stands in for the narrow right panel sheet, which also closes on an Escape that reaches it.
  const sheetEscapes: string[] = [];
  const onSheetKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") sheetEscapes.push("sheet");
  };
  document.addEventListener("keydown", onSheetKeyDown);
  using _sheet = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", onSheetKeyDown),
  };

  await userEvent.click(screen.getByLabelText("Side chat find"));
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Escape}");

  expect(findCloses).toEqual(["side", "side"]);
  expect(sheetEscapes).toEqual([]);
});

const ctrlAlt = (key: string, command: KeybindingCommand) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey: false, altKey: true, modKey: false },
});

// The main chat's window listener while focus sits in a side chat pane in its right panel.
function ChatWithSideChatPane(props: { ran: string[] }) {
  useChatShortcuts({
    enabled: true,
    keybindings: [
      ctrlAlt("b", "rightPanel.toggle"),
      ctrlAlt("k", "rightPanel.close"),
      ctrlAlt("e", "rightPanel.toggleMaximized"),
      ctrl("j", "terminal.toggle"),
      ctrl("x", "thread.stop", true),
    ],
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.ran.push(`typed ${key}`);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {
      "rightPanel.toggle": () => void props.ran.push("toggle"),
      "rightPanel.close": () => void props.ran.push("close"),
      "rightPanel.toggleMaximized": () => void props.ran.push("maximize"),
      "terminal.toggle": () => void props.ran.push("terminal"),
      "thread.stop": () => void props.ran.push("stop"),
    },
    fallback: () => undefined,
  });
  return (
    <div data-side-chat-pane>
      <div role="region" aria-label="Conversation" tabIndex={0}>
        A side chat message
      </div>
      <textarea aria-label="Message Side chat" />
    </div>
  );
}

it("runs right panel commands from inside a side chat pane, but not thread commands", async () => {
  const ran: string[] = [];
  await using screen = await render(<ChatWithSideChatPane ran={ran} />, options);

  await userEvent.click(screen.getByLabelText("Message Side chat"));
  await userEvent.keyboard("{Control>}{Alt>}BK{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
  await userEvent.click(screen.getByRole("region", { name: "Conversation" }));
  await userEvent.keyboard("{Control>}{Alt>}B{/Alt}{/Control}");
  await userEvent.keyboard("q");

  expect(ran).toEqual(["toggle", "close", "toggle"]);
});

it("leaves the right panel alone while a context menu has focus", async () => {
  const ran: string[] = [];
  await using _screen = await render(<ChatWithSideChatPane ran={ran} />, options);
  const menu = showContextMenuFallback([{ id: "close", label: "Close" }]);
  try {
    await expect.element(page.getByRole("menu", { name: "Context menu" })).toHaveFocus();
    await userEvent.keyboard("{Control>}{Alt>}BKE{/Alt}{/Control}");
    await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
    expect(ran).toEqual(["stop"]);
  } finally {
    dismissContextMenu();
    await menu;
  }
});

it("leaves the right panel and terminal alone while a dialog is open", async () => {
  const ran: string[] = [];
  const view = (dialogOpen: boolean) => (
    <>
      <ChatWithSideChatPane ran={ran} />
      <RightPanelSheet open={!dialogOpen} animationDurationMs={0} onClose={() => {}}>
        <div>Panel</div>
      </RightPanelSheet>
      {dialogOpen ? (
        <Dialog open>
          <DialogPopup aria-label="Commit changes">
            <input aria-label="Commit message" />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
  await using screen = await render(view(true), options);
  await expect.element(page.getByLabelText("Commit message")).toHaveFocus();
  await userEvent.keyboard("{Control>}{Alt>}BKE{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}j{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
  await vi.waitFor(() => expect(ran).toEqual(["stop"]));

  await screen.rerender(view(false));
  await expect
    .element(page.getByRole("dialog", { name: "Commit changes" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog", { name: "Workspace panel" })).toBeVisible();
  await userEvent.keyboard("{Control>}{Alt>}BKE{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}j{/Control}");
  await vi.waitFor(() => expect(ran).toEqual(["stop", "toggle", "close", "maximize", "terminal"]));
});

it("lets Escape close the narrow right panel instead of stopping the thread", async () => {
  const ran: string[] = [];
  function ChatWithEscapeStop() {
    const [open, setOpen] = useState(true);
    useChatShortcuts({
      enabled: true,
      keybindings: compileResolvedKeybindingsConfig([{ key: "escape", command: "thread.stop" }]),
      scriptKeybindings: [],
      getShortcutContext: () => shortcutContext,
      threadFindActive: false,
      composerRef: { current: null },
      branchToolbarRef: { current: null },
      closeThreadFind: () => {},
      commands: { "thread.stop": () => void ran.push("stop") },
      fallback: () => undefined,
    });
    return (
      <RightPanelSheet
        open={open}
        animationDurationMs={0}
        onClose={() => {
          ran.push("close");
          setOpen(false);
        }}
      >
        <button type="button">Close Files</button>
      </RightPanelSheet>
    );
  }
  await using _screen = await render(<ChatWithEscapeStop />, options);
  const panel = page.getByRole("dialog", { name: "Workspace panel" });
  const closeFiles = panel.getByRole("button", { name: "Close Files" });
  (closeFiles.element() as HTMLElement).focus();
  await expect.element(closeFiles).toHaveFocus();

  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() => expect(ran).toEqual(["close"]));
  await expect.element(panel).not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() => expect(ran).toEqual(["close", "stop"]));
});

it.each(["video", "audio"] as const)(
  "leaves keys to a focused %s player with controls",
  async (media) => {
    const composerKeys: string[] = [];
    await using _screen = await render(
      <>
        <Chat composerKeys={composerKeys} />
        {media === "video" ? (
          <video ref={focusOnMount} controls />
        ) : (
          <audio ref={focusOnMount} controls />
        )}
      </>,
      options,
    );

    await userEvent.keyboard(" m");
    expect(composerKeys).toEqual([]);

    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard("a");
    expect(composerKeys).toEqual(["a"]);
  },
);

it("leaves keys alone while a fallback context menu is open", async () => {
  const composerKeys: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={composerKeys} />
      <div ref={focusOnMount} role="menu" data-context-menu="true" tabIndex={-1} />
    </>,
    options,
  );

  await userEvent.keyboard("a");
  expect(composerKeys).toEqual([]);

  await screen.rerender(<Chat composerKeys={composerKeys} />);
  await userEvent.keyboard("a");
  expect(composerKeys).toEqual(["a"]);
});

it("leaves project-script shortcuts alone inside a keybinding capture field", async () => {
  const scriptsRan: string[] = [];
  const prevented: boolean[] = [];
  await using screen = await render(
    <>
      <Chat
        composerKeys={[]}
        scriptKeybindings={[ctrl("y", "script.build.run", true)]}
        scriptsRan={scriptsRan}
      />
      <input
        ref={focusOnMount}
        aria-label="Keybinding"
        data-keybinding-capture=""
        readOnly
        onKeyDown={(event) => {
          if (event.key.toLowerCase() === "y") prevented.push(event.defaultPrevented);
        }}
      />
      <button type="button">Outside</button>
    </>,
    options,
  );

  await userEvent.keyboard("{Control>}{Shift>}Y{/Shift}{/Control}");
  expect(scriptsRan).toEqual([]);
  expect(prevented).toEqual([false]);

  await userEvent.click(screen.getByRole("button", { name: "Outside" }));
  await userEvent.keyboard("{Control>}{Shift>}Y{/Shift}{/Control}");
  expect(scriptsRan).toEqual(["script.build.run"]);
});

it("closes an open menu when modelPicker.toggle opens and toggles the picker off on a second press", async () => {
  function MenuAndPicker() {
    const [open, setOpen] = useState(false);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    useChatShortcuts({
      enabled: true,
      keybindings: [ctrl("m", "modelPicker.toggle", true)],
      scriptKeybindings: [],
      getShortcutContext: () => shortcutContext,
      threadFindActive: false,
      composerRef: {
        current: {
          isModelPickerOpen: () => open,
          toggleModelPicker: () => setOpen((wasOpen) => !wasOpen),
        } as Partial<ChatComposerHandle> as ChatComposerHandle,
      },
      branchToolbarRef: { current: null },
      closeThreadFind: () => {},
      commands: {},
      fallback: () => undefined,
    });
    return (
      <>
        <Menu>
          <MenuTrigger>Actions</MenuTrigger>
          <MenuPopup>
            <MenuItem>Rename</MenuItem>
          </MenuPopup>
        </Menu>
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverPopup initialFocus={searchInputRef}>
            <input ref={searchInputRef} placeholder="Search models..." />
          </PopoverPopup>
        </Popover>
      </>
    );
  }

  await using screen = await render(<MenuAndPicker />, options);
  await userEvent.click(screen.getByRole("button", { name: "Actions" }));
  const item = page.getByRole("menuitem", { name: "Rename" });
  await expect.element(item).toBeVisible();

  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  const searchInput = page.getByPlaceholder("Search models...");
  await expect.element(item).not.toBeInTheDocument();
  await expect.element(searchInput).toHaveFocus();

  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  await expect.element(searchInput).not.toBeInTheDocument();
});

function ChatWithFind(props: { branchOpens: string[]; steps: number[] }) {
  useChatShortcuts({
    enabled: true,
    keybindings: compileResolvedKeybindingsConfig([
      { key: "mod+shift+g", command: "composer.branch", when: "!terminalFocus" },
    ]),
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: true,
    composerRef: { current: null },
    branchToolbarRef: {
      current: {
        openBranchPicker: () => void props.branchOpens.push("open"),
      } as Partial<BranchToolbarHandle> as BranchToolbarHandle,
    },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return (
    <>
      <textarea aria-label="Composer" />
      <input type="search" aria-label="Search threads" />
      <ThreadFindBar
        open
        query="needle"
        matchCount={3}
        status={null}
        onRetry={() => {}}
        activeIndex={0}
        navigationId={1}
        settled
        focusRequestId={1}
        onQueryChange={() => {}}
        onNext={() => void props.steps.push(1)}
        onPrevious={() => void props.steps.push(-1)}
        onClose={() => {}}
      />
    </>
  );
}

it("steps an open find on Mod+G and Mod+Shift+G ahead of the branch picker chord", async () => {
  // appInit installs the command dispatcher before any chat mounts.
  using _dispatcher = { [Symbol.dispose]: registerCommands({}) };
  const mod = navigator.platform.toLowerCase().includes("mac") ? "Meta" : "Control";
  const branchOpens: string[] = [];
  const steps: number[] = [];
  await using _screen = await render(
    <ChatWithFind branchOpens={branchOpens} steps={steps} />,
    options,
  );
  await expect.element(page.getByRole("searchbox", { name: "Find in thread" })).toHaveFocus();

  await userEvent.keyboard(`{${mod}>}g{/${mod}}`);
  await userEvent.keyboard(`{${mod}>}{Shift>}G{/Shift}{/${mod}}`);
  await userEvent.click(page.getByRole("textbox", { name: "Composer" }));
  await userEvent.keyboard(`{${mod}>}{Shift>}G{/Shift}{/${mod}}`);
  expect(steps).toEqual([1, -1, -1]);
  expect(branchOpens).toEqual([]);

  await userEvent.click(page.getByRole("searchbox", { name: "Search threads" }));
  await userEvent.keyboard(`{${mod}>}g{/${mod}}`);
  expect(steps).toEqual([1, -1, -1]);
});
