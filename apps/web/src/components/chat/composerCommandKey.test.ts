import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { DraftId } from "../../composerDraftStore";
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

function keyEvent(key: string, shiftKey: boolean) {
  return { key, shiftKey, ctrlKey: false, metaKey: false, altKey: false } as KeyboardEvent;
}

describe.each([false, true])("composer list keys (rich text: %s)", (richText) => {
  it.each([{ prompt: "1. item", key: "Enter", shift: true }])(
    "edits lists only in rich text for $key on $prompt",
    ({ prompt, key, shift }) => {
      const { onKey, applyPromptReplacement, submitComposer } = setup(prompt, richText);
      onKey(key, keyEvent(key, shift));
      expect(applyPromptReplacement).toHaveBeenCalledTimes(richText ? 1 : 0);
      expect(submitComposer).not.toHaveBeenCalled();
    },
  );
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

it("one ArrowUp recalls the typed prompt behind earlier pages of agent-started turns", async () => {
  class FakeElement {
    readonly ownerDocument = { activeElement: this as unknown };
  }
  vi.stubGlobal("HTMLElement", FakeElement);
  try {
    const { input } = setup("", true);
    // The two newest earlier pages hold only agent-started turns; the typed prompt is behind them.
    const pages = ["agent-page-1", "agent-page-2", "typed-page"];
    let loaded = 0;
    const load = vi.fn(async () => {
      loaded += 1;
    });
    let markSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    let pending: (typeof input.pendingPromptHistoryRef)["current"] = null;
    const onKey = composerCommandKeyHandler({
      ...input,
      canRecallPromptHistory: () => true,
      pendingPromptHistoryRef: {
        get current() {
          return pending;
        },
        set current(value) {
          pending = value;
          if (value === null) markSettled();
        },
      },
      readPromptHistory: () => ({
        entries:
          loaded >= pages.length
            ? [
                {
                  id: "typed",
                  prompt: "Typed prompt to recall",
                  mentions: { threadContexts: [], environmentContexts: [] },
                },
              ]
            : [],
        earlier: loaded < pages.length ? { cursor: pages[loaded]!, load } : null,
      }),
    });

    const handled = onKey("ArrowUp", {
      ...keyEvent("ArrowUp", false),
      target: new FakeElement(),
    } as unknown as KeyboardEvent);
    await settled;

    expect(handled).toBe(true);
    expect(input.setComposerDraftPrompt).toHaveBeenCalledWith("draft", "Typed prompt to recall");
  } finally {
    vi.unstubAllGlobals();
  }
});
