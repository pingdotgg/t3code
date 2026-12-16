export interface BotAgentOptionRecord {
  readonly id: string;
  readonly value: string | number | boolean;
}

export interface BotAgentRecord {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<BotAgentOptionRecord> | undefined;
  readonly ceiling?: boolean | undefined;
}

export interface BotBudgetRecord {
  readonly taskUsd: number | "none";
  readonly dayUsd: number;
}

export interface BotRecord {
  readonly name: string;
  readonly project: string;
  readonly agent: BotAgentRecord;
  readonly instructions: string;
  readonly base: string;
  readonly deliver: "answer" | "branch" | "pr";
  readonly budget: BotBudgetRecord;
  readonly listen: boolean;
  /** Whether a posted answer pushes to the owner's phone (OwnPush, FORK.md "Push"). */
  readonly notify?: boolean;
  /** The MCP servers its tasks get, by name; absent, the project's own. */
  readonly tools?: { readonly mcp: ReadonlyArray<string> };
  /** The machine its runs go to: a linked machine's environment id, or "here"; absent, auto. */
  readonly machine?: string;
  /** The platform its runs need; absent, any. */
  readonly runsOn?: "macos" | "linux";
  /** The linked machine whose accounts push its pull request: the one it's pinned to, named to say so. */
  readonly pushFrom?: string;
}

/** A machine a bot's run could go to, as the run reads it: here, or a linked one ("here" or its environment id). */
export interface PlacementCandidate {
  readonly machine: string;
  readonly label: string;
  readonly here: boolean;
  readonly reachable: boolean;
  /** Why it isn't reachable, when the reading of it says: "timed out", or the link's error. */
  readonly unreachable?: string;
  readonly platform: { readonly os: string } | null;
  readonly capabilities: {
    readonly launchToolScope?: boolean;
    readonly linkThreadUsage?: boolean;
  } | null;
  readonly hasProject: boolean;
  readonly hasAgent: boolean;
  /** Its room, as `t3_environment_read` reports it; null when it can't be read. */
  readonly room: {
    readonly pressure: Readonly<Record<"memory" | "cpu" | "io" | "disk", string>>;
    readonly memoryAvailableGb: number;
    readonly cpuCount: number;
    readonly cpuUsedPercent: number | null;
    readonly diskFreeGb: number | null;
  } | null;
}

/** Where a run goes, or `refused` with why; each machine's verdict ("qualifies", or why not) either way. */
export interface Placement {
  readonly machine?: string;
  readonly label?: string;
  readonly reason?: string;
  readonly refused?: string;
  readonly considered: ReadonlyArray<{
    readonly machine: string;
    readonly label: string;
    readonly verdict: string;
  }>;
}

export function placeBot(
  bot: BotRecord,
  candidates: ReadonlyArray<PlacementCandidate>,
  options?: { readonly linkedDelivery?: boolean },
): Placement;

export interface ReadBotResult {
  readonly bot: BotRecord | null;
  readonly problems: ReadonlyArray<string>;
}

export interface RosterEntry {
  readonly name: string;
  readonly listen: boolean;
  /** Whether a posted answer pushes to the owner's phone (OwnPush, FORK.md "Push"). */
  readonly notify?: boolean;
}

export interface AddressedResult {
  readonly refused: string | null;
  readonly names: ReadonlyArray<string>;
  readonly unknown: ReadonlyArray<string>;
}

export interface StopCommand {
  readonly kind: "usage" | "stop";
  readonly all: boolean;
  readonly names: ReadonlyArray<string>;
  readonly unknown: ReadonlyArray<string>;
}

export interface SpentDayRecord {
  readonly pricedUsd: number;
  readonly unpriced: boolean;
  readonly runs: ReadonlyArray<string>;
}

export interface DayReachedResult {
  readonly spentUsd: number;
  readonly dayUsd: number;
  readonly unknown: boolean;
}

export interface RoomThreadRecord {
  readonly threadId: string;
  readonly environment?: string;
  readonly keeper?: false;
}

export interface RoomClaimResult {
  readonly next: unknown;
  readonly go: boolean;
  readonly held: string | null;
}

export interface RoomSettleResult {
  readonly next: unknown;
  readonly ours: boolean;
}

export interface ResolvedBotProvider {
  readonly driver: string;
  readonly acpAgentId?: string | null | undefined;
  /** Whether this server's host has administrator-managed Claude MCP config; Claude holds a wall only when false. */
  readonly managedMcpConfig?: boolean | undefined;
}

export const MAX_QUESTIONS: number;
export const MAX_HOPS: number;
export const HANDOFF_CHARS: number;
export const STALE_RPC_CLAIM_MS: number;

export function isBotReport(text: string): boolean;
export function normalizeProjectPath(project: string): string;
export function sameProject(a: string, b: string): boolean;
export function enforcesTools(provider: ResolvedBotProvider): boolean;
export const WALL_HOLDER_NAMES: string;
export function wallRefusalReason(provider: ResolvedBotProvider): string;
export function toolsRefusal(
  instanceId: string,
  driver: string,
  remedy: string,
  reason?: string,
): string;
export function agentDriverProblems(
  bot: BotRecord,
  provider: ResolvedBotProvider | null | undefined,
): Array<string>;
export function keeperDriverProblem(
  instanceId: string,
  provider: ResolvedBotProvider | null | undefined,
): string | null;
export function readBot(name: unknown, raw: unknown): ReadBotResult;
export function rosterOf(
  entries: ReadonlyArray<{ readonly key: string; readonly value: unknown }>,
  project: string,
): Array<RosterEntry>;
export function addressed(text: string, roster: ReadonlyArray<RosterEntry>): AddressedResult;
export function projectTag(project: string): string;
export function projectBotTag(project: string, name: string): string;
export function parseStop(text: string, roster: ReadonlyArray<RosterEntry>): StopCommand | null;
export function dayOf(ms: number): string;
export function dayReached(
  spent: SpentDayRecord | null | undefined,
  dayUsd: number,
): DayReachedResult | null;
export function roomThread(entry: unknown): RoomThreadRecord | null;
export function claimRoom(
  current: unknown,
  runId: string,
  options?: {
    readonly nowMs?: number;
    readonly staleAfterMs?: number;
    readonly pendingThreadId?: string;
    readonly keeper?: false;
  },
): RoomClaimResult;
export function settleRoom(
  current: unknown,
  runId: string,
  thread: RoomThreadRecord,
): RoomSettleResult;
export function releaseClaim(current: unknown, runId: string): unknown;

/** The source of what an unwalled bot's task saw: any server, so no walled bot recalls it. */
export const ANY_SERVER: "*";
export function pushReportKey(name: string): string;

/** The text with each span shaped like a secret replaced by `[redacted]`, and how many characters those spans held. */
export function redactSecrets(text: string): {
  readonly text: string;
  readonly redactedChars: number;
};
