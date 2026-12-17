/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
import {
  type BotMachineChoice,
  botsUnsupportedByServer,
  roomScheduleTitle,
} from "@t3tools/client-runtime/bots";
import type { BotsListResult, ProjectId, ThreadId } from "@t3tools/contracts";

import type { ScheduledTaskDraft } from "../settings/scheduledTaskDraft";

export type BotsScreenState =
  | { readonly kind: "loading" }
  | { readonly kind: "offline" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "workflowsOff";
      readonly canEnable: boolean;
      readonly offline: boolean;
      readonly managedBy: string | null;
    }
  | { readonly kind: "unregistered"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly list: BotsListResult;
      readonly readOnly: boolean;
      readonly offline: boolean;
      readonly roomCanOpen: boolean;
      readonly canSend: boolean;
    };

/**
 * What the phone's Bots screen shows for `bots.list` as it stands. A server older than the Bots RPC refuses the
 * method (its auth layer has no scope for it, or routing has no handler), which no retry fixes, so it reads as
 * unsupported rather than an error. While the environment is
 * disconnected the last list stays, but nothing that needs the server is offered.
 */
export function botsScreenState(input: {
  readonly data: BotsListResult | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly canOperate: boolean;
  readonly connected: boolean;
  readonly canWriteSettings?: boolean;
  readonly managedWorkflowsBy?: string | null;
}): BotsScreenState {
  if (input.data === null) {
    if (!input.connected) return { kind: "offline" };
    if (input.error !== null) {
      return botsUnsupportedByServer(input.error)
        ? { kind: "unsupported" }
        : { kind: "error", message: input.error };
    }
    return { kind: "loading" };
  }
  const list = input.data;
  if (list.unregistered !== undefined) return { kind: "unregistered", message: list.unregistered };
  if (!list.workflowsEnabled) {
    const managedBy = input.managedWorkflowsBy ?? null;
    return {
      kind: "workflowsOff",
      canEnable: input.connected && input.canWriteSettings === true && managedBy === null,
      offline: !input.connected,
      managedBy,
    };
  }
  return {
    kind: "ready",
    list,
    readOnly: !input.canOperate,
    offline: !input.connected,
    roomCanOpen:
      input.canOperate &&
      input.connected &&
      list.room === null &&
      list.roomClaimedBy === null &&
      list.roomWorkflowRegistered,
    canSend:
      input.canOperate && input.connected && list.room !== null && list.roomWorkflowRegistered,
  };
}

export interface BotsProjectLinkItem<P> {
  readonly project: P;
  readonly workflowsEnabled: boolean;
}

export interface WorkflowsEnvironmentCandidate {
  readonly connection: { readonly phase: string };
  readonly serverConfig: {
    readonly settings: { readonly workflowsEnabled: boolean };
  } | null;
}

/** Connected servers whose Workflows switch should show: all in Settings → Labs, or only off servers on the Workflows tab. */
export function selectWorkflowsControlEnvironments<T extends WorkflowsEnvironmentCandidate>(
  environments: readonly T[],
  onlyWhenOff: boolean,
): readonly T[] {
  return environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig != null &&
      (!onlyWhenOff || environment.serverConfig.settings.workflowsEnabled !== true),
  );
}

/** Non-archived projects on connected servers, including servers with Workflows off so mobile can enable them in one tap. */
export function botsProjectLinkItems<
  P extends { readonly environmentId: string; readonly archivedAt?: string | null },
>(
  projects: readonly P[],
  configs: ReadonlyMap<string, { readonly settings: { readonly workflowsEnabled: boolean } }>,
): ReadonlyArray<BotsProjectLinkItem<P>> {
  const items: Array<BotsProjectLinkItem<P>> = [];
  for (const project of projects) {
    if (project.archivedAt != null) continue;
    const config = configs.get(project.environmentId);
    if (config === undefined) continue;
    items.push({ project, workflowsEnabled: config.settings.workflowsEnabled === true });
  }
  return items;
}

/** The project a Bots link names, or null when `?project=` is missing or blank. */
export function botsRouteProject(project: string | undefined): string | null {
  return project === undefined || project.trim() === "" ? null : project;
}

type BotRecordOf = NonNullable<BotsListResult["bots"][number]["record"]>;

const DELIVER_LABELS = {
  answer: "Answers in the room",
  branch: "Pushes a branch",
  pr: "Opens a pull request",
} as const;

/**
 * A bot card's summary line: its model, what it delivers, and whether it answers unnamed messages. A no-break space
 * keeps "@mention only" on one line when the summary wraps.
 */
export function botCardSummary(record: BotRecordOf): string {
  const parts = [
    record.agent.model,
    DELIVER_LABELS[record.deliver],
    record.listen ? "Listening" : "@mention\u00a0only",
    ...(record.notify === true ? ["Notifies"] : []),
  ];
  return parts.join(" · ");
}

