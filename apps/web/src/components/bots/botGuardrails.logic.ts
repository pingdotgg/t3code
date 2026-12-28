import {
  BOT_KILL_SWITCH_SYSTEMS,
  type BotAuditEntry,
  type BotKind,
  type BotKillSwitchResult,
  type BotKillSwitchStep,
  type BotKillSwitchSystem,
} from "@t3tools/contracts/bots";
import {
  botApprovalPolicyOfRuntimeMode,
  type BotApprovalPolicy,
  type BotTransferState,
} from "@t3tools/contracts/botLifecycle";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { type ServerProvider } from "@t3tools/contracts/server";

// Servers predating the capability only enforced bot policies on Claude.
export const supportsBotToolPolicy = (
  provider: Pick<ServerProvider, "driver" | "supportsBotToolPolicy">,
) => provider.supportsBotToolPolicy ?? provider.driver === "claudeAgent";

export const botProviderAccess = (
  provider: Pick<ServerProvider, "driver" | "supportsBotToolPolicy">,
  kind: BotKind,
) => (supportsBotToolPolicy(provider) ? "fenced" : kind === "personal" ? "owner-only" : "disabled");

const globToRegExp = (glob: string) =>
  new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

/** Mirrors the server's fence: an allow glob must match and no deny glob may. */
export const botToolAllowed = (
  tool: string,
  allow: ReadonlyArray<string>,
  deny: ReadonlyArray<string>,
): boolean =>
  allow.some((glob) => globToRegExp(glob).test(tool)) &&
  !deny.some((glob) => globToRegExp(glob).test(tool));

export type BotCapability =
  | "shell"
  | "brainFiles"
  | "browser"
  | "subagents"
  | "manageBots"
  | "routines"
  | "mcpServers"
  | "gateway";

const CAPABILITY_TOOLS: ReadonlyArray<readonly [BotCapability, ReadonlyArray<string>]> = [
  ["shell", ["Bash"]],
  ["brainFiles", ["Read", "Write", "Edit"]],
  ["browser", ["mcp__t3-code__preview_open"]],
  ["subagents", ["mcp__t3-code__delegate_task"]],
  ["manageBots", ["mcp__t3-code__t3_bot_create", "mcp__t3-code__t3_bot_message"]],
  ["routines", ["mcp__t3-code__bot_routines"]],
];

export interface BotCapabilityInput {
  readonly runtimeMode: RuntimeMode;
  readonly allow: ReadonlyArray<string>;
  readonly deny: ReadonlyArray<string>;
  readonly mcpServers: ReadonlyArray<string>;
  readonly gatewayName: string | null;
}

export interface BotCapabilitySummary {
  readonly policy: BotApprovalPolicy;
  readonly capabilities: ReadonlyArray<BotCapability>;
}

/** What a bot can do, in the order the summary lists it. */
export function summarizeBotCapabilities(input: BotCapabilityInput): BotCapabilitySummary {
  const capabilities: BotCapability[] = CAPABILITY_TOOLS.filter(([, tools]) =>
    tools.every((tool) => botToolAllowed(tool, input.allow, input.deny)),
  ).map(([capability]) => capability);
  if (input.mcpServers.length > 0) capabilities.push("mcpServers");
  if (input.gatewayName !== null) capabilities.push("gateway");
  return { policy: botApprovalPolicyOfRuntimeMode(input.runtimeMode), capabilities };
}

export type BotGateDecision = "wake" | "skip";

/** How a Kev gate row came about: Kev decided, Kev isn't set up, or the gate failed open. */
export type BotGateBasis = "kev" | "unconfigured" | "failedOpen";

export interface BotGateStatus {
  readonly at: string;
  readonly decision: BotGateDecision;
  readonly basis: BotGateBasis;
  readonly reason: string;
  readonly engage: number | null;
  readonly threshold: number | null;
  readonly urgency: number | null;
  readonly driver: string | null;
}

const KEV_DECIDED = new Set(["engage-at-or-above-threshold", "engage-below-threshold"]);
const KEV_UNCONFIGURED = new Set(["kev-unset", "kev-not-bound", "kev-backoff"]);

