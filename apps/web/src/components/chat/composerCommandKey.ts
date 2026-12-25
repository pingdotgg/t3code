import type { ChatComposerProps } from "./ChatComposer";
import { type ComposerCommandItem } from "./ComposerCommandMenu";
import {
  type ComposerDispatchMode,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import {
  type ComposerPromptHistoryMentions,
  type ComposerPromptHistoryPosition,
  buildComposerPromptHistoryEntries,
  stepComposerPromptHistory,
} from "./composerPromptHistory";
import {
  type ComposerSubmissionIntent,
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  composerSubmissionIntentForKey,
  isComposerMenuShown,
} from "../../composer-logic";
import { type PendingUserInput } from "../../session-logic";
import { promptSuggestionToAccept } from "./usePromptSuggestion";
import {
  type EnvironmentContextRecord,
  type PreviewAnnotationPayload,
  type ThreadContextRecord,
} from "@t3tools/contracts";
import { type ReviewCommentContext } from "../../reviewCommentContext";
import { composerTargetKey } from "../../composerDraftStore";
import {
  type ComposerListEdit,
  listContinuationForEnter,
  listIndentForTab,
  listOutdentForTab,
} from "../../composer-list-continuation";
import type { Dispatch, RefObject, SetStateAction } from "react";

const continueListForEnter = (value: string, start: number, end: number) =>
  start === end ? listContinuationForEnter(value, start) : null;

/**
 * The composer's key handling inside the editor: send shortcuts, the slash/mention menu,
 * prompt history on ArrowUp/ArrowDown, plan-mode toggle, accepting prompt suggestions, and list continuation.
 * Returns the editor's key handler; it reads the inputs captured by the render that built it.
 */
export function composerCommandKeyHandler(input: {
  readonly keybindings: ChatComposerProps["keybindings"];
  readonly getShortcutContext: ChatComposerProps["getShortcutContext"];
  readonly sendShortcut: ChatComposerProps["settings"]["sendShortcut"];
  readonly composerRichTextEnabled: ChatComposerProps["settings"]["composerRichTextEnabled"];
  readonly routeKind: ChatComposerProps["routeKind"];
  readonly phase: ChatComposerProps["phase"];
  readonly canSteer: boolean;
  readonly followUpBehavior: ChatComposerProps["settings"]["followUpBehavior"];
  readonly isSoftwareKeyboardOpen: boolean;
  readonly hasSoftwareKeyboard: boolean;
  readonly isLiteralPendingAnswer: boolean;
  readonly pendingUserInputs: ReadonlyArray<PendingUserInput>;
  readonly promptHistoryEntries: ChatComposerProps["promptHistoryEntries"];
  readonly promptHistoryPositionRef: RefObject<{
    targetKey: string;
    position: ComposerPromptHistoryPosition;
  } | null>;
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly promptRef: ChatComposerProps["promptRef"];
  readonly composerImagesRef: ChatComposerProps["composerImagesRef"];
  readonly composerFilesRef: ChatComposerProps["composerFilesRef"];
  readonly composerTerminalContextsRef: ChatComposerProps["composerTerminalContextsRef"];
  readonly composerPreviewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly composerReviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly composerMenuItemsRef: RefObject<ComposerCommandItem[]>;
  readonly activeComposerMenuItemRef: RefObject<ComposerCommandItem | null>;
  readonly setComposerDraftPrompt: (
    target: ChatComposerProps["composerDraftTarget"],
    prompt: string,
  ) => void;
  readonly setComposerDraftThreadContexts: (
    target: ChatComposerProps["composerDraftTarget"],
    records: ReadonlyArray<ThreadContextRecord>,
  ) => void;
  readonly setComposerDraftEnvironmentContexts: (
    target: ChatComposerProps["composerDraftTarget"],
    records: ReadonlyArray<EnvironmentContextRecord>,
  ) => void;
  readonly setComposerCursor: Dispatch<SetStateAction<number>>;
  readonly setComposerTrigger: (trigger: ComposerTrigger | null) => void;
  readonly setComposerHighlightedItemId: Dispatch<SetStateAction<string | null>>;
  readonly dismissComposerTrigger: (trigger: ComposerTrigger | null) => void;
  readonly nudgeComposerMenuHighlight: (key: "ArrowDown" | "ArrowUp") => void;
  readonly onSelectComposerItem: (item: ComposerCommandItem) => void;
  readonly resolveActiveComposerTrigger: () => { trigger: ComposerTrigger | null };
  readonly readComposerSnapshot: () => { value: string };
  readonly applyPromptReplacement: (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: { expandedCursorAfterReplace?: number },
  ) => boolean;
  readonly submitComposer: (
    event: undefined,
    dispatchMode: ComposerDispatchMode,
    submissionIntent: ComposerSubmissionIntent,
  ) => void;
  /** Predicted next prompt that Tab or ArrowRight fills into an empty composer; Escape dismisses it. */
  readonly promptSuggestion: string | null;
  readonly dismissPromptSuggestion: () => void;
}) {
  const {
    keybindings,
    getShortcutContext,
    sendShortcut,
    composerRichTextEnabled,
    routeKind,
    phase,
    canSteer,
    followUpBehavior,
    isSoftwareKeyboardOpen,
    hasSoftwareKeyboard,
    isLiteralPendingAnswer,
    pendingUserInputs,
    promptHistoryEntries,
    promptHistoryPositionRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    composerPreviewAnnotations,
    composerReviewComments,
    composerEditorRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    setComposerDraftPrompt,
    setComposerDraftThreadContexts,
    setComposerDraftEnvironmentContexts,
    setComposerCursor,
    setComposerTrigger,
    setComposerHighlightedItemId,
    dismissComposerTrigger,
    nudgeComposerMenuHighlight,
    onSelectComposerItem,
    resolveActiveComposerTrigger,
    readComposerSnapshot,
    applyPromptReplacement,
    submitComposer,
    promptSuggestion,
    dismissPromptSuggestion,
  } = input;

  // The composer persists across threads. A recall from thread A must not
  // be treated as active in thread B, where the text-match fallback could
  // otherwise turn B's own draft into a browsing position.
  const promptHistoryTargetKey = composerTargetKey(composerDraftTarget);

  const replacePromptFromHistory = (
    nextPrompt: string,
    mentions: ComposerPromptHistoryMentions,
  ) => {
    promptRef.current = nextPrompt;
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    setComposerDraftThreadContexts(composerDraftTarget, mentions.threadContexts);
    setComposerDraftEnvironmentContexts(composerDraftTarget, mentions.environmentContexts);
    setComposerCursor(collapseExpandedComposerCursor(nextPrompt, nextPrompt.length));
    setComposerTrigger(null);
    setComposerHighlightedItemId(null);
  };

  const navigatePromptHistory = (
    direction: "backward" | "forward",
    event: KeyboardEvent,
  ): boolean => {
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) {
      return false;
    }
    if (pendingUserInputs.length > 0) return false;
    if (
      composerImagesRef.current.length > 0 ||
      composerFilesRef.current.length > 0 ||
      composerTerminalContextsRef.current.length > 0 ||
      composerPreviewAnnotations.length > 0 ||
      composerReviewComments.length > 0
    ) {
      return false;
    }
    const recalled = promptHistoryPositionRef.current;
    const position = recalled?.targetKey === promptHistoryTargetKey ? recalled.position : null;
    if (position === null && promptRef.current.length > 0) {
      return false;
    }
    const editor = composerEditorRef.current;
    if (!editor?.isCaretOnVisualEdge(direction === "backward" ? "start" : "end")) {
      return false;
    }
    const step = stepComposerPromptHistory({
      direction,
      // Built on the keypress, not per render: the timeline changes on every streamed delta.
      entries: buildComposerPromptHistoryEntries(
        promptHistoryEntries.flatMap((entry) => (entry.kind === "message" ? [entry.message] : [])),
      ),
      position,
      currentPrompt: promptRef.current,
    });
    if (!step) return false;
    promptHistoryPositionRef.current = step.position
      ? { targetKey: promptHistoryTargetKey, position: step.position }
      : null;
    replacePromptFromHistory(step.prompt, step.mentions);
    return true;
  };

  const applyListEdit = (
    event: KeyboardEvent,
    listEdit: (value: string, start: number, end: number) => ComposerListEdit | null,
  ): boolean => {
    if (!composerRichTextEnabled || isLiteralPendingAnswer || event.isComposing) return false;
    const selection = composerEditorRef.current?.readSelectionRange();
    const snapshot = readComposerSnapshot();
    if (!selection || snapshot.value !== promptRef.current) {
      return false;
    }
    const edit = listEdit(snapshot.value, selection.start, selection.end);
    return (
      edit !== null &&
      applyPromptReplacement(edit.start, edit.end, edit.replacement, {
        expandedCursorAfterReplace: edit.cursorAfter,
      })
    );
  };

  const onComposerCommandKey = (key: string, event: KeyboardEvent, isTaskItem = false) => {
    const submissionIntent = composerSubmissionIntentForKey({
      event,
      keybindings,
      context: () => getShortcutContext(event.target),
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: routeKind === "draft",
      isRunning: phase === "running" || phase === "connecting",
      sendShortcut,
      prompt: promptRef.current,
    });
    if (
      key === "Tab" &&
      submissionIntent === null &&
      (event.ctrlKey || event.metaKey || event.altKey)
    ) {
      return false;
    }
    if (key === "Tab" && event.shiftKey && submissionIntent === null) {
      return applyListEdit(event, listOutdentForTab);
    }
    // Only menu-navigation keys need the pre-edit trigger; ordinary typing updates suggestions post-edit.
    const trigger =
      !isLiteralPendingAnswer &&
      (key === "Escape" ||
        key === "ArrowDown" ||
        key === "ArrowUp" ||
        key === "Enter" ||
        key === "Tab" ||
        key === "ArrowRight")
        ? resolveActiveComposerTrigger().trigger
        : null;
    const menuIsActive = isComposerMenuShown(trigger, composerMenuItemsRef.current.length);
    if (key === "Escape") {
      if (event.isComposing || event.keyCode === 229) return false;
      if (!menuIsActive && promptSuggestion !== null && promptRef.current.length === 0) {
        dismissPromptSuggestion();
        return true;
      }
      if (!menuIsActive) return false;
      dismissComposerTrigger(trigger);
      return true;
    }
    if (
      menuIsActive &&
      !event.shiftKey &&
      (submissionIntent === null ||
        (submissionIntent === "foreground" && !event.metaKey && !event.ctrlKey))
    ) {
      const currentItems = composerMenuItemsRef.current;
      const selectedItem = activeComposerMenuItemRef.current ?? currentItems[0];
      if (key === "ArrowDown" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowDown");
        return true;
      }
      if (key === "ArrowUp" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowUp");
        return true;
      }
      if ((key === "Enter" || key === "Tab") && selectedItem) {
        onSelectComposerItem(selectedItem);
        return true;
      }
    }
    const acceptedSuggestion = promptSuggestionToAccept(promptSuggestion, promptRef.current);
    if (
      (key === "Tab" || key === "ArrowRight") &&
      acceptedSuggestion !== null &&
      !menuIsActive &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.isComposing &&
      event.keyCode !== 229
    ) {
      // The typing guard must see this draft, so an approval that lands next is not answered with it.
      return applyPromptReplacement(0, 0, acceptedSuggestion);
    }
    if ((key === "ArrowUp" || key === "ArrowDown") && submissionIntent === null) {
      return navigatePromptHistory(key === "ArrowUp" ? "backward" : "forward", event);
    }
    if (submissionIntent) {
      submitComposer(
        undefined,
        resolveComposerDispatchMode({
          running: phase === "running" || phase === "connecting",
          alternateModifier: submissionIntent === "alternate",
          activeTurnDefault: followUpBehavior,
          canSteer,
        }),
        submissionIntent,
      );
      return true;
    }
    if (key === "Enter" && isTaskItem) return false;
    if (key === "Enter" || (key === "Tab" && !event.shiftKey)) {
      return applyListEdit(event, key === "Enter" ? continueListForEnter : listIndentForTab);
    }
    return false;
  };

  return onComposerCommandKey;
}
