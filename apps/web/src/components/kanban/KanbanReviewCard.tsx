import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { T, useGT } from "gt-react";
import { ArchiveIcon, ExternalLinkIcon, PlayIcon } from "lucide-react";
import { useState, type DragEvent } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjects } from "../../state/entities";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Button } from "../ui/button";
import type { KanbanReviewEntry } from "./kanbanReviewRequests";
import {
  DEFAULT_REVIEW_PROMPT_TEMPLATE,
  fillReviewPrompt,
  REVIEW_SCREENSHOTS_INSTRUCTION,
} from "./kanbanReviewPrompt";
import { type KanbanCardKey, useKanbanStore } from "./kanbanStore";

/** A colleague's open request awaiting the user's review, before any thread works on it. */
export function KanbanReviewCard(props: {
  readonly cardKey: KanbanCardKey;
  readonly entry: KanbanReviewEntry;
  readonly onDragStart: (event: DragEvent) => void;
}) {
  const { entry } = props;
  const gt = useGT();
  const archiveCard = useKanbanStore((state) => state.archiveCard);
  const promptTemplate = useKanbanStore((state) => state.reviewPromptTemplate);
  const screenshots = useKanbanStore((state) => state.reviewScreenshots);
  const projects = useProjects();
  const project =
    projects.find(
      (candidate) =>
        candidate.environmentId === entry.environmentId && candidate.id === entry.projectId,
    ) ?? null;
  const handleNewThread = useNewThreadHandler();
  const [starting, setStarting] = useState(false);
  // A worktree of its own, cut from the request's branch, so the main checkout never moves.
  const startReview = () => {
    setStarting(true);
    void handleNewThread(scopeProjectRef(entry.environmentId, entry.projectId), {
      prompt: [
        fillReviewPrompt(promptTemplate ?? DEFAULT_REVIEW_PROMPT_TEMPLATE, entry),
        ...(screenshots ? [REVIEW_SCREENSHOTS_INSTRUCTION] : []),
      ].join("\n\n"),
      envMode: "worktree",
      branch: entry.headBranch,
      worktreePath: null,
      startFromOrigin: true,
    }).then((opened) => {
      setStarting(false);
      // The thread's own card follows the review from here.
      if (opened !== null) archiveCard(props.cardKey);
    });
  };
  return (
    <article
      draggable
      aria-label={entry.title}
      onDragStart={props.onDragStart}
      className="flex cursor-grab flex-col gap-1.5 rounded-md border bg-background p-2 text-sm shadow-xs active:cursor-grabbing"
    >
      <span className="flex items-start gap-1.5 font-medium">
        <PullRequestGlyph.pullRequest className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0">{entry.title}</span>
      </span>
      <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <a
          href={entry.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-0.5 rounded-sm border px-1 hover:text-foreground"
        >
          !{entry.number}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </a>
        <span className="truncate">{entry.projectTitle}</span>
        {entry.author !== null ? <span className="truncate">{entry.author.login}</span> : null}
      </span>
      <div className="flex flex-wrap items-center gap-0.5">
        <Button
          size="xs"
          variant="ghost"
          disabled={project === null || starting}
          onClick={startReview}
        >
          <PlayIcon />
          <T>Start review</T>
        </Button>
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={gt`Archive`}
          onClick={() => archiveCard(props.cardKey)}
        >
          <ArchiveIcon />
        </Button>
      </div>
    </article>
  );
}
