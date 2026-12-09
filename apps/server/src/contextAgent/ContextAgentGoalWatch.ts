import {
  CommandId,
  type ContextAgentAttention,
  type ContextAgentAttentionReason,
  type ContextAgentBoardSnapshot,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ContextAgentDriver } from "@t3tools/provider-context-agent/server";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { ContextAgentBoard, contextAgentBoardTarget } from "./ContextAgentBoard.ts";

/**
 * Follows the boards of context-agent threads whose Goal is set, in the background: when a Goal
 * starts waiting for the user (a card's decision, a card or tool call to approve) or ends done or
 * failed, the thread comes back from settled, auto-settled included, and connected clients are
 * told. Auto-settling only tidies the list; the Goal keeps running and must reach the user.
 */
export class ContextAgentGoalWatch extends Context.Service<
  ContextAgentGoalWatch,
  {
    /** Each Goal that starts waiting for the user, from now on; nothing told before is replayed. */
    readonly attention: Stream.Stream<ContextAgentAttention>;
  }
>()("ca-desktop/contextAgent/ContextAgentGoalWatch") {}

/** The kinds of wait a board shows, each established once its part of the board was read. */
type WaitCategory = "decisions" | "cards" | "calls" | "goal";

/** What a board waits for the user on, by kind; a kind not read yet is left out. */
type BoardWaits = Partial<Record<WaitCategory, ReadonlySet<string>>>;

const CATEGORY_REASONS = {
  decisions: "decision",
  cards: "approval",
  calls: "approval",
  goal: "completed",
} satisfies Record<WaitCategory, ContextAgentAttentionReason>;

/** The most pressing first: what asks for an answer, then how the Goal ended. */
const REASON_ORDER: ReadonlyArray<ContextAgentAttentionReason> = [
  "decision",
  "approval",
  "failed",
  "completed",
];

/** The waits a board snapshot shows, keyed so that the same wait reads the same each time. */
export function boardWaits(snapshot: ContextAgentBoardSnapshot): BoardWaits {
  const board = snapshot.board;
  const ended =
    board?.goal?.status === "completed" || board?.goal?.status === "failed"
      ? [`goal:${snapshot.goalInstanceId ?? board.goal.statement}:${board.goal.status}`]
      : [];
  return {
    ...(snapshot.decisions === undefined
      ? {}
      : {
          decisions: new Set(
            snapshot.decisions.map((decision) => `decision:${decision.requestId}`),
          ),
        }),
    ...(board === undefined
      ? {}
      : {
          cards: new Set(
            (board?.cards ?? [])
              .filter((card) => card.approval !== null)
              .map((card) => `card:${card.id}`),
          ),
          goal: new Set(ended),
        }),
    ...(snapshot.approvals === undefined
      ? {}
      : { calls: new Set(snapshot.approvals.map((approval) => `call:${approval.id}`)) }),
  };
}

const reasonOf = (category: WaitCategory, key: string): ContextAgentAttentionReason =>
  category === "goal" && key.endsWith(":failed") ? "failed" : CATEGORY_REASONS[category];

/**
 * The waits that appeared since `seen`, and what is seen now. A kind seen for the first time is
 * taken as it stands, without telling: the user heard of those before this server followed the
 * board, or it was read late. A wait that went away and comes back is not told again.
 */
export function newWaits(
  seen: BoardWaits,
  now: BoardWaits,
): {
  readonly seen: BoardWaits;
  readonly fresh: ReadonlyArray<{
    readonly key: string;
    readonly reason: ContextAgentAttentionReason;
  }>;
} {
  const categories = Object.keys(now) as ReadonlyArray<WaitCategory>;
  const fresh = categories.flatMap((category) => {
    const before = seen[category];
    if (before === undefined) return [];
    return [...(now[category] ?? [])]
      .filter((key) => !before.has(key))
      .map((key) => ({ key, reason: reasonOf(category, key) }));
  });
  const next = Object.fromEntries(
    categories.map((category) => [
      category,
      new Set([...(seen[category] ?? []), ...(now[category] ?? [])]),
    ]),
  ) as BoardWaits;
  return { seen: { ...seen, ...next }, fresh };
}

/** One attention for the waits that appeared together, named by the most pressing of them. */
export function attentionFor(
  shell: Pick<OrchestrationV2ThreadShell, "id" | "title">,
  fresh: ReadonlyArray<{ readonly key: string; readonly reason: ContextAgentAttentionReason }>,
): ContextAgentAttention | null {
  const reason = REASON_ORDER.find((candidate) => fresh.some((wait) => wait.reason === candidate));
  if (reason === undefined) return null;
  return {
    threadId: shell.id,
    threadTitle: shell.title,
    reason,
    key: fresh
      .map((wait) => wait.key)
      .toSorted()
      .join(","),
  };
}

/**
 * Events after which a thread may start or stop being followed: a context-agent Goal set, or where
 * the thread is kept. Other providers' and Goal-less updates, most of them, read nothing.
 */
const changesFollowing = (event: OrchestrationV2DomainEvent) =>
  (event.type === "provider-thread.updated" &&
    event.payload.driver === ContextAgentDriver.driverKind &&
    event.payload.goal != null) ||
  event.type === "thread.archived" ||
  event.type === "thread.unarchived" ||
  event.type === "thread.deleted" ||
  event.type === "thread.unsettled";

