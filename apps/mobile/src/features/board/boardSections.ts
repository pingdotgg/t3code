import { type BoardCard, type BoardCardId, blockerHolds, blockersOf } from "@t3tools/contracts";

const WEEK_MS = 7 * 86_400_000;

export interface BoardPlanDraft {
  readonly requirement: BoardCard;
  readonly tasks: ReadonlyArray<BoardCard>;
  /** Sub-requirements the plan adds, each with its planned tasks. */
  readonly parts: ReadonlyArray<{
    readonly requirement: BoardCard;
    readonly tasks: ReadonlyArray<BoardCard>;
  }>;
  /** Everything the plan holds besides its requirement: the server takes or drops all of it. */
  readonly planIds: ReadonlyArray<BoardCardId>;
  /** A new requirement, rather than tasks proposed for a card already on the board. */
  readonly isNew: boolean;
}

/** A sub-requirement in its requirement's list: worked in a thread of its own. */
export interface BoardPartProgress {
  readonly requirement: BoardCard;
  readonly done: number;
  readonly total: number;
}

export interface BoardRequirementProgress {
  readonly requirement: BoardCard;
  readonly done: number;
  /** Under way: in progress or waiting for a check. */
  readonly doing: number;
  /** Not started, and nothing it waits on is left. */
  readonly ready: number;
  readonly total: number;
  /** Its tasks in plan order, opened from the requirement's row. */
  readonly tasks: ReadonlyArray<BoardCard>;
  readonly parts: ReadonlyArray<BoardPartProgress>;
  /** The requirement this one is a part of. */
  readonly partOf: BoardCard | null;
}

/**
 * What the phone shows of a board: plans waiting to be taken, what waits on the user, how each
 * requirement is coming along, what was finished this past week, and what the user deleted.
 */
export function boardMobileSections(
  cards: ReadonlyArray<BoardCard>,
  now: number,
): {
  readonly drafts: ReadonlyArray<BoardPlanDraft>;
  readonly waiting: ReadonlyArray<BoardCard>;
  readonly requirements: ReadonlyArray<BoardRequirementProgress>;
  readonly finished: ReadonlyArray<BoardCard>;
  /** Deleted cards, newest first, with how many tasks went with each. */
  readonly archived: ReadonlyArray<{ readonly card: BoardCard; readonly tasks: number }>;
} {
  const live = cards.filter((card) => card.archivedAt === null);
  const byId = new Map(live.map((card) => [card.id, card]));
  const onBoard = live.filter((card) => !card.draft);
  // Tasks planned together share one time, and the board lists newest first: turning the list
  // around before sorting keeps them in the order they were planned.
  const inPlanOrder = (pool: ReadonlyArray<BoardCard>, belongs: (card: BoardCard) => boolean) =>
    pool
      .filter(belongs)
      .reverse()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const tasksOf = (id: string, pool: ReadonlyArray<BoardCard>) =>
    inPlanOrder(pool, (card) => card.parentCardId === id);
  const partsOf = (id: string, pool: ReadonlyArray<BoardCard>) =>
    inPlanOrder(pool, (card) => card.partOfCardId === id);
  const draftTasks = live.filter((card) => card.draft && card.parentCardId !== null);
  // A planned sub-requirement is part of its requirement's plan, not a plan of its own.
  const draftParts = live.filter(
    (card) =>
      card.draft &&
      card.parentCardId === null &&
      card.partOfCardId !== null &&
      byId.has(card.partOfCardId),
  );
  const draftHeads = [
    ...live.filter(
      (card) => card.draft && card.parentCardId === null && !draftParts.includes(card),
    ),
    ...onBoard.filter(
      (card) =>
        card.parentCardId === null &&
        (draftTasks.some((task) => task.parentCardId === card.id) ||
          draftParts.some((part) => part.partOfCardId === card.id)),
    ),
  ];
  const drafts = draftHeads.map((requirement) => {
    const tasks = tasksOf(requirement.id, draftTasks);
    const parts = partsOf(requirement.id, draftParts).map((part) => ({
      requirement: part,
      tasks: tasksOf(part.id, draftTasks),
    }));
    return {
      requirement,
      tasks,
      parts,
      planIds: [...tasks, ...parts.flatMap((part) => [part.requirement, ...part.tasks])].map(
        (card) => card.id,
      ),
      isNew: requirement.draft,
    };
  });
  // A task also waits on what its requirement waits on.
  const ready = (card: BoardCard) =>
    card.column === "todo" &&
    blockersOf(card, byId).every((id) => !blockerHolds(byId.get(id), byId.values()));
  const hasTasks = new Set(onBoard.flatMap((card) => card.parentCardId ?? []));
  const hasParts = new Set(onBoard.flatMap((card) => card.partOfCardId ?? []));
  const waiting = onBoard.filter(
    (card) =>
      !hasTasks.has(card.id) &&
      (card.column === "review" ||
        (card.executor === "human" && card.parentCardId !== null && ready(card))),
  );
  const requirements = onBoard
    .filter(
      (card) =>
        card.parentCardId === null &&
        card.column !== "done" &&
        (hasTasks.has(card.id) || hasParts.has(card.id)),
    )
    .map((requirement) => {
      const tasks = tasksOf(requirement.id, onBoard);
      return {
        requirement,
        done: tasks.filter((task) => task.column === "done").length,
        doing: tasks.filter((task) => task.column === "doing" || task.column === "review").length,
        ready: tasks.filter(ready).length,
        total: tasks.length,
        tasks,
        parts: partsOf(requirement.id, onBoard).map((part) => {
          const partTasks = tasksOf(part.id, onBoard);
          return {
            requirement: part,
            done: partTasks.filter((task) => task.column === "done").length,
            total: partTasks.length,
          };
        }),
        partOf:
          requirement.partOfCardId === null ? null : (byId.get(requirement.partOfCardId) ?? null),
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
  // A requirement's tasks went with it and come back with it, so only it is listed.
  const archived = cards
    .filter(
      (card) =>
        card.archivedAt !== null && (card.parentCardId === null || byId.has(card.parentCardId)),
    )
    .sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""))
    .map((card) => ({
      card,
      tasks: cards.filter((task) => task.parentCardId === card.id).length,
    }));
  return { drafts, waiting, requirements, finished, archived };
}
