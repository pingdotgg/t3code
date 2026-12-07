import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  BotIcon,
  ArchiveRestoreIcon,
  EyeIcon,
  EyeOffIcon,
  GitBranchIcon,
  ImageIcon,
  MessageSquareIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useState, useSyncExternalStore, type DragEvent, type MouseEvent } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { contextMenuSourceOf } from "../../contextMenuSource";

import { isElectron } from "../../env";
import { readLocalApi } from "../../localApi";
import { useThreadDiscoveredPorts } from "../../portDiscoveryState";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { cn } from "../../lib/utils";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { ThreadServerChips } from "../ThreadServerChips";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SidebarInset } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  buildKanbanBoard,
  KANBAN_COLUMNS,
  openPullRequestOf,
  splitKanbanTaskTitle,
  type KanbanBoardCard,
  type KanbanColumnId,
} from "./kanbanBoard.logic";
import { CoordinatorPane, useCoordinatorLauncher } from "./KanbanCoordinator";
import {
  compressKanbanImage,
  imageFilesOf,
  kanbanImagesToComposerAttachments,
} from "./kanbanImages";
import {
  type KanbanCardImage,
  type KanbanCardKey,
  type KanbanManualCard,
  useKanbanStore,
} from "./kanbanStore";

type BoardCard = KanbanBoardCard<EnvironmentThreadShell>;

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const DRAG_MIME = "application/x-noeharness-card";

function useColumnLabels(): Record<KanbanColumnId, string> {
  const gt = useGT();
  return {
    backlog: gt({ context: "kanban column" })`Backlog`,
    in_progress: gt({ context: "kanban column" })`In progress`,
    your_turn: gt({ context: "kanban column, the user must act" })`Your turn`,
    need_review: gt({ context: "kanban column" })`Need review`,
    waiting: gt({ context: "kanban column, waiting on someone else" })`Waiting`,
    done: gt({ context: "kanban column" })`Done`,
  };
}

