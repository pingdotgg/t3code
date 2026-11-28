import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageCircleIcon, PencilIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import type { ReviewCommentContext } from "~/reviewCommentContext";
import {
  ContextChip,
  ContextChipAction,
  ContextChipLabel,
  type ContextChipKind,
} from "../ContextChip";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentDictation,
} from "./AssistantCitationCommentEditor";
import { resolveAssistantCitationCommentDismissal } from "./assistantCitationCommentDismissal";
import { composerFloatingLayerProps } from "./composerEventScope";

/**
 * The composer chip for text cited from a rendered Markdown file. Like an assistant citation chip,
 * its pencil opens the comment editor, so the comment can change until the message is sent.
 */
export function MarkdownQuoteChip(props: {
  record: ReviewCommentContext;
  kind: ContextChipKind;
  label: string;
  accessibleLabel: string;
  details: ReactNode;
  environmentId: EnvironmentId;
  onSave: (comment: ReviewCommentContext) => void;
}) {
  const { record } = props;
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [voiceSetupOpen, setVoiceSetupOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draftRef = useRef<string | null>(null);
  const dictationRef = useRef<AssistantCitationCommentDictation>(null);
  const save = (comment: string) => props.onSave({ ...record, text: comment.trim() });
  const close = () => {
    draftRef.current = null;
    setOpen(false);
  };
  // Clicking away keeps what was typed, as an assistant citation's editor does.
  const settleDraft = (reason: string): boolean => {
    const dismissal = resolveAssistantCitationCommentDismissal({
      reason,
      draft: draftRef.current,
      savedComment: record.text,
    });
    if (dismissal.kind === "commit") save(dismissal.comment);
    return dismissal.kind !== "keep-open";
  };

  return (
    <ContextChip kind={props.kind} contentEditable={false} data-markdown-quote-chip="true">
      <Popover>
        <PopoverTrigger
          aria-label={gt("{label}. Show details", { label: props.accessibleLabel })}
          render={
            <button
              type="button"
              className="inline-flex min-w-0 cursor-pointer items-center gap-[0.2em] self-baseline rounded-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current"
            />
          }
        >
          <MessageCircleIcon aria-hidden="true" />
          {/* As an assistant citation chip does, the chip reads as its comment once it has one. */}
          <ContextChipLabel className="max-w-[16em]">
            {record.text.trim().replace(/\s+/g, " ") || props.label}
          </ContextChipLabel>
        </PopoverTrigger>
        <PopoverPopup side="top" width="lg" padding="compact">
          <PopoverTitle className="sr-only">{props.accessibleLabel}</PopoverTitle>
          {props.details}
        </PopoverPopup>
      </Popover>
      <Popover
        open={open && !voiceSetupOpen}
        onOpenChange={(next, eventDetails) => {
          if (next) {
            setOpen(true);
            return;
          }
          // Closing unmounts the editor, which would discard its dictation, so wait for it.
          const finishing =
            eventDetails.reason !== "escape-key" &&
            dictationRef.current?.finish((comment) => {
              draftRef.current = comment;
              if (settleDraft(eventDetails.reason)) close();
            });
          if (finishing || !settleDraft(eventDetails.reason)) {
            eventDetails.cancel();
            return;
          }
          close();
        }}
      >
        <PopoverTrigger
          aria-label={record.text ? gt("Edit citation comment") : gt("Add comment to citation")}
          render={<ContextChipAction />}
        >
          <PencilIcon aria-hidden="true" />
        </PopoverTrigger>
        {open ? (
          <PopoverPopup
            // The editor stays mounted while its voice setup dialog replaces the popover.
            keepMounted
            {...composerFloatingLayerProps}
            side="top"
            align="end"
            initialFocus={() => {
              const input = inputRef.current;
              if (input) {
                input.focus({ preventScroll: true });
                input.setSelectionRange(input.value.length, input.value.length);
                input.scrollTop = input.scrollHeight;
              }
              return false;
            }}
            aria-label={gt("Edit citation comment")}
            width="md"
            padding="compact"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <AssistantCitationCommentEditor
              initialComment={record.text}
              environmentId={props.environmentId}
              ownerKey={record.id}
              inputRef={inputRef}
              dictationRef={dictationRef}
              onVoiceSetupOpenChange={setVoiceSetupOpen}
              onDraftChange={(comment) => {
                draftRef.current = comment;
              }}
              onSubmit={(comment) => {
                save(comment);
                close();
                return true;
              }}
              onCancel={close}
            />
          </PopoverPopup>
        ) : null}
      </Popover>
    </ContextChip>
  );
}
