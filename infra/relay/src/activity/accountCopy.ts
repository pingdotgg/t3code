import type { TargetRow } from "../agentActivity/deliveryDecisions.ts";

export interface LinkCopy {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
  /** The credentials that may publish for this link. */
  readonly credentials: ReadonlyArray<{ readonly id: string; readonly hash: string }>;
  /** When another account last lost this machine. That account knows which proofs were used. */
  readonly leftOtherAccountAt: string | null;
}

export interface DeviceCopy extends TargetRow {
  readonly device_id: string;
  readonly platform: "ios" | "android";
  readonly label: string;
  readonly ios_major_version: number | null;
  readonly android_api_level: number | null;
  readonly app_version: string | null;
  readonly bundle_id: string | null;
  readonly aps_environment: "sandbox" | "production" | null;
  readonly push_to_start_token: string | null;
  readonly registered_at: string;
  /** When Postgres or the object last had the card's token confirmed. */
  readonly card_registered_at: string | null;
}

export interface ThreadCopy {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly threadId: string;
  /** The published state as JSON; `null` for a removed thread, which is kept for its proofs. */
  readonly state: string;
  readonly updatedAt: string;
  readonly proofWindowStart: number;
  readonly proofJtis: ReadonlyArray<string>;
  readonly previousProofJtis: ReadonlyArray<string>;
}

/** What moves with an account when its sender changes. */
export interface ActivityState {
  readonly devices: ReadonlyArray<DeviceCopy>;
  readonly threads: ReadonlyArray<ThreadCopy>;
}

/** Everything Postgres decides about an account's activity, as of one generation. */
export interface AccountCopy {
  readonly generation: number;
  /**
   * `shadow` repeats what Postgres sends, `active` sends, and `returning` stops sending and hands
   * its state back. `deleted` keeps nothing but the generation.
   */
  readonly mode: "shadow" | "active" | "returning" | "deleted";
  readonly links: ReadonlyArray<LinkCopy>;
  /** Null while the object is the one that knows its devices and threads. */
  readonly state: ActivityState | null;
}

export interface AppliedCopy {
  /** The generation the object holds afterwards. */
  readonly generation: number;
}

/** At `provenAt`, every account outside `waiting` had all of its permission changes applied. */
export interface Watermark {
  readonly provenAt: number;
  readonly waiting: ReadonlyArray<string>;
}

/** Hosts sign with clocks up to a minute ahead. */
export const CLOCK_TOLERANCE_MS = 60_000;

// The limit is 30 seconds. Five of them allow for clock differences between Cloudflare machines.
const COPY_MAX_AGE_MS = 25_000;

export const isCopyFresh = (watermark: Watermark | null, userId: string, nowMs: number) =>
  watermark !== null &&
  nowMs - watermark.provenAt <= COPY_MAX_AGE_MS &&
  !watermark.waiting.includes(userId);

/**
 * An account's fixed place in rollouts, 0 to 99. A setting of N percent covers the places below N,
 * so raising it only adds accounts. Also stored in Postgres, so the function must not change.
 */
export function rolloutPlace(userId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < userId.length; index += 1) {
    hash = Math.imul(hash ^ userId.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0) % 100;
}