const numberOrNull = (value: string | undefined) => {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Reads a `gate` row's outcome, e.g. `skip reason=engage-below-threshold engage=0.12 threshold=0.50`. */
export function parseBotGateOutcome(outcome: string): Omit<BotGateStatus, "at"> | null {
  const [head, ...pairs] = outcome.trim().split(/\s+/);
  if (head !== "wake" && head !== "skip") return null;
  const fields = new Map<string, string>();
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at > 0) fields.set(pair.slice(0, at), pair.slice(at + 1));
  }
  const reason = fields.get("reason") ?? "";
  return {
    decision: head,
    basis: KEV_DECIDED.has(reason)
      ? "kev"
      : KEV_UNCONFIGURED.has(reason)
        ? "unconfigured"
        : "failedOpen",
    reason,
    engage: numberOrNull(fields.get("engage")),
    threshold: numberOrNull(fields.get("threshold")),
    urgency: numberOrNull(fields.get("urgency")),
    driver: fields.get("driver") ?? null,
  };
}

/** The newest readable Kev gate decision in a newest-first audit page, if any. */
export function latestBotGateStatus(entries: ReadonlyArray<BotAuditEntry>): BotGateStatus | null {
  for (const entry of entries) {
    if (entry.kind !== "gate") continue;
    const parsed = parseBotGateOutcome(entry.outcome);
    if (parsed !== null) return { at: entry.at, ...parsed };
  }
  return null;
}

export type BotKillSwitchRowStatus = BotKillSwitchSystem["status"];

export interface BotKillSwitchRow {
  readonly system: string;
  readonly status: BotKillSwitchRowStatus;
  readonly detail: string | null;
  readonly retryable: boolean;
}

const stepStatus = (step: BotKillSwitchStep): BotKillSwitchRowStatus =>
  step.outcome === "done" ? "confirmed" : step.outcome === "failed" ? "failed" : "not_applicable";

const stepRow = (system: string, step: BotKillSwitchStep): BotKillSwitchRow => ({
  system,
  status: stepStatus(step),
  detail: step.detail ?? null,
  retryable: step.outcome === "failed",
});

/**
 * One row per system the kill switch cleaned up. Newer servers send `systems`; older ones only
 * the four steps. Known systems come first in their fixed order, unknown ones after, as sent.
 */
export function botKillSwitchRows(result: BotKillSwitchResult): ReadonlyArray<BotKillSwitchRow> {
  const systems = result.systems;
  if (systems === undefined) {
    return [
      stepRow("worker", result.botDisabled),
      stepRow("routines", result.routinesPaused),
      stepRow("slack", result.slackRevoked),
      stepRow("trusphereClient", result.trusphereDisabled),
    ];
  }
  const known: ReadonlyArray<string> = BOT_KILL_SWITCH_SYSTEMS;
  const keys = [
    ...known.filter((key) => key in systems),
    ...Object.keys(systems).filter((key) => !known.includes(key)),
  ];
  return keys.flatMap((system) => {
    const entry = systems[system];
    return entry === undefined
      ? []
      : [
          {
            system,
            status: entry.status,
            detail: entry.detail ?? null,
            retryable: entry.status === "failed" && entry.retryable !== false,
          },
        ];
  });
}

export const botKillSwitchNeedsRetry = (rows: ReadonlyArray<BotKillSwitchRow>) =>
  rows.some((row) => row.retryable);

export type BotTransferPhase = "scan" | "stage" | "handoff" | "done";
export const BOT_TRANSFER_PHASES: ReadonlyArray<BotTransferPhase> = [
  "scan",
  "stage",
  "handoff",
  "done",
];

export interface BotTransferProgress {
  /** Index into `BOT_TRANSFER_PHASES` of the phase running, or the one that failed. */
  readonly phase: number;
  readonly outcome: "running" | "completed" | "rolledBack" | "failed";
}

const PHASE_OF_STATE: Record<BotTransferState, number> = {
  scanning: 0,
  staged_inactive: 1,
  handoff: 2,
  completed: 3,
  rolled_back: 2,
  failed: 2,
};

/** Where a Move or Copy stands. A failed job keeps the phase it reached when it stopped. */
export function botTransferProgress(
  state: BotTransferState,
  lastPhase: number | null = null,
): BotTransferProgress {
  const outcome =
    state === "completed"
      ? "completed"
      : state === "rolled_back"
        ? "rolledBack"
        : state === "failed"
          ? "failed"
          : "running";
  const phase =
    (state === "failed" || state === "rolled_back") && lastPhase !== null
      ? lastPhase
      : PHASE_OF_STATE[state];
  return { phase, outcome };
}
