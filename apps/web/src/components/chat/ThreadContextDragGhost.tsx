// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { LinkIcon, FileIcon, MessagesSquareIcon } from "lucide-react";
import { createPortal } from "react-dom";

import { textDirection } from "~/textDirection";

import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { type DragKind, useThreadContextDragGhost } from "./threadContextDrag";

const KIND_ICON = {
  thread: MessagesSquareIcon,
  "pull-request": PullRequestGlyph.pullRequest,
  link: LinkIcon,
  issue: IssueGlyph.issue,
  file: FileIcon,
} satisfies Record<DragKind, typeof FileIcon>;

export function ThreadContextDragGhost() {
  const ghost = useThreadContextDragGhost();
  if (ghost === null) return null;
  const Icon = KIND_ICON[ghost.kind ?? "thread"];
  return createPortal(
    <div
      aria-hidden="true"
      className="pointer-events-none fixed left-0 top-0 z-[100] flex max-w-72 items-center gap-2 rounded-lg border bg-popover px-3 py-2 text-sm text-foreground shadow-lg"
      style={{ transform: `translate(${ghost.x + 12}px, ${ghost.y + 12}px)` }}
    >
      <Icon className="size-4 shrink-0 text-secondary-label" />
      <span className="flex min-w-0 flex-col">
        <span className="truncate" dir={textDirection(ghost.title)}>
          {ghost.title}
        </span>
        {ghost.action === undefined ? null : (
          <span className="truncate text-xs text-secondary-label" dir={textDirection(ghost.action)}>
            {ghost.action}
          </span>
        )}
      </span>
      {ghost.count > 1 ? (
        <span className="shrink-0 rounded-full bg-muted px-1.5 text-xs text-secondary-label">
          +{ghost.count - 1}
        </span>
      ) : null}
    </div>,
    (ghost.view ?? document).body,
  );
}
