import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { DraftId } from "../../composerDraftStore";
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
