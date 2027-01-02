import type { AgentCheckpointStore, AgentRunStore } from "@cursor/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The goal Cursor keeps on a conversation's checkpoint. */
export interface CursorNativeGoal {
  readonly id: string;
  readonly objective: string;
  readonly status: "active" | "paused" | "complete";
}

/** A removed goal and the run that recorded its removal. */
export interface CursorClearedGoal {
  readonly goal: CursorNativeGoal;
  readonly runId: string;
}

/**
 * Receives the goal as a run starts and whenever it changes. With `continuing`, the SDK is about
 * to start the goal's next turn, and does so only if this answers true.
 */
export type CursorGoalHandler = (
  goal: CursorNativeGoal | null,
  continuing: boolean,
) => Effect.Effect<boolean>;

// agent.v1.GoalStatus. CLEARED (4) reads as no goal.
const STATUSES: Readonly<Record<number, CursorNativeGoal["status"]>> = {
  1: "active",
  2: "paused",
  3: "complete",
};

const GoalCheckpoint = Schema.Struct({
  goalState: Schema.Struct({
    conversationId: Schema.String,
    goalId: Schema.String,
    objective: Schema.String,
    status: Schema.Number,
  }),
});
const decodeGoalCheckpoint = Schema.decodeUnknownOption(GoalCheckpoint);

function readNativeGoal(agentId: string, checkpoint: unknown): CursorNativeGoal | null {
  const state = Option.getOrUndefined(decodeGoalCheckpoint(checkpoint))?.goalState;
  const status = state === undefined ? undefined : STATUSES[state.status];
  const objective = state?.objective.trim() ?? "";
  // The SDK continues only a goal that belongs to this conversation.
  if (state === undefined || status === undefined || objective === "") return null;
  return state.conversationId === agentId ? { id: state.goalId, objective, status } : null;
}

const sameGoal = (a: CursorNativeGoal | null, b: CursorNativeGoal | null) =>
  a?.id === b?.id && a?.status === b?.status && a?.objective === b?.objective;

/** The goal on the agent's latest checkpoint. */
export const readStoredGoal = async (store: AgentCheckpointStore, agentId: string) =>
  readNativeGoal(agentId, await store.loadLatest(agentId));

/**
 * Removes the goal from the agent's latest checkpoint. The change is recorded as a run of its
 * own, so rewinding to before that run restores the goal. Null when no goal was set.
 */
export async function clearStoredGoal(
  { store, checkpointStore }: { store: AgentRunStore; checkpointStore: AgentCheckpointStore },
  agentId: string,
): Promise<CursorClearedGoal | null> {
  const checkpoint = await checkpointStore.loadLatest(agentId);
  const goal = readNativeGoal(agentId, checkpoint);
  if (goal === null || typeof checkpoint !== "object" || checkpoint === null) return null;
  // Never started, so the SDK's resume still looks at the run before it.
  const { runId } = await store.createFollowUpRun(agentId, {});
  try {
    Reflect.set(checkpoint, "goalState", undefined);
    await store.patchCheckpoint(
      agentId,
      runId,
      await checkpointStore.saveCheckpoint(agentId, checkpoint),
    );
  } finally {
    await store.markRunTerminal(agentId, runId, { status: "FINISHED" });
  }
  return { goal, runId };
}

interface GoalHook {
  readonly save: (checkpoint: unknown) => void;
  /** `offer` hands out each continuation once; the SDK declines to repeat one. */
  readonly next: <Action>(
    offer: () => Action | undefined,
    signal: AbortSignal,
  ) => Promise<Action | undefined>;
}

// The SDK continues an active goal inside the same run and reports no goal events. The
// @cursor/sdk patch asks this hook, by conversation id, for each run's goal controls.
const GOAL_HOOK = Symbol.for("@cursor/sdk.goal");
const goalHooks = new Map<string, (checkpoint: unknown) => GoalHook>();

/** Controls the goal of the run the agent is starting. Call the result once that start settled. */
export function controlRunGoal(
  agentId: string,
  report: (goal: CursorNativeGoal | null, continuing: boolean) => Promise<boolean>,
) {
  const hooks = globalThis as Record<symbol, unknown>;
  hooks[GOAL_HOOK] ??= (agentId: string, checkpoint: unknown) =>
    goalHooks.get(agentId)?.(checkpoint);

  const open = (checkpoint: unknown): GoalHook => {
    let goal = readNativeGoal(agentId, checkpoint);
    void report(goal, false);
    return {
      save: (next) => {
        const saved = readNativeGoal(agentId, next);
        if (sameGoal(goal, saved)) return;
        goal = saved;
        void report(goal, false);
      },
      next: async (offer, signal) => {
        if (goal?.status !== "active") return undefined;
        // Stop and a steer both abort the wait; a steer then runs in place of the continuation.
        const aborted = new Promise<false>((resolve) => {
          if (signal.aborted) resolve(false);
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
        const proceed = await Promise.race([report(goal, true), aborted]);
        // Taken only now, so a continuation a steer preempted is still there after the steer.
        if (signal.aborted) return undefined;
        const action = offer();
        return proceed ? action : undefined;
      },
    };
  };
  goalHooks.set(agentId, open);
  return () => {
    if (goalHooks.get(agentId) === open) goalHooks.delete(agentId);
  };
}
