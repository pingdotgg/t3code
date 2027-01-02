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
    hasSoftwareKeyboard: false,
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
        focusWhereLeft: vi.fn(),
        pasteAtCodeBlockEnd: () => false,
        readSelectionRange: () => ({ start: prompt.length, end: prompt.length }),
        captureAttachmentInsertion: () => undefined,
        waitForComposition: () => undefined,
        requestSelectionRange: vi.fn(),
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
    readActiveComposerMenuItemId: () => null,
    setComposerDraftPrompt: vi.fn(),
    setComposerDraftThreadContexts: vi.fn(),
    setComposerDraftEnvironmentContexts: vi.fn(),
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    clearComposerHighlight: vi.fn(),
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

describe.each([false, true])("prompt suggestion keys (rich text: %s)", (richText) => {
  it.each(["Tab", "ArrowRight"])("accepts the suggestion with plain %s", (key) => {
    const { input, applyPromptReplacement, submitComposer } = setup("", richText);
    const onKey = composerCommandKeyHandler({ ...input, promptSuggestion: "Run the checks" });

    expect(onKey(key, keyEvent(key, false))).toBe(true);
    expect(applyPromptReplacement).toHaveBeenCalledWith(0, 0, "Run the checks");
    expect(submitComposer).not.toHaveBeenCalled();
  });

  it("leaves right arrow navigation and composition to the editor", () => {
    const { input, applyPromptReplacement } = setup("", richText);
    const onKey = composerCommandKeyHandler({ ...input, promptSuggestion: "Run the checks" });
    for (const modifier of ["shiftKey", "ctrlKey", "altKey", "metaKey", "isComposing"]) {
      expect(onKey("ArrowRight", { ...keyEvent("ArrowRight", false), [modifier]: true })).toBe(
        false,
      );
    }
    expect(onKey("ArrowRight", { ...keyEvent("ArrowRight", false), keyCode: 229 })).toBe(false);
    expect(input.onSelectComposerItem).not.toHaveBeenCalled();
    expect(applyPromptReplacement).not.toHaveBeenCalled();

    for (const overrides of [
      { promptSuggestion: null },
      { promptRef: { current: "my draft" } },
      {
        resolveActiveComposerTrigger: () => ({
          trigger: { kind: "slash-command" as const, query: "", rangeStart: 0, rangeEnd: 1 },
        }),
      },
    ]) {
      const guarded = composerCommandKeyHandler({
        ...input,
        promptSuggestion: "Run the checks",
        ...overrides,
      });
      expect(guarded("ArrowRight", keyEvent("ArrowRight", false))).toBe(false);
    }
    expect(applyPromptReplacement).not.toHaveBeenCalled();
  });
});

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

it.each([
  ["README.md", true],
  ["README.md an", false],
])("Escape for an @%s search without results is taken: %s", (query, taken) => {
  const { input } = setup(`@${query}`, true);
  const onKey = composerCommandKeyHandler({
    ...input,
    resolveActiveComposerTrigger: () => ({
      trigger: { kind: "path", query, rangeStart: 0, rangeEnd: query.length + 1 },
    }),
  });
  expect(onKey("Escape", keyEvent("Escape", false))).toBe(taken);
});

describe("composer menu arrows", () => {
  function setupOpenMenu(overrides: Partial<Parameters<typeof composerCommandKeyHandler>[0]> = {}) {
    const { input, submitComposer } = setup("/\nSecond paragraph", true);
    const nudgeComposerMenuHighlight = vi.fn();
    const onKey = composerCommandKeyHandler({
      ...input,
      ...overrides,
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
    return {
      onKey,
      nudgeComposerMenuHighlight,
      onSelectComposerItem: input.onSelectComposerItem,
      submitComposer,
    };
  }

  it.each(["ctrlKey", "metaKey", "altKey"] as const)(
    "leaves %s Tab shortcuts out of menu selection and list indentation",
    (modifier) => {
      const { onKey, onSelectComposerItem } = setupOpenMenu();
      for (const shift of [false, true]) {
        const event = { ...keyEvent("Tab", shift), [modifier]: true };
        expect(onKey("Tab", event)).toBe(false);
        const list = setup("  - item", true);
        expect(list.onKey("Tab", event)).toBe(false);
        expect(list.applyPromptReplacement).not.toHaveBeenCalled();
      }
      expect(onSelectComposerItem).not.toHaveBeenCalled();
      expect(onKey("Tab", keyEvent("Tab", false))).toBe(true);
      expect(onSelectComposerItem).toHaveBeenCalledOnce();
    },
  );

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

  it.each(["ctrlKey", "metaKey"] as const)(
    "sends on a %s Enter instead of picking the item when sending needs the modifier",
    (modifier) => {
      const { onKey, onSelectComposerItem, submitComposer } = setupOpenMenu({
        sendShortcut: "mod-enter",
        routeKind: "server",
      });
      expect(onKey("Enter", { ...keyEvent("Enter", false), [modifier]: true })).toBe(true);
      expect(onSelectComposerItem).not.toHaveBeenCalled();
      expect(submitComposer).toHaveBeenCalledWith(undefined, "auto", "foreground");

      expect(onKey("Enter", keyEvent("Enter", false))).toBe(true);
      expect(onSelectComposerItem).toHaveBeenCalledTimes(1);
    },
  );

  it("sends a GitLab `!word` as typed unless the user moved to a merge request", () => {
    const { input, submitComposer } = setup("!important", true);
    let activeItemId: string | null = null;
    const onKey = composerCommandKeyHandler({
      ...input,
      composerMenuItemsRef: {
        current: [
          {
            id: "mr",
            type: "pull-request",
            pullRequest: {
              number: 7,
              title: "Mark the banner important",
              url: "https://gitlab.com/acme/app/-/merge_requests/7",
              headBranch: "banner",
              baseBranch: "main",
              state: "open",
              isDraft: false,
            },
            label: "!7",
            description: "Mark the banner important",
          },
        ],
      },
      readActiveComposerMenuItemId: () => activeItemId,
      resolveActiveComposerTrigger: () => ({
        trigger: {
          kind: "pull-request",
          query: "important",
          tentative: true,
          rangeStart: 0,
          rangeEnd: 10,
        },
      }),
    });
    expect(onKey("Enter", keyEvent("Enter", false))).toBe(true);
    expect(input.onSelectComposerItem).not.toHaveBeenCalled();
    expect(submitComposer).toHaveBeenCalledOnce();

    activeItemId = "mr";
    expect(onKey("Enter", keyEvent("Enter", false))).toBe(true);
    expect(input.onSelectComposerItem).toHaveBeenCalledOnce();
    expect(submitComposer).toHaveBeenCalledOnce();
  });
});
