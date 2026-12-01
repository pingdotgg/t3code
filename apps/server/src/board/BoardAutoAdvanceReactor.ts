import {
  type BoardCard,
  CommandId,
  type OrchestrationV2ThreadShell,
  blockerHolds,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import { forkParked } from "../serverActivation.ts";
import * as BoardService from "./BoardService.ts";

/**
 * The agent tasks an auto-advancing requirement starts now: not started, no thread yet, and
 * everything they wait on done. Tasks for the user are left for the user.
 */
export function autoAdvanceReady(cards: ReadonlyArray<BoardCard>): Array<BoardCard> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  // Tasks that share one checkout go one at a time, so two agents never edit the same files.
  const busy = new Set(
    cards.flatMap((card) =>
      card.parentCardId !== null && card.archivedAt === null && card.column === "doing"
        ? [card.parentCardId]
        : [],
    ),
  );
  const picked = new Set<string>();
  const oneAtATime = (task: BoardCard) => {
    const parentId = task.parentCardId;
    if (parentId === null || byId.get(parentId)?.taskWorkspace !== "shared") return true;
    if (busy.has(parentId) || picked.has(parentId)) return false;
    picked.add(parentId);
    return true;
  };
  return readyTasks(cards, byId).filter(oneAtATime);
}

function readyTasks(
  cards: ReadonlyArray<BoardCard>,
  byId: ReadonlyMap<string, BoardCard>,
): Array<BoardCard> {
  return cards.filter((card) => {
    if (card.parentCardId === null || card.archivedAt !== null || card.draft) return false;
    if (card.executor !== "agent" || card.column !== "todo" || card.threadIds.length > 0) {
      return false;
    }
    const requirement = byId.get(card.parentCardId);
    if (
      requirement === undefined ||
      !requirement.autoAdvance ||
      requirement.archivedAt !== null ||
      requirement.draft ||
      requirement.column === "done"
    ) {
      return false;
    }
    return card.blockedBy.every((id) => !blockerHolds(byId.get(id), cards));
  });
}

/**
 * The thread a started task copies its agent, mode and checkout from: the newest one that worked
 * on what it waited on, else the newest anywhere in its requirement.
 */
function sourceThreadIds(
  task: BoardCard,
  cards: ReadonlyArray<BoardCard>,
): { readonly upstream: ReadonlyArray<string>; readonly requirement: ReadonlyArray<string> } {
  const upstream = cards
    .filter((card) => task.blockedBy.includes(card.id) && card.parentCardId === task.parentCardId)
    .flatMap((card) => card.threadIds);
  const requirement = cards
    .filter((card) => card.id === task.parentCardId || card.parentCardId === task.parentCardId)
    .flatMap((card) => card.threadIds);
  return { upstream, requirement };
}

/**
 * Where a started task works. In worktree mode it always gets a new worktree, from the branch of the
 * thread it copies (or what the project has checked out), so tasks that start together never edit
 * the same files. In shared mode it works in that thread's checkout.
 */
export function taskWorkspacePlan(
  requirement: Pick<BoardCard, "taskWorkspace">,
  source: Pick<OrchestrationV2ThreadShell, "branch" | "worktreePath">,
): {
  readonly workspaceStrategy: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
  readonly startsFrom: string | null;
} {
  if (requirement.taskWorkspace === "worktree") {
    // A worktree was asked for, so the task never works in the shared checkout. Without a branch
    // to start from, it starts from what the project has checked out.
    const baseRef = source.branch ?? "HEAD";
    return {
      // Local base: the upstream branch holds commits the remote may not have yet.
      workspaceStrategy: { type: "worktree", baseRef, startFromOrigin: false },
      startsFrom: source.branch,
    };
  }
  return {
    // A root launch with a branch could switch the user's checkout, so root work stays as is.
    workspaceStrategy:
      source.worktreePath === null
        ? { type: "root" }
        : {
            type: "existing_worktree",
            worktreePath: source.worktreePath,
            ...(source.branch === null ? {} : { branch: source.branch }),
          },
    startsFrom: null,
  };
}

