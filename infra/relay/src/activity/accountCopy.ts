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
  readonly app_version: string | null;
  readonly bundle_id: string | null;
  readonly aps_environment: "sandbox" | "production" | null;
  readonly registered_at: string;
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

export interface ActivityState {
  readonly devices: ReadonlyArray<DeviceCopy>;
  readonly threads: ReadonlyArray<ThreadCopy>;
}

/** Everything Postgres knows about an account's activity, as of one generation. */
export interface AccountCopy {
  readonly generation: number;
  /** `shadow` repeats what Postgres sends. `deleted` keeps nothing but the generation. */
  readonly mode: "shadow" | "deleted";
  readonly links: ReadonlyArray<LinkCopy>;
  /** Null for a deleted account. */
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
