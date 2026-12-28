import {
  BOT_COMPUTER_SCREEN_CLOSE,
  BotComputerScreenHello,
  type BotCodingRun,
  type BotComputerAction,
  type BotComputerLeaseRef,
  type BotComputerRights,
  type BotComputerState,
  type BotComputerStatus,
} from "@t3tools/contracts/botComputers";
import * as Schema from "effect/Schema";

/** Steps a lifecycle change walks through, so the tab can say "step 2 of 3". */
const PROGRESS_STEPS = {
  making: { step: 1, of: 3 },
  waking: { step: 2, of: 3 },
  deleting: { step: 1, of: 2 },
} as const satisfies Partial<Record<BotComputerState, { step: number; of: number }>>;

export type BotComputerProgress = { readonly step: number; readonly of: number };

export function computerProgress(state: BotComputerState): BotComputerProgress | null {
  return state in PROGRESS_STEPS ? PROGRESS_STEPS[state as keyof typeof PROGRESS_STEPS] : null;
}

/** A computer mid-change is polled faster so its progress feels live. */
export function statusPollMs(state: BotComputerState | null): number {
  return state !== null && computerProgress(state) !== null ? 2_000 : 10_000;
}

export type BotComputerActionTag = Exclude<BotComputerAction["_tag"], "setAccess">;

/** The lifecycle buttons this viewer sees for a state; TruSphere refuses anything else anyway. */
export function availableComputerActions(
  state: BotComputerState,
  rights: BotComputerRights,
): ReadonlyArray<BotComputerActionTag> {
  const actions: BotComputerActionTag[] = [];
  if (rights.make) {
    if (state === "none") actions.push("make");
    if (state === "asleep" || state === "unreachable") actions.push("wake");
    if (state === "awake") actions.push("sleep");
    if (state === "awake" || state === "unreachable") actions.push("restart");
    if (state === "cleanup_failed") actions.push("retryCleanup");
  }
  if (rights.rebuildOrDelete && state !== "none" && state !== "deleting") {
    if (state !== "cleanup_failed") actions.push("rebuild");
    actions.push("delete");
  }
  return actions;
}

/** Sleep with a coding run going needs the user to say so, then goes with `force`. */
export function sleepNeedsConfirmation(status: Pick<BotComputerStatus, "activeCodingRunCount">) {
  return status.activeCodingRunCount > 0;
}

export type ControlHolder =
  | { readonly kind: "you"; readonly privateSetup: boolean }
  | { readonly kind: "bot" }
  | { readonly kind: "person"; readonly name: string; readonly privateSetup: boolean };

/** Who drives the computer now. A lease is yours only when its key matches the one you hold. */
export function controlHolder(
  lease: BotComputerStatus["lease"],
  held: BotComputerLeaseRef | null,
): ControlHolder {
  if (lease === null) return { kind: "bot" };
  if (held !== null && sameLease(lease, held)) {
    return { kind: "you", privateSetup: lease.privateSetupMode };
  }
  return { kind: "person", name: lease.holderName, privateSetup: lease.privateSetupMode };
}

export function sameLease(a: BotComputerLeaseRef, b: BotComputerLeaseRef): boolean {
  return a.leaseId === b.leaseId && a.generation === b.generation;
}

/**
 * What the status says about a lease we think we hold: kept, or gone (released elsewhere,
 * expired, or taken over at a newer generation). Input stops the moment it is gone.
 */
export function heldLeaseStillValid(
  lease: BotComputerStatus["lease"],
  held: BotComputerLeaseRef,
): boolean {
  return lease !== null && sameLease(lease, held);
}

export type ScreenCloseReason =
  | "interrupted"
  | "sessionExpired"
  | "permissionRevoked"
  | "computerDeleted"
  | "leaseEnded"
  | "wentToSleep"
  | "privateSetup"
  | "closed";

const CLOSE_REASONS: Record<number, ScreenCloseReason> = {
  [BOT_COMPUTER_SCREEN_CLOSE.streamInterrupted]: "interrupted",
  [BOT_COMPUTER_SCREEN_CLOSE.sessionExpired]: "sessionExpired",
  [BOT_COMPUTER_SCREEN_CLOSE.permissionRevoked]: "permissionRevoked",
  [BOT_COMPUTER_SCREEN_CLOSE.computerDeleted]: "computerDeleted",
  [BOT_COMPUTER_SCREEN_CLOSE.leaseEnded]: "leaseEnded",
  [BOT_COMPUTER_SCREEN_CLOSE.wentToSleep]: "wentToSleep",
  [BOT_COMPUTER_SCREEN_CLOSE.privateSetup]: "privateSetup",
};

export type ScreenCloseOutcome = {
  readonly reason: ScreenCloseReason;
  /**
   * `backoff`: reopen the same stream after `delayMs`. `recheckThenView`: drop any lease, reload
   * status (and so watch rights), then reopen read-only if still allowed. `stop`: show why.
   */
  readonly next: "backoff" | "recheckThenView" | "stop";
  readonly delayMs: number;
};

const MAX_BACKOFF_ATTEMPTS = 5;

function screenBackoffMs(attempt: number): number {
  return Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt));
}

export function screenCloseOutcome(code: number, attempt: number): ScreenCloseOutcome {
  const reason = CLOSE_REASONS[code] ?? "closed";
  switch (reason) {
    case "interrupted":
      return attempt < MAX_BACKOFF_ATTEMPTS
        ? { reason, next: "backoff", delayMs: screenBackoffMs(attempt) }
        : { reason, next: "stop", delayMs: 0 };
    case "leaseEnded":
      return { reason, next: "recheckThenView", delayMs: 0 };
    default:
      return { reason, next: "stop", delayMs: 0 };
  }
}

const decodeHello = Schema.decodeUnknownOption(Schema.fromJsonString(BotComputerScreenHello));

/** TruSphere's first text frame; anything else means the proxy does not speak this contract. */
export function parseScreenHello(data: unknown): BotComputerScreenHello | null {
  if (typeof data !== "string") return null;
  const decoded = decodeHello(data);
  return decoded._tag === "Some" ? decoded.value : null;
}

export function screenUrl(
  truSphereUrl: string,
  trusphereBotId: string,
  lease: BotComputerLeaseRef | null,
): string {
  const url = new URL(
    `/api/v1/bots/${encodeURIComponent(trusphereBotId)}/computer/screen`,
    truSphereUrl,
  );
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  if (lease === null) {
    url.searchParams.set("mode", "view");
  } else {
    url.searchParams.set("mode", "control");
    url.searchParams.set("leaseId", lease.leaseId);
    url.searchParams.set("generation", String(lease.generation));
  }
  return url.toString();
}

export type CodingRunTone = "info" | "success" | "error" | "warning";

export function codingRunActive(phase: BotCodingRun["phase"]): boolean {
  return (
    phase !== "succeeded" && phase !== "failed" && phase !== "cancelled" && phase !== "timed_out"
  );
}

export function codingRunTone(phase: BotCodingRun["phase"]): CodingRunTone {
  if (phase === "succeeded") return "success";
  if (phase === "failed" || phase === "timed_out") return "error";
  if (phase === "cancelled") return "warning";
  return "info";
}

/** The run's pull request is linked only when it is an https URL, never `javascript:` and kin. */
export function safePrUrl(prUrl: string | null): string | null {
  if (prUrl === null) return null;
  try {
    const url = new URL(prUrl);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}
