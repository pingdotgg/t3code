import { describe, expect, it } from "@effect/vitest";
import { BotId } from "@t3tools/contracts/baseSchemas";
import {
  ROUTINE_SELF_EXPORT_FORMAT,
  type RoutineImportPlanItem,
} from "@t3tools/contracts/routineImport";

import { parseCsv } from "./csv.ts";
import { cronToSchedule } from "./cron.ts";
import {
  importTaskIdFor,
  planRoutineImport,
  summarizeRoutineImportPlan,
  type PlanContext,
} from "./routineImportPlan.ts";

const HEADER =
  "owner,sand_agent_id,automation_id,name,other_names,state,trigger_type,scope,execution_runtime,creation_source,created_in_window,first_seen,last_seen,last_action,events,owner_inferred";

const row = (fields: {
  bot?: string;
  id: string;
  name: string;
  state?: string;
  trigger?: string;
}) =>
  [
    "owner-a@example.test",
    fields.bot ?? "bot-a",
    fields.id,
    JSON.stringify(fields.name),
    "",
    fields.state ?? "enabled",
    fields.trigger ?? "cron",
    "user",
    "sand",
    "unknown",
    "True",
    "2026-11-01T00:00:00.000Z",
    "2026-11-02T00:00:00.000Z",
    "create",
    "1",
    "",
  ].join(",");

const csv = (...rows: ReadonlyArray<string>) => [HEADER, ...rows].join("\n");

const selfExport = (routines: ReadonlyArray<Record<string, unknown>>, botId?: string) =>
  JSON.stringify({
    format: ROUTINE_SELF_EXPORT_FORMAT,
    bot: { ...(botId === undefined ? {} : { id: botId }), name: "Synthetic Bot" },
    routines,
  });

const routine = (overrides: Record<string, unknown>) => ({
  automation_id: "r-1",
  name: "Morning digest",
  enabled: true,
  instruction: "Post the morning digest.",
  trigger: { type: "schedule", cron: "30 9 * * 1-5", timezone: "America/Denver" },
  ...overrides,
});

const t3Bot = BotId.make("bot:t3-a");
const context: PlanContext = {
  mappings: [{ sourceBotId: "bot-a", botId: t3Bot }],
  knownBotIds: new Set([t3Bot]),
  existingTaskIds: new Set(),
};

const items = (plan: ReturnType<typeof planRoutineImport>) => plan.bots.flatMap((bot) => bot.items);
const byId = (plan: ReturnType<typeof planRoutineImport>, id: string) =>
  items(plan).find((item) => item.sourceId === id) as RoutineImportPlanItem;

describe("parseCsv", () => {
  it("reads quoted commas, doubled quotes, embedded newlines, CRLF and a BOM", () => {
    const text = '﻿a,b\r\n"x, y","say ""hi""\nthere"\r\nplain,\n';
    expect(parseCsv(text)).toEqual([
      { a: "x, y", b: 'say "hi"\nthere' },
      { a: "plain", b: "" },
    ]);
  });
});

describe("cronToSchedule", () => {
  it.each([
    ["30 9 * * 1-5", { type: "fixed_time", timeOfDay: "09:30", weekdays: [1, 2, 3, 4, 5] }, []],
    ["0 7 * * *", { type: "fixed_time", timeOfDay: "07:00" }, []],
    ["0 18 * * 0,7", { type: "fixed_time", timeOfDay: "18:00", weekdays: [0] }, []],
    ["*/15 * * * *", { type: "interval", everyMs: 15 * 60_000 }, []],
    ["0 */2 * * *", { type: "interval", everyMs: 2 * 3_600_000 }, ["approximate_interval"]],
  ])("maps %s", (cron, schedule, notes) => {
    expect(cronToSchedule(cron)).toEqual({ schedule, notes });
  });

  it.each(["0,30 8-19 * * 1-5", "0 9 1 * *", "nonsense", "0 25 * * *", "*/0 * * * *"])(
    "refuses %s",
    (cron) => {
      expect(cronToSchedule(cron)).toBeNull();
    },
  );
});

