// Grok Build resumes a paused goal on the next message, whatever it says. So T3 decides whether
// a run pursues the goal: the SDK continues one only when T3 allows it, and the goal T3 stores
// on the provider thread records that choice between runs.

import {
  type OrchestrationV2GoalCommand,
  OrchestrationV2ProviderGoal,
  type OrchestrationV2ProviderTurn,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Schema from "effect/Schema";

import type { CursorNativeGoal } from "./nativeGoal.ts";

type Goal = OrchestrationV2ProviderGoal | null;

const goalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));

export function parseCursorGoalCommand(
  input: Pick<ProviderAdapterTurnInput, "message" | "resume" | "restartContinuationOfRunId">,
): OrchestrationV2GoalCommand | null {
  if (input.resume === true || input.restartContinuationOfRunId !== undefined) return null;
  return parseGoalCommand(input.message, "cursor");
}

/**
 * The Cursor run that left the conversation as it was after `turn`. Most `/goal` control turns
 * have no run of their own, so theirs is the run before them.
 */
export const nativeRunAt = (
  turn: OrchestrationV2ProviderTurn,
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
) =>
  turn.nativeTurnRef?.nativeId ??
  turns
    .filter((other) => other.ordinal < turn.ordinal && other.nativeTurnRef?.nativeId != null)
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .at(-1)?.nativeTurnRef?.nativeId;

const COMPLETE_HINT =
  'Call UpdateGoal with status "complete" only when the objective is fully done.';

export const startGoalPrompt = (objective: string) =>
  `Start a goal with this objective:\n\n${objective}\n\nCall the CreateGoal tool once with this objective, then start working on it. ${COMPLETE_HINT}`;

const resumeGoalPrompt = (objective: string) =>
  `Resume this thread's goal and continue working toward it now. The goal already exists, so do not call CreateGoal. ${COMPLETE_HINT}\n\nGoal: ${objective}`;

const isOpen = (goal: CursorNativeGoal | null): goal is CursorNativeGoal =>
  goal !== null && goal.status !== "complete";

const waitsForWake = (goal: Goal) => goal?.status === "paused" && goal.resumeOnWake === true;

/** Whether an ordinary turn picks up the goal an earlier run left unfinished. */
export function continuesGoal(
  input: Pick<ProviderAdapterTurnInput, "restartContinuationOfRunId">,
  goal: Goal,
  restarted: boolean,
) {
  return (
    waitsForWake(goal) ||
    restarted ||
    // Only a run that a server restart cut off leaves its goal active.
    (input.restartContinuationOfRunId !== undefined && goal?.status === "active")
  );
}

function projectGoal(
  native: CursorNativeGoal | null,
  previous: Goal,
  status: "active" | "paused" | "waiting",
  createdAt?: string,
): Goal {
  if (native === null) return null;
  const since =
    createdAt ?? (previous?.objective === native.objective ? previous.startedAt : undefined);
  return {
    objective: native.objective,
    status: native.status === "complete" ? "complete" : status === "active" ? "active" : "paused",
    ...(since === undefined ? {} : { startedAt: since }),
    ...(isOpen(native) && status === "waiting" ? { resumeOnWake: true as const } : {}),
  };
}

/** The goal of an idle conversation. An unfinished one waits for the user. */
export const idleGoal = (native: CursorNativeGoal | null, previous: Goal): Goal =>
  projectGoal(native, previous, "paused");

const describeGoal = (goal: Goal) =>
  goal === null ? "No goal is set." : `Goal ${goal.status}: ${goal.objective}`;

/**
 * Applies a `/goal` control to an idle conversation. `pursue` starts a run with `prompt`.
 * `settle` ends the turn without one; a reply is given only when the goal row shows no change.
 */
export function applyGoalControl(
  command: Exclude<OrchestrationV2GoalCommand["type"], "set">,
  native: CursorNativeGoal | null,
  previous: Goal,
):
  | { readonly type: "pursue"; readonly prompt: string }
  | { readonly type: "settle"; readonly goal: Goal; readonly reply: string | null } {
  const waiting = waitsForWake(previous) && previous?.objective === native?.objective;
  const goal = projectGoal(native, previous, waiting ? "waiting" : "paused");
  const described = { type: "settle", goal, reply: describeGoal(goal) } as const;
  if (goal === null || command === "show") return described;
  if (command === "clear") return { type: "settle", goal: null, reply: null };
  if (!isOpen(native)) return described;
  return command === "pause"
    ? { type: "settle", goal: idleGoal(native, previous), reply: null }
    : { type: "pursue", prompt: resumeGoalPrompt(goal.objective) };
}

/** Follows one run's goal and decides whether the run keeps pursuing it. */
export class CursorRunGoal {
  private readonly before: Goal;
  private readonly startedAt: string;
  /** Undefined until the SDK reports the goal the run started with. */
  private native: CursorNativeGoal | null | undefined;
  private initialId: string | undefined;
  private held = false;
  pursuing: boolean;
  shown: Goal;
  /** An awaited background shell ended, and its wake is queued behind this run. */
  wakeQueued = false;

  constructor(goal: Goal, pursue: boolean, startedAt: string) {
    this.before = this.shown = goal;
    this.pursuing = pursue;
    this.startedAt = startedAt;
  }

  /** Records the goal the SDK reports; true when the goal T3 shows changed. */
  observe(native: CursorNativeGoal | null) {
    if (this.native === undefined) {
      this.initialId = native?.id;
    } else if (isOpen(native) && native.id !== this.initialId) {
      this.pursuing = true;
    }
    this.native = native;
    if (!isOpen(native)) this.pursuing = false;
    const next = projectGoal(
      native,
      this.shown,
      this.pursuing ? "active" : "paused",
      native?.id === this.initialId ? undefined : this.startedAt,
    );
    const changed = !goalsEqual(this.shown, next);
    this.shown = next;
    return changed;
  }

  /** Answers whether to start the goal's next turn. Work that will wake the thread goes first. */
  continues(wakePending: boolean) {
    this.held = this.pursuing && (wakePending || this.wakeQueued);
    return this.pursuing && !this.held;
  }

  /** The goal once the run ended. Only a goal still owed a wake continues by itself. */
  settle(outcome: "completed" | "stopped" | "undelivered"): Goal {
    if (this.native === undefined) return this.shown;
    const waiting =
      (outcome === "completed" && this.held) ||
      (outcome === "undelivered" && this.pursuing && waitsForWake(this.before));
    return projectGoal(this.native, this.shown, waiting ? "waiting" : "paused");
  }
}
