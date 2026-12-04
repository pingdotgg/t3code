import type {
  DispatchPair,
  DispatchPairAttention,
  DispatchPairAttentionKind,
  DispatchPairDecision,
  DispatchPairNote,
  DispatchPairRole,
  DispatchPairSeat,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";

export type PairSeatStatusKind =
  | "starting"
  | "working"
  | "idle"
  | "decision"
  | "paused"
  | "late"
  | "stuck"
  | "failed"
  | "stopped"
  | "done";

export interface PairSeatThreadState {
  readonly running: boolean;
  readonly runStartedAt: string | null;
  readonly errored: boolean;
  readonly errorMessage: string | null;
}

export interface PairSeatView {
  readonly role: DispatchPairRole;
  readonly threadId: ThreadId | null;
  readonly status: PairSeatStatusKind;
  readonly since: string | null;
  readonly step: string;
  readonly spendUsd: number;
  readonly model: string;
}

export type PairSeatThreads = {
  readonly driver: PairSeatThreadState | null;
  readonly supervisor: PairSeatThreadState | null;
};

const CLOSED_LIFECYCLES: ReadonlySet<DispatchPair["lifecycle"]> = new Set([
  "stopped",
  "settled",
  "declined",
]);

/** A closed pair is history: it waits on no one and shows no live status. */
export function pairIsClosed(pair: DispatchPair): boolean {
  return CLOSED_LIFECYCLES.has(pair.lifecycle);
}

function attentionOfKind(
  pair: DispatchPair,
  kind: DispatchPairAttentionKind,
): DispatchPairAttention | null {
  return pair.attention.find((item) => item.kind === kind) ?? null;
}

function openDecisionForPerson(pair: DispatchPair): DispatchPairDecision | null {
  return pair.decisions.find((decision) => decision.needsPerson) ?? null;
}

function seatFailed(seat: DispatchPairSeat | null, thread: PairSeatThreadState | null): boolean {
  if (seat === null) return false;
  return seat.status === "failed" || (seat.status === "active" && thread?.errored === true);
}

function seatView(
  pair: DispatchPair,
  role: DispatchPairRole,
  thread: PairSeatThreadState | null,
): PairSeatView {
  const seat = pair.seats.find((candidate) => candidate.role === role) ?? null;
  const model = role === "driver" ? pair.start.driverModel : pair.start.supervisorModel;
  if (seat === null) {
    return {
      role,
      threadId: null,
      status: "starting",
      since: null,
      step: "",
      spendUsd: 0,
      model,
    };
  }
  const view = (status: PairSeatStatusKind, since: string | null = seat.since): PairSeatView => ({
    role,
    threadId: seat.threadId,
    status,
    since,
    step: seat.step,
    spendUsd: seat.spendUsd,
    model: seat.model === "" ? model : seat.model,
  });
  switch (seat.status) {
    case "launching":
      return view("starting");
    case "paused":
      return view("paused");
    case "stuck":
      return view("stuck");
    case "late":
      return view("late");
    case "failed":
      return view("failed");
    case "stopped":
      return view("stopped");
    case "settled":
      return view("done");
    case "active": {
      if (thread?.errored === true) return view("failed");
      if (thread?.running === true) return view("working", thread.runStartedAt ?? seat.since);
      const decision = role === "supervisor" ? openDecisionForPerson(pair) : null;
      if (decision !== null) return view("decision", decision.raisedAt ?? seat.since);
      return view("idle");
    }
  }
}

export function pairSeatViews(
  pair: DispatchPair,
  threads: PairSeatThreads,
): readonly [PairSeatView, PairSeatView] {
  return [
    seatView(pair, "driver", threads.driver),
    seatView(pair, "supervisor", threads.supervisor),
  ];
}

export type PairSpendTone = "calm" | "near" | "reached";

export function pairSpendTone(pair: DispatchPair): PairSpendTone {
  if (pair.spend.atCeiling) return "reached";
  if (pair.spend.nearCeiling) return "near";
  return "calm";
}

export type PairNow =
  | {
      readonly kind: "at-ceiling" | "near-ceiling";
      readonly since: string | null;
      readonly fractionPercent: number;
    }
  | { readonly kind: "driver-failed"; readonly errorMessage: string | null }
  | {
      readonly kind: "gate-failing" | "missed-checkin" | "degraded" | "needs-person";
      readonly part: string;
      readonly detail: string;
      readonly since: string | null;
    }
  | { readonly kind: "restarting" | "continued"; readonly since: string | null }
  | { readonly kind: "decision"; readonly decision: DispatchPairDecision }
  | { readonly kind: "supervision-paused" }
  | { readonly kind: "stopped"; readonly at: string | null };

export function pairNow(pair: DispatchPair, driver: PairSeatThreadState | null): PairNow | null {
  if (pair.lifecycle === "proposed") return null;
  // The spend, restart and attention a closed pair still carries are history.
  if (pairIsClosed(pair)) {
    return pair.lifecycle === "stopped" ? { kind: "stopped", at: pair.closedAt } : null;
  }

  const fractionPercent = Math.floor(pair.spend.fraction * 100);
  const atCeiling = attentionOfKind(pair, "at-ceiling");
  if (atCeiling !== null || pair.spend.atCeiling) {
    return { kind: "at-ceiling", since: atCeiling?.since ?? null, fractionPercent };
  }

  const driverSeat = pair.seats.find((seat) => seat.role === "driver") ?? null;
  if (seatFailed(driverSeat, driver)) {
    return { kind: "driver-failed", errorMessage: driver?.errorMessage ?? null };
  }

  const decision = openDecisionForPerson(pair);
  if (decision !== null) return { kind: "decision", decision };

  for (const kind of ["gate-failing", "missed-checkin"] as const) {
    const item = attentionOfKind(pair, kind);
    if (item !== null) {
      return { kind, part: item.part, detail: item.detail, since: item.since };
    }
  }

  const nearCeiling = attentionOfKind(pair, "near-ceiling");
  if (nearCeiling !== null || pair.spend.nearCeiling) {
    return { kind: "near-ceiling", since: nearCeiling?.since ?? null, fractionPercent };
  }

  const restarted = attentionOfKind(pair, "server-restarted");
  if (restarted !== null && pair.lifecycle === "reconciling") {
    return { kind: "restarting", since: restarted.since };
  }
  if (restarted === null && pair.lifecycle === "running" && pair.restart.reconciledAt !== null) {
    return { kind: "continued", since: pair.restart.reconciledAt };
  }

  const degraded = attentionOfKind(pair, "degraded");
  if (degraded !== null || pair.lifecycle === "degraded") {
    return {
      kind: "degraded",
      part: degraded?.part ?? "",
      detail: pair.stateReason,
      since: degraded?.since ?? null,
    };
  }

  const needsPerson = attentionOfKind(pair, "needs-person");
  if (needsPerson !== null) {
    return {
      kind: "needs-person",
      part: needsPerson.part,
      detail: needsPerson.detail,
      since: needsPerson.since,
    };
  }

  if (pair.supervision.paused) return { kind: "supervision-paused" };
  return null;
}

export type PairAction =
  | "pause-supervision"
  | "resume-supervision"
  | "check-in"
  | "stop"
  | "settle";

export interface PairActionItem {
  readonly id: PairAction;
  readonly disabledReason: "after-it-stops" | "supervision-paused" | null;
}

export function pairActions(pair: DispatchPair): ReadonlyArray<PairActionItem> {
  switch (pair.lifecycle) {
    case "proposed":
    case "settled":
    case "declined":
      return [];
    case "stopped":
      return [{ id: "settle", disabledReason: null }];
    default: {
      const paused = pair.supervision.paused;
      return [
        { id: paused ? "resume-supervision" : "pause-supervision", disabledReason: null },
        { id: "check-in", disabledReason: paused ? "supervision-paused" : null },
        { id: "stop", disabledReason: null },
        { id: "settle", disabledReason: "after-it-stops" },
      ];
    }
  }
}

export function pairIsRunning(pair: DispatchPair): boolean {
  switch (pair.lifecycle) {
    case "starting":
    case "running":
    case "reconciling":
    case "degraded":
    case "paused":
      return true;
    default:
      return false;
  }
}

export function pairShowsLoadFooter(pair: DispatchPair): boolean {
  switch (pair.lifecycle) {
    case "starting":
    case "running":
    case "reconciling":
    case "degraded":
      return !pair.spend.atCeiling;
    default:
      return false;
  }
}

export function pairElapsedMs(pair: DispatchPair, nowMs: number): number | null {
  if (pair.startedAt === null) return null;
  const startMs = Date.parse(pair.startedAt);
  if (Number.isNaN(startMs)) return null;
  const closedMs =
    CLOSED_LIFECYCLES.has(pair.lifecycle) && pair.closedAt !== null
      ? Date.parse(pair.closedAt)
      : Number.NaN;
  const endMs = Number.isNaN(closedMs) ? nowMs : closedMs;
  return Math.max(0, endMs - startMs);
}

export function nextSeatThreadId(
  pair: DispatchPair,
  currentThreadId: ThreadId,
  direction: 1 | -1,
): ThreadId | null {
  const order = [
    pair.parentThreadId,
    pair.seats.find((seat) => seat.role === "driver")?.threadId ?? null,
    pair.seats.find((seat) => seat.role === "supervisor")?.threadId ?? null,
  ].filter((threadId): threadId is ThreadId => threadId !== null);
  const index = order.indexOf(currentThreadId);
  if (index === -1) return null;
  const next = order[(index + direction + order.length) % order.length] ?? null;
  return next === currentThreadId ? null : next;
}

export type PairNoteReadState = "sending" | "queued" | "steering" | "read" | "not-delivered";

export function pairNoteForMessage(
  pair: DispatchPair,
  messageId: MessageId,
): DispatchPairNote | null {
  return pair.notes.find((note) => note.messageId === messageId) ?? null;
}

export function pairNoteReadState(note: DispatchPairNote): PairNoteReadState | null {
  switch (note.stage) {
    case "sending":
      return "sending";
    case "queued":
      return "queued";
    case "steering":
      return "steering";
    case "accepted":
      return "read";
    case "failed":
      return "not-delivered";
    case "void":
      return null;
  }
}
