import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ArchiveIcon, ArchiveRestoreIcon, ImageIcon, PlusIcon, TagIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";

import { isElectron } from "../../env";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readLocalApi } from "../../localApi";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { cn } from "../../lib/utils";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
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
import { toastManager } from "../ui/toast";
import { Menu, MenuCheckboxItem, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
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
import {
  CardDetailsDialog,
  CardLinks,
  projectTitleOf,
  ThreadFacts,
  WatchButton,
} from "./KanbanCardDetails";
import { KanbanActivity, useUnseenActivityCount } from "./KanbanActivity";
import { HandleFeedbackButton } from "./HandleFeedbackButton";
import { KanbanBoardAssistant } from "./KanbanBoardAssistant";
import { KanbanCardSteps } from "./KanbanCardSteps";
import { deriveKanbanStep } from "./kanbanSteps.logic";
import { startKanbanHistory } from "./kanbanHistory";
import { KanbanHistoryControls } from "./KanbanHistoryControls";
import { compressKanbanImage, imageFilesOf } from "./kanbanImages";
import { KanbanReviewCard } from "./KanbanReviewCard";
import { type KanbanReviewEntry, useKanbanReviewRequests } from "./kanbanReviewRequests";
import { KANBAN_CARD_KINDS, type KanbanCardKind } from "./kanbanCardTemplates";
import { StartThreadButton } from "./KanbanStartThread";
import { WorktreeCleanupBanner } from "./KanbanWorktreeCleanup";
import {
  type KanbanCardImage,
  type KanbanCardKey,
  type KanbanCardOverride,
  type KanbanManualCard,
  parseKanbanCardUrl,
  useKanbanStore,
} from "./kanbanStore";

type BoardCard = KanbanBoardCard<EnvironmentThreadShell, KanbanReviewEntry>;

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const DRAG_MIME = "application/x-noeharness-card";

const EDGE_SCROLL_ZONE_PX = 72;
const EDGE_SCROLL_MAX_STEP_PX = 28;

/**
 * Scrolls a container while a dragged card hovers near one of its edges, faster closer in.
 * Dragover repeats while the pointer rests, so no timer is needed.
 */
function scrollNearEdge(element: HTMLElement, pointer: number, axis: "x" | "y") {
  const rect = element.getBoundingClientRect();
  const start = axis === "x" ? rect.left : rect.top;
  const end = axis === "x" ? rect.right : rect.bottom;
  const toStart = pointer - start;
  const toEnd = end - pointer;
  const depth =
    toStart < EDGE_SCROLL_ZONE_PX
      ? -(EDGE_SCROLL_ZONE_PX - toStart)
      : toEnd < EDGE_SCROLL_ZONE_PX
        ? EDGE_SCROLL_ZONE_PX - toEnd
        : 0;
  if (depth === 0) return;
  const step = Math.round((depth / EDGE_SCROLL_ZONE_PX) * EDGE_SCROLL_MAX_STEP_PX);
  if (axis === "x") element.scrollLeft += step;
  else element.scrollTop += step;
}

function useColumnLabels(): Record<KanbanColumnId, string> {
  const gt = useGT();
  return {
    backlog: gt({ context: "kanban column" })`Backlog`,
    in_progress: gt({ context: "kanban column" })`In progress`,
    your_turn: gt({ context: "kanban column, the user must act" })`Your turn`,
    need_review: gt({ context: "kanban column, the user's own merge requests" })`Need review`,
    to_review: gt({ context: "kanban column, colleagues' merge requests to review" })`To review`,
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
  const coordinator = useKanbanStore((state) => state.coordinator);
  const assistantThreads = useKanbanStore((state) => state.assistantThreads);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the history lives in IndexedDB and follows the kanban store from the first time the board opens
  useEffect(() => startKanbanHistory(), []);
  const reviews = useKanbanReviewRequests();
  const board = buildKanbanBoard({
    threads,
    threadKeyOf,
    cards,
    overrides,
    now,
    // The assistants' threads, and the old Coordinator's, are tools of the board, not work on it.
    hiddenThreadKeys: new Set(
      [...Object.values(assistantThreads), ...(coordinator === null ? [] : [coordinator])].map(
        (ref) => `${ref.environmentId}:${ref.threadId}`,
      ),
    ),
    isColleaguePullRequest: (thread, link) =>
      reviews.isColleaguePullRequest(thread.environmentId, link),
    reviewRequests: reviews.requests,
  });
  const labels = useColumnLabels();
  const [dropTarget, setDropTarget] = useState<KanbanColumnId | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [view, setView] = useState<"board" | "activity">("board");
  const unseenActivity = useUnseenActivityCount();
  const markActivitySeen = useKanbanStore((state) => state.markActivitySeen);
  const recordActivity = useKanbanStore((state) => state.recordActivity);
  const [composing, setComposing] = useState<{
    readonly column: KanbanColumnId;
    readonly kind: KanbanCardKind | null;
  } | null>(null);

  const onDrop = (column: KanbanColumnId) => (event: DragEvent) => {
    event.preventDefault();
    setDropTarget(null);
    const key = event.dataTransfer.getData(DRAG_MIME);
    if (!key.startsWith("card:") && !key.startsWith("thread:") && !key.startsWith("review:"))
      return;
    const card = KANBAN_COLUMNS.flatMap((id) => board.columns[id]).find(
      (candidate) => candidate.key === key,
    );
    moveCard(key as KanbanCardKey, column);
    if (card !== undefined && card.column !== column) {
      recordActivity({
        kind: "moved",
        title: card.manual?.title ?? card.thread?.title ?? card.review?.title ?? "",
        text: gt`Moved to ${{ column: labels[column] }}`,
        ...(card.thread === null ? {} : { threadKey: threadKeyOf(card.thread) }),
        ...(card.review === null ? {} : { url: card.review.url }),
      });
    }
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt({ context: "the home screen" })`Home`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <nav className="flex flex-1 items-center gap-4 text-sm" aria-label={gt`Home views`}>
          <button
            type="button"
            aria-current={view === "board" ? "page" : undefined}
            onClick={() => setView("board")}
            className={cn(
              "font-medium",
              view === "board" ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>Board</T>
          </button>
          <button
            type="button"
            aria-current={view === "activity" ? "page" : undefined}
            onClick={() => {
              setView("activity");
              markActivitySeen();
            }}
            className={cn(
              "flex items-center gap-1.5 font-medium",
              view === "activity"
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>Activity</T>
            {unseenActivity > 0 && view !== "activity" ? (
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {unseenActivity}
              </span>
            ) : null}
          </button>
        </nav>
        {view === "board" ? (
          <>
            <KanbanHistoryControls />
            <Button size="sm" variant="ghost" onClick={() => setShowArchived((value) => !value)}>
              <ArchiveIcon />
              {showArchived ? (
                <T>Hide archived</T>
              ) : (
                <T>
                  Archived (
                  <Var>
                    {board.archived.length + archivedThreadCards(overrides, board.archived).length}
                  </Var>
                  )
                </T>
              )}
            </Button>
            <NewCardMenu
              trigger={<Button size="sm" />}
              onPick={(kind) => {
                setShowArchived(false);
                setComposing({ column: "backlog", kind });
              }}
            >
              <PlusIcon />
              <T>New card</T>
            </NewCardMenu>
          </>
        ) : null}
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        {view === "activity" ? (
          <KanbanActivity />
        ) : showArchived ? (
          <ArchivedList cards={board.archived} />
        ) : (
          <div
            className="flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-3"
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes(DRAG_MIME)) {
                scrollNearEdge(event.currentTarget, event.clientX, "x");
              }
            }}
          >
            {KANBAN_COLUMNS.map((column, index) => (
              <section
                key={column}
                aria-label={labels[column]}
                data-zebra={index % 2 === 0 ? undefined : "shade"}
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
                  "flex min-h-0 w-72 shrink-0 flex-col rounded-lg border",
                  // Alternating solid theme shades, a quiet zebra with no hue.
                  index % 2 === 0 ? "bg-card" : "bg-background",
                  dropTarget === column && "border-primary",
                )}
              >
                <header className="flex items-center gap-2 py-1.5 ps-3 pe-1.5 text-xs font-medium text-muted-foreground">
                  <span className="flex-1 text-foreground">{labels[column]}</span>
                  {column === "to_review" ? <ReviewLabelFilter labels={reviews.labels} /> : null}
                  <span>{board.columns[column].length}</span>
                  <NewCardMenu
                    trigger={
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Add a card to ${{ column: labels[column] }}`}
                      />
                    }
                    onPick={(kind) => setComposing({ column, kind })}
                  >
                    <PlusIcon />
                  </NewCardMenu>
                </header>
                <div
                  className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2 [scrollbar-gutter:stable]"
                  onDragOver={(event) => {
                    if (event.dataTransfer.types.includes(DRAG_MIME)) {
                      scrollNearEdge(event.currentTarget, event.clientY, "y");
                    }
                  }}
                >
                  {composing?.column === column ? (
                    <CardEditor
                      key={composing.kind ?? "blank"}
                      column={column}
                      kind={composing.kind}
                      onDone={() => setComposing(null)}
                    />
                  ) : null}
                  {board.columns[column].map((card) =>
                    card.review !== null ? (
                      <KanbanReviewCard
                        key={card.key}
                        cardKey={card.key}
                        entry={card.review}
                        onDragStart={(event) => {
                          event.dataTransfer.setData(DRAG_MIME, card.key);
                          event.dataTransfer.effectAllowed = "move";
                        }}
                      />
                    ) : (
                      <KanbanCard key={card.key} card={card} />
                    ),
                  )}
                </div>
              </section>
            ))}
          </div>
        )}
        <KanbanBoardAssistant board={board} />
      </div>
    </SidebarInset>
  );
}

/** Picks the GitLab labels a request needs to show in To review; none picked shows them all. */
function ReviewLabelFilter(props: { readonly labels: ReadonlyArray<string> }) {
  const gt = useGT();
  const selected = useKanbanStore((state) => state.reviewLabels);
  const setReviewLabels = useKanbanStore((state) => state.setReviewLabels);
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-xs"
            variant={selected.length > 0 ? "secondary" : "ghost"}
            aria-label={gt`Filter by label`}
          />
        }
      >
        <TagIcon />
      </MenuTrigger>
      <MenuPopup align="end" className="max-h-80">
        {props.labels.length === 0 ? (
          <MenuItem disabled>
            <T>No labels on these requests</T>
          </MenuItem>
        ) : (
          props.labels.map((label) => (
            <MenuCheckboxItem
              key={label}
              checked={selected.includes(label)}
              onCheckedChange={(checked) =>
                setReviewLabels(
                  checked ? [...selected, label] : selected.filter((entry) => entry !== label),
                )
              }
            >
              {label}
            </MenuCheckboxItem>
          ))
        )}
        {selected.length > 0 ? (
          <MenuItem onClick={() => setReviewLabels([])}>
            <T>Show all</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/** Blank, or a template whose title and description the editor starts from. */
function NewCardMenu(props: {
  readonly trigger: ReactElement;
  readonly onPick: (kind: KanbanCardKind | null) => void;
  readonly children: ReactNode;
}) {
  const labels = useCardKindLabels();
  return (
    <Menu>
      <MenuTrigger render={props.trigger}>{props.children}</MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => props.onPick(null)}>
          <T>Blank card</T>
        </MenuItem>
        {KANBAN_CARD_KINDS.map((kind) => (
          <MenuItem key={kind} onClick={() => props.onPick(kind)}>
            {labels[kind]}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function useCardKindLabels(): Record<KanbanCardKind, string> {
  const gt = useGT();
  return { bug: gt`Bug`, feature: gt`Feature`, review: gt`Review` };
}

function useCardKindStart(): Record<KanbanCardKind, { title: string; notes: string }> {
  const gt = useGT();
  return {
    bug: {
      title: gt`Bug: `,
      notes: gt`## Steps to reproduce
1. 

## Expected

## Actual
`,
    },
    feature: {
      title: gt`Feature: `,
      notes: gt`## Goal

## Acceptance criteria
- 
`,
    },
    review: {
      title: gt`Review: `,
      notes: gt`## Merge request

## What to look at
`,
    },
  };
}

function CardEditor(props: {
  readonly card?: KanbanManualCard;
  /** A thread's own card, edited for the first time: its content becomes a card of its own. */
  readonly thread?: { readonly key: string; readonly title: string };
  readonly column?: KanbanColumnId;
  readonly kind?: KanbanCardKind | null;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const kindStart = useCardKindStart();
  const start = props.kind ? kindStart[props.kind] : null;
  const addCard = useKanbanStore((state) => state.addCard);
  const updateCard = useKanbanStore((state) => state.updateCard);
  const adoptThreadCard = useKanbanStore((state) => state.adoptThreadCard);
  const [title, setTitle] = useState(
    props.card?.title ?? props.thread?.title ?? start?.title ?? "",
  );
  const [notes, setNotes] = useState(props.card?.notes ?? start?.notes ?? "");
  const [images, setImages] = useState<ReadonlyArray<KanbanCardImage>>(props.card?.images ?? []);
  const [pendingImages, setPendingImages] = useState(0);
  const [trelloUrl, setTrelloUrl] = useState(props.card?.trelloUrl ?? "");
  const [mergeRequestUrl, setMergeRequestUrl] = useState(props.card?.mergeRequestUrl ?? "");
  const parsedTrelloUrl = parseKanbanCardUrl(trelloUrl);
  const parsedMergeRequestUrl = parseKanbanCardUrl(mergeRequestUrl);
  const canSave =
    title.trim().length > 0 &&
    pendingImages === 0 &&
    parsedTrelloUrl !== undefined &&
    parsedMergeRequestUrl !== undefined;
  const save = () => {
    if (!canSave || parsedTrelloUrl === undefined || parsedMergeRequestUrl === undefined) return;
    const content = {
      title: title.trim(),
      notes,
      images,
      trelloUrl: parsedTrelloUrl,
      mergeRequestUrl: parsedMergeRequestUrl,
    };
    if (props.card) updateCard(props.card.id, content);
    else if (props.thread) adoptThreadCard(props.thread.key, content);
    else addCard({ ...content, kind: props.kind ?? null }, props.column);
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
  const kindLabels = useCardKindLabels();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onDone();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          className="flex min-h-0 flex-col"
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
          <DialogHeader>
            <DialogTitle>
              {props.card || props.thread
                ? gt`Edit card`
                : props.kind
                  ? gt`New card: ${{ kind: kindLabels[props.kind] }}`
                  : gt`New card`}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Input
                autoFocus
                value={title}
                placeholder={gt`Title`}
                onChange={(event) => setTitle(event.target.value)}
              />
              <Textarea
                value={notes}
                rows={10}
                placeholder={gt`Description, such as a Trello card pasted here. Paste or drop images too.`}
                onChange={(event) => setNotes(event.target.value)}
                onPaste={(event) => {
                  const files = imageFilesOf(event.clipboardData);
                  if (files.length === 0) return;
                  event.preventDefault();
                  attach(files);
                }}
              />
              <UrlInput
                value={trelloUrl}
                invalid={parsedTrelloUrl === undefined}
                placeholder={gt`Trello card link (optional)`}
                onChange={setTrelloUrl}
              />
              <UrlInput
                value={mergeRequestUrl}
                invalid={parsedMergeRequestUrl === undefined}
                placeholder={gt`Merge request link (optional)`}
                onChange={setMergeRequestUrl}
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
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={props.onDone}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSave}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function UrlInput(props: {
  readonly value: string;
  readonly invalid: boolean;
  readonly placeholder: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <Input
        type="url"
        size="sm"
        value={props.value}
        placeholder={props.placeholder}
        aria-invalid={props.invalid || undefined}
        onChange={(event) => props.onChange(event.target.value)}
      />
      {props.invalid ? (
        <span className="text-xs text-destructive-foreground">
          <T>Use a link that starts with http:// or https://</T>
        </span>
      ) : null}
    </div>
  );
}

function KanbanCard(props: { readonly card: BoardCard }) {
  const { card } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const archiveCard = useKanbanStore((state) => state.archiveCard);
  const { archiveThread } = useThreadActions();
  const resetColumn = useKanbanStore((state) => state.resetColumn);
  const deleteCard = useKanbanStore((state) => state.deleteCard);
  const [editing, setEditing] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const thread = card.thread;
  const manual = card.manual;
  const requestUrls = [
    ...(thread?.pullRequests.map((link) => link.url) ?? []),
    ...(manual?.mergeRequestUrl ? [manual.mergeRequestUrl] : []),
  ];
  const feedback = useKanbanStore((state) =>
    requestUrls.map((url) => state.mergeRequestFeedback[url]).find((entry) => entry !== undefined),
  );
  const clearFeedback = useKanbanStore((state) => state.clearMergeRequestFeedback);
  const title = manual?.title ?? thread?.title ?? "";
  const task = splitKanbanTaskTitle(title);
  const projectTitle = projectTitleOf(projects, thread);
  const openThread =
    thread === null
      ? null
      : () =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
          });
  const edit = manual === null && thread === null ? null : () => setEditing(true);

  // The thread goes with its card, as the sidebar's Archive does.
  const archive = () => {
    if (thread === null) {
      archiveCard(card.key);
      return;
    }
    void archiveThread(scopeThreadRef(thread.environmentId, thread.id)).then((result) => {
      if (result._tag === "Success") {
        archiveCard(card.key, title);
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Could not archive the thread`,
        description: gt`Stop its run first, then archive the card again.`,
      });
    });
  };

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
          else if (clicked === "archive") archive();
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
        onClick={() => {
          clearFeedback(requestUrls);
          setDetailsOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          clearFeedback(requestUrls);
          setDetailsOpen(true);
        }}
        onContextMenu={showMenu}
        className="flex cursor-grab flex-col gap-1.5 rounded-md border bg-background p-2 text-sm shadow-xs in-data-[zebra=shade]:bg-card hover:border-foreground/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none active:cursor-grabbing"
      >
        <span className="flex items-start gap-1.5 font-medium">
          {task.task !== null ? (
            <span className="mt-0.5 shrink-0 rounded-sm bg-muted px-1 font-mono text-3xs leading-4 text-muted-foreground">
              T{task.task}
            </span>
          ) : null}
          <span className="min-w-0">{task.text}</span>
        </span>
        {manual && manual.notes.trim().length > 0 ? (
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
        <KanbanCardSteps
          cardKey={card.key}
          derived={deriveKanbanStep({
            column: card.column,
            thread: card.thread,
            isReviewRequest: card.review !== null,
          })}
        />
        {feedback !== undefined ? (
          <p className="flex items-start gap-1.5 text-xs text-foreground">
            <span aria-hidden className="mt-1 size-1.5 shrink-0 rounded-full bg-primary" />
            <span className="min-w-0">
              <T>
                New feedback: <Var>{feedback.text}</Var>
              </T>
            </span>
          </p>
        ) : null}
        {feedback?.request !== undefined ? (
          <span className="flex">
            <HandleFeedbackButton request={feedback.request} />
          </span>
        ) : null}
        {thread !== null ? <ThreadFacts thread={thread} projectTitle={projectTitle} /> : null}
        {manual ? <CardLinks card={manual} thread={thread} /> : null}
        {thread !== null &&
        thread.pullRequests.some((link) => link.snapshot?.state === "merged") ? (
          <WorktreeCleanupBanner thread={thread} />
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
      {editing && manual ? <CardEditor card={manual} onDone={() => setEditing(false)} /> : null}
      {editing && manual === null && thread !== null ? (
        <CardEditor
          thread={{
            key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
            title: thread.title,
          }}
          onDone={() => setEditing(false)}
        />
      ) : null}
      {detailsOpen ? (
        <CardDetailsDialog
          manual={manual}
          thread={thread}
          title={title}
          projectTitle={projectTitle}
          onOpenThread={openThread}
          onEdit={edit}
          onClose={() => setDetailsOpen(false)}
        />
      ) : null}
    </>
  );
}

/** An archived thread leaves the board's data; its card lives on in the override alone. */
function archivedThreadCards(
  overrides: Readonly<Record<string, KanbanCardOverride>>,
  cards: ReadonlyArray<BoardCard>,
) {
  const listed = new Set<string>(cards.map((card) => card.key));
  return Object.entries(overrides).flatMap(([key, override]) =>
    key.startsWith("thread:") && override.archivedAt !== undefined && !listed.has(key)
      ? [
          {
            key: key as KanbanCardKey,
            title: override.archivedTitle ?? "",
            at: override.archivedAt,
          },
        ]
      : [],
  );
}

function ArchivedList(props: { readonly cards: ReadonlyArray<BoardCard> }) {
  const gt = useGT();
  const unarchiveCard = useKanbanStore((state) => state.unarchiveCard);
  const overrides = useKanbanStore((state) => state.overrides);
  const { unarchiveThread } = useThreadActions();
  const archivedThreads = archivedThreadCards(overrides, props.cards);
  const restore = (key: KanbanCardKey, threadKey: string | null) => {
    unarchiveCard(key);
    const threadRef = threadKey === null ? null : parseScopedThreadKey(threadKey);
    if (threadRef !== null) void unarchiveThread(threadRef);
  };
  const rows = [
    ...props.cards.map((card) => ({
      key: card.key,
      title: card.manual?.title ?? card.thread?.title ?? card.review?.title ?? "",
      threadKey:
        card.manual?.threadKey ??
        (card.thread === null
          ? null
          : scopedThreadKey(scopeThreadRef(card.thread.environmentId, card.thread.id))),
      thread: card.thread,
    })),
    ...archivedThreads
      .toSorted((left, right) => right.at.localeCompare(left.at))
      .map((entry) => ({
        key: entry.key,
        title: entry.title,
        threadKey: entry.key.slice("thread:".length),
        thread: null,
      })),
  ];
  if (rows.length === 0) {
    return (
      <p className="p-6 text-sm text-muted-foreground">
        <T>No archived cards.</T>
      </p>
    );
  }
  return (
    <ul className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-3 [scrollbar-gutter:stable]">
      {rows.map((row) => (
        <li key={row.key} className="flex flex-col gap-1 rounded-md border px-2 py-1 text-sm">
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate">{row.title}</span>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Put back on the board`}
              onClick={() => restore(row.key, row.threadKey)}
            >
              <ArchiveRestoreIcon />
              <T>Restore</T>
            </Button>
          </span>
          {row.thread !== null ? <WorktreeCleanupBanner thread={row.thread} /> : null}
        </li>
      ))}
    </ul>
  );
}
