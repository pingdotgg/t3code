import type { ChatComposerProps } from "./ChatComposer";
import { type ComposerCommandItem } from "./ComposerCommandMenu";
import {
  type ComposerDispatchMode,
  resolveComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import {
  type ComposerPromptHistory,
  type ComposerPromptHistoryMentions,
  type ComposerPromptHistoryPosition,
  stepComposerPromptHistory,
} from "./composerPromptHistory";
import {
  type ComposerSubmissionIntent,
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  composerSubmissionIntentForKey,
  shouldHandleComposerMenuKey,
} from "../../composer-logic";
import { promptSuggestionToAccept } from "./usePromptSuggestion";
import type {
  EnvironmentContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import { composerTargetKey } from "../../composerDraftStore";
import {
  type ComposerListEdit,
  listContinuationForEnter,
  listIndentForTab,
  listOutdentForTab,
} from "@t3tools/client-runtime/composer-editor/list-continuation";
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
  readonly startThreadsInBackground: boolean;
  readonly onEditLatestQueuedMessage: ChatComposerProps["onEditLatestQueuedMessage"];
  readonly composerRichTextEnabled: ChatComposerProps["settings"]["composerRichTextEnabled"];
  readonly routeKind: ChatComposerProps["routeKind"];
  readonly phase: ChatComposerProps["phase"];
  readonly canSteer: boolean;
  readonly followUpBehavior: ChatComposerProps["settings"]["followUpBehavior"];
  readonly isSoftwareKeyboardOpen: boolean;
  readonly hasSoftwareKeyboard: boolean;
  readonly planModeUiEnabled: boolean;
  readonly isLiteralPendingAnswer: boolean;
  readonly readPromptHistory: ChatComposerProps["readPromptHistory"];
  readonly canRecallPromptHistory: (targetKey: string, edge: "start" | "end") => boolean;
  readonly pendingPromptHistoryRef: RefObject<{ targetKey: string } | null>;
  readonly promptHistoryPositionRef: RefObject<{
    targetKey: string;
    position: ComposerPromptHistoryPosition;
  } | null>;
  readonly composerDraftTarget: ChatComposerProps["composerDraftTarget"];
  readonly promptRef: ChatComposerProps["promptRef"];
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
  readonly toggleInteractionMode: () => void;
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
    startThreadsInBackground,
    onEditLatestQueuedMessage,
    composerRichTextEnabled,
    routeKind,
    phase,
    canSteer,
    followUpBehavior,
    isSoftwareKeyboardOpen,
    hasSoftwareKeyboard,
    planModeUiEnabled,
    isLiteralPendingAnswer,
    readPromptHistory,
    canRecallPromptHistory,
    pendingPromptHistoryRef,
    promptHistoryPositionRef,
    composerDraftTarget,
    promptRef,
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
    toggleInteractionMode,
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
    const edge = direction === "backward" ? "start" : "end";
    if (!canRecallPromptHistory(promptHistoryTargetKey, edge)) return false;
    const currentPrompt = promptRef.current;
    const recalled = promptHistoryPositionRef.current;
    const position =
      recalled?.targetKey === promptHistoryTargetKey && recalled.position.recalled === currentPrompt
        ? recalled.position
        : null;
    if (position === null && currentPrompt.length > 0) return false;
    if (
      direction === "backward" &&
      currentPrompt.length === 0 &&
      onEditLatestQueuedMessage(event.repeat)
    )
      return true;

    if (direction === "forward") {
      pendingPromptHistoryRef.current = null;
    } else if (pendingPromptHistoryRef.current?.targetKey === promptHistoryTargetKey) {
      return true;
    }

    const recallStep = (history: ComposerPromptHistory) => {
      const step = stepComposerPromptHistory({
        direction,
        entries: history.entries,
        position,
        currentPrompt,
      });
      if (!step) return false;
      promptHistoryPositionRef.current = step.position
        ? { targetKey: promptHistoryTargetKey, position: step.position }
        : null;
      replacePromptFromHistory(step.prompt, step.mentions);
      return true;
    };
    const history = readPromptHistory();
    if (recallStep(history)) return true;
    if (direction === "forward" || history.earlier === null) return false;

    const target = event.target;
    const request = { targetKey: promptHistoryTargetKey };
    pendingPromptHistoryRef.current = request;
    const earlier = history.earlier;
    void (async () => {
      // One page per press: a page with no typed prompt leaves the next press to load the one before it.
      await earlier.load();
      if (
        pendingPromptHistoryRef.current === request &&
        promptHistoryPositionRef.current === recalled &&
        promptRef.current === currentPrompt &&
        target instanceof HTMLElement &&
        target.ownerDocument.activeElement === target &&
        canRecallPromptHistory(promptHistoryTargetKey, edge)
      ) {
        recallStep(readPromptHistory());
      }
      if (pendingPromptHistoryRef.current === request) pendingPromptHistoryRef.current = null;
    })();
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
      startThreadsInBackground,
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
      if (applyListEdit(event, listOutdentForTab)) return true;
      if (!planModeUiEnabled) return false;
      toggleInteractionMode();
      return true;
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
    const menuIsActive = trigger !== null;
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
    if (menuIsActive && !event.shiftKey && shouldHandleComposerMenuKey(event, submissionIntent)) {
      const currentItems = composerMenuItemsRef.current;
      const selectedItem = activeComposerMenuItemRef.current ?? currentItems[0];
      if (
        (key === "ArrowDown" || key === "ArrowUp") &&
        currentItems.length > 0 &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        nudgeComposerMenuHighlight(key);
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
