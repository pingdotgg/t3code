/**
 * The mobile-first list of the Board: the same urgency order as the canvas, grouped into what
 * needs attention, what is moving, what is in review, what is next and what rests. Each row can
 * start, plan, edit and finish its to-do without opening a chat.
 */

import { isLivePhase, type OrderedTodo } from "@t3tools/society/layout";
import type { FeedEntry, SocietyProject, Todo, TodoPhase } from "@t3tools/society/protocol";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { DoneDrawer } from "./DoneDrawer";
import { PhaseMark, PhaseWord, phaseTone } from "./TodoBox";
import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  ScrollArea,
  cn,
} from "./ui";

type ListSection = "attention" | "progress" | "review" | "upnext" | "resting";

function sectionOf(phase: TodoPhase): ListSection {
  switch (phase) {
    case "needs":
    case "failed":
      return "attention";
    case "working":
    case "handed":
      return "progress";
    case "review":
      return "review";
    case "open":
      return "upnext";
    default:
      return "resting";
  }
}

export interface PrLink {
  readonly url: string;
  readonly short: string;
}

export interface BoardListProps {
  readonly items: readonly OrderedTodo[];
  readonly projects: readonly SocietyProject[];
  readonly projectNameById: ReadonlyMap<string, string>;
  readonly hueOf: (projectId: string | null) => string | undefined;
  readonly whoOf: (todo: Todo) => string | null;
  readonly prOf: (todo: Todo) => PrLink | null;
  readonly feeds: Readonly<Record<string, readonly FeedEntry[]>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
  readonly projectFilter: string;
  readonly onProjectFilterChange: (value: string) => void;
  readonly onAddTodo: () => void;
  readonly onOpenTodo: (id: string) => void;
  readonly onStart: (id: string) => void;
  readonly onPlan: (id: string) => void;
  readonly onDone: (id: string) => void;
  readonly onOpenChat: (id: string) => void;
  readonly onEdit: (id: string) => void;
  readonly done: readonly Todo[];
  readonly doneTotal: number;
  readonly doneOpen: boolean;
  readonly onDoneOpenChange: (open: boolean) => void;
  readonly onReopen: (id: string) => void;
}

function FilterPill(props: {
  readonly active: boolean;
  readonly hue?: string | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={props.active}
      onClick={props.onClick}
      className={cn(
        "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-3xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.active
          ? "border-primary bg-primary/10 text-foreground"
          : "border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {props.hue ? (
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full"
          style={{ background: props.hue }}
        />
      ) : null}
      {props.children}
    </button>
  );
}

