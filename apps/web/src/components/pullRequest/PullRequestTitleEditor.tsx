import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PullRequestDetail, PullRequestRef } from "@t3tools/contracts";
import { msg, T, useGT, select } from "gt-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

import { m } from "~/i18n/messages";
import { textDirection } from "~/textDirection";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PullRequestDetailTitleRow } from "./PullRequestDetailLayout";
import { PullRequestEditButton } from "./PullRequestEditButton";
import { readableFailure } from "./pullRequestDetail.logic";
import { canEditPullRequestChangeRequest } from "@t3tools/client-runtime/pull-request-editing";

import { changeRequestTermKind } from "./changeRequestTerm";

/** The pull request title, which the reader can rename in place when the host allows it. */
export function PullRequestTitleEditor({
  environmentId,
  reference,
  detail,
  canWriteSourceControl,
  value: titleDraft,
  onValueChange,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  detail: PullRequestDetail;
  canWriteSourceControl: boolean;
  value: string | null;
  onValueChange: (value: string | null) => void;
}) {
  const update = useAtomCommand(pullRequestEnvironment.update, { reportFailure: false });
  const gt = useGT();
  const [titleSaving, setTitleSaving] = useState(false);

  const saveTitle = async (next: string, closeTitleEditor: () => void) => {
    const title = next.trim();
    if (!canWriteSourceControl || titleSaving) return;
    if (title.length === 0 || title === detail.title) {
      closeTitleEditor();
      return;
    }
    setTitleSaving(true);
    // The new title shows while the host takes it, so the editor closes at once.
    closeTitleEditor();
    const result = await update({ environmentId, input: { ...reference, title } });
    setTitleSaving(false);
    if (result._tag === "Failure") {
      onValueChange(title);
      toastManager.add({
        type: "error",
        title: m(msg("The title could not be saved")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The host refused the new title.")),
        ),
      });
    }
  };

  return (
    <WorkItemTitleEditor
      title={detail.title}
      canEdit={canEditPullRequestChangeRequest(detail)}
      draft={titleDraft}
      onDraftChange={onValueChange}
      saving={titleSaving}
      canSave={canWriteSourceControl}
      label={gt`${select(
        { term: changeRequestTermKind(sourceControlClients.get(detail.provider).changeRequest) },
        {
          mr: "Merge request",
          cr: "Change request",
          other: "Pull request",
        },
      )} title`}
      onSave={(next, closeTitleEditor) => void saveTitle(next, closeTitleEditor)}
    />
  );
}

/**
 * A detail's title, shared by pull requests and issues: the heading with its edit button, or
 * the field that renames it in place while `draft` holds text.
 */
export function WorkItemTitleEditor({
  title,
  canEdit,
  draft,
  onDraftChange,
  saving,
  canSave = true,
  label,
  onSave,
}: {
  title: string;
  canEdit: boolean;
  draft: string | null;
  onDraftChange: (draft: string | null) => void;
  saving: boolean;
  canSave?: boolean;
  label: string;
  onSave: (draft: string, closeTitleEditor: () => void) => void;
}) {
  const gt = useGT();
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const closeTitleEditor = () => {
    flushSync(() => onDraftChange(null));
    editButtonRef.current?.focus({ preventScroll: true });
  };
  if (draft === null) {
    return (
      <PullRequestDetailTitleRow className="group gap-1">
        <SharedTooltipTrigger
          render={
            <h1
              dir={textDirection(title)}
              className="min-w-0 flex-1 text-title leading-(--pr-title-leading) [--pr-title-leading:1.3] wrap-anywhere text-foreground [--type-title:0.9375rem]"
            >
              {title}
            </h1>
          }
          label={title}
        />
        {canEdit ? (
          <PullRequestEditButton
            ref={editButtonRef}
            aria-label={gt`Edit title`}
            onClick={() => onDraftChange(title)}
          />
        ) : null}
      </PullRequestDetailTitleRow>
    );
  }
  return (
    <div
      className="space-y-2"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        closeTitleEditor();
      }}
    >
      <Input
        autoFocus
        size="sm"
        disabled={saving}
        value={draft}
        aria-label={label}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            onSave(draft, closeTitleEditor);
          }
        }}
      />
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" disabled={saving} onClick={closeTitleEditor}>
          <T>Cancel</T>
        </Button>
        <Button
          size="xs"
          variant="secondary"
          disabled={!canSave || saving || draft.trim().length === 0}
          onClick={() => onSave(draft, closeTitleEditor)}
        >
          {saving ? gt`Saving...` : gt`Save`}
        </Button>
      </div>
    </div>
  );
}
