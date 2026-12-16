/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI copy stays English until its words join the catalogs (FORK.md) */
import type {
  BotDeliver,
  BotRecord,
  BotRecordInput,
  BotSpentDay,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";

const BOT_NAME = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/u;
const BOT_BASE = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u;
const CODEX_ID = /^codex\b/iu;
const ANTIGRAVITY_ID = /^antigravity/iu;
const CLAUDE_ID = /^claude/iu;
const INVINCIBLE_AGENT_HINT = /invincible[-_ ]?agent/iu;

export interface BotProviderDescriptor {
  readonly driver: ProviderDriverKind | string;
  readonly instanceId: ProviderInstanceId | string;
  readonly displayName?: string | undefined;
}

export interface BotProviderSupportOptions {
  /** Authoritative list of ceiling-capable instanceIds reported by `bots.list`. */
  readonly ceilingInstanceIds?: ReadonlyArray<string> | undefined;
}

export type BotProviderSupport =
  | {
      readonly supported: false;
      readonly kind: "codex";
      readonly holdsCeiling: false;
      readonly reason: string;
      readonly note: null;
    }
  | {
      readonly supported: true;
      readonly kind: "capped" | "antigravity" | "uncapped";
      readonly holdsCeiling: boolean;
      readonly reason: null;
      readonly note: string | null;
    };

/**
 * Classifies a server provider for bot configuration:
 * - Codex is refused.
 * - Claude Code and Invincible-Agent enforce a per-task dollar cap (`ceiling: true`).
 * - Antigravity runs with `"taskUsd": "none"` (ignores the cap field and uses Google sign-in; bounded by the 2h timeout and daily cap).
 */
export function botProviderSupport(
  provider: BotProviderDescriptor,
  options?: BotProviderSupportOptions,
): BotProviderSupport {
  const id = String(provider.instanceId);
  const label = provider.displayName ?? "";
  if (provider.driver === "codex" || CODEX_ID.test(id)) {
    return {
      supported: false,
      kind: "codex",
      holdsCeiling: false,
      reason: "Codex is not supported for bots.",
      note: null,
    };
  }
  if (provider.driver === "antigravity" || ANTIGRAVITY_ID.test(id)) {
    return {
      supported: true,
      kind: "antigravity",
      holdsCeiling: false,
      reason: null,
      note: 'Antigravity runs with no per-task dollar cap ("taskUsd": "none"): its adapter ignores the cap field and runs on your Google sign-in. Each task is still bounded by the 2-hour timeout and the daily cap.',
    };
  }
  const hasAuthoritativeCeiling = options?.ceilingInstanceIds !== undefined;
  const holdsCeiling = hasAuthoritativeCeiling
    ? provider.driver === "claudeAgent" || options.ceilingInstanceIds.includes(id)
    : provider.driver === "claudeAgent" ||
      CLAUDE_ID.test(id) ||
      INVINCIBLE_AGENT_HINT.test(id) ||
      INVINCIBLE_AGENT_HINT.test(label);
  if (holdsCeiling) {
    return {
      supported: true,
      kind: "capped",
      holdsCeiling: true,
      reason: null,
      note: null,
    };
  }
  return {
    supported: true,
    kind: "uncapped",
    holdsCeiling: false,
    reason: null,
    note: 'This agent does not enforce a per-task dollar cap, so tasks run with "taskUsd": "none" under the 2-hour timeout and the daily cap.',
  };
}

export interface BotFormDraft {
  readonly name: string;
  readonly instanceId: string;
  readonly model: string;
  readonly instructions: string;
  readonly base: string;
  readonly deliver: BotDeliver;
  readonly taskUsdMode: "capped" | "none";
  readonly taskUsd: string;
  readonly dayUsd: string;
  readonly listen: boolean;
  /** Whether a posted answer pushes to the owner's phone (OwnPush, FORK.md "Push"). */
  readonly notify: boolean;
  /** Preserves agent.options across edits while the agent and model selection stay unchanged. */
  readonly originalAgent?:
    | {
        readonly instanceId: string;
        readonly model: string;
        readonly options?: BotRecord["agent"]["options"];
      }
    | undefined;
  /** The record's tools, kept as they were: the form doesn't edit them, and an empty list means no servers. */
  readonly tools?: BotRecord["tools"];
  /** Where the record's runs go (BOTS.md, "Placement"), kept as they were: the form doesn't edit them yet. */
  readonly placement?: Pick<BotRecord, "machine" | "runsOn" | "pushFrom">;
}

export function emptyBotDraft(initial: {
  readonly instanceId: string;
  readonly model: string;
  readonly holdsCeiling: boolean;
}): BotFormDraft {
  return {
    name: "",
    instanceId: initial.instanceId,
    model: initial.model,
    instructions: "",
    base: "main",
    deliver: "answer",
    taskUsdMode: initial.holdsCeiling ? "capped" : "none",
    taskUsd: "1",
    dayUsd: "5",
    listen: true,
    notify: false,
  };
}

export function draftFromBotRecord(record: BotRecord): BotFormDraft {
  return {
    name: record.name,
    instanceId: record.agent.instanceId,
    model: record.agent.model,
    instructions: record.instructions,
    base: record.base,
    deliver: record.deliver,
    taskUsdMode: record.budget.taskUsd === "none" ? "none" : "capped",
    taskUsd: record.budget.taskUsd === "none" ? "1" : String(record.budget.taskUsd),
    dayUsd: String(record.budget.dayUsd),
    listen: record.listen,
    notify: record.notify === true,
    originalAgent: {
      instanceId: record.agent.instanceId,
      model: record.agent.model,
      ...(record.agent.options !== undefined ? { options: record.agent.options } : {}),
    },
    ...(record.tools !== undefined ? { tools: record.tools } : {}),
    placement: {
      ...(record.machine !== undefined ? { machine: record.machine } : {}),
      ...(record.runsOn !== undefined ? { runsOn: record.runsOn } : {}),
      ...(record.pushFrom !== undefined ? { pushFrom: record.pushFrom } : {}),
    },
  };
}

function parsePositiveUsd(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || Math.floor(value * 100 + 1e-9) <= 0) return null;
  return value;
}

