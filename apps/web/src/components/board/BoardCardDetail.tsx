import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { BoardColumn, BoardMutation, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { useGT, useMessages } from "gt-react";
import {
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  LinkIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { displayThreadTitle } from "../../lib/threadTitle";
import { cn } from "../../lib/utils";
import {
  deleteCardForever,
  deleteCardWithUndo,
  type EnvironmentBoardCard,
  mutateBoard,
  useBoard,
} from "../../state/board";
import { useThreadShells } from "../../state/entities";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { BOARD_COLUMN_ORDER, checklistProgress, dayKey } from "./board.logic";
import {
  AcceptanceSection,
  CompleteCard,
  RequirementTasks,
  SendBackCard,
  SummariesSection,
  TaskFields,
  TaskSteps,
} from "./BoardCardTasks";
import { ProjectDot } from "./BoardCardItem";
import { DueChip, ExecutorIcon, ProgressBar } from "./boardMarks";
import { requirementProgress, tasksOf } from "./boardTasks.logic";
import { useStartCardThread } from "./useStartCardThread";
import { BoardThreadRow } from "./BoardThreadRow";
import { CardDocLink } from "./BoardDocsControls";
import { BOARD_COLUMN_DOT, useBoardColumnLabels } from "./useBoardColumnLabels";

const MAX_LINKABLE_THREADS = 20;

/** Everything about one card, editable in place; it fills the board view while open. */
/** The first line of a card's details as plain text, for its folded view. */
function detailsPreview(details: string): string {
  const line = details.split("\n").find((entry) => entry.trim().length > 0) ?? "";
  return `${line.replace(/^\s*(?:[#>*-]+|\d+\.)\s*/, "").replace(/[*`]/g, "")}…`;
}

export function BoardCardDetail({
  card,
  projects,
  backTo,
  onBack,
  onClose,
  onOpenCard,
  onOpenThread,
}: {
  readonly card: EnvironmentBoardCard;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  /** What back returns to, named on its button; null shows no back button. */
  readonly backTo: string | null;
  /** Back one step: to the card this one was opened from, else to the board. */
  readonly onBack: () => void;
  /** Closes the card altogether, where it sits over the board; null where back does that. */
  readonly onClose: (() => void) | null;
  /** Opens another card in this place: a task's requirement, or a requirement's task. */
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const columnLabels = useBoardColumnLabels();
  const startCardThread = useStartCardThread(onOpenThread);
  const board = useBoard();
  const shells = useThreadShells();
  const isTask = card.parentCardId !== null;
  const sameBoard = board.cards.filter((entry) => entry.environmentId === card.environmentId);
  const ownTasks = isTask ? [] : tasksOf(sameBoard, card.id);
  const isRequirement = ownTasks.length > 0;
  const taskProgress = isRequirement
    ? requirementProgress(ownTasks, new Map(sameBoard.map((entry) => [entry.id, entry])))
    : null;
  // A requirement's own thread, while it is there; a task looks at its requirement's.
  const homeOf = (entry: EnvironmentBoardCard | undefined) =>
    entry?.homeThreadId == null
      ? null
      : (shells.find(
          (shell) => shell.environmentId === card.environmentId && shell.id === entry.homeThreadId,
        ) ?? null);
  const home = isTask ? null : homeOf(card);
  const requirementHome = isTask
    ? homeOf(sameBoard.find((entry) => entry.id === card.parentCardId))
    : null;
  const homeTask =
    home === null
      ? null
      : (ownTasks.find((task) => task.column === "doing" && task.threadIds.at(-1) === home.id) ??
        null);
  // A sub-requirement: part of another requirement, worked in a thread of its own.
  const whole =
    card.partOfCardId === null
      ? null
      : (sameBoard.find((entry) => entry.id === card.partOfCardId) ?? null);
  const waitedBy =
    card.parentCardId === null
      ? sameBoard.flatMap((task) =>
          task.parentCardId !== null &&
          task.parentCardId !== card.id &&
          task.archivedAt === null &&
          task.blockedBy.includes(card.id)
            ? [{ task, requirement: sameBoard.find((entry) => entry.id === task.parentCardId) }]
            : [],
        )
      : [];
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [detailsDraft, setDetailsDraft] = useState<string | null>(null);
  // A task's or a requirement's details are background to its steps or tasks, so they start
  // folded; a plain card's details are the card, so they start open.
  const [detailsOpen, setDetailsOpen] = useState(
    !isTask &&
      !isRequirement &&
      !board.drafts.some(
        (entry) => entry.environmentId === card.environmentId && entry.parentCardId === card.id,
      ),
  );
  // A saved edit shows at once; the card catches up when the server echoes it.
  const [pendingDetails, setPendingDetails] = useState<{
    readonly value: string;
    readonly base: string;
  } | null>(null);
  const details =
    pendingDetails !== null && pendingDetails.base === card.updatedAt
      ? pendingDetails.value
      : card.details;
  const failure = gt("Could not update the card");
  const mutate = (mutation: BoardMutation) => mutateBoard(card.environmentId, mutation, failure);
  const update = (
    fields: Omit<Extract<BoardMutation, { type: "card.update" }>, "type" | "cardId">,
  ) => mutate({ type: "card.update", cardId: card.id, ...fields });

  const environmentProjects = projects.filter(
    (project) => project.environmentId === card.environmentId && !project.archivedAt,
  );
  const project = environmentProjects.find((entry) => entry.id === card.projectId) ?? null;
  const cardModule = board.modules.find(
    (module) => module.environmentId === card.environmentId && module.id === card.moduleId,
  );
  const progress = checklistProgress(details);
  // Short details read in full; longer ones can fold to their first line.
  const foldable = details.trim().length > 40 || details.trim().includes("\n");

  const saveTitle = () => {
    if (titleDraft === null) return;
    const next = titleDraft.trim().slice(0, 200);
    setTitleDraft(null);
    if (next.length > 0 && next !== card.title) void update({ title: next });
  };
  const saveDetails = () => {
    if (detailsDraft === null) return;
    const next = detailsDraft.slice(0, 50_000);
    setDetailsDraft(null);
    if (next === details) return;
    setPendingDetails({ value: next, base: card.updatedAt });
    void update({ details: next });
  };

  // A task's thread starts from its requirement, what done means, and what came before it. A
  // task whose requirement has a thread goes there; another thread on purpose is a new one.
  const handToAgent = (projectId: ProjectId, fresh = false) =>
    startCardThread(card, projectId, board.cards, { fresh });
  // Where the work goes without asking: the card's project, or its requirement's thread.
  const directProject = project?.id ?? requirementHome?.projectId ?? null;

  const linkable = shells
    .filter(
      (shell) =>
        shell.environmentId === card.environmentId &&
        shell.archivedAt === null &&
        !card.threadIds.includes(shell.id),
    )
    .toSorted((a, b) => {
      // The card's own project first, then the most recent.
      const ownA = a.projectId === card.projectId ? 0 : 1;
      const ownB = b.projectId === card.projectId ? 0 : 1;
      return ownA - ownB || b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, MAX_LINKABLE_THREADS);

  const archive = async () => {
    if (await deleteCardWithUndo(card)) onBack();
  };
  const deleteForever = async () => {
    if (await deleteCardForever(card)) onBack();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        {backTo === null ? null : (
          <Button
            size="xs"
            variant="ghost"
            className="max-w-[55%] shrink-0"
            aria-label={gt("Back to {name}", { name: backTo })}
            onClick={onBack}
          >
            <ArrowLeftIcon />
            <span className="truncate">{backTo}</span>
          </Button>
        )}
        {/* What this card is; where it stands is right under its title. */}
        <span className="min-w-0 flex-1 truncate px-1 text-xs text-muted-foreground">
          {isTask
            ? gt("Task", { $context: "kind of board card" })
            : isRequirement
              ? gt("Requirement", { $context: "kind of board card" })
              : gt("Card", { $context: "kind of board card" })}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-pressed={card.pinned}
          aria-label={card.pinned ? gt("Unpin card") : gt("Pin card")}
          onClick={() => void update({ pinned: !card.pinned })}
        >
          {card.pinned ? <PinOffIcon /> : <PinIcon />}
        </Button>
        <Menu>
          <MenuTrigger
            render={<Button size="icon-sm" variant="ghost" aria-label={gt("More card actions")} />}
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {!card.draft && card.threadIds.length > 0 ? (
              <>
                {project !== null ? (
                  <MenuItem onClick={() => void handToAgent(project.id, true)}>
                    <BotIcon />
                    {gt("Start another thread")}
                  </MenuItem>
                ) : environmentProjects.length > 0 ? (
                  <MenuSub>
                    <MenuSubTrigger>
                      <BotIcon />
                      {gt("Start another thread")}
                    </MenuSubTrigger>
                    <MenuSubPopup>
                      {environmentProjects.map((entry) => (
                        <MenuItem key={entry.id} onClick={() => void handToAgent(entry.id, true)}>
                          <ProjectDot name={entry.title} />
                          {entry.title}
                        </MenuItem>
                      ))}
                    </MenuSubPopup>
                  </MenuSub>
                ) : null}
                {linkable.length > 0 ? (
                  <MenuSub>
                    <MenuSubTrigger>
                      <LinkIcon />
                      {gt("Link another thread")}
                    </MenuSubTrigger>
                    <MenuSubPopup className="max-w-80">
                      {linkable.map((shell) => (
                        <MenuItem
                          key={shell.id}
                          onClick={() =>
                            void mutate({
                              type: "card.attachThread",
                              cardId: card.id,
                              threadId: shell.id,
                            })
                          }
                        >
                          <span className="truncate">
                            {displayThreadTitle(shell.title, messages)}
                          </span>
                        </MenuItem>
                      ))}
                    </MenuSubPopup>
                  </MenuSub>
                ) : null}
                <MenuSeparator />
              </>
            ) : null}
            {card.archivedAt === null ? (
              <MenuItem onClick={() => void archive()}>
                <Trash2Icon />
                {isTask
                  ? gt("Delete task")
                  : isRequirement
                    ? gt("Delete requirement")
                    : gt("Delete card")}
              </MenuItem>
            ) : (
              <>
                <MenuItem onClick={() => void mutate({ type: "card.restore", cardId: card.id })}>
                  <ArchiveRestoreIcon />
                  {gt("Restore card")}
                </MenuItem>
                <MenuItem variant="destructive" onClick={() => void deleteForever()}>
                  <Trash2Icon />
                  {gt("Delete for good")}
                </MenuItem>
              </>
            )}
          </MenuPopup>
        </Menu>
        {onClose === null ? null : (
          <Button size="icon-sm" variant="ghost" aria-label={gt("Close card")} onClick={onClose}>
            <XIcon />
          </Button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <textarea
          aria-label={gt("Card title")}
          rows={1}
          value={titleDraft ?? card.title}
          onChange={(event) => setTitleDraft(event.target.value.replace(/\n/g, " "))}
          onBlur={saveTitle}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
            if (event.key === "Escape") setTitleDraft(null);
          }}
          className="field-sizing-content w-full resize-none bg-transparent text-base leading-6 font-semibold text-foreground outline-none"
        />

        {whole !== null ? (
          <button
            type="button"
            onClick={() => onOpenCard(whole)}
            className="block max-w-full cursor-pointer truncate text-left text-xs text-primary outline-none hover:underline focus-visible:underline"
          >
            {gt("Part of “{title}” →", { title: whole.title })}
          </button>
        ) : null}
        {/* Where the card stands and what to do next come first; its fields follow. */}
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="flex items-center gap-1.5 rounded-full bg-secondary px-2 py-0.5 text-muted-foreground">
            <span
              aria-hidden
              className={cn("size-2 rounded-full", BOARD_COLUMN_DOT[card.column])}
            />
            {card.archivedAt !== null ? gt("Archived card") : columnLabels[card.column]}
          </span>
          {card.dueDate !== null && card.column !== "done" ? (
            <DueChip dueDate={card.dueDate} today={dayKey()} />
          ) : null}
          {isTask ? <ExecutorIcon executor={card.executor} /> : null}
          {taskProgress !== null ? (
            <span className="flex min-w-24 flex-1 items-center gap-2">
              <ProgressBar progress={taskProgress} className="max-w-40" />
              <span className="text-2xs text-muted-foreground tabular-nums">
                {taskProgress.done}/{taskProgress.total}
              </span>
            </span>
          ) : null}
        </div>
        {/* A requirement's agent tasks are done in its own thread, one after another. */}
        {!isTask && (isRequirement || whole !== null || card.homeThreadId !== null) ? (
          <div className="mt-2 flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs">
            <span className="shrink-0 text-muted-foreground">{gt("Requirement thread")}</span>
            {home === null ? (
              <span className="min-w-0 flex-1 text-muted-foreground">
                {gt("The first agent task starts one.")}
              </span>
            ) : (
              <>
                <MessageSquareIcon
                  aria-hidden
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {displayThreadTitle(home.title, messages)}
                </span>
                {homeTask !== null ? (
                  <span className="max-w-[45%] min-w-0 truncate text-muted-foreground">
                    {gt("Working on {task}", { task: homeTask.title })}
                  </span>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => onOpenThread(scopeThreadRef(card.environmentId, home.id))}
                >
                  {gt("Open", { $context: "open the requirement thread" })}
                </Button>
              </>
            )}
          </div>
        ) : null}
        {/* Tasks of other requirements that wait on this card start once its work is done. */}
        {waitedBy.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            <span>{gt("Waited on by")}</span>
            {waitedBy.map(({ task, requirement }) => (
              <button
                key={task.id}
                type="button"
                onClick={() => onOpenCard(task)}
                className="cursor-pointer rounded px-1 text-primary outline-none hover:underline focus-visible:underline"
              >
                {requirement === undefined ? task.title : `${requirement.title} › ${task.title}`}
              </button>
            ))}
          </div>
        ) : null}
        {/* A requirement is accepted once its tasks are done, which puts it in review. */}
        {card.column !== "done" &&
        card.archivedAt === null &&
        (!isRequirement || card.column === "review") ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            <CompleteCard card={card} isRequirement={isRequirement} />
            {/* Work an agent stopped on can go back to its thread with what is missing. */}
            {!isRequirement && card.column === "review" && card.threadIds.length > 0 ? (
              <SendBackCard card={card} />
            ) : null}
          </div>
        ) : null}
        {/* An agent that called its work done moves the task to done itself; it can still go back. */}
        {!isRequirement &&
        card.column === "done" &&
        card.archivedAt === null &&
        card.threadIds.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            <SendBackCard card={card} />
          </div>
        ) : null}

        <div className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 text-xs">
          <span className="text-muted-foreground">{gt("Column")}</span>
          <Menu>
            <MenuTrigger
              render={<Button size="xs" variant="outline" className="justify-self-start" />}
            >
              {columnLabels[card.column]}
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuRadioGroup
                value={card.column}
                onValueChange={(next) =>
                  void mutate({ type: "card.move", cardId: card.id, column: next as BoardColumn })
                }
              >
                {BOARD_COLUMN_ORDER.map((column) => (
                  <MenuRadioItem key={column} value={column}>
                    {columnLabels[column]}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>

          {card.parentCardId === null ? (
            <>
              <span className="text-muted-foreground">{gt("Starts")}</span>
              <div className="flex items-center gap-1">
                <Input
                  type="date"
                  size="sm"
                  aria-label={gt("Start date")}
                  value={card.startDate ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    void update({ startDate: /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null });
                  }}
                  className="w-40"
                />
                {card.startDate !== null ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt("Clear start date")}
                    onClick={() => void update({ startDate: null })}
                  >
                    <XIcon />
                  </Button>
                ) : null}
              </div>
            </>
          ) : null}

          <span className="text-muted-foreground">{gt("Due")}</span>
          <div className="flex items-center gap-1">
            <Input
              type="date"
              size="sm"
              aria-label={gt("Due date")}
              value={card.dueDate ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                void update({ dueDate: /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null });
              }}
              className="w-40"
            />
            {card.dueDate !== null ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt("Clear due date")}
                onClick={() => void update({ dueDate: null })}
              >
                <XIcon />
              </Button>
            ) : null}
          </div>

          {card.parentCardId === null && board.modules.length > 0 ? (
            <>
              <span className="text-muted-foreground">{gt("Module")}</span>
              <Menu>
                <MenuTrigger
                  render={<Button size="xs" variant="outline" className="justify-self-start" />}
                >
                  {cardModule === undefined ? null : <ProjectDot name={cardModule.name} />}
                  <span className="truncate">{cardModule?.name ?? gt("No module")}</span>
                </MenuTrigger>
                <MenuPopup align="start">
                  <MenuRadioGroup
                    value={card.moduleId ?? ""}
                    onValueChange={(next) => void update({ moduleId: next === "" ? null : next })}
                  >
                    <MenuRadioItem value="">{gt("No module")}</MenuRadioItem>
                    {board.modules
                      .filter(
                        (module) =>
                          module.environmentId === card.environmentId &&
                          (module.archivedAt === null || module.id === card.moduleId),
                      )
                      .map((module) => (
                        <MenuRadioItem key={module.id} value={module.id}>
                          {module.name}
                        </MenuRadioItem>
                      ))}
                  </MenuRadioGroup>
                </MenuPopup>
              </Menu>
            </>
          ) : null}

          <span className="text-muted-foreground">{gt("Project")}</span>
          <Menu>
            <MenuTrigger
              render={<Button size="xs" variant="outline" className="justify-self-start" />}
            >
              <ProjectDot name={project?.title ?? null} />
              <span className="truncate">{project?.title ?? gt("No project")}</span>
            </MenuTrigger>
            <MenuPopup align="start">
              <MenuRadioGroup
                value={card.projectId ?? ""}
                onValueChange={(next) =>
                  void update({ projectId: next === "" ? null : (next as ProjectId) })
                }
              >
                <MenuRadioItem value="">{gt("No project")}</MenuRadioItem>
                {environmentProjects.map((entry) => (
                  <MenuRadioItem key={entry.id} value={entry.id}>
                    {entry.title}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          {isRequirement && whole !== null ? (
            <>
              <span className="text-muted-foreground">{gt("Auto advance")}</span>
              <span className="min-w-0 text-muted-foreground">
                {gt("Follows “{title}”, the requirement it is part of", { title: whole.title })}
              </span>
            </>
          ) : isRequirement ? (
            <>
              <span className="text-muted-foreground">{gt("Auto advance")}</span>
              <label className="flex min-w-0 items-center gap-2 text-muted-foreground">
                <Switch
                  size="sm"
                  checked={card.autoAdvance}
                  onCheckedChange={(checked) => void update({ autoAdvance: checked })}
                />
                <span className="min-w-0">
                  {gt(
                    "Once what they wait on is done, agent tasks continue in the requirement thread and sub-requirements open a new thread",
                  )}
                </span>
              </label>
              {card.autoAdvance ? (
                <>
                  <span className="text-muted-foreground">{gt("Sub-requirement checkout")}</span>
                  <Menu>
                    <MenuTrigger
                      render={<Button size="xs" variant="outline" className="justify-self-start" />}
                    >
                      {card.taskWorkspace === "worktree"
                        ? gt("New worktree")
                        : gt("Shared checkout")}
                    </MenuTrigger>
                    <MenuPopup align="start">
                      <MenuRadioGroup
                        value={card.taskWorkspace}
                        onValueChange={(next) =>
                          void update({ taskWorkspace: next === "shared" ? "shared" : "worktree" })
                        }
                      >
                        <MenuRadioItem value="worktree">{gt("New worktree")}</MenuRadioItem>
                        <MenuRadioItem value="shared">{gt("Shared checkout")}</MenuRadioItem>
                      </MenuRadioGroup>
                    </MenuPopup>
                  </Menu>
                  <span />
                  <p className="text-muted-foreground text-xs">
                    {card.taskWorkspace === "worktree"
                      ? gt(
                          "Each sub-requirement works in a new worktree, so it can run alongside this requirement's tasks.",
                        )
                      : gt(
                          "Sub-requirements work in this requirement's checkout, starting once the task under way here is done.",
                        )}
                  </p>
                </>
              ) : null}
            </>
          ) : (
            <TaskFields
              card={card}
              // A planned task waits on tasks of the same plan.
              cards={card.draft ? [...board.cards, ...board.drafts] : board.cards}
              onOpenCard={onOpenCard}
            />
          )}
        </div>

        <section className="mt-4" aria-labelledby="board-card-details-heading">
          <div className="mb-1 flex items-center gap-2">
            <h3
              id="board-card-details-heading"
              className="text-xs font-medium text-muted-foreground"
            >
              {gt("Details")}
            </h3>
            {progress !== null ? (
              <span className="text-2xs text-muted-foreground tabular-nums">
                {progress.done}/{progress.total}
              </span>
            ) : null}
            <span className="flex-1" />
            {foldable && detailsDraft === null ? (
              <Button
                size="xs"
                variant="ghost"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(!detailsOpen)}
              >
                <ChevronDownIcon
                  className={cn("transition-transform", !detailsOpen && "-rotate-90")}
                />
                {detailsOpen
                  ? gt("Fold", { $context: "fold a card's details" })
                  : gt("Unfold", { $context: "unfold a card's details" })}
              </Button>
            ) : null}
            {detailsDraft === null ? (
              <Button size="xs" variant="ghost" onClick={() => setDetailsDraft(details)}>
                <PencilIcon />
                {gt("Edit")}
              </Button>
            ) : (
              <Button
                size="xs"
                variant="ghost"
                // Keeps focus in the editor, so its blur does not save first and swap this button.
                onMouseDown={(event) => event.preventDefault()}
                onClick={saveDetails}
              >
                <CheckIcon />
                {gt("Done")}
              </Button>
            )}
          </div>
          {detailsDraft !== null ? (
            <Textarea
              autoFocus
              aria-label={gt("Card details")}
              rows={8}
              value={detailsDraft}
              placeholder={gt("Write anything. Markdown works; - [ ] makes a checklist.")}
              onChange={(event) => setDetailsDraft(event.target.value)}
              onBlur={saveDetails}
              onKeyDown={(event) => {
                if (event.key === "Escape") setDetailsDraft(null);
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) saveDetails();
              }}
            />
          ) : details.trim().length === 0 ? (
            <button
              type="button"
              onClick={() => setDetailsDraft("")}
              className="w-full cursor-pointer rounded-md border border-dashed border-border px-3 py-3 text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              {gt("Add details…")}
            </button>
          ) : foldable && !detailsOpen ? (
            <button
              type="button"
              onClick={() => setDetailsOpen(true)}
              className="block w-full cursor-pointer truncate text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              {detailsPreview(details)}
            </button>
          ) : (
            <div className="text-sm">
              <ChatMarkdown
                text={details}
                cwd={undefined}
                lineBreaks
                onTaskListChange={({ markerOffset, checked }) => {
                  const next = setMarkdownTaskChecked(details, markerOffset, checked);
                  if (next === details) return;
                  setPendingDetails({ value: next, base: card.updatedAt });
                  void update({ details: next });
                }}
              />
            </div>
          )}
        </section>

        {card.steps.length > 0 ? (
          <section className="mt-5" aria-labelledby="board-card-steps-heading">
            <h3
              id="board-card-steps-heading"
              className="mb-1.5 text-xs font-medium text-muted-foreground"
            >
              {gt("Steps")}
            </h3>
            <TaskSteps steps={card.steps} finished={card.column === "done"} />
          </section>
        ) : null}
        {isRequirement ? null : <AcceptanceSection card={card} />}
        {isTask ? null : (
          <RequirementTasks
            card={card}
            cards={board.cards}
            drafts={board.drafts}
            template={cardModule?.archivedAt === null ? cardModule.template : "general"}
            onOpenCard={onOpenCard}
            onOpenThread={onOpenThread}
          />
        )}
        <div className="mt-4">
          <CardDocLink card={card} docsDir={board.docsDirs.get(card.environmentId) ?? null} />
        </div>
        <SummariesSection card={card} cards={board.cards} onOpenCard={onOpenCard} />

        <section className="mt-5" aria-labelledby="board-card-threads-heading">
          <h3
            id="board-card-threads-heading"
            className="mb-1.5 text-xs font-medium text-muted-foreground"
          >
            {gt("Threads")}
          </h3>
          {card.threadIds.length === 0 ? (
            <p className="mb-2 text-xs text-muted-foreground">
              {gt("No thread yet. Hand it to an agent, or link a thread you already have.")}
            </p>
          ) : (
            <div className="mb-2 flex flex-col gap-1 rounded-md border border-border px-2 py-1.5">
              {card.threadIds.map((threadId) => (
                <BoardThreadRow
                  key={threadId}
                  environmentId={card.environmentId}
                  threadId={threadId}
                  onOpen={() => onOpenThread(scopeThreadRef(card.environmentId, threadId))}
                  removeLabel={gt("Unlink thread")}
                  onRemove={() =>
                    void mutate({ type: "card.detachThread", cardId: card.id, threadId })
                  }
                />
              ))}
            </div>
          )}
          {/* A planned card waits for the plan to be taken before any thread starts on it; one
              with a thread already offers more from the card's menu. */}
          {card.draft || card.threadIds.length > 0 ? null : (
            <div className="flex flex-wrap items-center gap-1.5">
              {directProject !== null ? (
                <Button size="xs" onClick={() => void handToAgent(directProject)}>
                  <BotIcon />
                  {gt("Hand to an agent")}
                </Button>
              ) : (
                <Menu>
                  <MenuTrigger
                    render={<Button size="xs" disabled={environmentProjects.length === 0} />}
                  >
                    <BotIcon />
                    {gt("Hand to an agent")}
                  </MenuTrigger>
                  <MenuPopup align="start">
                    <MenuGroup>
                      <MenuGroupLabel>{gt("Start in project")}</MenuGroupLabel>
                      {environmentProjects.map((entry) => (
                        <MenuItem key={entry.id} onClick={() => void handToAgent(entry.id)}>
                          <ProjectDot name={entry.title} />
                          {entry.title}
                        </MenuItem>
                      ))}
                    </MenuGroup>
                  </MenuPopup>
                </Menu>
              )}
              <Menu>
                <MenuTrigger
                  render={<Button size="xs" variant="outline" disabled={linkable.length === 0} />}
                >
                  <LinkIcon />
                  {gt("Link a thread")}
                </MenuTrigger>
                <MenuPopup align="start" className="max-w-80">
                  {linkable.map((shell, index) => (
                    <div key={shell.id}>
                      {index > 0 &&
                      shell.projectId !== card.projectId &&
                      linkable[index - 1]?.projectId === card.projectId ? (
                        <MenuSeparator />
                      ) : null}
                      <MenuItem
                        onClick={() =>
                          void mutate({
                            type: "card.attachThread",
                            cardId: card.id,
                            threadId: shell.id,
                          })
                        }
                      >
                        <span className="truncate">
                          {displayThreadTitle(shell.title, messages)}
                        </span>
                      </MenuItem>
                    </div>
                  ))}
                </MenuPopup>
              </Menu>
            </div>
          )}
        </section>

        <p className={cn("mt-6 text-2xs text-muted-foreground")}>
          {gt("Created {date}", { date: new Date(card.createdAt).toLocaleString() })}
          {card.completedAt !== null
            ? ` · ${gt("Done {date}", { date: new Date(card.completedAt).toLocaleString() })}`
            : ""}
        </p>
      </div>
    </div>
  );
}
