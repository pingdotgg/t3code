import type { ThreadId } from "@t3tools/contracts";

export type ProviderSessionLifecyclePhase =
  | "opening"
  | "active"
  | "idle_countdown"
  | "releasing"
  | "closed";

export type ProviderSessionLifecycleState =
  | { readonly phase: "opening" }
  | {
      readonly phase: "active";
      readonly busyTurnCount: number;
      readonly attachedThreadCount: number;
    }
  | {
      readonly phase: "idle_countdown";
      readonly generation: number;
      readonly pinnedSinceMs: number | null;
    }
  | { readonly phase: "releasing"; readonly reason: string }
  | { readonly phase: "closed" };

export interface ProviderSessionIdleView {
  readonly busyTurns: ReadonlySet<string>;
  readonly idleGeneration: number;
  readonly idleFiber: unknown | null;
  readonly pinnedSinceMs: number | null;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
}

const ALLOWED_PROVIDER_SESSION_TRANSITIONS: Readonly<
  Record<ProviderSessionLifecyclePhase, ReadonlySet<ProviderSessionLifecyclePhase>>
> = {
  opening: new Set(["active", "releasing", "closed"]),
  active: new Set(["idle_countdown", "releasing"]),
  idle_countdown: new Set(["active", "releasing"]),
  releasing: new Set(["closed"]),
  closed: new Set(),
};

export function canTransitionProviderSessionPhase(
  from: ProviderSessionLifecyclePhase,
  to: ProviderSessionLifecyclePhase,
): boolean {
  return ALLOWED_PROVIDER_SESSION_TRANSITIONS[from].has(to);
}

/** An idle release timer may close a session only if zero turns are busy and no newer activity bumped `idleGeneration`. */
export function canReleaseForIdleGeneration(
  entry: Pick<ProviderSessionIdleView, "busyTurns" | "idleGeneration">,
  expectedGeneration: number,
): boolean {
  return entry.busyTurns.size === 0 && entry.idleGeneration === expectedGeneration;
}

export function canStartIdleCountdown(entry: Pick<ProviderSessionIdleView, "busyTurns">): boolean {
  return entry.busyTurns.size === 0;
}

export function shouldRevokeMcpCredential(input: {
  readonly reserved: boolean;
  readonly heldByOtherSession: boolean;
}): boolean {
  return !input.reserved && !input.heldByOtherSession;
}