export function botDraftToRecordInput(
  draft: BotFormDraft,
  project: string,
  provider: BotProviderDescriptor | undefined,
  options?: BotProviderSupportOptions,
):
  | { readonly ok: true; readonly name: string; readonly record: BotRecordInput }
  | { readonly ok: false; readonly error: string } {
  const name = draft.name.trim().toLowerCase();
  if (!BOT_NAME.test(name)) {
    return {
      ok: false,
      error: "Name must be 1–32 lowercase letters, digits, or dashes, ending in a letter or digit.",
    };
  }
  if (name === "all") {
    return { ok: false, error: '"all" is reserved: @all reaches every listening bot.' };
  }
  const instanceId = draft.instanceId.trim();
  const model = draft.model.trim();
  if (instanceId === "" || model === "") {
    return { ok: false, error: "Choose an agent and model." };
  }
  const support = botProviderSupport(provider ?? { driver: "acpRegistry", instanceId }, options);
  if (!support.supported) {
    return { ok: false, error: support.reason };
  }
  const instructions = draft.instructions.trim();
  if (instructions === "") {
    return { ok: false, error: "Instructions are required." };
  }
  const base = draft.base.trim() || "main";
  if (
    !BOT_BASE.test(base) ||
    base.includes("..") ||
    base.includes("//") ||
    base.endsWith("/") ||
    base.endsWith(".") ||
    /(^|\/)\./u.test(base) ||
    /\.lock(\/|$)/u.test(base)
  ) {
    return { ok: false, error: `Invalid base branch: ${base}` };
  }
  const dayUsd = parsePositiveUsd(draft.dayUsd);
  if (dayUsd === null) {
    return { ok: false, error: "Daily cap must be $0.01 or more." };
  }
  // An agent not known to hold a cap (Antigravity aside, which never does) may only look so because the capability
  // list is stale: a bot with a cap keeps it, and saving says why, rather than silently becoming "none".
  if (support.kind === "uncapped" && draft.taskUsdMode === "capped") {
    const saved = parsePositiveUsd(draft.taskUsd);
    const amount = saved === null ? "" : `$${saved.toFixed(2)} `;
    return {
      ok: false,
      error: `${instanceId} isn't known to hold a per-task cap, so saving would drop this bot's ${amount}cap. Reopen Bots to refresh the agents' capabilities, or choose an agent that holds a cap.`,
    };
  }
  const forceUncapped = !support.holdsCeiling;
  const taskUsd: number | "none" =
    forceUncapped || draft.taskUsdMode === "none"
      ? "none"
      : (parsePositiveUsd(draft.taskUsd) ?? Number.NaN);
  if (taskUsd !== "none" && !Number.isFinite(taskUsd)) {
    return { ok: false, error: 'Per-task cap must be $0.01 or more, or "none".' };
  }
  // A pull request opened on a linked machine is pushed with that machine's accounts: the record must say so (BOTS.md).
  const placement = draft.placement ?? {};
  const linkedPin =
    placement.machine !== undefined && placement.machine !== BOT_MACHINE_HERE
      ? placement.machine
      : null;
  if (draft.deliver === "pr" && linkedPin !== null && placement.pushFrom !== linkedPin) {
    return {
      ok: false,
      error:
        "This bot opens pull requests on the machine it's pinned to, with that machine's accounts: turn on “Open pull requests from” that machine to say so, or pin it here.",
    };
  }
  const preservedOptions =
    draft.originalAgent !== undefined &&
    draft.originalAgent.instanceId === instanceId &&
    draft.originalAgent.model === model &&
    draft.originalAgent.options !== undefined
      ? { options: draft.originalAgent.options }
      : {};
  return {
    ok: true,
    name,
    record: {
      project,
      agent: {
        instanceId,
        model,
        ...preservedOptions,
        ...(support.holdsCeiling ? { ceiling: true } : {}),
      },
      instructions,
      base,
      deliver: draft.deliver,
      budget: { taskUsd, dayUsd },
      listen: draft.listen,
      ...(draft.notify ? { notify: true } : {}),
      ...(draft.tools !== undefined ? { tools: draft.tools } : {}),
      ...draft.placement,
    },
  };
}

