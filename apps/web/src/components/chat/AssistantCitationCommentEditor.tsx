import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import {
  use,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { isMacPlatform } from "~/lib/utils";
import type { VoiceInputPersistentDraft } from "~/speech/useEnvironmentSpeechInput";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { voiceCancelNeedsConfirmation } from "~/speech/voiceCancelConfirmation";
import { textDirection } from "~/textDirection";

import { ComposerContextActionsContext } from "../composerContextActions";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { assistantCitationCommentChanged } from "./assistantCitationCommentDismissal";
import { ComposerDictationLevel } from "./ComposerSpeechButton";

/** Lets the popover settle the editor's draft when the popover itself is dismissed. */
export type AssistantCitationCommentEditorHandle = {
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
  inputRef,
  speechTarget,
  onSubmit,
  onSubmitAndSend,
  onCancel,
  onDraftChange,
  onVoiceSetupOpenChange,
  editorRef,
}: {
  citation:
    | AssistantCitation
    | {
        regionId: string;
        environmentId: EnvironmentId;
        projectId?: ProjectId | undefined;
        comment: string;
      };
  inputRef?: RefObject<HTMLTextAreaElement | null>;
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
  const localInputRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef ?? localInputRef;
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
  const speech = useTextFieldSpeech({
    environmentId: environmentId ?? citation.environmentId,
    projectId: "regionId" in citation ? (citation.projectId ?? projectId) : projectId,
    ownerKey:
      speechTarget?.ownerKey ??
      JSON.stringify(
        "regionId" in citation
          ? ["region", citation.environmentId, citation.regionId]
          : [
              "citation",
              environmentId,
              citation.threadId,
              citation.messageId,
              citation.start,
              citation.end,
            ],
      ),
    label: speechTarget?.label,
    persistentDraft: speechTarget?.persistentDraft,
    text: comment,
    textareaRef,
    onTextChange: updateComment,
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
    // A long recording asks first; discarding it then cancels the comment as usual.
    if (voiceCancelNeedsConfirmation(speech)) {
      speech.requestCancel(() => {
        if (!confirmDiscard()) onCancel();
      });
      return;
    }
    if (!confirmDiscard()) discard();
  };
  // The textarea keeps its caret and selection while blurred, so focusing it resumes exactly there.
  const keepEditing = () => {
    flushSync(() => setConfirmingDiscard(false));
    textareaRef.current?.focus();
  };
  useImperativeHandle(editorRef, () => ({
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

  return (
    <div
      data-citation-comment-editor="true"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (confirmingDiscard) keepEditing();
          else if (speech.state.phase !== "idle") speech.requestCancel();
          else cancel();
        }
      }}
    >
      <TextFieldDictationCover speech={speech} inset="flush">
        <textarea
          ref={textareaRef}
          readOnly={speech.freezesEditor}
          aria-label={"regionId" in citation ? gt`Region comment` : gt`Comment on selected text`}
          aria-description={
            "regionId" in citation
              ? undefined
              : gt`Enter to save the citation comment; Command/Ctrl+Enter to save and send; Shift+Enter for a new line.`
          }
          aria-invalid={commentTooLong || undefined}
          placeholder={gt`Add an optional comment...`}
          rows={2}
          dir={textDirection(comment)}
          className="field-sizing-content block max-h-40 min-h-16 w-full resize-none bg-transparent px-1 py-1.5 text-base outline-none placeholder:text-muted-foreground sm:text-sm"
          value={comment}
          // Only user input ends the question; dictation focuses the field programmatically when it lands.
          onChange={(event) => {
            setConfirmingDiscard(false);
            updateComment(event.currentTarget.value);
          }}
          onPointerDown={() => flushSync(() => setConfirmingDiscard(false))}
          // Late dictation refocuses the field; keep the question in control so Enter cannot save it.
          onFocus={() => {
            if (confirmingDiscard) keepEditingRef.current?.focus();
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.altKey &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              if (event.metaKey || event.ctrlKey) {
                submitAndSend();
              } else {
                submit();
              }
            }
          }}
        />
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
        ) : (
          <Button
            variant="ghost-muted"
            size="xs"
            className="me-auto"
            // Escape cancels; keep Tab from the comment on Save so Enter cannot discard a new citation.
            tabIndex={-1}
            onPointerDown={(event) => event.preventDefault()}
            onClick={cancel}
          >
            <T>Cancel</T>
          </Button>
        )}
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
          <div className="flex items-center gap-1">
            <SharedTooltipTrigger
              disabled={commentTooLong}
              label={gt`Save to composer (${{ shortcut: saveShortcut }})`}
              // Above, it would cover the comment: Save can open under the pointer that clicked Cite.
              side="bottom"
              render={
                <Button
                  variant={canSend ? "ghost" : "default"}
                  size="xs"
                  disabled={submitDisabled}
                  onPointerDown={(event) => event.preventDefault()}
                  data-citation-save=""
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
                    <span aria-hidden="true" className="hidden sm:inline-flex">
                      <Kbd variant="inline">{saveShortcut}</Kbd>
                    </span>
                  ) : null}
                </>
              )}
            </SharedTooltipTrigger>
            {canSend ? (
              <SharedTooltipTrigger
                label={gt`Save and send (${{ shortcut: sendShortcut }})`}
                side="bottom"
                render={
                  <Button
                    size="xs"
                    disabled={submitDisabled}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={submitAndSend}
                  />
                }
              >
                {gt({ context: "verb, saves the citation comment and sends the message" })`Send`}
                <span aria-hidden="true" className="hidden sm:inline-flex">
                  <Kbd variant="inline">{sendShortcut}</Kbd>
                </span>
              </SharedTooltipTrigger>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
