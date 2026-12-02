import { threadIssueKeyOf, type ScopedThreadRef, type ThreadIssueLink } from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { ChevronDownIcon, NotebookPenIcon } from "lucide-react";
import type { ReactElement } from "react";

import { isNoteIssueLink, noteIssueState } from "~/lib/noteContext";
import { cn } from "~/lib/utils";
import { issueEnvironment, useLinkedIssueDetail } from "~/state/issues";
import { useEnvironmentQuerySelector } from "~/state/query";

import { NoteTitleText } from "../../issue/NoteTitleText";
import { IssueGlyph, issueStatePresentation } from "../../issue/issuePresentation";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { ThreadDetailsControl } from "../ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "../threadDetailsPanelStyles";

const DETAIL_SCOPE = "thread-details";

const detailFailed = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Failure";

function LinkedNoteRow({
  link,
  threadRef,
  onOpenNote,
}: {
  link: ThreadIssueLink;
  threadRef: ScopedThreadRef;
  onOpenNote: ((link: ThreadIssueLink) => void) | undefined;
}) {
  const { environmentId } = threadRef;
  const { projectId, tracker, host, scope, key } = link;
  const cachedDetail = useLinkedIssueDetail(environmentId, link, DETAIL_SCOPE);
  // The shared detail reader keeps returning the previous success after a failed refresh.
  const failed = useEnvironmentQuerySelector(
    cachedDetail
      ? issueEnvironment.detail(
          { environmentId, input: { projectId, tracker, host, scope, key } },
          DETAIL_SCOPE,
        )
      : null,
    detailFailed,
  );
  const detail = failed ? null : cachedDetail;
  const state = detail ? issueStatePresentation(noteIssueState(detail.state.name), "notes") : null;
  const Icon = state?.Icon ?? IssueGlyph.issue;
  const content = (
    <>
      <Icon
        aria-hidden
        className={cn("size-4 shrink-0", state?.toneClassName ?? "text-muted-foreground")}
      />
      <span className="min-w-0 flex-1 truncate">
        <NoteTitleText title={detail?.title ?? link.title} noteKey={link.key} />
      </span>
      {state && (
        <span className="max-w-1/2 truncate text-end text-xs text-muted-foreground">
          {state.label}
        </span>
      )}
    </>
  );
  return onOpenNote ? (
    <ThreadDetailsControl onClick={() => onOpenNote(link)}>{content}</ThreadDetailsControl>
  ) : (
    <div className={cn("flex items-center", THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS)}>{content}</div>
  );
}

export function ThreadDetailsNoteRows({
  links,
  threadRef,
  onOpenNote,
}: {
  links: ReadonlyArray<ThreadIssueLink>;
  threadRef: ScopedThreadRef;
  onOpenNote?: (link: ThreadIssueLink) => void;
}): ReactElement | null {
  const gt = useGT();
  const notes = links.filter(isNoteIssueLink);
  if (notes.length === 0) return null;

  return (
    <Collapsible defaultOpen>
      <CollapsibleTrigger render={<ThreadDetailsControl className="group" />}>
        <NotebookPenIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate">{gt("Notes")}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">{notes.length}</span>
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            THREAD_DETAILS_PANEL_CHEVRON_CLASS,
            "-rotate-90 group-aria-expanded:rotate-0",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel animate={false}>
        <div className="ps-5" data-thread-details-issue-list>
          {notes.map((link) => (
            <LinkedNoteRow
              key={threadIssueKeyOf(link)}
              link={link}
              threadRef={threadRef}
              onOpenNote={onOpenNote}
            />
          ))}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
