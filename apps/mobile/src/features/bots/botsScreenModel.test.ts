import { describe, expect, it } from "vite-plus/test";
import { ProjectId, ThreadId, type BotsListResult } from "@t3tools/contracts";

import {
  botCardSummary,
  botFormState,
  botsProjectLinkItems,
  botsRouteProject,
  botsScreenState,
  canSetupMorningBrief,
  machineRowDescription,
  morningBriefWallSummary,
  morningBriefWallWarning,
  roomScheduleEditorDraft,
  roomSentSummary,
  selectWorkflowsControlEnvironments,
} from "./botsScreenModel";
import { filterSettingsSections } from "../settings/settings-search";
import { createDraft } from "../settings/scheduledTaskDraft";

const list: BotsListResult = {
  project: "/repos/web",
  projectTag: "project:abcdef012345",
  workflowsEnabled: true,
  botWorkflowRegistered: true,
  roomWorkflowRegistered: true,
  room: null,
  roomClaimedBy: null,
  day: "2026-12-10",
  bots: [],
};

describe("the Bots screen's state", () => {
  it("loads, then shows the list", () => {
    expect(
      botsScreenState({
        data: null,
        error: null,
        isPending: true,
        canOperate: true,
        connected: true,
      }),
    ).toEqual({
      kind: "loading",
    });
    expect(
      botsScreenState({
        data: list,
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toEqual({
      kind: "ready",
      list,
      readOnly: false,
      offline: false,
      roomCanOpen: true,
      canSend: false,
    });
  });

  it("tells an older server, which has no bots.list, from an error worth retrying", () => {
    expect(
      botsScreenState({
        data: null,
        error: "Unknown request tag: bots.list",
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toEqual({ kind: "unsupported" });
    // What a server from before bots.list actually answers: its auth layer refuses an unknown method first.
    expect(
      botsScreenState({
        data: null,
        error: "RPC method bots.list has no declared authorization scope.",
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toEqual({ kind: "unsupported" });
    expect(
      botsScreenState({
        data: null,
        error: "Server unreachable",
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toEqual({ kind: "error", message: "Server unreachable" });
  });

  it("says why bots can't run: workflows off, or a path that isn't a project", () => {
    expect(
      botsScreenState({
        data: { ...list, workflowsEnabled: false },
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
        canWriteSettings: true,
      }),
    ).toEqual({
      kind: "workflowsOff",
      canEnable: true,
      offline: false,
      managedBy: null,
    });
    expect(
      botsScreenState({
        data: { ...list, workflowsEnabled: false },
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
        canWriteSettings: false,
      }),
    ).toEqual({
      kind: "workflowsOff",
      canEnable: false,
      offline: false,
      managedBy: null,
    });
    expect(
      botsScreenState({
        data: { ...list, workflowsEnabled: false },
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
        canWriteSettings: true,
        managedWorkflowsBy: "Acme Corp",
      }),
    ).toEqual({
      kind: "workflowsOff",
      canEnable: false,
      offline: false,
      managedBy: "Acme Corp",
    });
    expect(
      botsScreenState({
        data: { ...list, unregistered: "No project is registered at /repos/web." },
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toEqual({ kind: "unregistered", message: "No project is registered at /repos/web." });
  });

  it("lists connected projects even while Workflows are off so mobile can turn them on", () => {
    const configs = new Map([
      ["env-on", { settings: { workflowsEnabled: true } }],
      ["env-off", { settings: { workflowsEnabled: false } }],
    ]);
    const projects = [
      { id: "p1", environmentId: "env-on", archivedAt: null },
      { id: "p2", environmentId: "env-off", archivedAt: null },
      { id: "p3", environmentId: "env-off", archivedAt: "2026-12-01T00:00:00Z" },
      { id: "p4", environmentId: "env-disconnected", archivedAt: null },
    ];
    expect(botsProjectLinkItems(projects, configs)).toEqual([
      { project: projects[0], workflowsEnabled: true },
      { project: projects[1], workflowsEnabled: false },
    ]);
  });

  it("selects connected servers for the Workflows toggle and matches Settings search to Labs", () => {
    const environments = [
      {
        id: "on",
        connection: { phase: "connected" },
        serverConfig: { settings: { workflowsEnabled: true } },
      },
      {
        id: "off",
        connection: { phase: "connected" },
        serverConfig: { settings: { workflowsEnabled: false } },
      },
      {
        id: "offline",
        connection: { phase: "disconnected" },
        serverConfig: { settings: { workflowsEnabled: false } },
      },
      { id: "loading", connection: { phase: "connected" }, serverConfig: null },
    ];
    expect(selectWorkflowsControlEnvironments(environments, false).map((env) => env.id)).toEqual([
      "on",
      "off",
    ]);
    expect(selectWorkflowsControlEnvironments(environments, true).map((env) => env.id)).toEqual([
      "off",
    ]);
    const sections = [{ rows: [{ id: "SettingsLabs", label: "Labs" }] }];
    expect(filterSettingsSections(sections, "workflows")).toEqual(sections);
    expect(filterSettingsSections(sections, "bots")).toEqual(sections);
  });

  it("opens a room only with the room workflow and the right to operate; sends once one is open", () => {
    const open = { ...list, room: { threadId: ThreadId.make("bot-room:1"), keeper: false } };
    expect(
      botsScreenState({
        data: open,
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toMatchObject({ roomCanOpen: false, canSend: true, readOnly: false });
    expect(
      botsScreenState({
        data: open,
        error: null,
        isPending: false,
        canOperate: false,
        connected: true,
      }),
    ).toMatchObject({ canSend: false, readOnly: true });
    expect(
      botsScreenState({
        data: { ...list, roomWorkflowRegistered: false },
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toMatchObject({ roomCanOpen: false });
    expect(
      botsScreenState({
        data: { ...list, roomClaimedBy: "rpc:other" },
        error: null,
        isPending: false,
        canOperate: true,
        connected: true,
      }),
    ).toMatchObject({ roomCanOpen: false });
  });

  it("while disconnected, keeps the last list but offers nothing that needs the server", () => {
    const open = { ...list, room: { threadId: ThreadId.make("bot-room:1"), keeper: false } };
    expect(
      botsScreenState({
        data: list,
        error: null,
        isPending: false,
        canOperate: true,
        connected: false,
      }),
    ).toMatchObject({ kind: "ready", offline: true, readOnly: false, roomCanOpen: false });
    expect(
      botsScreenState({
        data: open,
        error: null,
        isPending: false,
        canOperate: true,
        connected: false,
      }),
    ).toMatchObject({ offline: true, canSend: false });
    expect(
      botsScreenState({
        data: null,
        error: null,
        isPending: true,
        canOperate: true,
        connected: false,
      }),
    ).toEqual({ kind: "offline" });
    expect(
      botsScreenState({
        data: null,
        error: "Transport error",
        isPending: false,
        canOperate: true,
        connected: false,
      }),
    ).toEqual({ kind: "offline" });
  });
});

describe("the Bots route's project", () => {
  it("is absent when a link leaves out ?project= or sends an empty one", () => {
    expect(botsRouteProject(undefined)).toBeNull();
    expect(botsRouteProject("")).toBeNull();
    expect(botsRouteProject("  ")).toBeNull();
    expect(botsRouteProject("/repos/web")).toBe("/repos/web");
  });
});

describe("the bot form's state", () => {
  const record = {
    agent: { instanceId: "claude", model: "claude-opus-5-5" },
    instructions: "Look after the README.",
    deliver: "answer",
    base: "main",
    budget: { taskUsd: 2, dayUsd: 5 },
    listen: false,
  } as unknown as NonNullable<BotsListResult["bots"][number]["record"]>;
  const withDocs: BotsListResult = {
    ...list,
    bots: [
      { name: "docs", record, problems: [], activeRuns: [], spentToday: null, dayReached: null },
    ] as unknown as BotsListResult["bots"],
  };
  const base = { error: null, canOperate: true, connected: true };

  it("edits a bot from the revision the list gave it, which a save sends so a stale one is refused", () => {
    const revised: BotsListResult = {
      ...withDocs,
      bots: [{ ...withDocs.bots[0]!, revision: "r1" }],
    };
    expect(botFormState({ ...base, name: "docs", data: revised })).toMatchObject({
      kind: "form",
      existing: record,
      revision: "r1",
    });
  });

  it("adds a bot only while it may change bots and is connected", () => {
    expect(botFormState({ ...base, name: undefined, data: list })).toEqual({
      kind: "form",
      existing: null,
      canSave: true,
      canDelete: false,
    });
    expect(botFormState({ ...base, name: undefined, data: list, canOperate: false })).toMatchObject(
      {
        canSave: false,
      },
    );
    expect(botFormState({ ...base, name: undefined, data: list, connected: false })).toMatchObject({
      canSave: false,
    });
  });

  it("edits only a bot whose record loaded, and waits while the list loads", () => {
    expect(botFormState({ ...base, name: "docs", data: withDocs })).toEqual({
      kind: "form",
      existing: record,
      canSave: true,
      canDelete: true,
    });
    expect(botFormState({ ...base, name: "docs", data: withDocs, connected: false })).toMatchObject(
      { canSave: false, canDelete: false },
    );
    expect(botFormState({ ...base, name: "docs", data: null })).toEqual({ kind: "loading" });
    expect(
      botFormState({ ...base, name: "docs", data: null, error: "Server unreachable" }),
    ).toEqual({ kind: "unavailable", message: "Server unreachable" });
    expect(botFormState({ ...base, name: "gone", data: withDocs })).toEqual({
      kind: "unavailable",
      message: "@gone is no longer in this project.",
    });
    const broken = {
      ...withDocs,
      bots: [{ ...withDocs.bots[0]!, record: null, problems: ["bad budget"] }],
    } as BotsListResult;
    expect(botFormState({ ...base, name: "docs", data: broken })).toEqual({
      kind: "unavailable",
      message: "bad budget",
    });
  });
});

describe("a bot card's summary", () => {
  const record = {
    agent: { instanceId: "claude", model: "claude-opus-5-5" },
    deliver: "answer",
    listen: false,
  } as unknown as NonNullable<BotsListResult["bots"][number]["record"]>;

  it("says whether the bot answers only when named, as the web's card does", () => {
    expect(botCardSummary(record)).toBe(
      "claude-opus-5-5 · Answers in the room · @mention\u00a0only",
    );
    expect(botCardSummary({ ...record, listen: true, deliver: "pr" })).toBe(
      "claude-opus-5-5 · Opens a pull request · Listening",
    );
    expect(botCardSummary({ ...record, notify: true })).toBe(
      "claude-opus-5-5 · Answers in the room · @mention\u00a0only · Notifies",
    );
  });
});

describe("the line after a room send", () => {
  it("says what went to the room, as the web's Bots panel does", () => {
    expect(roomSentSummary({ kind: "message" })).toBe("Sent to room");
    expect(roomSentSummary({ kind: "stop", bot: null })).toBe("Sent stop @all to room");
    expect(roomSentSummary({ kind: "stop", bot: "docs" })).toBe("Sent stop @docs to room");
  });
});

describe("the line after a room send whose post failed", () => {
  it("keeps saying the post didn't reach the room thread after the alert closes, as web's warning stays", () => {
    expect(roomSentSummary({ kind: "message", postFailed: true })).toBe(
      "Sent to room, but its post didn't reach the room thread",
    );
    expect(roomSentSummary({ kind: "stop", bot: "docs", postFailed: true })).toBe(
      "Sent stop @docs to room, but its post didn't reach the room thread",
    );
  });
});

describe("a scheduled message to the room", () => {
  it("opens the new-task form bound to the room's thread, continuing it, in the project's checkout", () => {
    const base = createDraft(ProjectId.make("project-other"), null);
    const draft = roomScheduleEditorDraft(base, {
      threadId: ThreadId.make("bot-room:7d88b54f"),
      projectId: ProjectId.make("project-web"),
      prompt: "@docs check the README",
    });
    expect(draft).toEqual({
      ...base,
      title: "Room: @docs check the README",
      prompt: "@docs check the README",
      projectId: ProjectId.make("project-web"),
      threadId: ThreadId.make("bot-room:7d88b54f"),
      threadMode: "continue",
      workspace: "root",
    });
  });
});

describe("the bot form's machine rows", () => {
  it("say what each choice means for where the bot's runs go", () => {
    expect(machineRowDescription({ value: "auto", label: "Best machine", linked: false })).toBe(
      "Invincible picks the machine that has the project and the most room.",
    );
    expect(machineRowDescription({ value: "here", label: "This server", linked: false })).toBe(
      "Always this server.",
    );
    expect(machineRowDescription({ value: "env-ultra", label: "Ultra", linked: true })).toBe(
      "Only Ultra: a run it can't take is refused, never sent elsewhere.",
    );
  });
});

describe("the morning brief on the phone", () => {
  it("prefills a daily 07:30 room schedule when dailyAt is valid, and drops invalid times", () => {
    const base = createDraft(ProjectId.make("project-other"), null);
    const daily = roomScheduleEditorDraft(base, {
      threadId: ThreadId.make("bot-room:7d88b54f"),
      projectId: ProjectId.make("project-web"),
      prompt: "@brief your morning brief, please",
      dailyAt: "07:30",
    });
    expect(daily.schedule).toEqual({
      ...base.schedule,
      mode: "fixed_time",
      timeOfDay: "07:30",
      weekdays: [0, 1, 2, 3, 4, 5, 6],
    });
    const invalid = roomScheduleEditorDraft(base, {
      threadId: ThreadId.make("bot-room:7d88b54f"),
      projectId: ProjectId.make("project-web"),
      prompt: "@brief your morning brief, please",
      dailyAt: "25:99",
    });
    expect(invalid.schedule).toEqual(base.schedule);
  });

  it("offers Morning brief only when ready, writable, connected, and @brief does not exist yet", () => {
    const ready = botsScreenState({
      data: list,
      error: null,
      isPending: false,
      canOperate: true,
      connected: true,
    });
    expect(canSetupMorningBrief(ready)).toBe(true);
    expect(
      canSetupMorningBrief(
        botsScreenState({
          data: list,
          error: null,
          isPending: false,
          canOperate: false,
          connected: true,
        }),
      ),
    ).toBe(false);
    expect(
      canSetupMorningBrief(
        botsScreenState({
          data: list,
          error: null,
          isPending: false,
          canOperate: true,
          connected: false,
        }),
      ),
    ).toBe(false);
    expect(
      canSetupMorningBrief(
        botsScreenState({
          data: {
            ...list,
            bots: [
              {
                name: "brief",
                record: null,
                problems: [],
                spentToday: null,
                dayReached: null,
                activeRuns: [],
              },
            ],
          },
          error: null,
          isPending: false,
          canOperate: true,
          connected: true,
        }),
      ),
    ).toBe(false);
  });

  it("summarizes the brief's MCP wall servers when any are enabled", () => {
    expect(morningBriefWallSummary(["github", "work-mail"])).toBe(
      "It reads only github and work-mail, nothing else of the project's.",
    );
    expect(morningBriefWallSummary([])).toBeNull();
  });

  it("keeps warning when the brief draft has an empty MCP wall even if live settings clear wallNote", () => {
    const templateNote = "This project has no GitHub or mail server turned on.";
    expect(morningBriefWallWarning([], templateNote)).toBe(templateNote);
    expect(morningBriefWallWarning([], null)).toMatch(/no MCP servers.*Reopen/u);
    expect(morningBriefWallWarning(["github"], templateNote)).toBeNull();
    expect(morningBriefWallWarning(["github"], null)).toBeNull();
  });
});
