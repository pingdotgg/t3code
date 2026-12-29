import "~/index.css";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { composerSubmissionIntentForKey } from "../../composer-logic";
import { isEditableFocused } from "~/lib/editableFocus";
import { isElementOfAnyWindow, OwnerWindowContext } from "~/lib/ownerWindow";
import { isPreviewFocused } from "~/lib/previewFocus";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { render } from "../../../test/render";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import type { BranchToolbarHandle } from "../BranchToolbar";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerStashMenu } from "./ComposerStashMenu";
import { ThreadFindBar } from "./ThreadFindBar";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import { useChatShortcuts } from "./useChatShortcuts";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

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
  queued?: string[];
  contextReads?: string[];
  copied?: string[];
  previewFocus?: boolean;
}) {
  useChatShortcuts({
    enabled: !props.disabled,
    keybindings: [
      ...stopBindings,
      ...DEFAULT_RESOLVED_KEYBINDINGS.filter((binding) =>
        ["chat.citeSelection", "chat.askSelectionInSideChat", "chat.readFromSelection"].includes(
          binding.command,
        ),
      ),
      ctrl("f", "chat.find"),
      ctrl("m", "modelPicker.toggle", true),
      ctrl("x", "thread.stop", true),
      ctrl("u", "usage.cost"),
      ctrl("c", "thread.copyReference", true),
      ...compileResolvedKeybindingsConfig([
        { key: "mod+e", command: "chat.find", when: "composerFocus" },
        { key: "ctrl+shift+enter", command: "thread.steerQueuedMessage" },
        { key: "alt+arrowup", command: "thread.editQueuedMessage" },
      ]),
    ],
    scriptKeybindings: props.scriptKeybindings ?? [],
    getShortcutContext: (target) => {
      props.contextReads?.push("read");
      const composer =
        isElementOfAnyWindow(target) &&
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
        isModelPickerOpen: () => false,
        toggleModelPicker: () => void props.toggles?.push("main"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("main"),
    commands: {
      "chat.find": () => void props.finds?.push("main"),
      "thread.copyReference": () => void props.copied?.push("main"),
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

it("routes a reply selection before type-to-focus, including immediately after release", async () => {
  const composerKeys: string[] = [];
  const cite = vi.fn(() => true);
  const ask = vi.fn(() => true);
  const read = vi.fn();
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  function Timeline() {
    const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
    return (
      <>
        <Chat composerKeys={composerKeys} />
        <div ref={setViewport}>
          <p data-assistant-citation-source="reply">Select these words</p>
          <AssistantSelectionToolbar
            viewport={viewport}
            threadRef={threadRef}
            isWorking={false}
            onCite={cite}
            onAskInSideChat={ask}
            readFromHere={{ canRead: () => true, read }}
          />
        </div>
      </>
    );
  }
  await using screen = await render(<Timeline />, options);
  const source = screen.getByText("Select these words").element();
  const text = source.firstChild!;
  const select = () => {
    source.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
    window.getSelection()!.setBaseAndExtent(text, 7, text, 12);
    window.dispatchEvent(new MouseEvent("mouseup"));
  };
  const press = (key: string) =>
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        code: "Key" + key.toUpperCase(),
        bubbles: true,
        cancelable: true,
      }),
    );
  select();
  expect(press("c")).toBe(false);
  expect(cite).toHaveBeenCalledWith(expect.objectContaining({ text: "these" }), expect.anything());
  select();
  await expect.element(page.getByRole("toolbar", { name: "Selection actions" })).toBeVisible();
  expect(Array.from(document.querySelectorAll("kbd"), (key) => key.textContent)).toEqual([
    "C",
    "S",
    "R",
  ]);
  expect(press("s")).toBe(false);
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ text: "these" }));
  select();
  expect(press("r")).toBe(false);
  expect(read).toHaveBeenCalledWith("reply", text, 7);
  expect(window.getSelection()?.isCollapsed).toBe(true);
  expect(composerKeys).toEqual([]);
  press("c");
  expect(composerKeys).toEqual(["c"]);
});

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
    { key: "ctrl+u", command: "usage.cost" },
    { key: "ctrl+r", command: "script.dev.run" },
  ]);
  await using _screen = await render(
    <Chat composerKeys={[]} contextReads={contextReads} scriptKeybindings={scriptKeybindings} />,
    options,
  );

  await userEvent.keyboard("{Control>}u{/Control}");

  expect(contextReads).toEqual([]);
});

