import { CommandId, type BotId, type ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  ROUTINE_SELF_EXPORT_FORMAT,
  RoutineSelfExport,
  type RoutineImportBehaviour,
  type RoutineImportBotMapping,
  type RoutineImportNote,
  type RoutineImportPlan,
  type RoutineImportPlanBot,
  type RoutineImportPlanItem,
  type RoutineSelfExportTriggerType,
} from "@t3tools/contracts/routineImport";
import * as Schema from "effect/Schema";

import { scheduledTaskIdForCommand } from "../../scheduledTasks/ScheduledTaskService.ts";
import { cronToSchedule } from "./cron.ts";
import { parseCsv } from "./csv.ts";

type TriggerKind = RoutineSelfExportTriggerType | "unknown";

/** One routine as read from an export, whatever platform it came from. */
interface SourceRoutine {
  readonly sourceBotId: string;
  readonly sourceId: string;
  readonly name: string;
  readonly state: "enabled" | "paused" | "deleted";
  readonly sourceTrigger: string;
  readonly kind: TriggerKind;
  readonly cron: string | undefined;
  readonly timeZone: string | undefined;
  readonly filter: string | undefined;
  readonly instruction: string | null;
  readonly usesSkills: boolean;
}

interface SourceBot {
  readonly owner: string | null;
  readonly name: string | null;
  readonly hasSelfExport: boolean;
}

interface ReadExport {
  readonly routines: ReadonlyArray<SourceRoutine>;
  readonly bots: ReadonlyMap<string, SourceBot>;
  readonly problems: ReadonlyArray<string>;
}

export interface RoutineImportSourceInput {
  readonly inventoryCsv?: string;
  readonly selfExports: ReadonlyArray<string>;
}

export interface PlanContext {
  readonly mappings: ReadonlyArray<RoutineImportBotMapping>;
  /** Bots on this server; a mapping to any other bot is ignored. */
  readonly knownBotIds: ReadonlySet<BotId>;
  readonly existingTaskIds: ReadonlySet<ScheduledTaskId>;
}

/** Re-running an import finds the routines it already made by these ids. */
export const importCommandId = (botId: BotId, sourceId: string) =>
  CommandId.make(`routine-import:${botId}:${sourceId}`);
export const importTaskIdFor = (botId: BotId, sourceId: string) =>
  scheduledTaskIdForCommand(importCommandId(botId, sourceId));

/** Grok Bot inventory trigger names. */
const GROK_TRIGGER_KINDS: Record<string, TriggerKind> = {
  cron: "schedule",
  webhook: "webhook",
  slackTrigger: "slack_message",
  slackMention: "slack_mention",
  slackAnyReactionAdded: "slack_reaction",
  git: "github",
  gmailMessageReceived: "gmail_received",
  eventSource: "app_event",
};

/**
 * Event triggers T3 doesn't have on this server yet, by the trigger type that will run them.
 * slack_reaction and app_event have no planned type.
 */
const PENDING_TRIGGERS: Partial<Record<TriggerKind, string>> = {
  slack_message: "slack_message",
  slack_mention: "slack_mention",
  github: "github",
  gmail_received: "gmail_received",
  slack_reaction: "slack_reaction",
  app_event: "app_event",
};

/** A platform's own routines that T3 bots have as switches instead. */
const PLATFORM_DEFAULTS: Record<string, RoutineImportBehaviour | null> = {
  "periodic proactive work": "proactive_work",
  "primary intro": "intro_on_first_contact",
  "inactivity check-in": "inactivity_check_in",
  "onboarding drip": null,
};

const decodeSelfExport = Schema.decodeUnknownExit(Schema.fromJsonString(RoutineSelfExport));

