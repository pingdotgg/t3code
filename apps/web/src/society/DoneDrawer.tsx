/**
 * Finished to-dos: an archive read top to bottom, newest first. Each row shows how it finished,
 * its pull request when there is one, and a Reopen that puts it back on the Board.
 */

import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import type { SocietyProject, Todo } from "@t3tools/society/protocol";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ExternalLinkIcon, Undo2Icon, XIcon } from "lucide-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { Badge, Button, Empty, EmptyDescription, EmptyHeader, EmptyTitle, ScrollArea } from "./ui";

export interface DoneDrawerProps {
  readonly open: boolean;
  readonly todos: readonly Todo[];
  readonly doneTotal: number;
  readonly projects: readonly SocietyProject[];
  readonly onOpenChange: (open: boolean) => void;
  readonly onReopen: (id: string) => void;
}

function doneByLabel(todo: Todo): string | null {
  const by = todo.done_by;
  if (!by || by === "human" || by === "merge" || by === "archive") return null;
  return by;
}

function prNumberOf(url: string): string | null {
  const match = /\/pull\/(\d+)/.exec(url);
  return match?.[1] ? `#${match[1]}` : null;
}

function DoneRow({
  todo,
  projectName,
  onReopen,
}: {
  readonly todo: Todo;
  readonly projectName: string | null;
  readonly onReopen: (id: string) => void;
}) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const m = useMessages();
  const when = formatCompactRelativeTime(
    todo.done_at ?? todo.updated_at,
    m,
    Date.parse(`${nowMinute}:00.000Z`),
  );
  const by = doneByLabel(todo);
  const prNumber = todo.pr_url ? prNumberOf(todo.pr_url) : null;
  return (
    <li className="flex flex-col gap-1 rounded-lg border border-border bg-card p-2.5">
      <div className="flex items-start gap-2">
        <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success-foreground" />
        <span className="min-w-0 flex-1 break-words text-xs font-medium text-foreground">
          {todo.title}
        </span>
        {when.length > 0 ? (
          <span className="shrink-0 text-3xs tabular-nums text-muted-foreground">{when}</span>
        ) : null}
      </div>
      {todo.outcome ? (
        <p className="line-clamp-2 text-3xs text-muted-foreground">{todo.outcome}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
        <span className="truncate">{projectName ?? <T>No project</T>}</span>
        {by ? <span className="truncate font-mono">{by}</span> : null}
        {todo.pr_url ? (
          <a
            href={todo.pr_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ExternalLinkIcon aria-hidden className="size-3" />
            {prNumber ?? gt`Pull request`}
          </a>
        ) : null}
        <span className="grow" />
        <Button
          size="micro"
          variant="outline"
          aria-label={gt`Reopen ${{ title: todo.title }}`}
          onClick={() => onReopen(todo.id)}
        >
          <Undo2Icon aria-hidden />
          <T>Reopen</T>
        </Button>
      </div>
    </li>
  );
}

export function DoneDrawer(props: DoneDrawerProps) {
  const gt = useGT();
  if (!props.open) return null;
  const projectNameById = new Map(props.projects.map((p) => [p.t3_project_id, p.name]));
  return (
    <aside
      aria-label={gt`Done`}
      className="flex h-full w-80 max-w-full shrink-0 flex-col border-s border-border bg-card"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <CheckIcon aria-hidden className="size-4 text-success-foreground" />
        <h2 className="text-sm font-semibold text-foreground">
          <T>Done</T>
        </h2>
        <Badge variant="secondary" size="sm">
          {props.doneTotal}
        </Badge>
        <span className="grow" />
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Close`}
          onClick={() => props.onOpenChange(false)}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      {props.todos.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>
              <T>Nothing finished yet</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Finished to-dos land here so you can reopen them.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <ul className="flex flex-col gap-1.5 p-2">
            {props.todos.map((todo) => (
              <DoneRow
                key={todo.id}
                todo={todo}
                projectName={
                  todo.t3_project_id ? (projectNameById.get(todo.t3_project_id) ?? null) : null
                }
                onReopen={props.onReopen}
              />
            ))}
          </ul>
        </ScrollArea>
      )}
    </aside>
  );
}
