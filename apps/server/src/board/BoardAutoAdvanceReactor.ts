import {
  type BoardCard,
  CommandId,
  MessageId,
  type OrchestrationV2ThreadShell,
  blockerHolds,
  blockersOf,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as BoardService from "./BoardService.ts";

/** The requirement a sub-requirement is part of, while it is live. */
function wholeOf(
  requirement: BoardCard,
  byId: ReadonlyMap<string, BoardCard>,
): BoardCard | undefined {
  const whole = requirement.partOfCardId === null ? undefined : byId.get(requirement.partOfCardId);
  return whole === undefined || whole.archivedAt !== null ? undefined : whole;
}

/** A sub-requirement follows the requirement it is part of: its switch, and its checkout setting. */
function settingsOf(requirement: BoardCard, byId: ReadonlyMap<string, BoardCard>) {
  const whole = wholeOf(requirement, byId);
  return {
    autoAdvance: requirement.autoAdvance || whole?.autoAdvance === true,
    taskWorkspace: whole?.taskWorkspace ?? requirement.taskWorkspace,
  };
}

/**
 * Whose turn a requirement's work waits for: its own thread works one task at a time, and a
 * sub-requirement sharing its requirement's checkout waits for that requirement's work too.
 */
function laneOf(requirement: BoardCard, byId: ReadonlyMap<string, BoardCard>): string {
  const whole = wholeOf(requirement, byId);
  return whole !== undefined && whole.taskWorkspace === "shared" ? whole.id : requirement.id;
}

/**
 * The agent tasks auto-advancing requirements start now: not started, no thread yet, everything
 * they and their requirement wait on done, and the first such in plan order for each
 * requirement's thread that is free. Tasks for the user are left for the user.
 */
export function autoAdvanceReady(cards: ReadonlyArray<BoardCard>): Array<BoardCard> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const requirementOf = (task: BoardCard) =>
    task.parentCardId === null ? undefined : byId.get(task.parentCardId);
  const busy = new Set(
    cards.flatMap((card) => {
      const requirement = requirementOf(card);
      return requirement !== undefined &&
        card.archivedAt === null &&
        card.executor === "agent" &&
        card.column === "doing"
        ? [laneOf(requirement, byId)]
        : [];
    }),
  );
  const picked = new Set<string>();
  return readyTasks(cards, byId).filter((task) => {
    const requirement = requirementOf(task);
    if (requirement === undefined) return false;
    const lane = laneOf(requirement, byId);
    if (busy.has(lane) || picked.has(lane)) return false;
    picked.add(lane);
    return true;
  });
}

/** Agent tasks of auto-advancing requirements in doing with no live thread on them. */
export function stalledTasks(cards: ReadonlyArray<BoardCard>): Array<BoardCard> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  return cards.filter((card) => {
    const requirement = card.parentCardId === null ? undefined : byId.get(card.parentCardId);
    return (
      requirement !== undefined &&
      settingsOf(requirement, byId).autoAdvance &&
      card.archivedAt === null &&
      !card.draft &&
      card.executor === "agent" &&
      card.column === "doing" &&
      card.threadIds.length === 0
    );
  });
}