export function formatBotUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

export function botSpendSummary(spent: BotSpentDay | null, dayUsd: number): string {
  const spentLabel =
    spent === null
      ? "$0.00"
      : spent.unpriced
        ? `${formatBotUsd(spent.pricedUsd)} + unpriced`
        : formatBotUsd(spent.pricedUsd);
  return `${spentLabel} / ${formatBotUsd(dayUsd)}`;
}

/** Formats a room stop command routed through `bots.send` → `room` → `parseStop`. */
export function stopBotCommand(botName: string | null): string {
  return botName === null ? "stop @all" : `stop @${botName}`;
}

/**
 * Refresh trigger for `bots.list`. Includes `updatedAt` so post-cancellation `onEnd`
 * spend accounting (which updates `updatedAt` without changing `status` or `endedAt`)
 * still invalidates the cached bots list.
 */
export function botsListRefreshSignature(live: {
  readonly definition?: { readonly revision?: number | undefined } | undefined;
  readonly runs: ReadonlyArray<{
    readonly runId: string;
    readonly workflow: string;
    readonly status: string;
    readonly endedAt: string | null;
    readonly updatedAt: string;
  }>;
}): string {
  const activeSignature = live.runs
    .filter(
      (run) => run.workflow === "bot" || run.workflow === "room" || run.workflow === "room-open",
    )
    .map((run) => `${run.runId}:${run.status}:${run.endedAt ?? ""}:${run.updatedAt}`)
    .join("|");
  return `${live.definition?.revision ?? 0}:${activeSignature}`;
}