function ListRow(props: {
  readonly item: OrderedTodo;
  readonly projectName: string | null;
  readonly hue: string | undefined;
  readonly who: string | null;
  readonly pr: PrLink | null;
  readonly latest: FeedEntry | undefined;
  readonly error: string | null;
  readonly onOpenTodo: (id: string) => void;
  readonly onStart: (id: string) => void;
  readonly onPlan: (id: string) => void;
  readonly onDone: (id: string) => void;
  readonly onOpenChat: (id: string) => void;
  readonly onEdit: (id: string) => void;
}) {
  const gt = useGT();
  const { todo, phase } = props.item;
  const id = todo.id;
  const live = isLivePhase(phase);
  return (
    <li
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border bg-card p-2.5",
        phase === "needs"
          ? "border-warning/60"
          : phase === "failed"
            ? "border-destructive/60"
            : "border-border",
      )}
    >
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={() => props.onOpenTodo(id)}
          className="flex min-w-0 flex-1 items-start gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <PhaseMark phase={phase} className="mt-1" />
          <span className="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-5 text-foreground">
            {todo.title}
          </span>
        </button>
        <Badge variant={phaseTone(phase)} size="sm" className="shrink-0">
          <PhaseWord phase={phase} />
        </Badge>
      </div>
      {live && props.latest ? (
        <p className="line-clamp-2 text-3xs text-muted-foreground">
          {props.latest.kind === "you"
            ? gt`You: ${{ text: props.latest.text }}`
            : props.latest.text}
        </p>
      ) : todo.body.trim().length > 0 ? (
        <p className="line-clamp-2 text-3xs text-muted-foreground">{todo.body}</p>
      ) : null}
      {props.error ? (
        <p role="alert" className="line-clamp-1 text-3xs text-destructive">
          {props.error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1">
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full"
            style={{ background: props.hue ?? "var(--muted-foreground)" }}
          />
          <span className="truncate">{props.projectName ?? <T>Unassigned</T>}</span>
        </span>
        {props.who ? <span className="truncate font-mono">{props.who}</span> : null}
        {props.pr ? (
          <a
            href={props.pr.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ExternalLinkIcon aria-hidden className="size-3" />
            {props.pr.short}
          </a>
        ) : null}
        <span className="grow" />
        {phase === "open" ? (
          <>
            <Button size="micro" variant="outline" onClick={() => props.onPlan(id)}>
              <MessageSquareIcon aria-hidden />
              <T>Plan</T>
            </Button>
            <Button size="micro" variant="ghost" onClick={() => props.onEdit(id)}>
              <T>Edit</T>
            </Button>
            <Button size="micro" variant="default" onClick={() => props.onStart(id)}>
              <PlayIcon aria-hidden />
              <T>Start</T>
            </Button>
          </>
        ) : (
          <>
            <Button size="micro" variant="outline" onClick={() => props.onOpenChat(id)}>
              <ExternalLinkIcon aria-hidden />
              <T>Open</T>
            </Button>
            <Button size="micro" variant="outline" onClick={() => props.onPlan(id)}>
              <MessageSquareIcon aria-hidden />
              <T>Plan</T>
            </Button>
            <Button size="micro" variant="ghost" onClick={() => props.onEdit(id)}>
              <T>Edit</T>
            </Button>
          </>
        )}
        <Button size="micro" variant="ghost" onClick={() => props.onDone(id)}>
          <CheckIcon aria-hidden />
          <T>Mark done</T>
        </Button>
      </div>
    </li>
  );
}

export function BoardList(props: BoardListProps) {
  const gt = useGT();
  const sections: ReadonlyArray<{ readonly id: ListSection; readonly label: string }> = [
    { id: "attention", label: gt`Needs attention` },
    { id: "progress", label: gt`In progress` },
    { id: "review", label: gt`In review` },
    { id: "upnext", label: gt`Up next` },
    { id: "resting", label: gt`Resting` },
  ];
  const grouped = new Map<ListSection, OrderedTodo[]>();
  for (const item of props.items) {
    const section = sectionOf(item.phase);
    const list = grouped.get(section);
    if (list) list.push(item);
    else grouped.set(section, [item]);
  }

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2">
          <div className="flex items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-input bg-background px-2 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
              <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <Input
                unstyled
                size="sm"
                type="search"
                value={props.query}
                placeholder={gt`Find a to-do`}
                aria-label={gt`Find a to-do`}
                className="min-w-0 flex-1"
                onChange={(event) => props.onQueryChange(event.target.value)}
              />
            </div>
            <Button size="sm" variant="default" onClick={props.onAddTodo}>
              <PlusIcon aria-hidden />
              <T>New to-do</T>
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <FilterPill
              active={props.projectFilter === "all"}
              onClick={() => props.onProjectFilterChange("all")}
            >
              <T>All</T>
            </FilterPill>
            {props.projects.map((project) => (
              <FilterPill
                key={project.t3_project_id}
                active={props.projectFilter === project.t3_project_id}
                hue={props.hueOf(project.t3_project_id)}
                onClick={() => props.onProjectFilterChange(project.t3_project_id)}
              >
                {project.name}
              </FilterPill>
            ))}
            <FilterPill
              active={props.projectFilter === "none"}
              onClick={() => props.onProjectFilterChange("none")}
            >
              <T>No project</T>
            </FilterPill>
          </div>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          {props.items.length === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>
                  <T>No to-dos yet</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>Add one and it waits here until you start it.</T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="flex flex-col gap-4 p-3">
              {sections.map((section) => {
                const list = grouped.get(section.id);
                if (!list || list.length === 0) return null;
                return (
                  <section key={section.id} className="flex flex-col gap-1.5">
                    <h2 className="flex items-center gap-1.5 px-0.5 text-3xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <span>{section.label}</span>
                      <Badge variant="secondary" size="sm">
                        {list.length}
                      </Badge>
                    </h2>
                    <ul className="flex flex-col gap-1.5">
                      {list.map((item) => (
                        <ListRow
                          key={item.todo.id}
                          item={item}
                          projectName={
                            item.todo.t3_project_id
                              ? (props.projectNameById.get(item.todo.t3_project_id) ?? null)
                              : null
                          }
                          hue={props.hueOf(item.todo.t3_project_id)}
                          who={props.whoOf(item.todo)}
                          pr={props.prOf(item.todo)}
                          latest={props.feeds[item.todo.id]?.at(-1)}
                          error={props.errors[item.todo.id] ?? null}
                          onOpenTodo={props.onOpenTodo}
                          onStart={props.onStart}
                          onPlan={props.onPlan}
                          onDone={props.onDone}
                          onOpenChat={props.onOpenChat}
                          onEdit={props.onEdit}
                        />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          )}
        </ScrollArea>
      </div>
      <DoneDrawer
        open={props.doneOpen}
        onOpenChange={props.onDoneOpenChange}
        todos={props.done}
        doneTotal={props.doneTotal}
        projects={props.projects}
        onReopen={props.onReopen}
      />
    </div>
  );
}
