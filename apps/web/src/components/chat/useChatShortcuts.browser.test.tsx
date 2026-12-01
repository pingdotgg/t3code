import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type KeybindingCommand,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { isPreviewFocused } from "~/lib/previewFocus";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { render } from "../../../test/render";
import type { BranchToolbarHandle } from "../BranchToolbar";
import { RightPanelSheet } from "../RightPanelSheet";
import { Dialog, DialogPopup } from "../ui/dialog";
import type { ChatComposerHandle } from "./ChatComposer";
import { ThreadFindBar } from "./ThreadFindBar";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import { composerFloatingLayerProps } from "./composerEventScope";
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

const stopBindings = DEFAULT_RESOLVED_KEYBINDINGS.filter(
  (binding) => binding.command === "thread.stop",
);

// The chat's shortcut listener registers when the chat mounts, so a launcher that opens
// later registers after it. Tests mount the chat first and add the launcher by rerendering.
function Chat(props: {
  disabled?: boolean;
  composerKeys: string[];
  launcher?: { keys: string; received: string[] };
  finds?: string[];
  toggles?: string[];
  stops?: string[];
  findCloses?: string[];
  scriptKeybindings?: ResolvedKeybindingsConfig;
  scriptsRan?: string[];
  contextReads?: string[];
  copied?: string[];
  previewFocus?: boolean;
}) {
  useChatShortcuts({
    enabled: !props.disabled,
    keybindings: [
      ...stopBindings,
      ctrl("f", "chat.find"),
      ctrl("m", "modelPicker.toggle", true),
      ctrl("x", "thread.stop", true),
      ctrl("k", "commandPalette.toggle"),
      ctrl("c", "thread.copyReference", true),
      ...compileResolvedKeybindingsConfig([
        { key: "mod+e", command: "chat.find", when: "composerFocus" },
      ]),
    ],
    scriptKeybindings: props.scriptKeybindings ?? [],
    getShortcutContext: (target) => {
      props.contextReads?.push("read");
      const composer =
        target instanceof Element &&
        (target.tagName === "TEXTAREA" || target.classList.contains("ProseMirror"));
      return {
        ...shortcutContext,
        previewFocus: props.previewFocus ?? shortcutContext.previewFocus,
        editableFocus: isEditableFocused(target),
        composerFocus: composer,
        composerEmpty: composer && ("value" in target ? !target.value : !target.textContent),
      };
    },
    threadFindActive: props.findCloses !== undefined,
    threadFindKey: "env-1:thread-1",
    // The stand-in composer implements only the methods these shortcut tests invoke.
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.composerKeys.push(key);
          return true;
        },
        toggleModelPicker: () => void props.toggles?.push("main"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("main"),
    commands: {
      "chat.find": () => void props.finds?.push("main"),
      "thread.copyReference": () => void props.copied?.push("main"),
      "thread.stop": () => void props.stops?.push("main"),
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

it("does not hijack typing into the composer while the preview panel has focus", async () => {
  const composerKeys: string[] = [];
  await using _screen = await render(<Chat composerKeys={composerKeys} previewFocus />, options);

  await userEvent.keyboard("a");

  expect(composerKeys).toEqual([]);
});

it("reads no context for a key bound only to commands it does not run", async () => {
  const contextReads: string[] = [];
  // Like the environment's real config, which is never empty and may bind project scripts.
  const scriptKeybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+k", command: "commandPalette.toggle" },
    { key: "ctrl+r", command: "script.dev.run" },
  ]);
  await using _screen = await render(
    <Chat composerKeys={[]} contextReads={contextReads} scriptKeybindings={scriptKeybindings} />,
    options,
  );

  await userEvent.keyboard("{Control>}k{/Control}");

  expect(contextReads).toEqual([]);
});

const sideChatKeybindings: ResolvedKeybindingsConfig = [
  ...stopBindings,
  ctrl("m", "modelPicker.toggle", true),
  ctrl("x", "thread.stop", true),
  ctrl("c", "thread.copyReference", true),
  // The default find rule, with ctrl for mod so it matches on every platform.
  ...compileResolvedKeybindingsConfig([
    { key: "ctrl+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
  ]),
];

// A side chat in the main chat's right panel: no window listeners, only its pane's find and its
// composer's own chords. Passing `findCloses` opens its find.
function SideChat(props: {
  toggles: string[];
  stops: string[];
  finds?: string[];
  findCloses?: string[];
  copied?: string[];
}) {
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
  useChatShortcuts({
    enabled: false,
    embedded: true,
    composerElement,
    keybindings: sideChatKeybindings,
    scriptKeybindings: [],
    getShortcutContext: (target) => ({
      ...shortcutContext,
      previewFocus: isPreviewFocused(),
      editableFocus: isEditableFocused(target),
      composerEmpty: true,
      composerFocus: document.activeElement?.getAttribute("aria-label") === "Side chat composer",
    }),
    threadFindActive: props.findCloses !== undefined,
    composerRef: {
      current: {
        toggleModelPicker: () => props.toggles.push("model"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("side"),
    commands: {
      "thread.stop": () => void props.stops.push("stop"),
      "thread.copyReference": () => void props.copied?.push("side"),
      "chat.find": () => void props.finds?.push("side"),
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
          <div ref={setComposerElement}>
            <textarea aria-label="Side chat composer" />
          </div>
        </div>
      </div>
      <textarea aria-label="Main composer" />
    </>
  );
}

it("runs a side chat's composer chords only from its composer, and never thread commands", async () => {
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

function PortalledPopup(props: { label: string; composerLayer?: boolean }) {
  return createPortal(
    <div {...(props.composerLayer ? composerFloatingLayerProps : undefined)}>
      <input aria-label={props.label} />
    </div>,
    document.body,
  );
}

it("routes shortcuts in portalled composer popups to the chat that opened them", async () => {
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

  // Non-composer popups (no floating-layer attribute) still route to the main chat.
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
      ctrlAlt("d", "diff.toggle"),
      ctrlAlt("i", "threadPanel.toggle"),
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
      "diff.toggle": () => void props.ran.push("diff"),
      "threadPanel.toggle": () => void props.ran.push("details"),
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

it("leaves the panels alone while a dialog is open", async () => {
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
  await userEvent.keyboard("{Control>}{Alt>}BKDI{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
  await vi.waitFor(() => expect(ran).toEqual(["stop"]));

  await screen.rerender(view(false));
  await expect
    .element(page.getByRole("dialog", { name: "Commit changes" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog", { name: "Workspace panel" })).toBeVisible();
  await userEvent.keyboard("{Control>}{Alt>}BKDI{/Alt}{/Control}");
  await vi.waitFor(() => expect(ran).toEqual(["stop", "toggle", "close", "diff", "details"]));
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

it("runs bare Escape stop only after inner Escape dismissals decline it", async () => {
  const stops: string[] = [];
  const findCloses: string[] = [];
  const props = { composerKeys: [], stops };
  await using screen = await render(
    <>
      <Chat {...props} />
      <button type="button" onKeyDown={(event) => event.preventDefault()}>
        Action
      </button>
    </>,
    options,
  );
  await userEvent.click(screen.getByRole("button", { name: "Action" }));
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);

  await screen.rerender(<Chat {...props} />);
  window.addEventListener(
    "keydown",
    (event) => {
      event.preventDefault();
      event.stopPropagation();
    },
    { capture: true, once: true },
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);

  await screen.rerender(
    <>
      <Chat {...props} />
      <div data-composer-stash-drawer="true" />
    </>,
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);

  await screen.rerender(<Chat {...props} findCloses={findCloses} />);
  await userEvent.keyboard("{Escape}");
  expect(findCloses).toEqual(["main"]);
  expect(stops).toEqual([]);

  await screen.rerender(
    <>
      <Chat {...props} />
      <textarea aria-label="Composer" />
    </>,
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
  const composer = screen.getByLabelText("Composer");
  await userEvent.click(composer);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main", "main"]);
  await composer.fill("draft");
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main", "main"]);
});

it("ignores threadFindActive on a disabled shortcut host when checking bare Escape stop", async () => {
  const stops: string[] = [];
  await using _screen = await render(
    <>
      <Chat composerKeys={[]} disabled findCloses={[]} />
      <Chat composerKeys={[]} stops={stops} />
    </>,
    options,
  );
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
});

it("consumes bare Escape when dismissing a live citation before stopping the run", async () => {
  const stops: string[] = [];
  const request = {
    key: "k1",
    citation: {
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("msg-1"),
      text: "quoted answer",
      start: 0,
      end: 13,
      prefix: "",
      suffix: "",
    },
  } as const;
  function Citation({ active }: { active: boolean }) {
    const { target, positioning, onListLoad } = useAssistantCitationTarget({
      request: active ? request : null,
      phase: active ? { _tag: "ready", rowId: "row-1" } : null,
      viewport: null,
      onManualNavigation: () => {},
    });
    return (
      <>
        <Chat composerKeys={[]} stops={stops} />
        <button type="button" onClick={onListLoad}>
          Load list
        </button>
        <button type="button" onClick={target?.onComplete}>
          {target && !positioning ? "Highlighted" : "Complete citation"}
        </button>
      </>
    );
  }
  await using screen = await render(<Citation active={false} />, options);
  await userEvent.click(screen.getByRole("button", { name: "Load list" }));
  await userEvent.click(screen.getByRole("button", { name: "Complete citation" }));
  await screen.rerender(<Citation active />);
  await userEvent.keyboard("{Enter}");
  const highlight = screen.getByRole("button", { name: "Highlighted" });
  await expect.element(highlight).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(highlight).not.toBeInTheDocument();
  expect(stops).toEqual([]);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
});

it("runs thread.copyReference for the side chat when focus is inside the side chat pane", async () => {
  const copied: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} copied={copied} />
      <SideChat toggles={[]} stops={[]} copied={copied} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}{Shift>}C{/Shift}{/Control}");
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.keyboard("{Control>}{Shift>}C{/Shift}{/Control}");

  expect(copied).toEqual(["side", "main"]);
});

function ChatWithFindBar(props: { branchOpens: string[]; steps: number[]; closed?: boolean }) {
  const stepRef = useChatShortcuts({
    enabled: true,
    keybindings: [ctrl("g", "composer.branch", true)],
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: !props.closed,
    composerRef: { current: null },
    branchToolbarRef: {
      // The stand-in branch toolbar implements only the method this test invokes.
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
      <ThreadFindBar
        open={!props.closed}
        stepRef={stepRef}
        query="clamp"
        matchCount={4}
        status={null}
        onRetry={() => {}}
        activeIndex={0}
        navigationId={1}
        settled
        focusRequestId={0}
        onQueryChange={() => {}}
        onStep={(step) => props.steps.push(step)}
        onClose={() => {}}
      />
    </>
  );
}

it("runs a custom Cmd+E binding in the composer when Find is closed", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const finds: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} finds={finds} />
      <textarea aria-label="Composer" />
    </>,
    options,
  );
  await userEvent.click(screen.getByLabelText("Composer"));
  await userEvent.keyboard("{Meta>}e{/Meta}");
  expect(finds).toEqual(["main"]);
});

it("steps an open find before the branch picker even after focus leaves the input", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  const branchOpens: string[] = [];
  const steps: number[] = [];
  await using screen = await render(
    <ChatWithFindBar branchOpens={branchOpens} steps={steps} />,
    options,
  );
  await userEvent.click(screen.getByRole("searchbox", { name: "Find in thread" }));
  await userEvent.keyboard("{Control>}g{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
  expect(steps).toEqual([1, -1]);
  expect(branchOpens).toEqual([]);

  await userEvent.click(screen.getByRole("button", { name: "Previous match" }));
  steps.length = 0;
  await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
  expect(steps).toEqual([-1]);

  const composer = screen.getByRole("textbox", { name: "Composer" });
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}g{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
  expect(steps).toEqual([-1, 1, -1]);
  await expect.element(composer).toHaveFocus();
  expect(branchOpens).toEqual([]);

  await screen.rerender(<ChatWithFindBar closed branchOpens={branchOpens} steps={steps} />);
  await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
  expect(branchOpens).toEqual(["open"]);
});

// The real composer is a ProseMirror editor that leaves an Escape it does not handle unclaimed.
function ProseMirrorComposer() {
  const mount = (element: HTMLDivElement | null) => {
    if (!element) return;
    const schema = new Schema({
      nodes: {
        doc: { content: "paragraph+" },
        paragraph: { content: "text*", toDOM: () => ["p", 0] },
        text: {},
      },
    });
    const view = new EditorView(element, {
      state: EditorState.create({ schema }),
      attributes: { "aria-label": "Composer" },
      handleDOMEvents: { keydown: (_view, event) => event.key === "Escape" },
    });
    return () => view.destroy();
  };
  return <div ref={mount} />;
}

it("stops the run on bare Escape from an empty ProseMirror composer", async () => {
  const stops: string[] = [];
  // Like clearing a sidebar thread selection, which listens on window before the chat mounts.
  const claim = (event: KeyboardEvent) => event.preventDefault();
  window.addEventListener("keydown", claim, { once: true });
  using _claim = { [Symbol.dispose]: () => window.removeEventListener("keydown", claim) };
  await using screen = await render(
    <>
      <Chat composerKeys={[]} stops={stops} />
      <ProseMirrorComposer />
    </>,
    options,
  );
  await userEvent.click(screen.getByLabelText("Composer"));
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["main"]);
});

it("does not type an IME processing key into the composer before composition starts", async () => {
  const composerKeys: string[] = [];
  await using _screen = await render(<Chat composerKeys={composerKeys} />, options);
  const key = new KeyboardEvent("keydown", {
    key: "a",
    code: "KeyA",
    keyCode: 229,
    bubbles: true,
    cancelable: true,
  });
  document.body.dispatchEvent(key);
  expect(key.defaultPrevented).toBe(false);
  expect(composerKeys).toEqual([]);
});
