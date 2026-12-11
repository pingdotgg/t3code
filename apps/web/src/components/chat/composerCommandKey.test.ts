import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { DraftId } from "../../composerDraftStore";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { composerCommandKeyHandler } from "./composerCommandKey";

function setup(
  prompt: string,
  composerRichTextEnabled: boolean,
  overrides: Partial<Parameters<typeof composerCommandKeyHandler>[0]> = {},
) {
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
    setComposerDraftSlackContexts: vi.fn(),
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
    ...overrides,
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
});

describe("composer menu keys on a note", () => {
  const note: ComposerCommandItem = {
    id: "note:environment-1:notes:notes:a",
    type: "note",
    note: {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
      tracker: "notes",
      host: "notes",
      scope: "notes",
      key: "a",
      title: "Fix login",
    },
    label: "Fix login",
    description: "Open",
  };
  const other: ComposerCommandItem = { ...note, id: "note:environment-1:notes:notes:b" };

  it.each(["Enter", "Tab"])("selects the highlighted note on %s instead of sending", (key) => {
    const onSelectComposerItem = vi.fn();
    const { onKey, submitComposer } = setup("@log", false, {
      resolveActiveComposerTrigger: () => ({
        trigger: { kind: "path", query: "log", rangeStart: 0, rangeEnd: 4 },
      }),
      composerMenuItemsRef: { current: [other, note] },
      activeComposerMenuItemRef: { current: note },
      onSelectComposerItem,
    });

    expect(onKey(key, keyEvent(key, false))).toBe(true);
    expect(onSelectComposerItem).toHaveBeenCalledExactlyOnceWith(note);
    expect(submitComposer).not.toHaveBeenCalled();
  });

  it("selects the first listed note when none is highlighted", () => {
    const onSelectComposerItem = vi.fn();
    const { onKey } = setup("@log", false, {
      resolveActiveComposerTrigger: () => ({
        trigger: { kind: "path", query: "log", rangeStart: 0, rangeEnd: 4 },
      }),
      composerMenuItemsRef: { current: [note, other] },
      onSelectComposerItem,
    });

    onKey("Enter", keyEvent("Enter", false));

    expect(onSelectComposerItem).toHaveBeenCalledExactlyOnceWith(note);
  });
});
