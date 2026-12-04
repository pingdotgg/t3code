import {
  type DispatchPair,
  DispatchPairAttentionKind,
  type DispatchPairNote,
  DispatchPairRole,
  type DispatchPairSeat,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { DpPairStateEntry } from "./dpPairCli.ts";

const NOTES_PER_SEAT = 20;

const isAttentionKind = Schema.is(DispatchPairAttentionKind);
const isCostState = Schema.is(Schema.Literals(["final", "estimated", "incomplete"]));

const textOrNull = (value: string) => value || null;

/** The newest 20 notes of each seat, oldest first. */
export function latestNotesPerSeat(
  notes: ReadonlyArray<DispatchPairNote>,
): ReadonlyArray<DispatchPairNote> {
  const oldestFirst = notes.toSorted((left, right) =>
    left.at < right.at ? -1 : left.at > right.at ? 1 : 0,
  );
  const kept = new Set(
    DispatchPairRole.literals.flatMap((role) =>
      oldestFirst.filter((note) => note.to === role).slice(-NOTES_PER_SEAT),
    ),
  );
  return oldestFirst.filter((note) => kept.has(note));
}

function toSeat(entry: DpPairStateEntry, role: DispatchPairRole): DispatchPairSeat {
  const seat = entry.seats.find((candidate) => candidate.role === role);
  if (seat === undefined) {
    return {
      role,
      threadId: null,
      model: role === "driver" ? entry.start.driver_model : entry.start.supervisor_model,
      status: "launching",
      since: null,
      step: "",
      spendUsd: 0,
    };
  }
  return {
    role,
    threadId: seat.thread_id === "" ? null : ThreadId.make(seat.thread_id),
    model: seat.model,
    status: seat.status,
    since: textOrNull(seat.since),
    step: seat.step,
    spendUsd: seat.spend_usd,
  };
}

export function toDispatchPairView(
  entry: DpPairStateEntry,
  local: { readonly notes: ReadonlyArray<DispatchPairNote>; readonly notNow: boolean },
): DispatchPair {
  const { start, progress, spend, supervision, restart } = entry;
  return {
    initiative: entry.initiative,
    title: entry.title,
    environmentId: entry.environment_id === "" ? null : EnvironmentId.make(entry.environment_id),
    parentThreadId: entry.parent_thread_id === "" ? null : ThreadId.make(entry.parent_thread_id),
    dir: entry.dir,
    generation: entry.generation,
    lifecycle: entry.lifecycle,
    stateReason: entry.state_reason,
    startedAt: textOrNull(entry.started_at),
    closedAt: textOrNull(entry.closed_at),
    start: {
      ceilingUsd: start.ceiling_usd,
      driverModel: start.driver_model,
      supervisorModel: start.supervisor_model,
      permissionMode: start.permission_mode,
      dir: start.dir,
      statusPath: start.status,
      donePath: start.done,
      handoffPath: start.handoff,
    },
    progress: {
      wave: progress.wave,
      wavesTotal: progress.waves_total,
      partsMerged: progress.parts_merged,
      partsTotal: progress.parts_total,
      partsRunning: progress.parts_running,
    },
    spend: {
      totalUsd: spend.total_usd,
      ceilingUsd: spend.ceiling_usd,
      fraction: spend.fraction,
      nearCeiling: spend.near_ceiling,
      atCeiling: spend.at_ceiling,
      costState: isCostState(spend.cost_state) ? spend.cost_state : "incomplete",
      wavesUsd: spend.waves_usd,
      bySeat: { driver: spend.by_seat.driver, supervisor: spend.by_seat.supervisor },
    },
    supervision: {
      paused: supervision.paused,
      lastCheckinAt: textOrNull(supervision.last_checkin_at),
      lastWakeAt: textOrNull(supervision.last_wake_at),
      nextDigestAt: textOrNull(supervision.next_digest_at),
      wakePending: supervision.wake_pending,
    },
    restart: {
      seenAt: textOrNull(restart.seen_at),
      reconciledAt: textOrNull(restart.reconciled_at),
    },
    seats: DispatchPairRole.literals.map((role) => toSeat(entry, role)),
    attention: entry.attention.map((item) => ({
      kind: isAttentionKind(item.kind) ? item.kind : "other",
      part: item.part,
      detail: item.detail,
      since: textOrNull(item.since),
      waitingOnPerson: item.waiting_on_person,
    })),
    decisions: entry.decisions.map((decision) => ({
      id: decision.id,
      question: decision.question,
      options: decision.options,
      needsPerson: decision.needs_person,
      recommended: decision.recommended,
      raisedAt: textOrNull(decision.raised_at),
    })),
    notes: latestNotesPerSeat(local.notes),
    pendingIntents: entry.pending_intents,
    notNow: local.notNow && entry.lifecycle === "proposed",
    updatedAt: entry.updated_at,
  };
}

/** This environment's pairs, plus unassigned ones whose planner thread lives on this server. */
export function pairsForEnvironment(
  entries: ReadonlyArray<DpPairStateEntry>,
  environmentId: EnvironmentId,
  liveThreadIds: ReadonlySet<string>,
): ReadonlyArray<DpPairStateEntry> {
  return entries.filter((entry) =>
    entry.environment_id === ""
      ? liveThreadIds.has(entry.parent_thread_id)
      : entry.environment_id === environmentId,
  );
}
