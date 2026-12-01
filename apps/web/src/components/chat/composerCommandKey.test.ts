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
    pendingUserInputs: [],
    promptHistoryEntries: [],
    promptHistoryPositionRef: { current: null },
    composerDraftTarget: DraftId.make("draft"),
    promptRef: { current: prompt },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    composerPreviewAnnotations: [],
    composerReviewComments: [],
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
    onKey: composerCommandKeyHandler(input),
    applyPromptReplacement,
    submitComposer,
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