/**
 * Whether a failed `bots.list` means the server predates the Bots RPC. Its auth layer refuses an unknown method
 * before routing could, so both refusals mean "update the server", which no retry fixes.
 */
/** A save `bots.set` refused because the bot changed, or was deleted, since the editor opened it: reload, don't retry. */
export function isStaleBotSave(failure: unknown): boolean {
  return (
    typeof failure === "object" &&
    failure !== null &&
    (failure as { readonly _tag?: unknown })._tag === "BotsRequestError" &&
    (failure as { readonly stale?: unknown }).stale === true
  );
}

export function botsUnsupportedByServer(error: string): boolean {
  return /Unknown request tag: bots\.list|RPC method bots\.list has no declared authorization scope/u.test(
    error,
  );
}

/**
 * What `bots.list` derives `ceilingInstanceIds` from: each provider's instance and driver, and an ACP instance's source
 * and agent. A change means a fetched list's value is stale, so clients refresh `bots.list` when this changes.
 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function botsCeilingSignature(
  config: {
    readonly providers: ReadonlyArray<{ readonly instanceId: string; readonly driver: string }>;
    readonly settings: {
      readonly providerInstances: Readonly<
        Record<string, { readonly config?: unknown } | undefined>
      >;
    };
  } | null,
): string {
  if (config === null) return "";
  return [...config.providers]
    .map((provider) => {
      const instanceConfig = config.settings.providerInstances[provider.instanceId]?.config;
      const source = isPlainRecord(instanceConfig) ? String(instanceConfig.source ?? "") : "";
      const agentId = isPlainRecord(instanceConfig) ? String(instanceConfig.agentId ?? "") : "";
      return `${provider.instanceId}:${provider.driver}:${source}:${agentId}`;
    })
    .sort()
    .join("|");
}

const BOT_MACHINE_HERE = "here";
const BOT_MACHINE_AUTO = "auto";

/** Where a bot's runs go, as the form edits it (BOTS.md, "Placement"). */
export interface BotPlacementForm {
  /** "auto" (the best machine), "here" (this server), or a linked machine's environment id. */
  readonly machine: string;
  readonly runsOn: "any" | "macos" | "linux";
  /** That a pull request it opens on the linked machine it's pinned to is pushed with that machine's accounts. */
  readonly pushFromPin: boolean;
}

export interface BotMachineChoice {
  readonly value: string;
  readonly label: string;
  readonly linked: boolean;
}

/** The Machine field's choices: the best machine, this server, each linked machine, and a pin no longer linked. */
export function botMachineChoices(
  machines: ReadonlyArray<{ readonly environmentId: string; readonly label: string }>,
  pinned: string | undefined,
): ReadonlyArray<BotMachineChoice> {
  const linked = machines.map((machine) => ({
    value: machine.environmentId,
    label: machine.label,
    linked: true,
  }));
  const gone =
    pinned !== undefined &&
    pinned !== BOT_MACHINE_HERE &&
    !machines.some((machine) => machine.environmentId === pinned)
      ? [{ value: pinned, label: `${pinned} (not linked now)`, linked: true }]
      : [];
  return [
    { value: BOT_MACHINE_AUTO, label: "Best machine", linked: false },
    { value: BOT_MACHINE_HERE, label: "This server", linked: false },
    ...linked,
    ...gone,
  ];
}

export function botPlacementForm(placement: BotFormDraft["placement"]): BotPlacementForm {
  return {
    machine: placement?.machine ?? BOT_MACHINE_AUTO,
    runsOn: placement?.runsOn ?? "any",
    pushFromPin: placement?.pushFrom !== undefined && placement.pushFrom === placement.machine,
  };
}

/** The record's placement for the form: pushFrom names the pin only when it is a linked machine. */
export function botPlacementFromForm(
  form: BotPlacementForm,
): NonNullable<BotFormDraft["placement"]> {
  const pinned = form.machine !== BOT_MACHINE_AUTO;
  const linked = pinned && form.machine !== BOT_MACHINE_HERE;
  return {
    ...(pinned ? { machine: form.machine } : {}),
    ...(form.runsOn === "any" ? {} : { runsOn: form.runsOn }),
    ...(linked && form.pushFromPin ? { pushFrom: form.machine } : {}),
  };
}

