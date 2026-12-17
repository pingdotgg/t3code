import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH, type AssistantCitation } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  use,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { isMacPlatform } from "~/lib/utils";
import type { VoiceInputPersistentDraft } from "~/speech/useEnvironmentSpeechInput";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useDraftSpeech,
} from "~/speech/useTextFieldSpeech";

import type {
  ComposerPromptEditorHandle,
  ComposerPromptEditorTiptap,
} from "../ComposerPromptEditorTiptap";
import { ComposerContextActionsContext } from "../composerContextActions";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { assistantCitationCommentChanged } from "./assistantCitationCommentDismissal";
import { ComposerDictationLevel } from "./ComposerSpeechButton";

/** Lets the popover settle the editor's draft when the popover itself is dismissed. */
export type AssistantCitationCommentEditorHandle = {
  focusAtEnd: () => void;
  /** False when nothing is being dictated; otherwise `settle` gets the comment once it is transcribed. */
  finish: (settle: (comment: string) => void) => boolean;
  /** Cancels any active dictation when the popover itself is dismissed via Escape. */
  cancelDictation: () => void;
  /** True when the comment has unsaved changes, after asking whether to discard them. */
  confirmDiscard: () => boolean;
};

export type AssistantCitationSpeechTarget = {
  readonly ownerKey: string;
  readonly label?: string | null | undefined;
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
};