describe("planRoutineImport", () => {
  it("skips deleted and paused rows and only counts them", () => {
    const plan = planRoutineImport(
      {
        inventoryCsv: csv(
          row({ id: "d", name: "Gone", state: "deleted" }),
          row({ id: "p", name: "Resting", state: "paused" }),
        ),
        selfExports: [],
      },
      context,
    );
    expect(plan.bots).toMatchObject([{ sourceBotId: "bot-a", deleted: 1, paused: 1, items: [] }]);
  });

  it("skips platform defaults and suggests the built-in switch", () => {
    const plan = planRoutineImport(
      {
        inventoryCsv: csv(
          row({ id: "1", name: "Periodic proactive work", trigger: "unknown" }),
          row({ id: "2", name: "Primary intro", trigger: "unknown" }),
          row({ id: "3", name: "Inactivity check-in", trigger: "unknown" }),
          row({ id: "4", name: "Onboarding drip", trigger: "unknown" }),
          row({ id: "5", name: "Daily task review", trigger: "unknown" }),
        ),
        selfExports: [],
      },
      context,
    );
    expect(items(plan).map((item) => [item.action, item.reason, item.behaviour])).toEqual([
      ["skip", "platform_default", "proactive_work"],
      ["skip", "platform_default", "intro_on_first_contact"],
      ["skip", "platform_default", "inactivity_check_in"],
      ["skip", "platform_default", undefined],
      ["attention", "needs_self_export", undefined],
    ]);
  });

  it("flags a routine with no instruction text as needing the bot's self-export", () => {
    const plan = planRoutineImport(
      { inventoryCsv: csv(row({ id: "r-1", name: "Morning digest" })), selfExports: [] },
      context,
    );
    expect(byId(plan, "r-1")).toMatchObject({ action: "attention", reason: "needs_self_export" });
    expect(plan.bots[0]?.hasSelfExport).toBe(false);
  });

  it("creates a scheduled routine from the self-export, in its own time zone", () => {
    const plan = planRoutineImport(
      {
        inventoryCsv: csv(row({ id: "r-1", name: "Morning digest" })),
        selfExports: [selfExport([routine({ skills_used: [{ name: "digest", text: "# x" }] })])],
      },
      context,
    );
    expect(plan.bots[0]).toMatchObject({ botId: t3Bot, hasSelfExport: true });
    expect(byId(plan, "r-1")).toEqual({
      sourceId: "r-1",
      name: "Morning digest",
      sourceTrigger: "schedule",
      action: "create",
      schedule: { type: "fixed_time", timeOfDay: "09:30", weekdays: [1, 2, 3, 4, 5] },
      timeZone: "America/Denver",
      notes: ["uses_skills"],
    });
  });

  it("dedupes identical name, trigger and instructions within a bot", () => {
    const plan = planRoutineImport(
      {
        selfExports: [
          selfExport(
            [
              routine({ automation_id: "r-1" }),
              routine({ automation_id: "r-2" }),
              routine({ automation_id: "r-3", instruction: "Something else." }),
            ],
            "bot-a",
          ),
        ],
      },
      context,
    );
    expect(items(plan).map((item) => [item.sourceId, item.action, item.reason])).toEqual([
      ["r-1", "create", undefined],
      ["r-2", "skip", "duplicate"],
      ["r-3", "create", undefined],
    ]);
  });

  it("maps triggers: webhook is created, event triggers wait for their T3 trigger type", () => {
    const plan = planRoutineImport(
      {
        selfExports: [
          selfExport(
            [
              routine({ automation_id: "w", trigger: { type: "webhook" } }),
              routine({ automation_id: "s", trigger: { type: "slack_message", filter: "x" } }),
              routine({ automation_id: "m", trigger: { type: "slack_mention" } }),
              routine({ automation_id: "g", trigger: { type: "github" } }),
              routine({ automation_id: "e", trigger: { type: "gmail_received" } }),
              routine({ automation_id: "x", trigger: { type: "slack_reaction" } }),
              routine({ automation_id: "a", trigger: { type: "app_event" } }),
              routine({ automation_id: "o", trigger: { type: "other" } }),
              routine({ automation_id: "c", trigger: { type: "schedule", cron: "0,30 8 * * *" } }),
              routine({
                automation_id: "z",
                trigger: { type: "schedule", cron: "0 8 * * *", timezone: "Mars/Base" },
              }),
            ],
            "bot-a",
          ),
        ],
      },
      context,
    );
    expect(
      items(plan).map((item) => [item.sourceId, item.action, item.reason, item.needsTrigger]),
    ).toEqual([
      ["w", "create", undefined, undefined],
      ["s", "attention", "needs_trigger", "slack_message"],
      ["m", "attention", "needs_trigger", "slack_mention"],
      ["g", "attention", "needs_trigger", "github"],
      ["e", "attention", "needs_trigger", "gmail_received"],
      ["x", "attention", "needs_trigger", "slack_reaction"],
      ["a", "attention", "needs_trigger", "app_event"],
      ["o", "attention", "unknown_trigger", undefined],
      ["c", "attention", "unsupported_schedule", undefined],
      ["z", "attention", "invalid_time_zone", undefined],
    ]);
    expect(byId(plan, "w")).toMatchObject({
      schedule: { type: "webhook" },
      notes: ["new_webhook_url"],
    });
    expect(byId(plan, "c").detail).toBe("0,30 8 * * *");
  });

  it("reads the inventory's trigger names for routines the self-export lacks", () => {
    const plan = planRoutineImport(
      {
        inventoryCsv: csv(
          row({ id: "s", name: "Listen", trigger: "slackTrigger" }),
          row({ id: "g", name: "CI", trigger: "git" }),
        ),
        selfExports: [
          selfExport([
            routine({ automation_id: "s", name: "Listen", trigger: { type: "slack_message" } }),
          ]),
        ],
      },
      context,
    );
    expect(byId(plan, "s")).toMatchObject({
      reason: "needs_trigger",
      needsTrigger: "slack_message",
    });
    expect(byId(plan, "g")).toMatchObject({ reason: "needs_self_export", sourceTrigger: "git" });
  });

  it("a self-export's paused routine is skipped even when the inventory says enabled", () => {
    const plan = planRoutineImport(
      {
        inventoryCsv: csv(row({ id: "r-1", name: "Morning digest" })),
        selfExports: [selfExport([routine({ enabled: false })])],
      },
      context,
    );
    expect(plan.bots[0]).toMatchObject({ paused: 1, items: [] });
  });

  it("holds routines for a bot nobody mapped, and skips ones already imported", () => {
    const exportText = selfExport([routine({})], "bot-b");
    const unmapped = planRoutineImport({ selfExports: [exportText] }, context);
    expect(byId(unmapped, "r-1")).toMatchObject({ action: "attention", reason: "unmapped_bot" });

    const mapped: PlanContext = {
      ...context,
      mappings: [{ sourceBotId: "bot-b", botId: t3Bot }],
    };
    const first = planRoutineImport({ selfExports: [exportText] }, mapped);
    expect(byId(first, "r-1").action).toBe("create");
    const again = planRoutineImport(
      { selfExports: [exportText] },
      { ...mapped, existingTaskIds: new Set([importTaskIdFor(t3Bot, "r-1")]) },
    );
    expect(byId(again, "r-1")).toMatchObject({ action: "skip", reason: "already_imported" });
  });

  it("a mapping to a bot this server doesn't have is unmapped", () => {
    const plan = planRoutineImport(
      { selfExports: [selfExport([routine({})], "bot-a")] },
      { ...context, knownBotIds: new Set() },
    );
    expect(plan.bots[0]?.botId).toBeNull();
    expect(byId(plan, "r-1").reason).toBe("unmapped_bot");
  });

  it("reports a self-export it cannot read and keeps going", () => {
    const plan = planRoutineImport(
      {
        inventoryCsv: csv(row({ id: "r-1", name: "Morning digest" })),
        selfExports: ["{not json", JSON.stringify({ format: "other" })],
      },
      context,
    );
    expect(plan.problems).toHaveLength(2);
    expect(byId(plan, "r-1").reason).toBe("needs_self_export");
  });
});

describe("summarizeRoutineImportPlan", () => {
  it("counts what would be created, skipped and held, by reason", () => {
    const plan = planRoutineImport(
      {
        inventoryCsv: csv(
          row({ id: "d", name: "Gone", state: "deleted" }),
          row({ id: "p", name: "Resting", state: "paused" }),
          row({ id: "1", name: "Primary intro", trigger: "unknown" }),
          row({ id: "2", name: "No text" }),
          row({ id: "3", name: "No text" }),
          row({ id: "4", name: "Other", bot: "bot-z" }),
        ),
        selfExports: [selfExport([routine({ automation_id: "r-9" })], "bot-a")],
      },
      context,
    );
    expect(summarizeRoutineImportPlan(plan)).toEqual({
      bots: 2,
      botsWithSelfExport: 1,
      create: 1,
      skip: { deleted: 1, paused: 1, platform_default: 1, duplicate: 1 },
      attention: { needs_self_export: 2 },
    });
  });
});