/** Why a bot pinned to a linked machine can't deliver what it's set to there, as placement refuses its runs; else null. */
export function botPlacementNote(
  form: BotPlacementForm,
  deliver: BotDeliver,
  walled: boolean,
): string | null {
  const linked = form.machine !== BOT_MACHINE_AUTO && form.machine !== BOT_MACHINE_HERE;
  if (!linked || deliver === "answer") return null;
  if (walled) {
    return "A bot limited to some MCP servers delivers a branch or pull request only from this server: its runs on that machine are refused.";
  }
  if (deliver === "branch") {
    return "A bot delivers a branch only from this server: its runs on that machine are refused. Answer, or open a pull request, there.";
  }
  return null;
}

const ROOM_SCHEDULE_TITLE_CHARS = 60;

/** A scheduled message to a room starts from the only listening bot's mention, or every listening bot's. */
export function defaultRoomPrompt(listening: ReadonlyArray<string>): string {
  if (listening.length === 0) return "";
  return listening.length === 1 ? `@${listening[0]} ` : "@all ";
}

/** A scheduled message to a room is named "Room:" and its message's first line, cut to 60 characters. */
export function roomScheduleTitle(prompt: string): string {
  const title = `Room: ${prompt.trim().split("\n")[0] ?? ""}`.trim();
  return title.length > ROOM_SCHEDULE_TITLE_CHARS
    ? `${title.slice(0, ROOM_SCHEDULE_TITLE_CHARS - 1)}…`
    : title;
}

/** What the morning brief's bot is told (fork/workflows/BOTS.md, "The morning brief"). */
const MORNING_BRIEF_INSTRUCTIONS = [
  "You write the owner's morning brief: what changed overnight and what needs them, short enough to read on a phone.",
  "Cover, from the servers you can read: pull requests opened, merged or waiting on the owner's review; CI and checks",
  "that failed on main or on the owner's pull requests; benchmark results that moved; and mail starred or marked",
  "important since yesterday morning. Lead with what needs the owner, then the rest in a line each. Say plainly when a",
  "server couldn't be read. Never act: don't reply, merge, label or comment.",
].join(" ");

/** The schedule message that asks for the brief, every morning in its room. */
export const MORNING_BRIEF_PROMPT = "@brief your morning brief, please";

const BRIEF_SERVER = /github|mail/iu;

/** The project's MCP servers the brief may read: those named for GitHub or mail, and on. */
export function briefServers(
  servers: Readonly<Record<string, { readonly enabled: boolean }>>,
): ReadonlyArray<string> {
  return Object.entries(servers)
    .filter(([name, server]) => server.enabled && BRIEF_SERVER.test(name))
    .map(([name]) => name);
}

/**
 * The bot form filled in for the morning brief, nothing saved: @brief answers in the room, only when named, under the
 * default caps, walled to the project's GitHub and mail servers. With neither, the wall stays shut, and the note says so.
 */
export function morningBriefDraft(input: {
  readonly instanceId: string;
  readonly model: string;
  readonly holdsCeiling: boolean;
  readonly servers: Readonly<Record<string, { readonly enabled: boolean }>>;
}): { readonly draft: BotFormDraft; readonly wallNote: string | null } {
  const mcp = briefServers(input.servers);
  return {
    draft: {
      ...emptyBotDraft(input),
      name: "brief",
      instructions: MORNING_BRIEF_INSTRUCTIONS,
      listen: false,
      notify: true,
      tools: { mcp },
    },
    wallNote:
      mcp.length === 0
        ? "This project has no GitHub or mail server turned on, so @brief gets no servers and would read nothing. Add one to the project in Settings first, then set the brief up again."
        : null,
  };
}
