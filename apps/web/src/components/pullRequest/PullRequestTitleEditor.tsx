import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PullRequestDetail, PullRequestRef } from "@t3tools/contracts";
import { useMessages, msg, T, useGT, select } from "gt-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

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
import { usePullRequestEdit } from "./usePullRequestEdit";
import {
  canEditPullRequestChangeRequest,
  pullRequestEditKey,
} from "@t3tools/client-runtime/pull-request-editing";

import { changeRequestTermKind } from "./changeRequestTerm";

/** The pull request title, which the reader can rename in place when the host allows it. */
export function PullRequestTitleEditor({
  environmentId,
  reference,
  detail,
  canWriteSourceControl,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  detail: PullRequestDetail;
  canWriteSourceControl: boolean;
}) {
  const m = useMessages();
  const update = useAtomCommand(pullRequestEnvironment.update, { reportFailure: false });
  const editor = usePullRequestEdit(
    pullRequestEditKey(environmentId, detail.url, "title"),
    detail.title,
  );
  const titleDraft = editor.edit?.text ?? null;
  const gt = useGT();
  const [titleSaving, setTitleSaving] = useState(false);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const closeTitleEditor = () => {
    flushSync(() => editor.close(titleDraft ?? ""));
    editButtonRef.current?.focus({ preventScroll: true });
  };

  const saveTitle = async (next: string) => {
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
      editor.reopen(title);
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

  if (titleDraft === null) {
    return (
      <PullRequestDetailTitleRow className="group gap-1">
        <SharedTooltipTrigger
          render={
            <h1
              className="line-clamp-2 min-w-0 flex-1 wrap-anywhere text-base font-semibold leading-snug"
              dir={textDirection(detail.title)}
            >
              {detail.title}
            </h1>
          }
          label={detail.title}
        />
        {canEditPullRequestChangeRequest(detail) ? (
          <PullRequestEditButton
            ref={editButtonRef}
            aria-label={gt`Edit title`}
            onClick={editor.open}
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
      {editor.outdated && titleDraft !== detail.title ? (
        <h1
          className="wrap-anywhere text-base font-semibold leading-snug"
          dir={textDirection(detail.title)}
        >
          {detail.title}
        </h1>
      ) : null}
      <Input
        autoFocus={editor.edit?.autoFocus}
        size="sm"
        disabled={titleSaving}
        value={titleDraft}
        dir={textDirection(titleDraft) ?? "auto"}
        aria-label={gt`${select(
          { term: changeRequestTermKind(sourceControlClients.get(detail.provider).changeRequest) },
          {
            mr: "Merge request",
            cr: "Change request",
            other: "Pull request",
          },
        )} title`}
        onChange={(event) => editor.change(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            void saveTitle(titleDraft);
          }
        }}
      />
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" disabled={titleSaving} onClick={closeTitleEditor}>
          <T>Cancel</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={!canWriteSourceControl || titleSaving || titleDraft.trim().length === 0}
          onClick={() => void saveTitle(titleDraft)}
        >
          {titleSaving ? gt`Saving...` : gt`Save`}
        </Button>
      </div>
    </div>
  );
}