const newest = (shells: ReadonlyArray<OrchestrationV2ThreadShell | null>) =>
  shells
    .filter(
      (shell): shell is OrchestrationV2ThreadShell => shell !== null && shell.deletedAt === null,
    )
    .toSorted(
      (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
    )[0] ?? null;

/** Starts an auto-advancing requirement's agent tasks in new threads as they become ready. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const inFlight = new Set<string>();
    // A task that could not start waits for the user, until its requirement's threads change.
    const leftToUser = new Map<string, string>();
    const threadsKey = (task: BoardCard, cards: ReadonlyArray<BoardCard>) =>
      sourceThreadIds(task, cards).requirement.toSorted().join("|");

    const shellOf = (threadId: string) =>
      threads
        .getThreadShell(threadId as OrchestrationV2ThreadShell["id"])
        .pipe(Effect.orElseSucceed(() => null));

    const launchTask = Effect.fn("BoardAutoAdvance.launchTask")(function* (
      task: BoardCard,
      cards: ReadonlyArray<BoardCard>,
    ) {
      const requirement = cards.find((card) => card.id === task.parentCardId);
      if (requirement === undefined) return;
      // Each upstream task's newest thread: where its work is, and what the task copies.
      // Its own requirement's upstream: where its work is, and what it copies. Another
      // requirement it waited on lends its summary to the brief, not its checkout.
      const upstream = yield* Effect.forEach(
        cards.filter(
          (card) => task.blockedBy.includes(card.id) && card.parentCardId === task.parentCardId,
        ),
        (card) =>
          Effect.forEach(card.threadIds, shellOf).pipe(
            Effect.map((shells) => ({ cardId: card.id, shell: newest(shells) })),
          ),
      );
      const source =
        newest(upstream.map((entry) => entry.shell)) ??
        newest(yield* Effect.forEach(sourceThreadIds(task, cards).requirement, shellOf));
      if (source === null) {
        leftToUser.set(task.id, threadsKey(task, cards));
        yield* Effect.logInfo("board auto advance has no thread to copy", { cardId: task.id });
        return;
      }
      const plan = taskWorkspacePlan(requirement, source);
      const projectId = task.projectId ?? source.projectId;
      // Take the task before launching, so an agent or the user cannot start it meanwhile. It is
      // checked again here: this pass works from a list that may be seconds old.
      if (!(yield* board.claimTask(task.id))) return;
      // A command of its own per launch: a task sent back to todo starts a new thread, not the old.
      const commandId = CommandId.make(
        `command:board-task:${task.id}:${DateTime.toEpochMillis(yield* DateTime.now)}`,
      );
      const launched = yield* Effect.gen(function* () {
        if (plan.workspaceStrategy.type === "worktree") {
          yield* launches.checkWorktreeBase({
            commandId,
            projectId,
            workspaceStrategy: plan.workspaceStrategy,
          });
        }
        const upstreamBranches = new Map(
          upstream.flatMap((entry) =>
            entry.shell?.worktreePath != null && entry.shell.branch !== null
              ? [[entry.cardId, entry.shell.branch] as const]
              : [],
          ),
        );
        const prompt = yield* board.taskPrompt(task.id, {
          upstreamBranches,
          startsFrom: plan.startsFrom,
          commitFirst: plan.workspaceStrategy.type === "worktree",
        });
        return yield* launches.launch({
          commandId,
          projectId,
          title: task.title,
          modelSelection: source.modelSelection,
          runtimeMode: source.runtimeMode,
          interactionMode: source.interactionMode,
          workspaceStrategy: plan.workspaceStrategy,
          initialMessage: { text: prompt, attachments: [] },
          createdBy: "system",
          creationSource: "server",
        });
      }).pipe(Effect.onError(() => board.releaseTask(task.id).pipe(Effect.ignore)));
      yield* board.startTask({ cardId: task.id, threadId: launched.threadId });
    });

    yield* forkParked(
      Stream.runForEach(board.subscribeList(), (result) =>
        Effect.forEach(
          autoAdvanceReady(result.cards).filter(
            (task) =>
              !inFlight.has(task.id) && leftToUser.get(task.id) !== threadsKey(task, result.cards),
          ),
          (task) =>
            Effect.sync(() => inFlight.add(task.id)).pipe(
              Effect.andThen(launchTask(task, result.cards)),
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) => {
                  leftToUser.set(task.id, threadsKey(task, result.cards));
                  return Effect.logWarning("board auto advance could not start a task", {
                    cardId: task.id,
                    cause,
                  });
                },
              ),
              Effect.ensuring(Effect.sync(() => inFlight.delete(task.id))),
            ),
          { discard: true },
        ),
      ).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("board auto advance stream failed", { cause }),
        ),
      ),
    );
  }),
);
