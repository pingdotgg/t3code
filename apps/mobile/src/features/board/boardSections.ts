import type { BoardCard } from "@t3tools/contracts";

const WEEK_MS = 7 * 86_400_000;

export interface BoardPlanDraft {
  readonly requirement: BoardCard;
  readonly tasks: ReadonlyArray<BoardCard>;
  /** A new requirement, rather than tasks proposed for a card already on the board. */
  readonly isNew: boolean;
}

export interface BoardRequirementProgress {
  readonly requirement: BoardCard;
  readonly done: number;
  readonly total: number;
}

/**
 * What the phone shows of a board: plans waiting to be taken, what waits on the user, how each
 * requirement is coming along, and what was finished this past week.
 */
export function boardMobileSections(
  cards: ReadonlyArray<BoardCard>,
  now: number,
): {
  readonly drafts: ReadonlyArray<BoardPlanDraft>;
  readonly waiting: ReadonlyArray<BoardCard>;
  readonly requirements: ReadonlyArray<BoardRequirementProgress>;
  readonly finished: ReadonlyArray<BoardCard>;
} {
  const live = cards.filter((card) => card.archivedAt === null);
  const byId = new Map(live.map((card) => [card.id, card]));
  const onBoard = live.filter((card) => !card.draft);
  const tasksOf = (id: string, pool: ReadonlyArray<BoardCard>) =>
    pool
      .filter((card) => card.parentCardId === id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const draftTasks = live.filter((card) => card.draft && card.parentCardId !== null);
  const draftHeads = [
    ...live.filter((card) => card.draft && card.parentCardId === null),
    ...onBoard.filter(
      (card) =>
        card.parentCardId === null && draftTasks.some((task) => task.parentCardId === card.id),
    ),
  ];
  const drafts = draftHeads.map((requirement) => ({
    requirement,
    tasks: tasksOf(requirement.id, draftTasks),
    isNew: requirement.draft,
  }));
  const ready = (card: BoardCard) =>
    card.column === "todo" &&
    card.blockedBy.every((id) => {
      const blocker = byId.get(id);
      return blocker === undefined || blocker.column === "done";
    });
  const hasTasks = new Set(onBoard.flatMap((card) => card.parentCardId ?? []));
  const waiting = onBoard.filter(
    (card) =>
      !hasTasks.has(card.id) &&
      (card.column === "review" ||
        (card.executor === "human" && card.parentCardId !== null && ready(card))),
  );
  const requirements = onBoard
    .filter((card) => card.parentCardId === null && card.column !== "done" && hasTasks.has(card.id))
    .map((requirement) => {
      const tasks = tasksOf(requirement.id, onBoard);
      return {
        requirement,
        done: tasks.filter((task) => task.column === "done").length,
        total: tasks.length,
      };
    })
    .sort((a, b) =>
      (a.requirement.dueDate ?? "9999").localeCompare(b.requirement.dueDate ?? "9999"),
    );
  const finished = onBoard
    .filter(
      (card) =>
        card.column === "done" &&
        card.completedAt !== null &&
        now - Date.parse(card.completedAt) <= WEEK_MS,
    )
    .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))
    .slice(0, 10);
  return { drafts, waiting, requirements, finished };
}
