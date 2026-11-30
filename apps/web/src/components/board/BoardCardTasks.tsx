import type {
  BoardCardId,
  BoardCardSummary,
  BoardModuleTemplate,
  BoardSummaryInput,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  ChevronRightIcon,
  ListPlusIcon,
  PlusIcon,
  Undo2Icon,
  UserIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { type EnvironmentBoardCard, mutateBoard, newBoardCardId } from "../../state/board";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { TaskStateMark } from "./BoardCardItem";
import { parseDecisionLines, requirementProgress, taskState, tasksOf } from "./boardTasks.logic";
import { ProgressBar } from "./BoardTodayView";
import { applyTemplate, useTemplateLabels, useTemplateSteps } from "./boardTemplates";

const sameBoard = (cards: ReadonlyArray<EnvironmentBoardCard>, card: EnvironmentBoardCard) =>
  cards.filter((entry) => entry.environmentId === card.environmentId);

/** A requirement's tasks, in plan order, with a line to add one. */
export function RequirementTasks({
  card,
  cards,
  template = "general",
  onOpenCard,
}: {
  readonly card: EnvironmentBoardCard;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  /** The card's module's usual split, offered while it has no tasks. */
  readonly template?: BoardModuleTemplate;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
}) {
  const gt = useGT();
  const templateLabels = useTemplateLabels();
  const templateSteps = useTemplateSteps();
  const [applying, setApplying] = useState(false);
  const [title, setTitle] = useState("");
  const [executor, setExecutor] = useState<"agent" | "human">("agent");
  const board = sameBoard(cards, card);
  const tasks = tasksOf(board, card.id);
  const byId = new Map(board.map((entry) => [entry.id, entry]));
  const progress = tasks.length > 0 ? requirementProgress(tasks, byId) : null;

  const add = async () => {
    const next = title.trim().slice(0, 200);
    if (next.length === 0) return;
    setTitle("");
    await mutateBoard(
      card.environmentId,
      {
        type: "card.create",
        cardId: newBoardCardId(),
        title: next,
        parentCardId: card.id,
        executor,
      },
      gt("Could not add the task"),
    );
  };

  return (
    <section className="mt-5" aria-labelledby="board-card-tasks-heading">
      <div className="mb-1.5 flex items-center gap-2">
        <h3 id="board-card-tasks-heading" className="text-xs font-medium text-muted-foreground">
          {gt("Tasks")}
        </h3>
        {progress !== null ? (
          <>
            <ProgressBar progress={progress} className="max-w-32" />
            <span className="text-2xs text-muted-foreground tabular-nums">
              {progress.done}/{progress.total}
            </span>
          </>
        ) : null}
      </div>
      {tasks.length === 0 ? (
        <div className="mb-2 flex flex-col items-start gap-1.5">
          <p className="text-xs text-muted-foreground">
            {gt(
              "Split it into tasks when it is more than one sitting. The card then moves with its tasks.",
            )}
          </p>
          {templateSteps[template].length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              disabled={applying}
              onClick={() => {
                setApplying(true);
                void applyTemplate(
                  card,
                  templateSteps[template],
                  gt("Could not add the task"),
                ).then(() => setApplying(false));
              }}
            >
              <ListPlusIcon />
              {gt("Split by the {template} template", { template: templateLabels[template] })}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="mb-2 flex flex-col rounded-md border border-border py-0.5">
          {tasks.map((task) => {
            const state = taskState(task, byId);
            const waitingOn = task.blockedBy
              .map((id) => byId.get(id))
              .filter((blocker) => blocker !== undefined && blocker.column !== "done");
            // An agent's addition can be taken back until someone starts it.
            const undoable =
              task.addedByAgent && task.column === "todo" && task.threadIds.length === 0;
            return (
              <div key={task.id} className="flex min-w-0 items-center hover:bg-accent/50">
                <button
                  type="button"
                  onClick={() => onOpenCard(task)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <TaskStateMark state={state} />
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block truncate",
                        state === "done" && "text-muted-foreground line-through",
                      )}
                    >
                      {task.title}
                    </span>
                    {state === "done" && task.summaryHeadline !== null ? (
                      <span className="block truncate text-2xs text-muted-foreground">
                        “{task.summaryHeadline}”
                      </span>
                    ) : waitingOn.length > 0 ? (
                      <span className="block truncate text-2xs text-muted-foreground">
                        {gt("Waits on {titles}", {
                          titles: waitingOn.map((blocker) => `“${blocker?.title}”`).join(", "),
                        })}
                      </span>
                    ) : null}
                  </span>
                  {task.executor === "human" ? (
                    <span className="rounded bg-warning/14 px-1 text-2xs text-warning-foreground">
                      {gt("You", { $context: "a task the user does themselves" })}
                    </span>
                  ) : null}
                  {task.addedByAgent ? (
                    <span className="rounded bg-info/14 px-1 text-2xs text-info-foreground">
                      {gt("Added by AI")}
                    </span>
                  ) : null}
                  <ChevronRightIcon
                    className="size-3.5 shrink-0 text-muted-foreground/60"
                    aria-hidden
                  />
                </button>
                {undoable ? (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="mr-1"
                    aria-label={gt("Take back “{title}”", { title: task.title })}
                    onClick={() =>
                      void mutateBoard(
                        task.environmentId,
                        { type: "card.undoAdd", cardId: task.id },
                        gt("Could not take the task back"),
                      )
                    }
                  >
                    <Undo2Icon />
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <PlusIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <Input
          size="sm"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={gt("Add a task… (Enter)")}
          aria-label={gt("New task title")}
        />
        <Button
          type="button"
          size="xs"
          variant={executor === "human" ? "secondary" : "ghost"}
          aria-pressed={executor === "human"}
          title={gt("Done by you rather than an agent")}
          onClick={() => setExecutor(executor === "human" ? "agent" : "human")}
        >
          <UserIcon />
          {gt("Me", { $context: "toggle: the new task is the user's own" })}
        </Button>
      </form>
    </section>
  );
}

/** A task's own fields: whose it is, what it waits on, and what done means. */
export function TaskFields({
  card,
  cards,
  onOpenCard,
}: {
  readonly card: EnvironmentBoardCard;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
}) {
  const gt = useGT();
  const board = sameBoard(cards, card);
  const requirement = board.find((entry) => entry.id === card.parentCardId) ?? null;
  // A task waits on tasks of its own requirement; a plain card on other plain cards.
  const candidates = board.filter(
    (entry) =>
      entry.id !== card.id && entry.archivedAt === null && entry.parentCardId === card.parentCardId,
  );
  const failure = gt("Could not update the card");
  const setBlockedBy = (blockedBy: ReadonlyArray<BoardCardId>) =>
    mutateBoard(card.environmentId, { type: "card.setDeps", cardId: card.id, blockedBy }, failure);
  const waitingOn = card.blockedBy
    .map((id) => board.find((entry) => entry.id === id))
    .filter((entry): entry is EnvironmentBoardCard => entry !== undefined);

  return (
    <>
      {requirement !== null ? (
        <>
          <span className="text-muted-foreground">{gt("Part of")}</span>
          <button
            type="button"
            onClick={() => onOpenCard(requirement)}
            className="min-w-0 cursor-pointer justify-self-start truncate text-left text-primary outline-none hover:underline focus-visible:underline"
          >
            {requirement.title}
          </button>
        </>
      ) : null}
      <span className="text-muted-foreground">{gt("Done by")}</span>
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="outline" className="justify-self-start" />}>
          {card.executor === "human"
            ? gt("You", { $context: "who does the task" })
            : gt("An agent", { $context: "who does the task" })}
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={card.executor}
            onValueChange={(next) =>
              void mutateBoard(
                card.environmentId,
                { type: "card.update", cardId: card.id, executor: next as "agent" | "human" },
                failure,
              )
            }
          >
            <MenuRadioItem value="agent">
              {gt("An agent", { $context: "who does the task" })}
            </MenuRadioItem>
            <MenuRadioItem value="human">
              {gt("You", { $context: "who does the task" })}
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
      <span className="text-muted-foreground">{gt("Waits on")}</span>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="xs"
              variant="outline"
              className="min-w-0 justify-self-start"
              disabled={candidates.length === 0 && waitingOn.length === 0}
            />
          }
        >
          <span className="truncate">
            {waitingOn.length === 0
              ? gt("Nothing", { $context: "a card that waits on no other card" })
              : waitingOn.map((entry) => entry.title).join(", ")}
          </span>
        </MenuTrigger>
        <MenuPopup align="start" className="max-w-80">
          {candidates.map((entry) => (
            <MenuCheckboxItem
              key={entry.id}
              checked={card.blockedBy.includes(entry.id)}
              onCheckedChange={(checked) =>
                void setBlockedBy(
                  checked
                    ? [...card.blockedBy, entry.id]
                    : card.blockedBy.filter((id) => id !== entry.id),
                )
              }
            >
              <span className="truncate">{entry.title}</span>
            </MenuCheckboxItem>
          ))}
        </MenuPopup>
      </Menu>
    </>
  );
}

/** What "done" means for the card; the agent that starts it reads this too. */
export function AcceptanceSection({ card }: { readonly card: EnvironmentBoardCard }) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft === null) return;
    const next = draft.slice(0, 10_000);
    setDraft(null);
    if (next !== card.acceptance) {
      void mutateBoard(
        card.environmentId,
        { type: "card.update", cardId: card.id, acceptance: next },
        gt("Could not update the card"),
      );
    }
  };
  return (
    <section className="mt-4" aria-labelledby="board-card-acceptance-heading">
      <h3
        id="board-card-acceptance-heading"
        className="mb-1 text-xs font-medium text-muted-foreground"
      >
        {gt("Done when")}
      </h3>
      {draft !== null ? (
        <Textarea
          autoFocus
          rows={3}
          aria-label={gt("Done when")}
          value={draft}
          placeholder={gt("What has to be true for this to count as done?")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Escape") setDraft(null);
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();
          }}
        />
      ) : card.acceptance.trim().length === 0 ? (
        <button
          type="button"
          onClick={() => setDraft("")}
          className="w-full cursor-pointer rounded-md border border-dashed border-border px-3 py-2 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          {gt("Say what done means…")}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setDraft(card.acceptance)}
          className="w-full cursor-pointer text-left text-sm outline-none"
        >
          <ChatMarkdown text={card.acceptance} cwd={undefined} lineBreaks />
        </button>
      )}
    </section>
  );
}

/**
 * Finishing a card: the summary the user writes, or for a requirement, none at all, in which case
 * the server gathers one from its tasks.
 */
export function CompleteCard({
  card,
  isRequirement,
  onDone,
}: {
  readonly card: EnvironmentBoardCard;
  readonly isRequirement: boolean;
  readonly onDone?: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [headline, setHeadline] = useState("");
  const [did, setDid] = useState("");
  const [decisions, setDecisions] = useState("");
  const [openItems, setOpenItems] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async (withSummary: boolean) => {
    const line = headline.trim().slice(0, 200);
    const summary: BoardSummaryInput | undefined =
      withSummary && line.length > 0
        ? {
            headline: line as BoardSummaryInput["headline"],
            did: did.slice(0, 20_000),
            decisions: parseDecisionLines(decisions),
            openItems: openItems.slice(0, 10_000),
          }
        : undefined;
    setSaving(true);
    const landed = await mutateBoard(
      card.environmentId,
      { type: "card.complete", cardId: card.id, ...(summary === undefined ? {} : { summary }) },
      gt("Could not complete the card"),
    );
    setSaving(false);
    if (landed) {
      setOpen(false);
      onDone?.();
    }
  };

  if (!open) {
    return (
      <Button size="xs" onClick={() => setOpen(true)}>
        <CheckIcon />
        {isRequirement ? gt("Accept…") : gt("Complete…")}
      </Button>
    );
  }
  return (
    <div className="flex w-full flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
      <p className="text-xs text-muted-foreground">
        {isRequirement
          ? gt("Leave it empty and the summary is gathered from the tasks'.")
          : gt("A line about how it went, so it can be found again later.")}
      </p>
      <Input
        size="sm"
        autoFocus
        value={headline}
        onChange={(event) => setHeadline(event.target.value)}
        placeholder={gt("In one line, what came of it")}
        aria-label={gt("Summary headline")}
      />
      <Textarea
        rows={3}
        value={did}
        onChange={(event) => setDid(event.target.value)}
        placeholder={gt("What was done")}
        aria-label={gt("What was done")}
      />
      <Textarea
        rows={2}
        value={decisions}
        onChange={(event) => setDecisions(event.target.value)}
        placeholder={gt(
          "Decisions, one per line. Add the reason after a dash: Hosted form - keeps card data off our servers",
        )}
        aria-label={gt("Decisions")}
      />
      <Textarea
        rows={2}
        value={openItems}
        onChange={(event) => setOpenItems(event.target.value)}
        placeholder={gt("Left open")}
        aria-label={gt("Left open")}
      />
      <div className="flex items-center gap-1.5">
        <Button
          size="xs"
          disabled={saving || (!isRequirement && headline.trim().length === 0)}
          onClick={() => void submit(true)}
        >
          {isRequirement && headline.trim().length === 0 ? gt("Accept") : gt("Complete")}
        </Button>
        {!isRequirement ? (
          <Button size="xs" variant="ghost" disabled={saving} onClick={() => void submit(false)}>
            {gt("Complete without a summary")}
          </Button>
        ) : null}
        <span className="flex-1" />
        <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
          {gt("Cancel")}
        </Button>
      </div>
    </div>
  );
}

/** The card's summaries, newest first; a requirement's include its tasks' newest ones. */
export function SummariesSection({
  card,
  cards,
  onOpenCard,
}: {
  readonly card: EnvironmentBoardCard;
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  readonly onOpenCard: (card: EnvironmentBoardCard) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.boardCardSummaries({
      environmentId: card.environmentId,
      input: { cardId: card.id },
    }),
  );
  const summaries = query.data?.summaries ?? [];
  if (summaries.length === 0) return null;
  const board = sameBoard(cards, card);
  // What the board saw when the card was finished, in one line.
  const factsText = (facts: NonNullable<BoardCardSummary["facts"]>) => {
    const minutes = facts.durationMs === null ? null : Math.round(facts.durationMs / 60_000);
    return [
      facts.branch === null ? null : gt("Branch {branch}", { branch: facts.branch }),
      facts.commits.length === 0 ? null : gt("{count} commits", { count: facts.commits.length }),
      facts.diffStat === null
        ? null
        : gt("{files} files +{added} −{removed}", {
            files: facts.diffStat.files,
            added: facts.diffStat.added,
            removed: facts.diffStat.removed,
          }),
      ...facts.pullRequests.map((pr) => `PR #${pr.number}`),
      minutes === null ? null : gt("{count} min", { count: minutes }),
    ]
      .filter((part) => part !== null)
      .join(" · ");
  };
  const authorLabel = (author: "agent" | "user" | "system") =>
    author === "agent"
      ? gt("by the agent")
      : author === "system"
        ? gt("gathered from the tasks")
        : gt("by you");
  return (
    <section className="mt-5" aria-labelledby="board-card-summaries-heading">
      <h3
        id="board-card-summaries-heading"
        className="mb-1.5 text-xs font-medium text-muted-foreground"
      >
        {gt("Summaries")}
      </h3>
      <div className="flex flex-col gap-2">
        {summaries.map((summary) => {
          const own = summary.cardId === card.id;
          const source = own ? null : board.find((entry) => entry.id === summary.cardId);
          return (
            <article
              key={summary.summaryId}
              className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2"
            >
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 flex-1 text-sm font-medium">{summary.headline}</span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {new Date(summary.createdAt).toLocaleDateString()}
                </span>
              </div>
              <span className="text-2xs text-muted-foreground">
                {source ? (
                  <button
                    type="button"
                    onClick={() => onOpenCard(source)}
                    className="cursor-pointer text-primary outline-none hover:underline focus-visible:underline"
                  >
                    {source.title}
                  </button>
                ) : null}
                {source ? " · " : null}
                {authorLabel(summary.author)}
              </span>
              {summary.did.trim().length > 0 ? (
                <div className="text-sm">
                  <ChatMarkdown text={summary.did} cwd={undefined} lineBreaks />
                </div>
              ) : null}
              {summary.decisions.length > 0 ? (
                <div className="flex flex-col gap-0.5">
                  <span className="text-2xs font-medium text-muted-foreground">
                    {gt("Decisions")}
                  </span>
                  <ul className="flex flex-col gap-0.5 text-sm">
                    {summary.decisions.map((entry) => (
                      <li key={`${entry.decision}\u0000${entry.reason}`}>
                        {entry.decision}
                        {entry.reason.length > 0 ? (
                          <span className="block text-xs text-muted-foreground">
                            {entry.reason}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {summary.outputs.length > 0 ? (
                <div className="flex flex-col gap-0.5">
                  <span className="text-2xs font-medium text-muted-foreground">
                    {gt("Outputs")}
                  </span>
                  <ul className="flex flex-col gap-0.5 text-xs">
                    {summary.outputs.map((output) => (
                      <li key={output.path} className="flex min-w-0 items-baseline gap-1.5">
                        <span className="shrink-0">{output.title}</span>
                        <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                          {output.path}
                        </span>
                        {output.exists ? null : (
                          <span className="shrink-0 text-2xs text-destructive-foreground">
                            {gt("not found")}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {summary.facts !== null ? (
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {factsText(summary.facts)}
                </span>
              ) : null}
              {summary.openItems.trim().length > 0 ? (
                <div className="flex flex-col gap-0.5">
                  <span className="text-2xs font-medium text-muted-foreground">
                    {gt("Left open")}
                  </span>
                  <div className="text-sm">
                    <ChatMarkdown text={summary.openItems} cwd={undefined} lineBreaks />
                  </div>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

/** Not done yet: the card goes back to doing and the note goes to its thread, which carries on. */
export function SendBackCard({ card }: { readonly card: EnvironmentBoardCard }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  if (!open) {
    return (
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        <Undo2Icon />
        {gt("Send back…")}
      </Button>
    );
  }
  const submit = async () => {
    setSaving(true);
    const landed = await mutateBoard(
      card.environmentId,
      { type: "card.sendBack", cardId: card.id, note: note.slice(0, 10_000) },
      gt("Could not send the card back"),
    );
    setSaving(false);
    if (landed) {
      setOpen(false);
      setNote("");
    }
  };
  return (
    <div className="flex w-full flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
      <p className="text-xs text-muted-foreground">
        {gt("What is still missing? It goes to the card's thread, which carries on.")}
      </p>
      <Textarea
        autoFocus
        value={note}
        onChange={(event) => setNote(event.target.value)}
        aria-label={gt("What is still missing")}
      />
      <div className="flex justify-end gap-1.5">
        <Button size="xs" variant="ghost" onClick={() => setOpen(false)}>
          {gt("Cancel")}
        </Button>
        {/* Without a note the thread hears nothing, and the card would sit in doing. */}
        <Button
          size="xs"
          disabled={saving || note.trim().length === 0}
          onClick={() => void submit()}
        >
          <Undo2Icon />
          {gt("Send back")}
        </Button>
      </div>
    </div>
  );
}
