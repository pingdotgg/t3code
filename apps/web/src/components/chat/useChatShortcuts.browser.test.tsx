import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { isPreviewFocused } from "~/lib/previewFocus";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { render } from "../../../test/render";
import type { ChatComposerHandle } from "./ChatComposer";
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
  scriptKeybindings?: ResolvedKeybindingsConfig;
  scriptsRan?: string[];
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [ctrl("f", "chat.find")],
    scriptKeybindings: props.scriptKeybindings ?? [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: false,
    // Type-to-focus only calls insertTextAtEnd, so the stand-in composer implements just that.
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.composerKeys.push(key);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: { "chat.find": () => void props.finds?.push("main") },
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
      messageAreaFocus: document.activeElement?.getAttribute("aria-label") === "Side chat timeline",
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
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");

  expect(toggles).toEqual(["model"]);
  expect(stops).toEqual([]);
});

function ScrollChat(props: {
  onEnd: () => void;
  onStop?: () => void;
  composerKeys?: string[];
  embedded?: boolean;
  context?: Record<string, boolean>;
  keybindings?: ResolvedKeybindingsConfig;
}) {
  const messageAreaRef = useRef<HTMLDivElement | null>(null);
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
  useChatShortcuts({
    enabled: props.embedded !== true,
    embedded: props.embedded === true,
    messageAreaRef,
    composerElement,
    keybindings: props.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
    scriptKeybindings: [],
    getShortcutContext: (target) => ({
      ...shortcutContext,
      messageAreaFocus:
        document.activeElement === messageAreaRef.current ||
        document.activeElement?.hasAttribute("data-workspace-focus-default") === true,
      composerFocus:
        target instanceof Element && target.getAttribute("aria-label") === "Chat input",
      ...props.context,
    }),
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.composerKeys?.push(key);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: { "chat.scrollToEnd": props.onEnd, "thread.stop": () => props.onStop?.() },
    fallback: () => undefined,
  });
  return (
    <div data-side-chat-pane={props.embedded ? "true" : undefined}>
      <div ref={messageAreaRef} tabIndex={0}>
        <div tabIndex={-1} data-workspace-focus-default aria-label="Messages">
          <button>Message action</button>
        </div>
      </div>
      <div ref={setComposerElement}>
        <textarea aria-label="Chat input" />
      </div>
      <textarea aria-label="Other editor" defaultValue={"first line\nsecond line"} />
    </div>
  );
}

it.each([
  { embedded: false, key: "ctrl+end", keyboard: "{Control>}{End}{/Control}", defaults: true },
  { embedded: true, key: "ctrl+end", keyboard: "{Control>}{End}{/Control}", defaults: true },
  { embedded: false, key: "end", keyboard: "{End}", defaults: false },
  { embedded: true, key: "end", keyboard: "{End}", defaults: false },
  { embedded: false, key: "g", keyboard: "g", defaults: false },
  { embedded: true, key: "g", keyboard: "g", defaults: false },
])(
  "routes $key in main/embedded chat ($embedded) and reads the current thread callback",
  async ({ embedded, key, keyboard, defaults }) => {
    const calls: string[] = [];
    const composerKeys: string[] = [];
    const keybindings = defaults
      ? DEFAULT_RESOLVED_KEYBINDINGS
      : compileResolvedKeybindingsConfig([
          { key, command: "chat.scrollToEnd", when: "messageAreaFocus || composerFocus" },
        ]);
    await using screen = await render(
      <ScrollChat
        embedded={embedded}
        composerKeys={composerKeys}
        keybindings={keybindings}
        onEnd={() => {
          calls.push("first");
        }}
      />,
      options,
    );
    screen.getByLabelText("Messages").element().focus();
    await userEvent.keyboard(keyboard);
    await screen.rerender(
      <ScrollChat
        embedded={embedded}
        composerKeys={composerKeys}
        keybindings={keybindings}
        onEnd={() => {
          calls.push("second");
        }}
      />,
    );
    await userEvent.click(screen.getByLabelText("Chat input"));
    if (defaults) {
      await userEvent.type(screen.getByLabelText("Chat input"), "first line\nsecond line");
      await userEvent.keyboard("{Control>}{Home}{/Control}{End}");
      expect(calls).toEqual(["first"]);
      expect((document.activeElement as HTMLTextAreaElement).selectionStart).toBe(10);
    }
    await userEvent.keyboard(keyboard);
    await userEvent.click(screen.getByRole("button", { name: "Message action" }));
    await userEvent.keyboard("{End}");
    await userEvent.click(screen.getByLabelText("Other editor"));
    await userEvent.keyboard("{Control>}{Home}{/Control}{End}");
    expect(calls).toEqual(["first", "second"]);
    expect(composerKeys).toEqual([]);
    expect((document.activeElement as HTMLTextAreaElement).selectionStart).toBe(10);
  },
);

it.each([{ terminalFocus: true }, { previewFocus: true }, { modelPickerOpen: true }])(
  "keeps unconditioned custom shortcuts out of excluded controls: %j",
  async (context) => {
    const calls: string[] = [];
    await using screen = await render(
      <ScrollChat
        context={context}
        onEnd={() => {
          calls.push("end");
        }}
        keybindings={compileResolvedKeybindingsConfig([
          { key: "end", command: "chat.scrollToEnd" },
        ])}
      />,
      options,
    );
    await userEvent.click(screen.getByLabelText("Chat input"));
    await userEvent.keyboard("{End}");
    expect(calls).toEqual([]);
  },
);

it("preserves custom precedence and leaves dialogs alone", async () => {
  const calls: string[] = [];
  const custom = compileResolvedKeybindingsConfig([
    { key: "end", command: "chat.scrollToEnd" },
    { key: "end", command: "thread.stop" },
  ]);
  await using screen = await render(
    <ScrollChat
      onEnd={() => {
        calls.push("end");
      }}
      onStop={() => calls.push("stop")}
      keybindings={custom}
    />,
    options,
  );
  await userEvent.click(screen.getByLabelText("Chat input"));
  await userEvent.keyboard("{End}");
  expect(calls).toEqual(["stop"]);
  await screen.rerender(
    <>
      <ScrollChat
        onEnd={() => {
          calls.push("end");
        }}
      />
      <div role="dialog" aria-modal="true">
        Dialog
      </div>
    </>,
  );
  await userEvent.click(screen.getByLabelText("Chat input"));
  await userEvent.keyboard("{Control>}{End}{/Control}");
  expect(calls).toEqual(["stop"]);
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
