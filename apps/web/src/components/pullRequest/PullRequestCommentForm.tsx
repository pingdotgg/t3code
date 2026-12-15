import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { useAtomCommand } from "~/state/use-atom-command";
import type { EnvironmentId, PullRequestDetailView, PullRequestRef } from "@t3tools/contracts";
import { SendIcon } from "lucide-react";
import { getMessages, msg, T, useGT, select } from "gt-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { PullRequestGlyph } from "./pullRequestIcons";
import { trimCommentBody } from "./pullRequestDetail.logic";
import {
  PullRequestMarkdownTextarea,
  pullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";
import { useInlineActionConfirm } from "./useInlineActionConfirm";

import { changeRequestTermKind } from "./changeRequestTerm";

/** A fresh object each time, so quoting the same comment twice still lands. */
export type PullRequestQuoteRequest = { readonly text: string };

export function PullRequestCommentForm({
  environmentId,
  active,
  reference,
  detail,
  actionPending,
  textareaRef,
  quoteRequest,
  onCommentAction,
  onCommented,
  onClose,
  onQuoted,
}: {
  environmentId: EnvironmentId;
  /** False while the form stays mounted but hidden; dictation is cancelled then. */
  active: boolean;
  reference: PullRequestRef;
  detail: PullRequestDetailView;
  actionPending: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  quoteRequest?: PullRequestQuoteRequest | undefined;
  onCommentAction: (
    body: string,
    action: "close" | "reopen",
  ) => Promise<{ readonly commentPosted: boolean }>;
  onCommented: () => void;
  onClose: () => void;
  /** A quote deferred past a successful post lands after `onClose`, so the form asks to be shown again. */
  onQuoted: () => void;
}) {
  const gt = useGT();
  const reviewKey = pullRequestReviewKey(reference);
  // Kept outside the form, which unmounts when the user leaves the pull request.
  const body = usePullRequestReviewStore((store) => store.commentBodies[reviewKey] ?? "");
  const setCommentBody = usePullRequestReviewStore((store) => store.setCommentBody);
  const clearCommentBody = usePullRequestReviewStore((store) => store.clearCommentBody);
  const setBody = (next: string) => setCommentBody(reviewKey, next);
  const [submitting, setSubmitting] = useState<"comment" | "close" | "reopen" | null>(null);
  const locked = submitting !== null || actionPending;
  const answeredQuoteRequest = useRef(quoteRequest);
  // A successful post clears the draft, so quotes wait here until posting settles.
  const queuedQuotes = useRef<Array<string>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- appends quotes to the persisted draft, then moves the DOM caret
  useEffect(() => {
    if (quoteRequest !== answeredQuoteRequest.current) {
      answeredQuoteRequest.current = quoteRequest;
      if (quoteRequest) queuedQuotes.current.push(quoteRequest.text);
    }
    if (locked || queuedQuotes.current.length === 0) return;
    const draft = usePullRequestReviewStore.getState().commentBodies[reviewKey] ?? "";
    setCommentBody(
      reviewKey,
      [draft.trimEnd(), ...queuedQuotes.current].filter((part) => part.length > 0).join("\n\n"),
    );
    queuedQuotes.current = [];
    // The textarea shows the quote only after the store update renders.
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      onQuoted();
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      textarea.scrollTop = textarea.scrollHeight;
    });
  }, [quoteRequest, locked, reviewKey, setCommentBody, textareaRef, onQuoted]);
  const speech = useTextFieldSpeech({
    environmentId,
    projectId: reference.projectId,
    ownerKey: JSON.stringify(["pr-comment", environmentId, reference]),
    text: body,
    textareaRef,
    onTextChange: setBody,
    disabled: !active || locked,
  });
  const { cancel } = speech;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discards a recording when the hidden form can no longer be submitted
  useEffect(() => {
    if (!active) cancel();
  }, [active, cancel]);
  const postComment = useAtomCommand(pullRequestEnvironment.comment, {
    reportFailure: false,
  });
  const inlineConfirm = useInlineActionConfirm(reviewKey);
  const followUpAction =
    detail.state === "open" &&
    detail.capabilities.actions.includes("close") &&
    detail.viewerPermissions.actions.includes("close")
      ? ("close" as const)
      : detail.state === "closed" &&
          detail.capabilities.actions.includes("reopen") &&
          detail.viewerPermissions.actions.includes("reopen")
        ? ("reopen" as const)
        : null;

  const submit = async (action: "comment" | "close" | "reopen", text: string) => {
    const trimmed = trimCommentBody(text);
    if (trimmed.length === 0 || submitting !== null || actionPending) return;
    setSubmitting(action);
    if (action !== "comment") {
      const result = await onCommentAction(trimmed, action);
      if (result.commentPosted) {
        clearCommentBody(reviewKey, text);
        onClose();
      }
      setSubmitting(null);
      return;
    }
    const result = await postComment({
      environmentId,
      input: {
        ...reference,
        body: trimmed,
      },
    });
    if (result._tag === "Failure") {
      setSubmitting(null);
      toastManager.add({
        type: "error",
        title: (await getMessages())(msg("Could not post the comment")),
      });
      return;
    }
    clearCommentBody(reviewKey, text);
    setSubmitting(null);
    onClose();
    onCommented();
  };
  const submitAfterDictation = (action: "comment" | "close" | "reopen") =>
    speech.submitAfterDictation((text) => void submit(action, text));
  const submitDisabled =
    speech.preparing || (body.trim().length === 0 && !speech.blocksSubmission) || locked;

  return (
    <div className="space-y-2">
      <TextFieldDictationCover speech={speech}>
        <PullRequestMarkdownTextarea
          ref={textareaRef}
          completionScope={pullRequestCompletionScope(detail, environmentId, reference)}
          // Lock while posting because success clears the draft.
          disabled={locked}
          readOnly={speech.freezesEditor}
          value={body}
          rows={3}
          placeholder={gt`Leave a comment`}
          aria-label={gt`Comment on this ${select(
            {
              term: changeRequestTermKind(sourceControlClients.get(detail.provider).changeRequest),
            },
            {
              mr: "merge request",
              cr: "change request",
              other: "pull request",
            },
          )}`}
          onValueChange={setBody}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (
              event.key === "Enter" &&
              (event.metaKey || event.ctrlKey) &&
              !event.shiftKey &&
              !event.altKey
            ) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) submitAfterDictation("comment");
            }
          }}
        />
      </TextFieldDictationCover>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <TextFieldSpeechControls speech={speech} disabled={locked} />
        {followUpAction === null ? null : (
          <Button
            size="xs"
            variant={followUpAction === "close" ? "destructive-outline" : "outline"}
            disabled={submitDisabled}
            {...(followUpAction === "close"
              ? inlineConfirm.props("close", () => submitAfterDictation("close"))
              : { onClick: () => submitAfterDictation("reopen") })}
          >
            {followUpAction === "close" ? (
              <PullRequestGlyph.closed className="size-3.5" />
            ) : (
              <PullRequestGlyph.reopen className="size-3.5" />
            )}
            {followUpAction === "close" ? (
              // The longest label holds the width, so the confirming click lands on the button.
              <span className="inline-grid">
                <span aria-hidden className="invisible col-start-1 row-start-1">
                  <T>Close with comment</T>
                </span>
                <span className="col-start-1 row-start-1">
                  {submitting === "close"
                    ? gt`Closing...`
                    : inlineConfirm.isArmed("close")
                      ? gt`Confirm close?`
                      : gt`Close with comment`}
                </span>
              </span>
            ) : submitting === "reopen" ? (
              gt`Reopening...`
            ) : (
              gt`Reopen with comment`
            )}
          </Button>
        )}
        <Button
          size="xs"
          variant="outline"
          disabled={submitDisabled}
          onClick={() => submitAfterDictation("comment")}
        >
          <SendIcon className="size-3.5" />
          {submitting === "comment"
            ? gt`Posting...`
            : gt({ context: "verb, submit button" })`Comment`}
        </Button>
      </div>
    </div>
  );
}