function isTimeZone(zone: string): boolean {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

/** Grok Bot: the admin inventory CSV plus each bot's self-export JSON, joined on automation id. */
function readGrokBotExport(input: RoutineImportSourceInput): ReadExport {
  const problems: Array<string> = [];
  const bots = new Map<string, SourceBot>();
  const routines = new Map<string, SourceRoutine>();
  const botOfRoutine = new Map<string, string>();

  for (const row of input.inventoryCsv === undefined ? [] : parseCsv(input.inventoryCsv)) {
    const sourceBotId = row.sand_agent_id?.trim() ?? "";
    const sourceId = row.automation_id?.trim() ?? "";
    const name = row.name?.trim() ?? "";
    if (sourceBotId === "" || sourceId === "" || name === "") continue;
    const state = row.state === "deleted" || row.state === "paused" ? row.state : "enabled";
    const sourceTrigger = row.trigger_type?.trim() || "unknown";
    if (!bots.has(sourceBotId)) {
      bots.set(sourceBotId, { owner: row.owner?.trim() || null, name: null, hasSelfExport: false });
    }
    botOfRoutine.set(sourceId, sourceBotId);
    routines.set(sourceId, {
      sourceBotId,
      sourceId,
      name,
      state,
      sourceTrigger,
      kind: GROK_TRIGGER_KINDS[sourceTrigger] ?? "unknown",
      cron: undefined,
      timeZone: undefined,
      filter: undefined,
      instruction: null,
      usesSkills: false,
    });
  }

  input.selfExports.forEach((text, index) => {
    const decoded = decodeSelfExport(text);
    if (decoded._tag === "Failure") {
      problems.push(`Self-export ${index + 1} is not a ${ROUTINE_SELF_EXPORT_FORMAT} file.`);
      return;
    }
    const exported = decoded.value;
    const sourceBotId =
      exported.bot.id ??
      exported.routines.map((routine) => botOfRoutine.get(routine.automation_id)).find(Boolean) ??
      `export-${index + 1}`;
    bots.set(sourceBotId, {
      owner: bots.get(sourceBotId)?.owner ?? null,
      name: exported.bot.name,
      hasSelfExport: true,
    });
    for (const routine of exported.routines) {
      const listed = routines.get(routine.automation_id);
      const instruction = routine.instruction?.trim() ? routine.instruction : null;
      routines.set(routine.automation_id, {
        sourceBotId: listed?.sourceBotId ?? sourceBotId,
        sourceId: routine.automation_id,
        name: routine.name,
        state: listed?.state === "deleted" ? "deleted" : routine.enabled ? "enabled" : "paused",
        sourceTrigger: routine.trigger.type,
        kind: routine.trigger.type,
        cron: routine.trigger.cron,
        timeZone: routine.trigger.timezone,
        filter: routine.trigger.filter,
        instruction,
        usesSkills: (routine.skills_used?.length ?? 0) > 0,
      });
    }
  });

  return { routines: [...routines.values()], bots, problems };
}

/** Instruction text by source routine id; plans leave it out so they stay small on the wire. */
export function routineInstructions(input: RoutineImportSourceInput): ReadonlyMap<string, string> {
  return new Map(
    readGrokBotExport(input).routines.flatMap((routine) =>
      routine.instruction === null ? [] : [[routine.sourceId, routine.instruction] as const],
    ),
  );
}

type Verdict = Omit<RoutineImportPlanItem, "sourceId" | "name" | "sourceTrigger">;

const attention = (
  reason: NonNullable<RoutineImportPlanItem["reason"]>,
  extra: Partial<Verdict> = {},
): Verdict => ({ action: "attention", reason, notes: [], ...extra });

/** What to do with one live, non-duplicate routine. */
function judge(routine: SourceRoutine, botId: BotId | null, context: PlanContext): Verdict {
  if (routine.instruction === null) return attention("needs_self_export");
  const pending = PENDING_TRIGGERS[routine.kind];
  if (pending !== undefined) return attention("needs_trigger", { needsTrigger: pending });
  const notes: Array<RoutineImportNote> = routine.usesSkills ? ["uses_skills"] : [];
  let schedule: RoutineImportPlanItem["schedule"];
  if (routine.kind === "webhook") {
    schedule = { type: "webhook" };
    notes.unshift("new_webhook_url");
  } else if (routine.kind === "schedule") {
    const mapped = routine.cron === undefined ? null : cronToSchedule(routine.cron);
    if (mapped === null) {
      return attention(
        "unsupported_schedule",
        routine.cron === undefined ? {} : { detail: routine.cron },
      );
    }
    schedule = mapped.schedule;
    notes.unshift(...mapped.notes);
  } else {
    return attention("unknown_trigger");
  }
  if (routine.timeZone !== undefined && !isTimeZone(routine.timeZone)) {
    return attention("invalid_time_zone", { detail: routine.timeZone });
  }
  if (botId === null) return attention("unmapped_bot");
  if (context.existingTaskIds.has(importTaskIdFor(botId, routine.sourceId))) {
    return { action: "skip", reason: "already_imported", notes: [] };
  }
  return {
    action: "create",
    schedule,
    ...(routine.timeZone === undefined ? {} : { timeZone: routine.timeZone }),
    notes,
  };
}

/** A dry run: what importing would create, skip or leave for a person, per source bot. */
export function planRoutineImport(
  input: RoutineImportSourceInput,
  context: PlanContext,
): RoutineImportPlan {
  const read = readGrokBotExport(input);
  const mapped = new Map(
    context.mappings
      .filter((mapping) => context.knownBotIds.has(mapping.botId))
      .map((mapping) => [mapping.sourceBotId, mapping.botId]),
  );
  const plans = new Map<
    string,
    {
      -readonly [K in keyof RoutineImportPlanBot]: K extends "items"
        ? Array<RoutineImportPlanItem>
        : RoutineImportPlanBot[K];
    }
  >();
  const seen = new Set<string>();
  for (const routine of read.routines) {
    let plan = plans.get(routine.sourceBotId);
    if (plan === undefined) {
      const bot = read.bots.get(routine.sourceBotId);
      plan = {
        sourceBotId: routine.sourceBotId,
        owner: bot?.owner ?? null,
        name: bot?.name ?? null,
        botId: mapped.get(routine.sourceBotId) ?? null,
        hasSelfExport: bot?.hasSelfExport ?? false,
        deleted: 0,
        paused: 0,
        items: [],
      };
      plans.set(routine.sourceBotId, plan);
    }
    if (routine.state !== "enabled") {
      plan[routine.state]++;
      continue;
    }
    const base = { sourceId: routine.sourceId, name: routine.name };
    const item = (verdict: Verdict) =>
      plan.items.push({ ...base, sourceTrigger: routine.sourceTrigger, ...verdict });
    const behaviour = PLATFORM_DEFAULTS[routine.name.toLowerCase()];
    if (behaviour !== undefined && (routine.kind === "unknown" || routine.kind === "other")) {
      item({
        action: "skip",
        reason: "platform_default",
        ...(behaviour === null ? {} : { behaviour }),
        notes: [],
      });
      continue;
    }
    const key = JSON.stringify([
      routine.sourceBotId,
      routine.name,
      routine.kind,
      routine.cron,
      routine.timeZone,
      routine.filter,
      routine.instruction,
    ]);
    if (seen.has(key)) {
      item({ action: "skip", reason: "duplicate", notes: [] });
      continue;
    }
    seen.add(key);
    item(judge(routine, plan.botId, context));
  }
  return { bots: [...plans.values()], problems: [...read.problems] };
}

export interface RoutineImportSummary {
  readonly bots: number;
  readonly botsWithSelfExport: number;
  readonly create: number;
  readonly skip: Partial<Record<string, number>>;
  readonly attention: Partial<Record<string, number>>;
}

/** Counts only: what an import would create, skip and leave for a person, by reason. */
export function summarizeRoutineImportPlan(plan: RoutineImportPlan): RoutineImportSummary {
  const skip: Record<string, number> = {};
  const attention: Record<string, number> = {};
  let create = 0;
  const add = (counts: Record<string, number>, reason: string, by: number) => {
    if (by > 0) counts[reason] = (counts[reason] ?? 0) + by;
  };
  for (const bot of plan.bots) {
    add(skip, "deleted", bot.deleted);
    add(skip, "paused", bot.paused);
    for (const item of bot.items) {
      if (item.action === "create") create++;
      else add(item.action === "skip" ? skip : attention, item.reason ?? "unknown", 1);
    }
  }
  return {
    bots: plan.bots.length,
    botsWithSelfExport: plan.bots.filter((bot) => bot.hasSelfExport).length,
    create,
    skip,
    attention,
  };
}