/** NoeHarness home: every piece of work as a card, in columns filled from the threads' state. */
export function KanbanPage() {
  const gt = useGT();
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  const now = `${minute}:00.000Z`;
  const threads = useVisibleThreadShells();
  const cards = useKanbanStore((state) => state.cards);
  const overrides = useKanbanStore((state) => state.overrides);
  const moveCard = useKanbanStore((state) => state.moveCard);
  const coordinator = useCoordinatorLauncher();
  const [coordinatorOpen, setCoordinatorOpen] = useState(false);
  const board = buildKanbanBoard({
    threads,
    threadKeyOf,
    cards,
    overrides,
    now,
    hiddenThreadKeys: new Set(
      coordinator.hiddenThreadKey === null ? [] : [coordinator.hiddenThreadKey],
    ),
  });
  const labels = useColumnLabels();
  const [dropTarget, setDropTarget] = useState<KanbanColumnId | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [composing, setComposing] = useState(false);

  const onDrop = (column: KanbanColumnId) => (event: DragEvent) => {
    event.preventDefault();
    setDropTarget(null);
    const key = event.dataTransfer.getData(DRAG_MIME);
    if (key.startsWith("card:") || key.startsWith("thread:"))
      moveCard(key as KanbanCardKey, column);
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt({ context: "the home screen" })`Home`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <h1 className="flex-1 truncate text-sm font-medium">
          <T>Board</T>
        </h1>
        <Button size="sm" variant="ghost" onClick={() => setShowArchived((value) => !value)}>
          <ArchiveIcon />
          {showArchived ? <T>Hide archived</T> : <T>Archived ({board.archived.length})</T>}
        </Button>
        <Button
          size="sm"
          variant={coordinatorOpen && coordinator.threadRef !== null ? "secondary" : "ghost"}
          onClick={() => {
            if (coordinatorOpen) {
              setCoordinatorOpen(false);
              return;
            }
            void coordinator.open().then((opened) => {
              if (opened === "panel") setCoordinatorOpen(true);
            });
          }}
        >
          <BotIcon />
          <T>Coordinator</T>
        </Button>
        <Button size="sm" onClick={() => setComposing(true)}>
          <PlusIcon />
          <T>New card</T>
        </Button>
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1">
        {showArchived ? (
          <ArchivedList cards={board.archived} />
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-3">
            {KANBAN_COLUMNS.map((column) => (
              <section
                key={column}
                aria-label={labels[column]}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes(DRAG_MIME)) return;
                  event.preventDefault();
                  setDropTarget(column);
                }}
                onDragLeave={() =>
                  setDropTarget((current) => (current === column ? null : current))
                }
                onDrop={onDrop(column)}
                className={cn(
                  "flex min-h-0 w-72 shrink-0 flex-col rounded-lg border bg-muted/30",
                  dropTarget === column && "border-primary bg-primary/5",
                )}
              >
                <header className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-muted-foreground">
                  <span className="flex-1">{labels[column]}</span>
                  <span>{board.columns[column].length}</span>
                </header>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2 [scrollbar-gutter:stable]">
                  {column === "backlog" && composing ? (
                    <CardEditor onDone={() => setComposing(false)} />
                  ) : null}
                  {board.columns[column].map((card) => (
                    <KanbanCard key={card.key} card={card} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
        {coordinatorOpen && coordinator.threadRef !== null ? (
          <CoordinatorPane
            threadRef={coordinator.threadRef}
            onClose={() => setCoordinatorOpen(false)}
          />
        ) : null}
      </div>
    </SidebarInset>
  );
}

function CardEditor(props: { readonly card?: KanbanManualCard; readonly onDone: () => void }) {
  const gt = useGT();
  const addCard = useKanbanStore((state) => state.addCard);
  const updateCard = useKanbanStore((state) => state.updateCard);
  const [title, setTitle] = useState(props.card?.title ?? "");
  const [notes, setNotes] = useState(props.card?.notes ?? "");
  const [images, setImages] = useState<ReadonlyArray<KanbanCardImage>>(props.card?.images ?? []);
  const [pendingImages, setPendingImages] = useState(0);
  const save = () => {
    const trimmed = title.trim();
    if (trimmed.length === 0) return;
    if (props.card) updateCard(props.card.id, { title: trimmed, notes, images });
    else addCard({ title: trimmed, notes, images });
    props.onDone();
  };
  const attach = (files: ReadonlyArray<File>) => {
    setPendingImages((count) => count + files.length);
    for (const file of files) {
      void compressKanbanImage(file).then((image) => {
        setPendingImages((count) => count - 1);
        if (image !== null) setImages((current) => [...current, image]);
      });
    }
  };
  return (
    <form
      className="flex flex-col gap-2 rounded-md border bg-background p-2"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onDrop={(event) => {
        const files = imageFilesOf(event.dataTransfer);
        if (files.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        attach(files);
      }}
    >
      <Input
        autoFocus
        value={title}
        placeholder={gt`Title`}
        onChange={(event) => setTitle(event.target.value)}
      />
      <Textarea
        value={notes}
        rows={5}
        placeholder={gt`Description, such as a Trello card pasted here. Paste or drop images too.`}
        onChange={(event) => setNotes(event.target.value)}
        onPaste={(event) => {
          const files = imageFilesOf(event.clipboardData);
          if (files.length === 0) return;
          event.preventDefault();
          attach(files);
        }}
      />
      {images.length > 0 || pendingImages > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {images.map((image) => (
            <span key={image.id} className="relative">
              <img
                src={image.dataUrl}
                alt={image.name}
                className="size-14 rounded-sm border object-cover"
              />
              <button
                type="button"
                aria-label={gt`Remove image`}
                onClick={() =>
                  setImages((current) => current.filter((entry) => entry.id !== image.id))
                }
                className="absolute -end-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border bg-background text-muted-foreground hover:text-foreground"
              >
                <XIcon className="size-3" />
              </button>
            </span>
          ))}
          {pendingImages > 0 ? (
            <span className="flex size-14 items-center justify-center rounded-sm border text-muted-foreground">
              <ImageIcon className="size-4 animate-pulse" aria-hidden />
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="flex justify-end gap-1">
        <Button type="button" size="xs" variant="ghost" onClick={props.onDone}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="xs" disabled={title.trim().length === 0 || pendingImages > 0}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  );
}

function KanbanCard(props: { readonly card: BoardCard }) {
  const { card } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const archiveCard = useKanbanStore((state) => state.archiveCard);
  const resetColumn = useKanbanStore((state) => state.resetColumn);
  const deleteCard = useKanbanStore((state) => state.deleteCard);
  const [editing, setEditing] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  if (editing && card.manual) {
    return <CardEditor card={card.manual} onDone={() => setEditing(false)} />;
  }

  const thread = card.thread;
  const manual = card.manual;
  const title = manual?.title ?? thread?.title ?? "";
  const task = splitKanbanTaskTitle(title);
  const project =
    thread === null
      ? null
      : (projects.find(
          (candidate) =>
            candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
        ) ?? null);
  const openThread =
    thread === null
      ? null
      : () =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
          });
  const edit = manual === null ? null : () => setEditing(true);

  const showMenu = (event: MouseEvent) => {
    const api = readLocalApi();
    if (!api) return;
    event.preventDefault();
    event.stopPropagation();
    const canDelete = manual !== null && thread === null;
    const items = [
      ...(openThread !== null ? [{ id: "open", label: gt`Open thread` }] : []),
      ...(edit !== null ? [{ id: "edit", label: gt`Edit` }] : []),
      ...(card.placedByHand ? [{ id: "reset", label: gt`Reset to auto column` }] : []),
      { id: "archive", label: gt`Archive`, separatorBefore: true },
      ...(canDelete ? [{ id: "delete", label: gt`Delete`, destructive: true }] : []),
    ];
    void api.contextMenu
      .show(items, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event))
      .then(
        (clicked) => {
          if (clicked === "open") openThread?.();
          else if (clicked === "edit") edit?.();
          else if (clicked === "reset") resetColumn(card.key);
          else if (clicked === "archive") archiveCard(card.key);
          else if (clicked === "delete" && canDelete) deleteCard(manual.id);
        },
        () => undefined,
      );
  };

  return (
    <>
      <article
        draggable
        role="button"
        tabIndex={0}
        aria-label={title}
        onDragStart={(event) => {
          event.dataTransfer.setData(DRAG_MIME, card.key);
          event.dataTransfer.effectAllowed = "move";
        }}
        onClick={() => setDetailsOpen(true)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          setDetailsOpen(true);
        }}
        onContextMenu={showMenu}
        className="flex cursor-grab flex-col gap-1.5 rounded-md border bg-background p-2 text-sm shadow-xs hover:border-foreground/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none active:cursor-grabbing"
      >
        <span className="flex items-start gap-1.5 font-medium">
          {task.task !== null ? (
            <span className="mt-0.5 shrink-0 rounded-sm bg-muted px-1 font-mono text-3xs leading-4 text-muted-foreground">
              T{task.task}
            </span>
          ) : null}
          <span className="min-w-0">{task.text}</span>
        </span>
        {manual && manual.notes.trim().length > 0 && thread === null ? (
          <p className="line-clamp-3 text-xs whitespace-pre-wrap text-muted-foreground">
            {manual.notes}
          </p>
        ) : null}
        {manual && manual.images.length > 0 && thread === null ? (
          <div className="flex gap-1">
            {manual.images.slice(0, 4).map((image) => (
              <img
                key={image.id}
                src={image.dataUrl}
                alt=""
                draggable={false}
                className="size-10 rounded-sm border object-cover"
              />
            ))}
            {manual.images.length > 4 ? (
              <span className="flex size-10 items-center justify-center rounded-sm border text-xs text-muted-foreground">
                +{manual.images.length - 4}
              </span>
            ) : null}
          </div>
        ) : null}
        {thread !== null ? (
          <ThreadFacts thread={thread} projectTitle={project?.title ?? null} />
        ) : null}
        {manual && manual.threadKey !== null && thread === null ? (
          <p className="text-xs text-muted-foreground">
            <T>Draft started, send it to follow the thread here.</T>
          </p>
        ) : null}
        {(manual && thread === null) ||
        (thread !== null && openPullRequestOf(thread.pullRequests)) ? (
          // The card opens its details on click; its own buttons must not.
          <div
            className="flex flex-wrap items-center gap-0.5"
            onClick={(event) => event.stopPropagation()}
          >
            {manual && thread === null ? <StartThreadButton card={manual} /> : null}
            {thread !== null ? <WatchButton thread={thread} /> : null}
          </div>
        ) : null}
      </article>
      {detailsOpen ? (
        <CardDetailsDialog
          card={card}
          title={title}
          projectTitle={project?.title ?? null}
          onOpenThread={openThread}
          onEdit={edit}
          onClose={() => setDetailsOpen(false)}
        />
      ) : null}
    </>
  );
}

function CardDetailsDialog(props: {
  readonly card: BoardCard;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly onOpenThread: (() => void) | null;
  readonly onEdit: (() => void) | null;
  readonly onClose: () => void;
}) {
  const { card, onOpenThread, onEdit, onClose } = props;
  const manual = card.manual;
  const thread = card.thread;
  const notes = manual?.notes.trim() ?? "";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {thread !== null ? (
            <ThreadFacts thread={thread} projectTitle={props.projectTitle} />
          ) : null}
          {notes.length > 0 ? (
            <p className="text-sm wrap-anywhere whitespace-pre-wrap">{notes}</p>
          ) : thread === null ? (
            <p className="text-sm text-muted-foreground">
              <T>No description.</T>
            </p>
          ) : null}
          {manual && manual.images.length > 0 ? (
            <div className="grid grid-cols-2 gap-2">
              {manual.images.map((image) => (
                <a
                  key={image.id}
                  href={image.dataUrl}
                  download={image.name}
                  className="overflow-hidden rounded-md border"
                >
                  <img src={image.dataUrl} alt={image.name} className="w-full object-contain" />
                </a>
              ))}
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {manual && thread === null ? <StartThreadButton card={manual} /> : null}
          {onEdit !== null ? (
            <Button
              variant="outline"
              onClick={() => {
                onClose();
                onEdit();
              }}
            >
              <PencilIcon />
              <T>Edit</T>
            </Button>
          ) : null}
          {onOpenThread !== null ? (
            <Button
              onClick={() => {
                onClose();
                onOpenThread();
              }}
            >
              <MessageSquareIcon />
              <T>Open thread</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ThreadFacts(props: {
  readonly thread: EnvironmentThreadShell;
  readonly projectTitle: string | null;
}) {
  const { thread } = props;
  const navigate = useNavigate();
  const servers = useThreadDiscoveredPorts({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const status = resolveThreadListRowStatus(thread);
  const pr = openPullRequestOf(thread.pullRequests) ?? thread.pullRequests[0] ?? null;
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      {props.projectTitle !== null ? <span className="truncate">{props.projectTitle}</span> : null}
      {thread.branch ? (
        <span className="flex min-w-0 items-center gap-1">
          <GitBranchIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{thread.branch}</span>
        </span>
      ) : null}
      <span className="flex flex-wrap items-center gap-1.5">
        <StatusLabel status={status} />
        {pr !== null ? (
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
            className="rounded-sm border px-1 hover:text-foreground"
          >
            !{pr.number}
            {pr.snapshot ? ` · ${pr.snapshot.state}` : ""}
          </a>
        ) : null}
        <ThreadServerChips
          threadRef={scopeThreadRef(thread.environmentId, thread.id)}
          servers={servers}
          onOpened={(threadRef) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRef),
            })
          }
        />
      </span>
    </div>
  );
}

function StatusLabel(props: { readonly status: ReturnType<typeof resolveThreadListRowStatus> }) {
  switch (props.status) {
    case "approval":
      return <T>Needs approval</T>;
    case "input":
    case "request":
      return <T>Waiting for your answer</T>;
    case "working":
    case "preparing":
      return <T>Working</T>;
    case "failed":
      return <T>Failed</T>;
    case "limited":
      return <T>Usage limit</T>;
    default:
      return null;
  }
}

function StartThreadButton(props: { readonly card: KanbanManualCard }) {
  const gt = useGT();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const handleNewThread = useNewThreadHandler();
  const linkThread = useKanbanStore((state) => state.linkThread);
  const candidates = sortScopedProjectsForSidebar(
    projects.filter((project) => project.archivedAt == null),
    threads,
    "updated_at",
  );
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const selected =
    candidates.find((project) => `${project.environmentId}:${project.id}` === projectKey) ??
    candidates[0] ??
    null;
  if (selected === null) return null;

  const start = () => {
    const prompt = [props.card.title, props.card.notes.trim()].filter(Boolean).join("\n\n");
    void handleNewThread(scopeProjectRef(selected.environmentId, selected.id), { prompt }).then(
      (opened) => {
        if (opened === null) return;
        if (props.card.images.length > 0) {
          useComposerDraftStore
            .getState()
            .addImages(opened.draftId, kanbanImagesToComposerAttachments(props.card.images));
        }
        linkThread(
          props.card.id,
          scopedThreadKey(scopeThreadRef(selected.environmentId, opened.threadId)),
        );
      },
    );
  };

  return (
    <span className="flex min-w-0 items-center gap-1">
      {candidates.length > 1 ? (
        <select
          aria-label={gt`Project`}
          value={`${selected.environmentId}:${selected.id}`}
          onChange={(event) => setProjectKey(event.target.value)}
          className="h-6 max-w-28 truncate rounded-sm border bg-background px-1 text-xs"
        >
          {candidates.map((project) => (
            <option
              key={`${project.environmentId}:${project.id}`}
              value={`${project.environmentId}:${project.id}`}
            >
              {project.title}
            </option>
          ))}
        </select>
      ) : null}
      <Button size="xs" variant="ghost" onClick={start}>
        <PlayIcon />
        <T>Start thread</T>
      </Button>
    </span>
  );
}

/** Starts or stops the existing merge request watch, which wakes the thread on new feedback. */
function WatchButton(props: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const link = openPullRequestOf(props.thread.pullRequests);
  if (link === null) return null;
  const watching = link.watch !== undefined;
  const toggle = () =>
    void watch({
      environmentId: props.thread.environmentId,
      input: {
        threadId: props.thread.id,
        host: link.host,
        repository: link.repository,
        number: link.number,
        watching: !watching,
        ...(watching
          ? {}
          : { until: "merged" as const, expectedEndedWatch: link.endedWatch?.startedAt ?? null }),
      },
    });
  return (
    <Button
      size="xs"
      variant={watching ? "ghost" : "ghost-muted"}
      aria-label={
        watching
          ? gt`Stop watching the merge request`
          : gt`Watch the merge request for new feedback`
      }
      onClick={toggle}
    >
      {watching ? <EyeIcon /> : <EyeOffIcon />}
      {watching ? <T>Watching</T> : <T>Watch</T>}
    </Button>
  );
}

function ArchivedList(props: { readonly cards: ReadonlyArray<BoardCard> }) {
  const gt = useGT();
  const unarchiveCard = useKanbanStore((state) => state.unarchiveCard);
  if (props.cards.length === 0) {
    return (
      <p className="p-6 text-sm text-muted-foreground">
        <T>No archived cards.</T>
      </p>
    );
  }
  return (
    <ul className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-3 [scrollbar-gutter:stable]">
      {props.cards.map((card) => (
        <li key={card.key} className="flex items-center gap-2 rounded-md border px-2 py-1 text-sm">
          <span className="min-w-0 flex-1 truncate">
            {card.manual?.title ?? card.thread?.title ?? ""}
          </span>
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Put back on the board`}
            onClick={() => unarchiveCard(card.key)}
          >
            <ArchiveRestoreIcon />
            <T>Restore</T>
          </Button>
        </li>
      ))}
    </ul>
  );
}