export function AssistantCitationCommentEditor({
  citation,
  Editor,
  richTextEnabled,
  speechTarget,
  onSubmit,
  onSubmitAndSend,
  onCancel,
  onDraftChange,
  onVoiceSetupOpenChange,
  editorRef,
}: {
  citation: AssistantCitation;
  Editor: typeof ComposerPromptEditorTiptap;
  richTextEnabled: boolean;
  speechTarget?: AssistantCitationSpeechTarget | undefined;
  onSubmit: (comment: string) => boolean;
  onSubmitAndSend?: (comment: string) => boolean;
  onCancel: () => void;
  onDraftChange?: (comment: string) => void;
  onVoiceSetupOpenChange?: (open: boolean) => void;
  editorRef?: Ref<AssistantCitationCommentEditorHandle>;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [comment, setComment] = useState(citation.comment ?? "");
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<ComposerPromptEditorHandle>(null);
  const [cursor, setCursor] = useState(comment.length);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount state so a queued dictation callback does not dispatch into an editor that already closed during a thread switch
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const { environmentId, projectId } = use(ComposerContextActionsContext);
  const updateComment = (text: string) => {
    setComment(text);
    onDraftChange?.(text);
  };
  const speech = useDraftSpeech({
    environmentId: environmentId ?? citation.environmentId,
    projectId,
    ownerKey:
      speechTarget?.ownerKey ??
      JSON.stringify([
        "citation",
        environmentId,
        citation.threadId,
        citation.messageId,
        citation.start,
        citation.end,
      ]),
    label: speechTarget?.label,
    persistentDraft: speechTarget?.persistentDraft,
    targetRef: fieldRef,
    waitForDraft: (signal) => inputRef.current?.waitForComposition(signal),
    readDraft: () => ({
      text: inputRef.current?.readSnapshot().value ?? comment,
      selection: inputRef.current?.readSelectionRange() ?? { start: cursor, end: cursor },
    }),
    commitDraft: (text, selection) => {
      inputRef.current?.requestSelectionRange(text, selection);
      setCursor(selection.start);
      updateComment(text);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    },
  });
  const setupOpen = speech.setup.open;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the citation popover open while the voice setup dialog owns focus
  useEffect(() => {
    onVoiceSetupOpenChange?.(setupOpen);
    return () => onVoiceSetupOpenChange?.(false);
  }, [onVoiceSetupOpenChange, setupOpen]);
  const confirmDiscard = () => {
    if (!assistantCitationCommentChanged(comment, citation.comment)) return false;
    flushSync(() => setConfirmingDiscard(true));
    keepEditingRef.current?.focus();
    return true;
  };
  const discard = () => {
    speech.cancel();
    onCancel();
  };
  const cancel = () => {
    if (!confirmDiscard()) discard();
  };
  const keepEditing = () => {
    flushSync(() => setConfirmingDiscard(false));
    inputRef.current?.focus();
  };
  useImperativeHandle(editorRef, () => ({
    focusAtEnd: () => inputRef.current?.focusAtEnd(),
    finish: (settle) => {
      if (!speech.blocksSubmission || speech.preparing) return false;
      speech.submitAfterDictation((text) => {
        if (mountedRef.current) settle(text);
      });
      return true;
    },
    cancelDictation: () => speech.cancel(),
    confirmDiscard,
  }));
  const commentTooLong = comment.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH;
  const submitDisabled = speech.preparing || (commentTooLong && !speech.blocksSubmission);
  const saveShortcut = "↵";
  const sendShortcut = isMacPlatform(navigator.platform) ? "⌘↵" : "Ctrl+↵";
  const canSend = onSubmitAndSend !== undefined && !commentTooLong;
  const submit = () => {
    speech.submitAfterDictation((text) => {
      if (mountedRef.current && text.length <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
        onSubmit(text);
      }
    });
  };
  const submitAndSend = () => {
    speech.submitAfterDictation((text) => {
      if (mountedRef.current && text.length <= ASSISTANT_CITATION_MAX_COMMENT_LENGTH) {
        (onSubmitAndSend ?? onSubmit)(text);
      }
    });
  };

  const label = gt`Comment on selected text`;
  const description = gt`Enter to save the citation comment; Command/Ctrl+Enter to save and send; Shift+Enter for a new line.`;
  const placeholder = gt`Add an optional comment...`;
  const editComment = (value: string) => {
    setConfirmingDiscard(false);
    updateComment(value);
  };
  const onFieldKeyDown = (event: KeyboardEvent) => {
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (event.altKey) return;
    if (event.metaKey || event.ctrlKey) submitAndSend();
    else submit();
  };

  return (
    <div
      data-citation-comment-editor="true"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (confirmingDiscard) keepEditing();
          else if (speech.state.phase !== "idle") speech.cancel();
          else cancel();
        }
      }}
    >
      <TextFieldDictationCover speech={speech} inset="flush">
        <div
          ref={fieldRef}
          onPointerDown={() => flushSync(() => setConfirmingDiscard(false))}
          // Late dictation refocuses the field; keep the question in control so Enter cannot save it.
          onFocus={() => {
            if (confirmingDiscard) keepEditingRef.current?.focus();
          }}
          onKeyDownCapture={onFieldKeyDown}
        >
          <Editor
            editorRef={inputRef}
            value={comment}
            cursor={cursor}
            skills={[]}
            richTextEnabled={richTextEnabled}
            mode="markdown"
            ariaDescription={description}
            ariaInvalid={commentTooLong}
            ariaLabel={label}
            placeholder={speech.freezesEditor ? "" : placeholder}
            containerClassName="px-1 py-1.5"
            className="max-h-40 min-h-16"
            disabled={speech.freezesEditor}
            onChange={(value, nextCursor, _expanded, _adjacent, _ids, changed) => {
              setCursor(nextCursor);
              if (changed) editComment(value);
            }}
            onPaste={() => {}}
          />
        </div>
      </TextFieldDictationCover>
      {commentTooLong ? (
        <p role="status" className="pt-1 text-xs text-destructive">
          <T>
            Comments can contain up to{" "}
            <Var>{ASSISTANT_CITATION_MAX_COMMENT_LENGTH.toLocaleString(locale)}</Var> characters.
          </T>
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {confirmingDiscard ? (
          <p role="status" className="me-auto text-xs text-muted-foreground">
            <T>Discard your comment?</T>
          </p>
        ) : null}
        {speech.draftHadText &&
        (speech.state.phase === "recording" || speech.state.phase === "transcribing") ? (
          <ComposerDictationLevel
            ownerKey={speech.ownerKey}
            live={speech.state.phase === "recording"}
            size="compact"
          />
        ) : null}
        <TextFieldSpeechControls speech={speech} />
        {/* Wrap as a pair so the recording pill never pushes Save alone onto a new row under Cancel. */}
        {confirmingDiscard ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="destructive-outline" size="xs" onClick={discard}>
              <T>Discard</T>
            </Button>
            <Button ref={keepEditingRef} size="xs" onClick={keepEditing}>
              <T>Keep editing</T>
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost-muted"
              size="xs"
              // Escape cancels; keep Tab from the comment on Save so Enter cannot discard a new citation.
              tabIndex={-1}
              onPointerDown={(event) => event.preventDefault()}
              onClick={cancel}
            >
              <T>Cancel</T>
            </Button>
            <SharedTooltipTrigger
              disabled={commentTooLong}
              label={gt`Save to composer (${{ shortcut: saveShortcut }})`}
              render={
                <Button
                  size="xs"
                  disabled={submitDisabled}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={submit}
                />
              }
            >
              {commentTooLong ? (
                gt`Shorten comment`
              ) : (
                <>
                  {gt({ context: "verb, saves the comment" })`Save`}
                  {canSend ? (
                    <span
                      aria-hidden="true"
                      className="hidden text-primary-foreground/70 sm:inline"
                    >
                      {saveShortcut}
                    </span>
                  ) : null}
                </>
              )}
            </SharedTooltipTrigger>
            {canSend ? (
              <SharedTooltipTrigger
                label={gt`Save and send (${{ shortcut: sendShortcut }})`}
                render={
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={submitDisabled}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={submitAndSend}
                  />
                }
              >
                {gt({ context: "verb, saves the citation comment and sends the message" })`Send`}
                <span aria-hidden="true" className="hidden text-muted-foreground sm:inline">
                  {sendShortcut}
                </span>
              </SharedTooltipTrigger>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
