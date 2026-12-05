import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { composerTargetKey, DraftId } from "../../composerDraftStore";
import { composerCommandKeyHandler } from "./composerCommandKey";

type ComposerCommandKeyInput = Parameters<typeof composerCommandKeyHandler>[0];

function setup(
  prompt: string,
  composerRichTextEnabled: boolean,
  overrides: Partial<ComposerCommandKeyInput> = {},
) {
  const applyPromptReplacement = vi.fn(() => true);
  const submitComposer = vi.fn();
  const dismissPromptSuggestion = vi.fn();
  const input: ComposerCommandKeyInput = {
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
    dismissPromptSuggestion,
    ...overrides,
  };
  return {
    input,
    onKey: composerCommandKeyHandler(input),
    applyPromptReplacement,
    submitComposer,
    dismissPromptSuggestion,
  };
}

function keyEvent(key: string, shiftKey: boolean) {
  return { key, shiftKey, ctrlKey: false, metaKey: false, altKey: false } as KeyboardEvent;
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

describe("prompt suggestion keys", () => {
  it.each([
    ["tab", "Escape", false, "dismissed"],
    ["escape", "Escape", false, "accepted"],
    ["shift+tab", "Tab", true, "accepted"],
  ] as const)("bound to %s, %s (shift: %s) is %s", (binding, key, shiftKey, outcome) => {
    const { onKey, applyPromptReplacement, dismissPromptSuggestion } = setup("", true, {
      keybindings: mergeWithDefaultKeybindings(
        compileResolvedKeybindingsConfig([
          { key: binding, command: "composer.acceptPromptSuggestion", when: "composerFocus" },
        ]),
      ),
      promptSuggestion: "Run the tests",
    });
    onKey(key, keyEvent(key, shiftKey));
    expect({
      accepted: applyPromptReplacement.mock.calls.length,
      dismissed: dismissPromptSuggestion.mock.calls.length,
    }).toEqual({
      accepted: outcome === "accepted" ? 1 : 0,
      dismissed: outcome === "dismissed" ? 1 : 0,
    });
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
