import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { composerTargetKey, DraftId } from "../../composerDraftStore";
import { composerCommandKeyHandler } from "./composerCommandKey";

function setup(prompt: string, composerRichTextEnabled: boolean) {
  const applyPromptReplacement = vi.fn(() => true);
  const submitComposer = vi.fn();
  const input: Parameters<typeof composerCommandKeyHandler>[0] = {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    }),
    sendShortcut: "enter",
    composerRichTextEnabled,
    routeKind: "draft",
    phase: "ready",
    canSteer: true,
    followUpBehavior: "queue",
    isSoftwareKeyboardOpen: false,
    isLiteralPendingAnswer: false,
    readPromptHistory: () => ({ entries: [], earlier: null }),
    canRecallPromptHistory: () => false,
    pendingPromptHistoryRef: { current: null },
    promptHistoryPositionRef: { current: null },
    composerDraftTarget: DraftId.make("draft"),
    promptRef: { current: prompt },
    composerEditorRef: {
      current: {
        focus: vi.fn(),
        focusAt: vi.fn(),
        focusAtEnd: vi.fn(),
        pasteAtCodeBlockEnd: () => false,
        readSelectionRange: () => ({ start: prompt.length, end: prompt.length }),
        captureAttachmentInsertion: () => undefined,
        requestCitationComment: vi.fn(),
        readSnapshot: () => ({
          value: prompt,
          cursor: prompt.length,
          expandedCursor: prompt.length,
          contextIds: [],
        }),
        isCaretOnVisualEdge: () => false,
      },
    },
    composerMenuItemsRef: { current: [] },
    activeComposerMenuItemRef: { current: null },
    setComposerDraftPrompt: vi.fn(),
    setComposerDraftThreadContexts: vi.fn(),
    setComposerDraftEnvironmentContexts: vi.fn(),
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    setComposerHighlightedItemId: vi.fn(),
    dismissComposerTrigger: vi.fn(),
    nudgeComposerMenuHighlight: vi.fn(),
    onSelectComposerItem: vi.fn(),
    resolveActiveComposerTrigger: () => ({ trigger: null }),
    readComposerSnapshot: () => ({ value: prompt }),
    applyPromptReplacement,
    submitComposer,
    promptSuggestion: null,
    dismissPromptSuggestion: vi.fn(),
  };
  return {
    input,
    onKey: composerCommandKeyHandler(input),
    applyPromptReplacement,
    submitComposer,
  };
}

function keyEvent(key: string, shiftKey: boolean, overrides?: Partial<KeyboardEvent>) {
  return {
    key,
    shiftKey,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...overrides,
  } as KeyboardEvent;
}

describe.each([false, true])("composer list keys (rich text: %s)", (richText) => {
  it.each([
    { prompt: "1. item", key: "Enter", shift: true },
    { prompt: "1. item", key: "Tab", shift: false },
    { prompt: "  1. item", key: "Tab", shift: true },
  ])("edits lists only in rich text for $key on $prompt", ({ prompt, key, shift }) => {
    const { onKey, applyPromptReplacement, submitComposer } = setup(prompt, richText);
    onKey(key, keyEvent(key, shift));
    expect(applyPromptReplacement).toHaveBeenCalledTimes(richText ? 1 : 0);
    expect(submitComposer).not.toHaveBeenCalled();
  });
});

it("keeps ArrowUp in the editor after a recalled prompt changes outside the editor", () => {
  const { input } = setup("Edited prompt", true);
  const load = vi.fn(() => Promise.resolve());
  const onKey = composerCommandKeyHandler({
    ...input,
    canRecallPromptHistory: () => true,
    readPromptHistory: () => ({ entries: [], earlier: { cursor: "older", load } }),
    promptHistoryPositionRef: {
      current: {
        targetKey: composerTargetKey(input.composerDraftTarget),
        position: { entryId: "last-loaded-prompt", recalled: "Original prompt" },
      },
    },
  });

  const handled = onKey("ArrowUp", keyEvent("ArrowUp", false));
  input.pendingPromptHistoryRef.current = null;

  expect(load).not.toHaveBeenCalled();
  expect(handled).toBe(false);
});