/** How long after its event a settle's own time can be and still be the user's. */
const USER_SETTLE_SKEW_MS = 60_000;

/**
 * Whether a settle was the user's own. A settle the user asks for is stamped as it happens;
 * auto-settle stamps the time the thread went quiet or its pull request merged, which is earlier.
 * Settling by hand stops the Goal, so the Goal's end that follows is no news to the user.
 */
export function isUserSettle(event: OrchestrationV2DomainEvent): boolean {
  if (event.type !== "thread.settled" || event.payload.settledAt === null) return false;
  return (
    DateTime.toEpochMillis(event.occurredAt) - DateTime.toEpochMillis(event.payload.settledAt) <
    USER_SETTLE_SKEW_MS
  );
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const board = yield* ContextAgentBoard;
  const random = yield* SecureRandom.SecureRandom;
  const told = yield* PubSub.unbounded<ContextAgentAttention>();
  const following = yield* FiberMap.make<ThreadId>();
  const deciding = yield* Semaphore.make(1);
  /** Threads found not to run on context-agent, by their provider instance at the time. */
  const otherProvider = new Set<string>();
  /** Threads the user settled by hand, which are not followed until they come back. */
  const settledByUser = new Set<ThreadId>();

  const runsOnContextAgent = Effect.fn("ContextAgentGoalWatch.runsOnContextAgent")(function* (
    shell: OrchestrationV2ThreadShell,
  ) {
    const key = `${shell.id}:${shell.providerInstanceId}`;
    if (otherProvider.has(key)) return false;
    const records = yield* orchestrator.getThreadRecords(shell.id, ["providerThreads"]);
    const settings = yield* serverSettings.getSettings;
    const found = Option.isSome(
      contextAgentBoardTarget(records.providerThreads, settings.providerInstances),
    );
    if (!found) otherProvider.add(key);
    return found;
  });

  /** Brings the thread back from settled, then tells the clients; failures are only logged. */
  const announce = Effect.fn("ContextAgentGoalWatch.announce")(function* (
    threadId: ThreadId,
    fresh: ReadonlyArray<{ readonly key: string; readonly reason: ContextAgentAttentionReason }>,
  ) {
    const shell = yield* orchestrator.getThreadShell(threadId);
    if (shell === null || shell.archivedAt !== null) return;
    if (shell.settledOverride === "settled") {
      const uuid = yield* random.uuidV4();
      // The command Un-settle sends; "user" is its only reason, and the Goal waits on the user.
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`server:context-agent-goal-unsettle:${threadId}:${uuid}`),
        threadId,
        reason: "user",
      });
    }
    const attention = attentionFor(shell, fresh);
    if (attention !== null) yield* PubSub.publish(told, attention);
  });

  const follow = (threadId: ThreadId) =>
    board.subscribe(threadId).pipe(
      Stream.filter((snapshot) => snapshot !== null),
      Stream.runFoldEffect(
        (): BoardWaits => ({}),
        (seen, snapshot) => {
          const { seen: next, fresh } = newWaits(seen, boardWaits(snapshot));
          return fresh.length === 0
            ? Effect.succeed(next)
            : announce(threadId, fresh).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Context-agent Goal attention failed", { threadId, cause }),
                ),
                Effect.as(next),
              );
        },
      ),
    );

  /**
   * Follows a thread while it is kept: from when its Goal is set, and on after the Goal is
   * cleared, so that a Goal that failed, which takes the Goal line away, is still told.
   */
  const consider = (
    threadId: ThreadId,
    read: Effect.Effect<OrchestrationV2ThreadShell | null, Orchestrator.OrchestratorV2Error>,
  ) =>
    deciding
      .withPermit(
        Effect.gen(function* () {
          const shell = yield* read;
          if (shell === null || shell.archivedAt !== null || settledByUser.has(threadId)) {
            return yield* FiberMap.remove(following, threadId);
          }
          if (yield* FiberMap.has(following, threadId)) return;
          if (shell.goal == null || !(yield* runsOnContextAgent(shell))) return;
          yield* FiberMap.run(following, threadId, follow(threadId));
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Context-agent Goal follow failed", { threadId, cause }),
        ),
      );

  yield* forkParked(
    Effect.gen(function* () {
      const snapshot = yield* orchestrator.getShellSnapshot({ location: "active" });
      yield* Effect.forEach(
        snapshot.threads.filter((shell) => shell.goal != null),
        (shell) => consider(shell.id, Effect.succeed(shell)),
        { discard: true },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Context-agent Goal threads were not read", { cause }),
      ),
    ),
  );
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      if (isUserSettle(event)) settledByUser.add(event.threadId);
      else if (event.type === "thread.unsettled" || event.type === "thread.unarchived") {
        settledByUser.delete(event.threadId);
      }
      // A Goal's updates go on while it runs; one already followed needs no read.
      if (
        event.type === "provider-thread.updated" &&
        FiberMap.hasUnsafe(following, event.threadId)
      ) {
        return Effect.void;
      }
      return changesFollowing(event) || isUserSettle(event)
        ? consider(event.threadId, orchestrator.getThreadShell(event.threadId))
        : Effect.void;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Context-agent Goal event stream failed", { cause }),
      ),
    ),
  );

  return ContextAgentGoalWatch.of({ attention: Stream.fromPubSub(told) });
});

export const layer = Layer.effect(ContextAgentGoalWatch, make);
