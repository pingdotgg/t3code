import type {
  EnvironmentId,
  ManualStep,
  ProviderInstanceId,
  ProviderUsageHold,
} from "@t3tools/contracts";

import {
  byDetectedUrgency,
  detectedManualStepKey,
  manualStepClassName,
  type DetectedManualStepEntry,
  type ManualStepsView,
  type MemoryStarvationEntry,
} from "./manualSteps.ts";

/**
 * Every kind that may join the Needs you box's System group. A state that only degrades work
 * (a sign-in about to expire, a failing pull request check, a failed scheduled run) is not here:
 * it would bring back the noise AB#7516 removed from the rail.
 */
export const OPERATOR_BLOCKER_KINDS = [
  "provider-sign-in",
  "mcp-sign-in",
  "memory-starved",
  "usage-hold",
  "manual-step",
] as const;
export type OperatorBlockerKind = (typeof OPERATOR_BLOCKER_KINDS)[number];

/** Rows the box shows before "and N more". */
export const MAX_VISIBLE_OPERATOR_BLOCKERS = 3;

/** An account CodeShip skips after a usage refusal, with the name the user knows it by. */
export interface OperatorUsageHold {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly instanceId: ProviderInstanceId;
  readonly accountName: string;
  readonly hold: ProviderUsageHold;
}

export type OperatorBlocker =
  | {
      readonly kind: "provider-sign-in" | "mcp-sign-in";
      readonly key: string;
      readonly entry: DetectedManualStepEntry;
    }
  | {
      /** Memory has refused every scheduled run on the machine for an hour. */
      readonly kind: "memory-starved";
      readonly key: string;
      readonly starvation: MemoryStarvationEntry;
    }
  | {
      readonly kind: "usage-hold";
      readonly key: string;
      readonly hold: OperatorUsageHold;
    }
  | {
      readonly kind: "manual-step";
      readonly key: string;
      /** A class of steps that share a root cause counts once, as on the Manual steps page. */
      readonly steps: ReadonlyArray<ManualStep>;
      readonly label: string;
      readonly moneyDecision: boolean;
    };

/** Threads waiting on the user, already in the Needs you order (AB#7844). */
export type NeedsYouEntry<Thread> =
  | { readonly type: "thread"; readonly thread: Thread }
  | { readonly type: "blocker"; readonly blocker: OperatorBlocker };

type SignInBlocker = Extract<OperatorBlocker, { kind: "provider-sign-in" | "mcp-sign-in" }>;
type UsageHoldBlocker = Extract<OperatorBlocker, { kind: "usage-hold" }>;

/** One action that resolves every member together; a member is one the user may act on. */
type OperatorBatch =
  | {
      readonly kind: "provider-sign-in" | "mcp-sign-in";
      readonly members: ReadonlyArray<SignInBlocker>;
    }
  | { readonly kind: "usage-hold"; readonly members: ReadonlyArray<UsageHoldBlocker> };

export interface OperatorBlockerSelection<Thread> {
  /** Threads first, whatever blocks: an approval waits on the user's answer, a blocker on a fix. */
  readonly entries: ReadonlyArray<NeedsYouEntry<Thread>>;
  readonly blockers: ReadonlyArray<OperatorBlocker>;
  readonly visible: ReadonlyArray<OperatorBlocker>;
  readonly hidden: number;
  /**
   * Kinds with two or more blockers that one action can resolve together. An API-credit check can
   * issue a billable request, so it is never part of a batch; a hold the user may not retry is not
   * either, so a batch never offers what its members' own buttons would refuse.
   */
  readonly batches: ReadonlyArray<OperatorBatch>;
}

type ManualStepBlocker = Extract<OperatorBlocker, { kind: "manual-step" }>;

/** Money decisions first, then the most recently updated, as the Manual steps page orders them. */
const byManualUrgency = (left: ManualStepBlocker, right: ManualStepBlocker) =>
  Number(right.moneyDecision) - Number(left.moneyDecision) ||
  (right.steps[0]?.updatedAt ?? "").localeCompare(left.steps[0]?.updatedAt ?? "") ||
  left.key.localeCompare(right.key);

const isSignIn =
  (kind: SignInBlocker["kind"]) =>
  (blocker: OperatorBlocker): blocker is SignInBlocker =>
    blocker.kind === kind;