it("loads at most one earlier history page per ArrowUp", async () => {
  class FakeElement {
    readonly ownerDocument = { activeElement: this as unknown };
  }
  vi.stubGlobal("HTMLElement", FakeElement);
  try {
    const { input } = setup("", true);
    // Agent-started pages: each load reveals no prompt to recall, only a cursor further back.
    const cursors = ["page-1", "page-2", "page-3", "page-4"];
    let loaded = 0;
    const load = vi.fn(async () => {
      loaded += 1;
    });
    let markReadAfterLoad!: () => void;
    // The handler re-reads history once its page has loaded; the rest of the press is synchronous.
    const readAfterLoad = new Promise<void>((resolve) => {
      markReadAfterLoad = resolve;
    });
    const onKey = composerCommandKeyHandler({
      ...input,
      canRecallPromptHistory: () => true,
      readPromptHistory: () => {
        if (loaded > 0) markReadAfterLoad();
        return {
          entries: [],
          earlier: loaded < cursors.length ? { cursor: cursors[loaded]!, load } : null,
        };
      },
    });

    const handled = onKey("ArrowUp", {
      ...keyEvent("ArrowUp", false),
      target: new FakeElement(),
    } as unknown as KeyboardEvent);
    await readAfterLoad;

    expect(handled).toBe(true);
    expect(input.pendingPromptHistoryRef.current).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("composer menu arrows", () => {
  function setupOpenMenu() {
    const { input } = setup("/\nSecond paragraph", true);
    const nudgeComposerMenuHighlight = vi.fn();
    const onKey = composerCommandKeyHandler({
      ...input,
      composerMenuItemsRef: {
        current: [
          {
            id: "model",
            type: "slash-command",
            command: "model",
            label: "/model",
            description: "",
          },
        ],
      },
      resolveActiveComposerTrigger: () => ({
        trigger: { kind: "slash-command", query: "", rangeStart: 0, rangeEnd: 1 },
      }),
      nudgeComposerMenuHighlight,
    });
    return { onKey, nudgeComposerMenuHighlight };
  }

  it("moves the highlight on a plain arrow", () => {
    const { onKey, nudgeComposerMenuHighlight } = setupOpenMenu();
    expect(onKey("ArrowDown", keyEvent("ArrowDown", false))).toBe(true);
    expect(nudgeComposerMenuHighlight).toHaveBeenCalledWith("ArrowDown");
  });

  it.each(["ctrlKey", "altKey", "metaKey"] as const)(
    "leaves a %s arrow to the editor",
    (modifier) => {
      const { onKey, nudgeComposerMenuHighlight } = setupOpenMenu();
      for (const key of ["ArrowDown", "ArrowUp"]) {
        expect(onKey(key, { ...keyEvent(key, false), [modifier]: true })).toBe(false);
      }
      expect(nudgeComposerMenuHighlight).not.toHaveBeenCalled();
    },
  );
});

const SLASH_MODEL_ITEM = {
  id: "slash:model",
  type: "slash-command",
  command: "model",
  label: "/model",
  description: "Switch model",
} as const;

it("ignores IME composition and modifier shortcuts for menu, list, and history keys", () => {
  const { input } = setup("/", true);
  const menuHandler = composerCommandKeyHandler({
    ...input,
    composerMenuItemsRef: { current: [SLASH_MODEL_ITEM] },
    resolveActiveComposerTrigger: () => ({
      trigger: { kind: "slash-command", query: "", rangeStart: 0, rangeEnd: 1 },
    }),
  });
  for (const [key, init] of [
    ["Enter", { altKey: true }],
    ["Tab", { altKey: true }],
    ["Tab", { metaKey: true }],
    ["Tab", { ctrlKey: true }],
    ["Enter", { isComposing: true }],
    ["Tab", { keyCode: 229 }],
  ] as const) {
    expect(menuHandler(key, keyEvent(key, false, init))).toBe(false);
  }
  expect(input.onSelectComposerItem).not.toHaveBeenCalled();
  expect(menuHandler("Tab", keyEvent("Tab", false))).toBe(true);
  expect(input.onSelectComposerItem).toHaveBeenCalledWith(SLASH_MODEL_ITEM);

  for (const [prompt, key, shift, init] of [
    ["1. item", "Tab", false, { ctrlKey: true }],
    ["  1. item", "Tab", true, { ctrlKey: true }],
    ["1. item", "Enter", false, { keyCode: 229 }],
  ] as const) {
    const { onKey, applyPromptReplacement } = setup(prompt, true);
    expect(onKey(key, keyEvent(key, shift, init))).toBe(false);
    expect(applyPromptReplacement).not.toHaveBeenCalled();
  }

  const history = setup("", true);
  const historyHandler = composerCommandKeyHandler({
    ...history.input,
    canRecallPromptHistory: () => true,
    readPromptHistory: () => ({
      entries: [
        { id: "1", prompt: "earlier", mentions: { threadContexts: [], environmentContexts: [] } },
      ],
      earlier: null,
    }),
  });
  expect(historyHandler("ArrowUp", keyEvent("ArrowUp", false, { keyCode: 229 }))).toBe(false);
  expect(history.input.setComposerDraftPrompt).not.toHaveBeenCalled();
});

it("selects the active menu item on foreground mod+Enter instead of submitting", () => {
  for (const [sendShortcut, init] of [
    ["mod-enter", { ctrlKey: true }],
    ["enter", { metaKey: true }],
  ] as const) {
    const { input, submitComposer } = setup("/mo", true);
    const onKey = composerCommandKeyHandler({
      ...input,
      routeKind: "server",
      sendShortcut,
      composerMenuItemsRef: { current: [SLASH_MODEL_ITEM] },
      resolveActiveComposerTrigger: () => ({
        trigger: { kind: "slash-command", query: "mo", rangeStart: 0, rangeEnd: 3 },
      }),
    });
    expect(onKey("Enter", keyEvent("Enter", false, init))).toBe(true);
    expect(input.onSelectComposerItem).toHaveBeenCalledTimes(1);
    expect(input.onSelectComposerItem).toHaveBeenCalledWith(SLASH_MODEL_ITEM);
    expect(submitComposer).not.toHaveBeenCalled();
  }
});