function readyTasks(
  cards: ReadonlyArray<BoardCard>,
  byId: ReadonlyMap<string, BoardCard>,
): Array<BoardCard> {
  return (
    cards
      .filter((card) => {
        if (card.parentCardId === null || card.archivedAt !== null || card.draft) return false;
        if (card.executor !== "agent" || card.column !== "todo" || card.threadIds.length > 0) {
          return false;
        }
        const requirement = byId.get(card.parentCardId);
        if (
          requirement === undefined ||
          !settingsOf(requirement, byId).autoAdvance ||
          requirement.archivedAt !== null ||
          requirement.draft ||
          requirement.column === "done"
        ) {
          return false;
        }
        return blockersOf(card, byId).every((id) => !blockerHolds(byId.get(id), cards));
      })
      // The board lists newest first; turned around, tasks planned together keep their plan order.
      .toReversed()
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
  );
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

/**
 * Starts an auto-advancing requirement's agent tasks as they become ready: in the requirement's
 * own thread, queued after whatever it is doing; or, while it has none, in a new thread that
 * becomes its own.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threadManagement = yield* ThreadManagement.ThreadManagementService;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const inFlight = new Set<string>();
    // A task that could not start waits for the user, until its requirement's threads change.
    const leftToUser = new Map<string, string>();
    // A set-aside task tries again once a thread it could copy turns up, its sub-requirement's
    // requirement's own included.
    const threadsKey = (task: BoardCard, cards: ReadonlyArray<BoardCard>) => {
      const requirement = cards.find((card) => card.id === task.parentCardId);
      const whole = cards.find((card) => card.id === requirement?.partOfCardId);
      return [...sourceThreadIds(task, cards).requirement, whole?.homeThreadId ?? ""]
        .toSorted()
        .join("|");
    };

    const shellOf = (threadId: string) =>
      threads
        .getThreadShell(threadId as OrchestrationV2ThreadShell["id"])
        .pipe(Effect.orElseSucceed(() => null));

    const launchTask = Effect.fn("BoardAutoAdvance.launchTask")(function* (
      task: BoardCard,
      cards: ReadonlyArray<BoardCard>,
    ) {
      const byId = new Map(cards.map((card) => [card.id, card]));
      const requirement = cards.find((card) => card.id === task.parentCardId);
      if (requirement === undefined) return;
      // What another requirement it waits on (a sub-requirement) built sits on that one's branch.
      const handedBack = new Map<string, string>();
      for (const id of blockersOf(task, byId)) {
        const blocker = byId.get(id);
        if (blocker === undefined || blocker.parentCardId !== null || blocker.homeThreadId === null)
          continue;
        const shell = yield* shellOf(blocker.homeThreadId);
        if (shell?.worktreePath != null && shell.branch !== null) handedBack.set(id, shell.branch);
      }
      const home =
        requirement.homeThreadId === null ? null : yield* shellOf(requirement.homeThreadId);
      if (home !== null && home.deletedAt === null) {
        // Its own thread does it next, after whatever that thread is doing now.
        if (!(yield* board.claimTask(task.id))) return;
        const at = DateTime.toEpochMillis(yield* DateTime.now);
        yield* Effect.gen(function* () {
          const prompt = yield* board.taskPrompt(task.id, { upstreamBranches: handedBack });
          yield* threadManagement.sendToThread({
            projectId: home.projectId,
            commandId: CommandId.make(`command:board-task:${task.id}:${at}`),
            threadId: home.id,
            messageId: MessageId.make(`message:board-task:${task.id}:${at}`),
            text: `The board's next task for this thread:\n\n${prompt}`,
            attachments: [],
            mode: "queue",
            createdBy: "system",
            creationSource: "server",
          });
          yield* board.startTask({ cardId: task.id, threadId: home.id });
        }).pipe(Effect.onError(() => board.releaseTask(task.id).pipe(Effect.ignore)));
        return;
      }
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
      // A sub-requirement's first thread copies the thread of the requirement it is part of.
      const whole = wholeOf(requirement, byId);
      const source =
        newest(upstream.map((entry) => entry.shell)) ??
        newest(yield* Effect.forEach(sourceThreadIds(task, cards).requirement, shellOf)) ??
        (whole?.homeThreadId == null ? null : newest([yield* shellOf(whole.homeThreadId)]));
      if (source === null) {
        leftToUser.set(task.id, threadsKey(task, cards));
        yield* Effect.logInfo("board auto advance has no thread to copy", { cardId: task.id });
        return;
      }
      const plan = taskWorkspacePlan(settingsOf(requirement, byId), source);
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
        const upstreamBranches = new Map([
          ...handedBack,
          ...upstream.flatMap((entry) =>
            entry.shell?.worktreePath != null && entry.shell.branch !== null
              ? [[entry.cardId as string, entry.shell.branch] as const]
              : [],
          ),
        ]);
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
          // A task whose thread was deleted mid-way holds its requirement's turn with nothing
          // working on it: it goes back to waiting, to start again in a live thread.
          stalledTasks(result.cards).filter((task) => !inFlight.has(task.id)),
          (task) => board.releaseTask(task.id).pipe(Effect.ignore),
          { discard: true },
        ).pipe(
          Effect.andThen(() =>
            Effect.forEach(
              autoAdvanceReady(result.cards).filter(
                (task) =>
                  !inFlight.has(task.id) &&
                  leftToUser.get(task.id) !== threadsKey(task, result.cards),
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
          ),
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