function detectedBlockers(view: Extract<ManualStepsView, { status: "listed" }>) {
  const entries = view.groups.flatMap((group) => group.detected).sort(byDetectedUrgency);
  return entries.flatMap((entry): OperatorBlocker[] => {
    // An expiring login still works, a signed-out account may never have been used, and the
    // app cap is a usage hold that the holds list already carries.
    if (entry.step.kind !== "login-expired" && entry.step.kind !== "mcp-needs-auth") return [];
    return [
      {
        kind: entry.step.kind === "mcp-needs-auth" ? "mcp-sign-in" : "provider-sign-in",
        key: `${entry.step.kind}:${detectedManualStepKey(entry)}`,
        entry,
      },
    ];
  });
}

function manualStepBlockers(
  view: Extract<ManualStepsView, { status: "listed" }>,
): ReadonlyArray<ManualStepBlocker> {
  const classes = view.classes.map((entry): ManualStepBlocker => ({
    kind: "manual-step",
    key: `manual-class:${entry.classKey}`,
    steps: entry.steps,
    label: manualStepClassName(entry.classKey),
    moneyDecision: entry.kind === "needs-you",
  }));
  const steps = view.groups.flatMap((group) =>
    group.steps.map((step): ManualStepBlocker => ({
      kind: "manual-step",
      key: `manual-step:${step.threadId}`,
      steps: [step],
      label: step.title,
      moneyDecision: step.kind === "needs-you",
    })),
  );
  return [...classes, ...steps].sort(byManualUrgency);
}

/**
 * What stops agents until the user acts: an expired provider sign-in, an MCP sign-in, a machine
 * whose memory refuses every scheduled run, an account held after a usage refusal, and the manual
 * steps. They read the Manual steps page's list and the Usage page's holds, so the two stay in
 * agreement.
 */
export function selectOperatorBlockers<Thread>(input: {
  readonly threads: ReadonlyArray<Thread>;
  readonly manualSteps: ManualStepsView | null;
  readonly memoryStarvations: ReadonlyArray<MemoryStarvationEntry>;
  readonly usageHolds: ReadonlyArray<OperatorUsageHold>;
  /** The check behind a hold's own retry button, whose permission is per machine. */
  readonly canRetryHold: (hold: OperatorUsageHold) => boolean;
}): OperatorBlockerSelection<Thread> {
  const listed = input.manualSteps?.status === "listed" ? input.manualSteps : null;
  const detected = listed === null ? [] : detectedBlockers(listed);
  const holds = [...input.usageHolds]
    .sort(
      (left, right) =>
        left.machine.localeCompare(right.machine) ||
        left.accountName.localeCompare(right.accountName) ||
        left.instanceId.localeCompare(right.instanceId),
    )
    .map((hold): OperatorBlocker => ({
      kind: "usage-hold",
      key: `usage-hold:${hold.environmentId}:${hold.instanceId}`,
      hold,
    }));
  const starved = [...input.memoryStarvations]
    .sort((left, right) => left.machine.localeCompare(right.machine))
    .map((starvation): OperatorBlocker => ({
      kind: "memory-starved",
      key: `memory-starved:${starvation.environmentId}`,
      starvation,
    }));
  const blockers = [
    ...detected.filter((blocker) => blocker.kind === "provider-sign-in"),
    ...detected.filter((blocker) => blocker.kind === "mcp-sign-in"),
    ...starved,
    ...holds,
    ...(listed === null ? [] : manualStepBlockers(listed)),
  ];
  const candidates = [
    { kind: "provider-sign-in", members: blockers.filter(isSignIn("provider-sign-in")) },
    { kind: "mcp-sign-in", members: blockers.filter(isSignIn("mcp-sign-in")) },
    {
      kind: "usage-hold",
      members: blockers.filter(
        (blocker): blocker is UsageHoldBlocker =>
          blocker.kind === "usage-hold" &&
          blocker.hold.hold.apiCredit !== true &&
          input.canRetryHold(blocker.hold),
      ),
    },
  ] satisfies ReadonlyArray<OperatorBatch>;
  const batches: ReadonlyArray<OperatorBatch> = candidates.filter(
    (batch) => batch.members.length >= 2,
  );
  return {
    entries: [
      ...input.threads.map((thread): NeedsYouEntry<Thread> => ({ type: "thread", thread })),
      ...blockers.map((blocker): NeedsYouEntry<Thread> => ({ type: "blocker", blocker })),
    ],
    blockers,
    visible: blockers.slice(0, MAX_VISIBLE_OPERATOR_BLOCKERS),
    hidden: Math.max(0, blockers.length - MAX_VISIBLE_OPERATOR_BLOCKERS),
    batches,
  };
}