/** The line the Bots screen shows after a room send, beside View run: the web Bots panel's words. */
export function roomSentSummary(
  sent: ({ readonly kind: "message" } | { readonly kind: "stop"; readonly bot: string | null }) & {
    readonly postFailed?: boolean;
  },
): string {
  const what = sent.kind === "message" ? "Sent to room" : `Sent stop @${sent.bot ?? "all"} to room`;
  return sent.postFailed === true ? `${what}, but its post didn't reach the room thread` : what;
}

export type BotFormState =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly message: string }
  | {
      readonly kind: "form";
      readonly existing: BotRecordOf | null;
      readonly canSave: boolean;
      readonly canDelete: boolean;
      /** The list's revision of the bot being edited, which `bots.set` checks so a stale save is refused. */
      readonly revision?: string;
    };

/**
 * What the bot form shows. Editing needs the bot's loaded record (a blank form would save over it); saving and
 * deleting need the right to change bots and a live connection, re-checked while the sheet is open.
 */
export function botFormState(input: {
  readonly name: string | undefined;
  readonly data: BotsListResult | null;
  readonly error: string | null;
  readonly canOperate: boolean;
  readonly connected: boolean;
}): BotFormState {
  const canChange = input.canOperate && input.connected;
  if (input.name === undefined) {
    return { kind: "form", existing: null, canSave: canChange, canDelete: false };
  }
  if (input.data === null) {
    return input.error === null
      ? { kind: "loading" }
      : { kind: "unavailable", message: input.error };
  }
  const bot = input.data.bots.find((entry) => entry.name === input.name);
  if (bot === undefined) {
    return { kind: "unavailable", message: `@${input.name} is no longer in this project.` };
  }
  if (bot.record === null) return { kind: "unavailable", message: bot.problems.join(" ") };
  return {
    kind: "form",
    existing: bot.record,
    canSave: canChange,
    canDelete: canChange,
    ...(bot.revision === undefined ? {} : { revision: bot.revision }),
  };
}

const DAILY_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6] as const;

/**
 * The new-task form "Schedule a message" opens (fork/workflows/BOTS.md, "Schedules"): bound to the room's thread,
 * continuing it, in the project's own checkout (a room's runs go through bots.send and use no workspace of the task's),
 * named "Room: …" and with the message as its prompt. When `dailyAt` is a valid HH:MM time (the morning brief's 07:30),
 * it prefills a daily fixed-time schedule; an invalid time is ignored.
 */
export function roomScheduleEditorDraft(
  base: ScheduledTaskDraft,
  room: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly prompt: string;
    readonly dailyAt?: string;
  },
): ScheduledTaskDraft {
  const schedule =
    room.dailyAt !== undefined && DAILY_TIME.test(room.dailyAt)
      ? {
          ...base.schedule,
          mode: "fixed_time" as const,
          timeOfDay: room.dailyAt,
          weekdays: [...EVERY_DAY],
        }
      : base.schedule;
  return {
    ...base,
    title: roomScheduleTitle(room.prompt),
    prompt: room.prompt,
    projectId: room.projectId,
    threadId: room.threadId,
    threadMode: "continue",
    workspace: "root",
    schedule,
  };
}

/** Whether the Morning brief button is enabled on the phone's Bots screen (matches web V6a). */
export function canSetupMorningBrief(state: BotsScreenState): boolean {
  return (
    state.kind === "ready" &&
    !state.readOnly &&
    !state.offline &&
    !state.list.bots.some((bot) => bot.name === "brief")
  );
}

/** Describes the project MCP servers @brief is walled to, matching web's Morning brief banner; null when none. */
export function morningBriefWallSummary(mcp: ReadonlyArray<string>): string | null {
  if (mcp.length === 0) return null;
  return `It reads only ${mcp.join(" and ")}, nothing else of the project's.`;
}

/**
 * Warns whenever the morning brief draft's MCP wall is empty, even if live settings later turn on a server while an
 * edited draft still submits `mcp: []`.
 */
export function morningBriefWallWarning(
  mcp: ReadonlyArray<string>,
  templateWallNote: string | null,
): string | null {
  if (mcp.length > 0) return null;
  return (
    templateWallNote ??
    "This draft still gives @brief no MCP servers, so it would read nothing. Reopen Set up the morning brief to pick up the project's current servers."
  );
}

/** What a machine row in the bot form says about where the bot's runs go (fork/workflows/BOTS.md, "Placement"). */
export function machineRowDescription(choice: BotMachineChoice): string {
  if (choice.value === "auto")
    return "Invincible picks the machine that has the project and the most room.";
  if (choice.value === "here") return "Always this server.";
  return `Only ${choice.label}: a run it can't take is refused, never sent elsewhere.`;
}
