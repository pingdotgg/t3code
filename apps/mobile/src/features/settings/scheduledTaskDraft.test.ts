import { describe, expect, it } from "vite-plus/test";
import {
  type Bot,
  BotId,
  DEFAULT_SERVER_SETTINGS,
  type ServerConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  applyBotToDraft,
  applyQuickAddToMobileDraft,
  createDraft,
  editDraft,
  scheduledTaskDefaultModel,
  DEFAULT_SCHEDULE,
  scheduleDraftForTask,
  scheduleFromDraft,
} from "./scheduledTaskDraft";

describe("scheduleDraftForTask", () => {
  it("opens legacy sub-minute schedules at the writable minimum", () => {
    const draft = scheduleDraftForTask({ schedule: { type: "interval", everyMs: 30_000 } });
    expect(draft.intervalMinutes).toBe("1");
    expect(scheduleFromDraft(draft)).toEqual({ type: "interval", everyMs: 60_000 });
  });

  it("round-trips dedupe settings and rejects invalid windows", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 3600,
    };
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, dedupe } });
    expect(scheduleFromDraft(draft)).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: " \n ",
        coalesceKey: " \t ",
        coalesceWindowSeconds: "",
      }),
    ).toMatchObject({ dedupe: {} });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: `  ${dedupe.replayKey}  `,
        coalesceKey: `\t${dedupe.coalesceKey}\n`,
      }),
    ).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toMatchObject({ dedupe: {} });
    for (const coalesceWindowSeconds of ["9", "3601", "1.5", "abc"]) {
      expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds })).toBeNull();
    }
  });

  it("keeps a webhook signature on save without sending a secret", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex" as const,
      prefix: "sha256=",
    };
    const saved = scheduleFromDraft(
      scheduleDraftForTask({ schedule: { type: "webhook", signature } }),
    );
    expect(saved).toEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null, dedupe: {} });
    expect(saved?.type === "webhook" && saved.signature && "secret" in saved.signature).toBe(false);
  });

  it("round-trips webhook filters and refuses an invalid one", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.label.name", op: "in", value: ["needs review", "agent:fix"] },
    ] as const;
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, filters } });
    // Untouched rows are left out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(1) })).toMatchObject({
      filters: filters.slice(1),
    });
    expect(
      scheduleFromDraft({ ...draft, filters: [{ id: "f1", path: "", op: "exists", value: "" }] }),
    ).toBeNull();
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it.each([
    ["1.5", 90_000],
    ["2,5", 150_000],
    [" 2,5 ", 150_000],
    [String(60_001 / 60_000), 60_001],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["0,5", "2,5,0", "Infinity", "150119987580", ""])(
    "rejects invalid interval minutes: %s",
    (intervalMinutes) => {
      expect(
        scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
      ).toBeNull();
    },
  );
});

describe("scheduled task model defaults", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project");
  const environmentSelection = {
    instanceId,
    model: "environment-model",
    options: [{ id: "reasoning", value: "high" }],
  };
  const projectSelection = { instanceId, model: "project-model" };
  const config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: environmentSelection },
    providers: [
      {
        instanceId,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "first-model", name: "First", isCustom: false, capabilities: null },
          {
            slug: "catalog-default",
            name: "Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          { slug: "environment-model", name: "Environment", isCustom: false, capabilities: null },
          { slug: "project-model", name: "Project", isCustom: false, capabilities: null },
        ],
      },
    ],
  } as unknown as ServerConfig;
  const resolve = scheduledTaskDefaultModel;
  it("prefers the project's configured model", () => {
    expect(resolve(config, { id: projectId, defaultModelSelection: projectSelection })).toEqual(
      projectSelection,
    );
    expect(
      resolve(
        {
          ...config,
          settings: {
            ...config.settings,
            projectSettingsOverrides: {
              [projectId]: { defaultModelSelection: projectSelection },
            },
          },
        },
        { id: projectId },
      ),
    ).toEqual(projectSelection);
  });
  it("uses the advertised default instead of catalog order when no default is configured", () => {
    expect(
      resolve({ ...config, settings: { ...config.settings, defaultModelSelection: null } }, null),
    ).toEqual({ instanceId, model: "catalog-default" });
  });
  it("falls back to the environment default when the project provider is unavailable", () => {
    expect(
      resolve(config, {
        id: projectId,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("unavailable"),
          model: "missing",
        },
      }),
    ).toEqual(environmentSelection);
  });
  it("does not choose an implicit model on a disabled provider", () => {
    expect(
      resolve(
        {
          ...config,
          settings: {
            ...config.settings,
            providerInstances: {
              [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
            },
          },
          providers: config.providers.map((provider) => ({ ...provider, enabled: false })),
        },
        null,
      ),
    ).toBeNull();
  });
});