const sideChatKeybindings: ResolvedKeybindingsConfig = [
  ...stopBindings,
  ctrl("m", "modelPicker.toggle", true),
  ctrl("x", "thread.stop", true),
  ctrl("c", "thread.copyReference", true),
  // The default find and queue rules, with ctrl for mod so they match on every platform.
  ...compileResolvedKeybindingsConfig([
    { key: "ctrl+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
    { key: "alt+arrowup", command: "thread.editQueuedMessage", when: "composerFocus" },
  ]),
  ...DEFAULT_RESOLVED_KEYBINDINGS.filter(
    (rule) =>
      rule.command === "composer.sendFastest" || rule.command === "thread.steerQueuedMessage",
  ),
];

// A side chat in the main chat's right panel: only its pane's find and queue, and its composer's
// own chords. Passing `findCloses` opens its find.
function SideChat(props: {
  submitted?: string[];
  toggles: string[];
  stops: string[];
  finds?: string[];
  findCloses?: string[];
  queued?: string[];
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
      composerEmpty: !(isElementOfAnyWindow(target) && "value" in target && target.value),
      composerFocus:
        composerElement?.ownerDocument.activeElement?.getAttribute("aria-label") ===
        "Side chat composer",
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
      "thread.copyReference": () => void props.copied?.push("side"),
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
            <textarea
              aria-label="Side chat composer"
              onKeyDown={(event) => {
                const draft = event.currentTarget.value;
                if (
                  composerSubmissionIntentForKey({
                    event: event.nativeEvent,
                    keybindings: sideChatKeybindings,
                    context: { composerEmpty: !draft },
                    isSoftwareKeyboardOpen: false,
                    hasSoftwareKeyboard: false,
                    isDraftThread: false,
                  }) === "fastest"
                ) {
                  event.preventDefault();
                  props.submitted?.push(draft);
                }
              }}
            />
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

it("stops its own thread from a thread pop-out window", async () => {
  const popoutStops: string[] = [];
  const mainStops: string[] = [];
  function PopOut() {
    const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
    const view = frame?.contentWindow;
    const [open, setOpen] = useState(true);
    const composerFormRef = useRef<HTMLFormElement>(null);
    return (
      <>
        <Chat composerKeys={[]} stops={mainStops} />
        <iframe title="Pop-out" sandbox="allow-same-origin" ref={setFrame} />
        {view &&
          createPortal(
            <OwnerWindowContext value={view}>
              <form ref={composerFormRef}>
                <Chat composerKeys={[]} stops={popoutStops} />
                <textarea aria-label="Pop-out composer" />
                <input aria-label="Pop-out find" />
              </form>
              {open && (
                <ComposerStashMenu
                  composerFormRef={composerFormRef}
                  entries={[]}
                  stashShortcutLabel={null}
                  onClose={() => setOpen(false)}
                  onRestore={() => {}}
                  onDelete={() => {}}
                />
              )}
            </OwnerWindowContext>,
            view.document.body,
          )}
      </>
    );
  }
  await using screen = await render(<PopOut />, options);

  const frame = screen.getByTitle("Pop-out").element() as HTMLIFrameElement;
  const popout = frame.contentDocument!;
  const composer = popout.querySelector<HTMLElement>("[aria-label='Pop-out composer']")!;
  composer.focus();
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");

  expect(popoutStops).toEqual(["main"]);

  expect(popout.querySelector("[data-composer-stash-drawer]")).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(popout.querySelector("[data-composer-stash-drawer]")).toBeNull();
  expect(popoutStops).toEqual(["main"]);
  popout.querySelector<HTMLElement>("[aria-label='Pop-out find']")!.focus();
  await userEvent.keyboard("{Escape}");
  expect(popoutStops).toEqual(["main"]);
  composer.focus();
  await userEvent.keyboard("{Escape}");
  expect(popoutStops).toEqual(["main", "main"]);
  expect(mainStops).toEqual([]);
});

it("steers and edits the side chat's own queue from its pane, not the main chat's", async () => {
  const queued: string[] = [];
  const submitted: string[] = [];
  const mod = navigator.platform.includes("Mac") ? "Meta" : "Control";
  const chord = `{${mod}>}{Shift>}{Enter}{/Shift}{/${mod}}`;
  await using screen = await render(
    <>
      <Chat composerKeys={[]} queued={queued} />
      <SideChat toggles={[]} stops={[]} queued={queued} submitted={submitted} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard(chord);
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await userEvent.keyboard("side draft");
  await userEvent.keyboard(chord);
  expect(submitted).toEqual(["side draft"]);
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard(chord);

  expect(queued).toEqual(["side steer", "side edit", "side steer"]);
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

it("runs a custom Cmd+E binding while conversation text is selected", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const scriptsRan: string[] = [];
  const scriptKeybindings = compileResolvedKeybindingsConfig([
    { key: "mod+e", command: "script.dev.run" },
  ]);
  await using screen = await render(
    <>
      <Chat composerKeys={[]} scriptKeybindings={scriptKeybindings} scriptsRan={scriptsRan} />
      <div data-thread-find-key="env-1:thread-1">
        <p>clamp</p>
      </div>
    </>,
    options,
  );
  await userEvent.keyboard("{Meta>}e{/Meta}");
  expect(scriptsRan).toEqual(["script.dev.run"]);

  await userEvent.dblClick(screen.getByText("clamp"));
  expect(document.getSelection()?.toString()).toBe("clamp");
  await userEvent.keyboard("{Meta>}e{/Meta}");
  expect(scriptsRan).toEqual(["script.dev.run", "script.dev.run"]);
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

it("keeps Space out of the composer while a video is fullscreen", async () => {
  const composerKeys: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={composerKeys} />
      <video controls aria-label="clip" />
    </>,
    options,
  );
  const video = screen.getByLabelText("clip").element();
  using _fullscreen = vi.spyOn(document, "fullscreenElement", "get").mockReturnValue(video);

  await userEvent.keyboard(" ");

  expect(document.activeElement).toBe(document.body);
  expect(composerKeys).toEqual([]);
});