it("rejects dedupe keys without valid request placeholders", () => {
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", replayKey: "literal" }),
  ).toBeNull();
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", coalesceKey: "{{body.bad" }),
  ).toBeNull();
});

describe("scheduled task worktree base", () => {
  const rootTask = {
    id: ScheduledTaskId.make("task"),
    title: "Review issues",
    prompt: "Review open issues",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "mobile",
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  } satisfies ScheduledTask;

  it("leaves the base automatic for new tasks and tasks without a worktree", () => {
    expect(createDraft(ProjectId.make("project"), null).baseRef).toBe("");
    expect(editDraft(rootTask).baseRef).toBe("");
    expect(
      editDraft({ ...rootTask, workspaceStrategy: { type: "worktree", baseRef: "release" } })
        .baseRef,
    ).toBe("release");
  });
});

describe("applyBotToDraft", () => {
  const bot = {
    id: BotId.make("release-bot"),
    name: "Release bot",
    enabled: true,
    pinned: false,
    projectId: ProjectId.make("bot-project"),
    workspaceStrategy: {
      type: "worktree",
      baseRef: "release",
      startFromOrigin: false,
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-codex" },
    approvalMode: "auto-safe",
    interactionMode: "plan",
    canManageBots: false,
    stayInProject: true,
    limits: {},
    soulBytes: 10,
    memoryBytes: 0,
    skills: [],
    threadTag: "bot:release-bot",
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
  } satisfies Bot;

  it("prefills the bot fields without touching schedule or prompt", () => {
    const draft = {
      ...createDraft(ProjectId.make("other"), null),
      title: "Nightly triage",
      prompt: "Triage issues",
    };
    const applied = applyBotToDraft(draft, bot);
    expect(applied.botId).toBe(bot.id);
    expect(applied.projectId).toBe(bot.projectId);
    expect(applied.modelSelection).toEqual(bot.modelSelection);
    expect(applied.modelSelectionIsExplicit).toBe(true);
    expect(applied.runtimeMode).toBe("auto");
    expect(applied.interactionMode).toBe("plan");
    expect(applied.workspace).toBe("worktree");
    expect(applied.baseRef).toBe("release");
    expect(applied.startFromOrigin).toBe(false);
    expect(applied.title).toBe("Nightly triage");
    expect(applied.prompt).toBe("Triage issues");
    expect(applied.threadId).toBeNull();
  });
});

describe("applyQuickAddToMobileDraft", () => {
  const fixedParsed = {
    ok: true as const,
    schedule: { type: "fixed_time" as const, timeOfDay: "09:00", weekdays: [1] },
    matchedPhrase: "every Monday at 9",
    suggestedTitle: "Triage issues",
    effectiveTimeZone: "Europe/Bucharest",
    timeZoneDiffers: false,
    notes: [],
    summary: "Every Monday at 09:00",
  };

  it("fills the schedule and an empty title", () => {
    const base = { ...createDraft(ProjectId.make("project"), null), title: "" };
    const draft = applyQuickAddToMobileDraft(base, fixedParsed);
    expect(draft.schedule.mode).toBe("fixed_time");
    expect(draft.schedule.timeOfDay).toBe("09:00");
    expect(draft.schedule.weekdays).toEqual([1]);
    expect(draft.title).toBe("Triage issues");
  });

  it("never overwrites a non-empty title or other run settings", () => {
    const base = {
      ...createDraft(ProjectId.make("project"), null),
      title: "Existing title",
      prompt: "Existing prompt",
    };
    const draft = applyQuickAddToMobileDraft(base, fixedParsed);
    expect(draft.title).toBe("Existing title");
    expect(draft.prompt).toBe("Existing prompt");
    expect(draft.projectId).toBe(base.projectId);
    expect(draft.botId).toBe(base.botId);
    expect(draft.modelSelection).toEqual(base.modelSelection);
  });

  it("maps intervals and one-time runs", () => {
    const base = createDraft(ProjectId.make("project"), null);
    const interval = applyQuickAddToMobileDraft(base, {
      ...fixedParsed,
      schedule: { type: "interval", everyMs: 15 * 60_000 },
    });
    expect(interval.schedule.mode).toBe("interval");
    expect(interval.schedule.intervalMinutes).toBe("15");
    const once = applyQuickAddToMobileDraft(base, {
      ...fixedParsed,
      schedule: {
        type: "once",
        runAtIso: "2026-12-03T09:00:00+02:00",
        runAtLocal: "2026-12-03T09:00",
      },
    });
    expect(once.schedule.mode).toBe("once");
    expect(once.schedule.runAt).toBe("2026-12-03T09:00:00+02:00");
  });
});
